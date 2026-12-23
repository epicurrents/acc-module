/**
 * Epicurrents accelerometry recording.
 *
 * Thin wrapper around `GenericBiosignalResource`. Source-channel construction
 * is driven by the parsed `BiosignalChannel[]` and `BiosignalHeaderRecord` the
 * CSV importer hands over via `study.meta`; the load then awaits the
 * worker's parse-and-acknowledge round trip before calling
 * {@link AccRecording._applyDefaultSetups}, which declares one
 * `SetupDerivation` per resolved three-axis sensor group. Core's
 * materialisation pipeline picks those derivations up automatically: memory
 * budget accounts for them, the worker allocates a cache slot per derivation,
 * and `_materialiseDerivation` computes `sqrt(x² + y² + z²)` sample-by-sample
 * during cache fill.
 *
 * @package    epicurrents/acc-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import {
    BiosignalAudio,
    BiosignalMutex,
    GenericBiosignalResource,
    GenericBiosignalSetup,
    getSynthesizer,
} from '@epicurrents/core'
import { AssetEvents, BiosignalResourceEvents } from '@epicurrents/core/events'
import { calculateSignalOffsets, INDEX_NOT_ASSIGNED, markChannelVariants } from '@epicurrents/core/util'
import type {
    AnnotationEventTemplate,
    AnnotationLabelTemplate,
    AudioSynthesisMethod,
    BiosignalChannel,
    BiosignalChannelTemplate,
    BiosignalConfig,
    BiosignalHeaderRecord,
    BiosignalLaterality,
    BiosignalMontage,
    BiosignalMontageTemplate,
    BiosignalSetup,
    ConfigBiosignalMontage,
    ConfigMapChannels,
    ConfigStudyLoader,
    MemoryManager,
    SetupChannel,
    SpectralToneSynthesisOptions,
    StudyContext,
} from '@epicurrents/core/types'
import { Log } from 'scoped-event-log'
import AccCascadeMontage from '#components/AccCascadeMontage'
import AccEvent from '#components/AccEvent'
import AccLabel from '#components/AccLabel'
import AccMontage from '#components/AccMontage'
import AccService from '#service/AccService'
import AccSourceChannel from '#components/AccSourceChannel'
import { AccEvents } from '#events'
import {
    magnitudeDerivationsForGroups,
    parseSensorGroups,
} from '#root/src/util'
import type {
    AccCascadeEntry,
    AccModuleSettings,
    AccResource,
    AccSensorGroup,
} from '#types'

const SCOPE = 'AccRecording'
/** The error reason of a recording whose signal cache could not be filled, with the likely cause as a hint. */
const SIGNAL_CACHING_FAILED =
    'Signal caching failed; the recording may be too large for the configured memory budget'

/**
 * Length (seconds) of each stethoscope synthesis window. Stethoscope audio is time-preserving, so its buffer length
 * equals the synthesised range; rendering it in bounded windows that continue automatically keeps memory bounded
 * regardless of recording length.
 */
const STETHOSCOPE_WINDOW_SECONDS = 60

/**
 * Map a sensor-group id to a short display prefix. `s_wrist` and `leftwrist` → `L Wrist`,
 * `d_ankle` and `rightankle` → `R Ankle`, `wrist` → `Wrist`. Inputs without a side
 * prefix come through unchanged with the first letter capitalised.
 */
function prettyGroupPrefix (groupId: string): string {
    const lower = groupId.toLowerCase()
    let side = ''
    let rest = groupId
    if (lower.startsWith('s_')) {
        side = 'L'
        rest = groupId.slice(2)
    } else if (lower.startsWith('d_')) {
        side = 'R'
        rest = groupId.slice(2)
    } else if (lower.startsWith('left')) {
        side = 'L'
        rest = groupId.slice(4)
    } else if (lower.startsWith('right')) {
        side = 'R'
        rest = groupId.slice(5)
    }
    const restLabel = rest ? rest.charAt(0).toUpperCase() + rest.slice(1).toLowerCase() : ''
    return [side, restLabel].filter(Boolean).join(' ')
}

export default class AccRecording extends GenericBiosignalResource implements AccResource {
    /** ACC recording events (not including property change events). */
    static readonly EVENTS = { ...GenericBiosignalResource.EVENTS, ...AccEvents }

    /**
     * Whether `study` carries what a recording is built from: a name, and the channels and the header in `meta`.
     * @param study - The study context to check.
     */
    static isCompleteStudy (study: StudyContext) {
        const meta = study.meta as { channels?: unknown, header?: unknown } | undefined
        return !!study.name && Array.isArray(meta?.channels) && !!meta?.header
    }

    /** Player for the synthesised entrainment audio. */
    protected _audio: BiosignalAudio
    /** Whether stethoscope playback should auto-continue into the next window when the current one ends. */
    protected _audioContinue = false
    /** Recording time (seconds) at which the currently loaded audio buffer begins. */
    protected _audioWindowStart = 0
    /** Format-specific header (e.g. the EDF header) the reader worker needs at setup; null for CSV. */
    protected _formatHeader: object | null = null
    /** Gives the worker the service runs on, asked for only when the recording loads. */
    protected _getWorker: (() => Worker | null) | null
    /** Header of the recording's file, read from the study; null until the study has been read. */
    protected _headers: BiosignalHeaderRecord | null = null
    protected _isAudioPlaying = false
    protected _recMontageTemplate: BiosignalMontageTemplate | null = null
    protected _samplingRate: number | null = null
    protected _sensorGroups: AccSensorGroup[] = []
    protected _service: AccService | null = null
    /** Shorthand for accessing ACC module settings from the global runtime. */
    #SETTINGS = (window.__EPICURRENTS__?.RUNTIME?.SETTINGS.modules.acc as AccModuleSettings) || null
    /**
     * Identifies the current setup run. {@link _supersedeSetup} moves it on, so a run that started under an earlier
     * value has been superseded; {@link _isSetupSuperseded} is the check.
     */
    protected _setupGeneration = 0
    /**
     * The generation the newest setup run started under. Equal to {@link _setupGeneration} while a run that has not
     * been superseded holds what a setup commissions, which a superseded run then leaves alone.
     */
    protected _setupOwnerGeneration = -1
    /** The cache setup in progress, shared by every call to {@link _completeSetup} made while it runs. */
    protected _setupRun: Promise<void> | null = null
    /**
     * Number of channels in `_channels` that came from the source file. `_applyDefaultSetups`
     * appends one channel per magnitude derivation after these, so the activation memory budget
     * uses this to avoid counting a derivation both as a channel and as a cache slot.
     */
    protected _sourceChannelCount = 0

    /**
     * Create an ACC recording. It starts no worker: the service is created and set up when the recording loads, and
     * the signal cache is commissioned when it is first activated after that. Given a study, the channels are built
     * from it straight away, with their baseline offsets distributed evenly — ACC defaults to raw display (no
     * montage), where the `GenericBiosignalMontage` path that normally distributes them never runs.
     * @param name - Human-readable resource name; surfaced in the dataset navigator.
     * @param source - Recording source as a study context carrying the channels and the header in `meta`, as the CSV importer writes them; absent for a listed recording until its study is read.
     * @param getWorker - Gives the worker that runs the CSV reader off the main thread when the recording loads; without one the load fails.
     * @param memoryManager - Optional SAB manager; when present and `useMemoryManager` is on, signals cache into a shared buffer instead of the main-thread fallback cache.
     * @param config - Optional resource overrides (`modality`, `formatHeader`); empty by default.
     */
    constructor (
        name: string,
        source?: StudyContext,
        getWorker?: () => Worker | null,
        memoryManager?: MemoryManager,
        config: BiosignalConfig = {} as BiosignalConfig,
    ) {
        super(name, config?.modality || 'acc', source)
        if (!this.#SETTINGS) {
            Log.error(`ACC settings not found in the global Epicurrents runtime.`, SCOPE)
        }
        this._getWorker = getWorker ?? null
        if (config.formatHeader) {
            this._formatHeader = config.formatHeader
        }
        if (memoryManager && this.#SETTINGS?.useMemoryManager) {
            this.setMemoryManager(memoryManager)
        }
        this._audio = new BiosignalAudio(name)
        this._audio.addPlayEndedCallback(() => this._onAudioEnded())
        this.addEventListener(AssetEvents.DEACTIVATE, async () => {
            if (this.#SETTINGS?.unloadOnClose && this._service?.isReady) {
                await this.unload()
            }
        }, this.id)
        this.addEventListener(AssetEvents.ACTIVATE, () => {
            if (!this._isActive) {
                return
            }
            // A load already reading the study of a listed recording is joined: its state is `loading`, which is
            // neither listed nor, until the read lands, holding a source.
            if (!this._source && !this.isListed && this._state !== 'loading') {
                return
            }
            // The listener slot is synchronous, so the setup's failure has to be caught here or it surfaces as an
            // unhandled rejection.
            const completeSetup = () => this._completeSetup().catch((e: unknown) => {
                Log.error(`Completing setup of the ACC recording failed.`, SCOPE, e as Error)
            })
            // A loaded recording commissions its cache within this dispatch. The plot asks for signals as soon as it
            // sees the recording active, and a setup deferred past the dispatch reaches the worker after that request.
            if (this._state === 'ready') {
                completeSetup()
                return
            }
            // A recording that has not loaded is loaded first, and its cache is commissioned only once that load has
            // succeeded, on a recording still active by then.
            this.load().then(async loaded => {
                if (loaded && this._isActive) {
                    await completeSetup()
                }
            }).catch((e: unknown) => {
                Log.error(`Loading the ACC recording on activation failed.`, SCOPE, e as Error)
            })
        }, this.id)
        if (source && AccRecording.isCompleteStudy(source)) {
            this._readSource(source)
        }
    }

    get isAudioPlaying (): boolean {
        return this._isAudioPlaying
    }
    set isAudioPlaying (playing: boolean) {
        this._setPropertyValue('isAudioPlaying', playing)
    }

    get playbackPosition (): number {
        return this._audioWindowStart + this._audio.currentTime
    }

    get sensorGroups (): AccSensorGroup[] {
        return this._sensorGroups
    }

    /**
     * Build and activate the default `rec` montage. Runs from the ACTIVATE
     * handler after the SAB is in place — `addMontage` needs the worker mutex
     * to commission the montage processor.
     */
    protected async _applyDefaultMontages (): Promise<void> {
        if (!this._recMontageTemplate || !this._setup) {
            return
        }
        const created = await this.addMontage('rec', 'As recorded', this._setup, this._recMontageTemplate)
        if (created) {
            // The as-recorded montage is what resolves a channel-scoped annotation back to the
            // source channels it was drawn on. Left null, every such annotation resolves to an
            // empty channel set and is skipped at render time while still present in `events`.
            this._recordMontage = created
            await this.setActiveMontage('rec')
            Log.debug(`Activated default 'rec' montage.`, SCOPE)
        }
    }

    /**
     * Build the canonical accelerometry setup from the source channels.
     * Sensor groups are parsed via the channel-name pattern from settings,
     * resolved 3-axis groups produce one `SetupDerivation` each, and the
     * setup is attached to the resource so the activation-time materialisation
     * pipeline sees the derivations during memory sizing.
     *
     * Idempotent, as the base-class contract requires: a recording may be loaded more than once over its
     * lifetime. A second pass would otherwise append a second channel per derivation
     * and compute the new setup channels' indices past the end of the worker's cache slots, since
     * the source count it measures would by then include the first pass's derived channels.
     */
    protected override async _applyDefaultSetups (): Promise<void> {
        if (this._setup) {
            Log.debug(`ACC setup already applied, skipping.`, SCOPE)
            return
        }
        const settings = this.#SETTINGS
        const setup = new GenericBiosignalSetup('acc')
        const setupChannels: SetupChannel[] = this._channels.map((ch, idx) => ({
            active: idx,
            averaged: false,
            displayPolarity: 0,
            index: idx,
            label: ch.label,
            laterality: ch.laterality,
            modality: ch.modality,
            name: ch.name,
            reference: [],
            samplingRate: ch.samplingRate,
            scale: 0,
            unit: ch.unit,
            variantOf: ch.variantOf,
        }))
        // A kept variant carries its channel's label and belongs to no group of its own.
        const groups = parseSensorGroups(this._channels.filter(ch => !ch.variantOf), {
            pattern: settings?.channelNamePattern,
            sideMap: settings?.sideMap,
        })
        this._sensorGroups = groups
        const derivations = magnitudeDerivationsForGroups(groups)
        // Index each derivation by its source-channel name so we can wire the
        // friendly label back onto the matching sensor group below.
        const derivByGroup = new Map<string, typeof derivations[number]>()
        for (const d of derivations) {
            // Derivation names look like `<groupId>_mag` — recover the group.
            const groupId = d.name.endsWith('_mag') ? d.name.slice(0, -4) : d.name
            derivByGroup.set(groupId, d)
        }
        setup.derivations = derivations
        // Expose each materialised derivation as a setup channel so the montage
        // template can reference it by name (`mapMontageChannels` searches
        // `setup.channels` only — derivations declared on `setup.derivations`
        // are otherwise invisible to montages). The index points at the cache
        // slot the materialisation pipeline writes the magnitude into; slots
        // are allocated source-first, derivations after.
        const sourceCount = this._channels.length
        for (let i = 0; i < derivations.length; i++) {
            const deriv = derivations[i]
            setupChannels.push({
                active: sourceCount + i,
                averaged: false,
                displayPolarity: 0,
                index: sourceCount + i,
                label: deriv.label,
                laterality: deriv.laterality,
                modality: deriv.modality,
                name: deriv.name,
                reference: [],
                samplingRate: deriv.samplingRate ?? 0,
                scale: 0,
                unit: deriv.unit,
            })
        }
        setup.channels = setupChannels
        this.setup = setup
        // Build the default `rec` montage template — one row per source axis and
        // one per magnitude derivation, with friendly labels (`L Wrist X`,
        // `R Wrist |a|`, etc.). The montage activation in `_applyDefaultMontages`
        // uses this template; storing it on the resource keeps the label
        // generation in one place.
        this._recMontageTemplate = this._buildRecMontageTemplate(groups, derivByGroup)
        // Also expose the magnitude derivations as source channels so the raw
        // (no-montage) view shows them too. Mirrors the cache slot layout.
        const derivedFrom = this._channels.length
        for (let i = 0; i < derivations.length; i++) {
            const deriv = derivations[i]
            this._channels.push(new AccSourceChannel(
                deriv.name,
                deriv.label,
                sourceCount + i,
                deriv.samplingRate ?? 0,
                true,
                deriv.unit,
                { laterality: deriv.laterality },
            ))
        }
        this._relaySourceChannelChanges(this._channels.slice(derivedFrom))
        calculateSignalOffsets(this._channels)
        Log.debug(
            `ACC setup applied: ${groups.length} sensor group(s), ` +
            `${derivations.length} magnitude derivation(s).`,
            SCOPE,
        )
    }

    /**
     * Compose the `rec` montage template for the resolved sensor groups. Each
     * 3-axis group contributes three axis rows plus one magnitude row; groups
     * without a magnitude derivation (incomplete 3-axis coverage) get only
     * their axes. Friendly labels use {@link prettyGroupPrefix} to produce
     * short, plot-friendly text.
     */
    protected _buildRecMontageTemplate (
        groups: AccSensorGroup[],
        derivByGroup: Map<string, {
            name: string
            label: string
            samplingRate?: number
            laterality: BiosignalLaterality
            unit: string
        }>,
    ): BiosignalMontageTemplate {
        const channels: BiosignalChannelTemplate[] = []
        const electrodes: string[] = []
        // `layout` is the number of channel rows per visual group — drives the
        // baseline-offset computation in `calculateSignalOffsets`. Without it
        // the offset routine sees an empty layout, leaves every channel at the
        // default baseline, and the rows stack on top of each other. Each
        // sensor group contributes its axes + (optional) magnitude as one
        // visual group with a small inter-group gap.
        const layout: number[] = []
        for (const group of groups) {
            const prefix = prettyGroupPrefix(group.id)
            const axes: ('x' | 'y' | 'z')[] = ['x', 'y', 'z']
            let perGroup = 0
            for (const axis of axes) {
                const idx = group.axes[axis]
                if (idx === null) {
                    continue
                }
                const sourceChan = this._channels[idx]
                if (!sourceChan) {
                    continue
                }
                electrodes.push(sourceChan.name)
                channels.push({
                    name: sourceChan.name,
                    label: [prefix, axis.toUpperCase()].filter(Boolean).join(' '),
                    active: sourceChan.name,
                    reference: [],
                    modality: 'acc',
                    laterality: group.laterality,
                    unit: sourceChan.unit,
                } as BiosignalChannelTemplate)
                perGroup++
            }
            const deriv = derivByGroup.get(group.id)
            if (deriv) {
                electrodes.push(deriv.name)
                channels.push({
                    name: deriv.name,
                    label: [prefix, '|a|'].filter(Boolean).join(' '),
                    active: deriv.name,
                    reference: [],
                    modality: 'acc',
                    laterality: group.laterality,
                    unit: deriv.unit,
                } as BiosignalChannelTemplate)
                perGroup++
            }
            if (perGroup > 0) {
                layout.push(perGroup)
            }
        }
        return {
            name: 'rec',
            label: 'As recorded',
            channels,
            electrodes,
            layout,
        } as BiosignalMontageTemplate
    }

    /**
     * Commission the signal cache of a loaded recording, build its default montage and fill the cache. Calls made
     * while a setup runs share it: the service reports ready only once the setup's first steps have landed, so a
     * second run started before then would request the memory and commission the cache again.
     */
    protected _completeSetup (): Promise<void> {
        if (this._setupRun) {
            return this._setupRun
        }
        // Held before the run starts: its first step dispatches an event synchronously, and a listener that asks for
        // the setup from that dispatch has to find this run rather than start a second one.
        let settle = () => {}
        let fail = (_reason: unknown) => {}
        const run = new Promise<void>((resolve, reject) => {
            settle = resolve
            fail = reject
        })
        this._setupRun = run
        // Cleared whatever the outcome, so a recording unloaded and activated again is set up again.
        const clear = () => {
            if (this._setupRun === run) {
                this._setupRun = null
            }
        }
        run.then(clear, clear)
        this._runSetup().then(settle, fail)
        return run
    }

    /**
     * Wraps the base resource's cascade-construction hook so the returned
     * montage is an `AccCascadeMontage` with `AccMontageChannel` rows. The
     * cascade reads raw signals directly via `getAllRawSignals` and bypasses
     * the montage worker entirely (see the base class for the rationale).
     */
    protected override _constructCascadeMontage (
        name: string,
        setup: BiosignalSetup,
        sourceLabel: string,
        rowCount: number,
        pageLength: number,
        config?: { label: string },
    ) {
        return new AccCascadeMontage(
            name, this, setup, sourceLabel, rowCount, pageLength,
            this._memoryManager || undefined, config,
        )
    }

    protected override _eventFromTemplate (template: AnnotationEventTemplate) {
        return AccEvent.fromTemplate(template)
    }

    /**
     * Leave the recording in `error` after a setup step failed. The reason goes first, so whatever reacts to the state
     * finds it in place. The runtime deactivates a dataset member that enters `error`; the recording deactivates
     * itself as well when it is still active after that, as one outside a dataset is.
     * @param reason - What failed, as shown to the user.
     */
    protected _failSetup (reason: string) {
        this.errorReason = reason
        this.state = 'error'
        if (this._isActive) {
            this.isActive = false
        }
    }

    /**
     * Has the setup run that started under `generation` been superseded: the recording was unloaded or destroyed
     * while the run was awaiting something. {@link _runSetup} checks after every await and stops without
     * commissioning or dispatching anything more.
     * @param generation - The value of `_setupGeneration` read when the run started.
     */
    protected _isSetupSuperseded (generation: number) {
        return generation !== this._setupGeneration || (this._state as string) === 'destroyed'
    }

    protected override _labelFromTemplate (template: AnnotationLabelTemplate) {
        return AccLabel.fromTemplate(template)
    }

    /**
     * Read the channels and the header from the study, create the service and set up its worker, and attach the
     * default setup. The setup is attached before the load resolves, so a recording that is ready has it: activation
     * budgets the buffer from its derivations and builds the montage from the template it records.
     * @param options - Options to load with; passed to the worker, which reads the file with them.
     */
    protected async _load (options?: ConfigStudyLoader) {
        const source = this._source
        if (!source || !AccRecording.isCompleteStudy(source)) {
            Log.error(`Cannot load the ACC recording ${this.name}; its study is missing required properties.`, SCOPE)
            this._errorReason = 'Recording study is incomplete'
            return false
        }
        if (!this._headers) {
            this._readSource(source)
        }
        // Read before the first await; every await below is followed by a check against it.
        const generation = this._loadGeneration
        let created: AccService | null = null
        if (!this._service) {
            const worker = this._getWorker?.() ?? null
            if (!worker) {
                Log.error(`Cannot load the ACC recording ${this.name}; there is no file worker for it.`, SCOPE)
                this._errorReason = 'No file worker'
                return false
            }
            created = new AccService(this, worker, this._memoryManager || undefined)
            this._service = created
        }
        const duration = await this._service.setupWorker(
            this._headers as BiosignalHeaderRecord,
            source,
            options,
            this._formatHeader || undefined,
        ).catch((e: unknown) => {
            Log.error(`Error when preparing the worker for the ACC recording.`, SCOPE, e as Error)
            return 0
        })
        // A recording unloaded or destroyed while its worker was being set up has nothing left to set up, and its state
        // belongs to whatever superseded the load.
        if (this._isLoadSuperseded(generation)) {
            this._releaseSupersededService(created)
            return false
        }
        if (!this._service) {
            return false
        }
        if (!duration) {
            this._errorReason = 'Setting up worker failed'
            // A recording that failed to load is not loaded again, so a service created for this load would keep its
            // worker running for nothing. The shutdown is not awaited: it waits on an answer from a worker that has
            // just failed to give one, and the load's outcome does not depend on it.
            if (created && this._service === created) {
                this._service = null
                created.destroy().catch((e: unknown) => {
                    Log.warn(`Shutting down the ACC worker after a failed load failed: ${String(e)}`, SCOPE)
                })
            }
            return false
        }
        this.totalDuration = duration
        await this._applyDefaultSetups()
        if (this._isLoadSuperseded(generation)) {
            this._releaseSupersededService(created)
            return false
        }
        if (!this._service) {
            return false
        }
        return true
    }

    /**
     * Index of the first magnitude-derivation channel (named `<group>_mag`) in the cached source signals, or -1 when
     * the recording has no complete 3-axis group and therefore no magnitude to sonify.
     */
    protected _magnitudeSignalIndex (): number {
        return this._channels.findIndex(channel => channel.name.endsWith('_mag'))
    }

    /**
     * Handle the player reaching the end of a buffer. In stethoscope mode the next bounded window is synthesised and
     * played automatically until the recording end is reached; otherwise (or at the end) the stopped/ended events fire.
     */
    protected async _onAudioEnded (): Promise<void> {
        if (this._audioContinue) {
            const windowLength = Math.min(STETHOSCOPE_WINDOW_SECONDS, this._dataDuration - this._audioWindowStart)
            const nextStart = this._audioWindowStart + windowLength
            if (nextStart < this._dataDuration && await this._playStethoscopeWindow(nextStart)) {
                return
            }
        }
        this._audioContinue = false
        this.isAudioPlaying = false
        this.dispatchEvent(AccRecording.EVENTS.AUDIO_PLAYBACK_ENDED)
        this.dispatchEvent(AccRecording.EVENTS.AUDIO_PLAYBACK_STOPPED)
    }

    /**
     * Synthesise and play one stethoscope window beginning at the given recording time. Sets {@link _audioWindowStart}
     * so {@link playbackPosition} stays recording-relative.
     * @param start - Recording time (seconds) the window begins at.
     * @returns Whether the window was synthesised and started.
     */
    protected async _playStethoscopeWindow (start: number): Promise<boolean> {
        const end = Math.min(start + STETHOSCOPE_WINDOW_SECONDS, this._dataDuration)
        const prepared = await this.prepareAudio([start, end], 'stethoscope')
        if (!prepared) {
            return false
        }
        this._audioWindowStart = start
        try {
            await this._audio.play(0)
            return true
        } catch (err) {
            Log.error(`Playing audio failed: ${(err as Error).message}`, SCOPE)
        }
        return false
    }

    /**
     * Build the source channels and take the header, the format header and the durations from the study's `meta`.
     * @param source - A study that passes {@link AccRecording.isCompleteStudy}.
     */
    protected _readSource (source: StudyContext) {
        const meta = source.meta as {
            channels: BiosignalChannel[]
            channelVariants?: Record<string, string>
            formatHeader?: object
            header: BiosignalHeaderRecord
        }
        const channels = markChannelVariants(meta.channels, meta.channelVariants)
        const header = meta.header
        this._headers = header
        if (!this._formatHeader && meta.formatHeader) {
            this._formatHeader = meta.formatHeader
        }
        for (let i = 0; i < channels.length; i++) {
            const ch = channels[i]
            this._channels.push(new AccSourceChannel(
                ch.name || `ch_${i}`,
                ch.label || `ACC ${i + 1}`,
                i,
                ch.samplingRate || 0,
                ch.visible ?? true,
                ch.unit || 'g',
                ch,
            ))
        }
        this._sourceChannelCount = this._channels.length
        // Raw-mode channel edits reach the plot through the resource, so relay them from here.
        this._relaySourceChannelChanges(this._channels)
        // ACC source channels render raw (no montage), so the
        // `GenericBiosignalMontage` path that normally distributes baseline
        // offsets never runs. Place each source channel at an equal vertical
        // slot now.
        calculateSignalOffsets(this._channels)
        this._samplingRate = header.maxSamplingRate || channels[0]?.samplingRate || 0
        this._dataDuration = header.dataDuration || 0
        this._totalDuration = header.totalDuration || this._dataDuration
        this._startTime = header.recordingStartTime ?? null
    }

    /**
     * Shut down the service a superseded load created, so its worker does not outlive a load that set nothing up. A
     * service the recording no longer holds has been released by whatever superseded the load, and one a later load
     * has taken up is that load's to keep.
     * @param created - The service the superseded load created; null when it used one the recording already had.
     */
    protected _releaseSupersededService (created: AccService | null) {
        if (!created || this._service !== created || this._loadRun || this._state === 'ready') {
            return
        }
        this._service = null
        created.destroy().catch((e: unknown) => {
            Log.warn(`Shutting down the ACC worker of a superseded load failed: ${String(e)}`, SCOPE)
        })
    }

    /**
     * Give back what a superseded setup run commissioned after the unload that superseded it had already released the
     * buffers: the memory request, the mutex or the cache. A newer run that has taken the recording up owns what is
     * commissioned now, and a destroyed recording has let go of its service, so both are left alone.
     */
    protected async _releaseSupersededSetup () {
        if ((this._state as string) === 'destroyed' || this._setupOwnerGeneration === this._setupGeneration) {
            return
        }
        try {
            await this.releaseBuffers()
        } catch (e: unknown) {
            Log.warn(`Releasing the buffers of a superseded setup failed: ${String(e)}`, SCOPE)
        }
    }

    /**
     * Run one cache setup; see {@link _completeSetup}. Allocates the shared buffer (or the JS-heap cache), adds the
     * `rec` montage, and caches the signals. Idempotent: a ready service means the work is already done, and a
     * recording that has not loaded is not yet set up to receive it. A run superseded by an unload or a destroy stops
     * at its next check.
     */
    protected async _runSetup (): Promise<void> {
        if (!this._service?.isReady && this._state === 'ready') {
            // Read before the first await; every await below is followed by a check against it.
            const generation = this._setupGeneration
            this._setupOwnerGeneration = generation
            this.dispatchEvent(BiosignalResourceEvents.SIGNAL_CACHING_COMPLETE, 'before')
            if (this._memoryManager) {
                // Lock cell (1) + mutex meta fields (5: allocated, start, end,
                // data_unit_duration, window_epoch). Must track the meta-field set in
                // BiosignalMutex.
                let totalMem = 6
                const dataFieldsLen = BiosignalMutex.SIGNAL_DATA_POS
                // Only the source channels: `_applyDefaultSetups` appends a channel per
                // derivation to `_channels`, and the slot loop below budgets those. Sizing is
                // in data time, which is what the worker allocates against — recording time
                // includes interruptions, which occupy no samples.
                // The samples cover the whole data units the mutex lays out, not just the recording's own length.
                const coveredLength = BiosignalMutex.coveredLength(this._dataDuration)
                for (const chan of this._channels.slice(0, this._sourceChannelCount)) {
                    totalMem += Math.ceil(chan.samplingRate*coveredLength) + dataFieldsLen
                }
                for (const slot of this._derivationCacheSlots()) {
                    totalMem += Math.max(slot.sampleCount, Math.ceil(slot.samplingRate*coveredLength))
                                + dataFieldsLen
                }
                const memorySuccess = await this._service?.requestMemory(totalMem)
                // Checked before the outcome is read: an unload that interrupted the request owns the state, and a
                // request it made fail is no failure of the recording.
                if (this._isSetupSuperseded(generation)) {
                    return this._releaseSupersededSetup()
                }
                if (!memorySuccess) {
                    Log.error(`Memory allocation failed.`, SCOPE)
                    this._failSetup('Memory allocation failed')
                    return
                }
                Log.debug(`Memory allocation complete.`, SCOPE)
                const mutex = await this.setupMutex()
                if (this._isSetupSuperseded(generation)) {
                    return this._releaseSupersededSetup()
                }
                if (!mutex) {
                    Log.error(`Mutex setup failed.`, SCOPE)
                    this._failSetup('Mutex setup failed')
                    return
                }
                Log.debug(`Buffer setup complete.`, SCOPE)
            } else {
                const dataCache = await this.setupCache()
                if (this._isSetupSuperseded(generation)) {
                    return this._releaseSupersededSetup()
                }
                if (!dataCache) {
                    Log.error(`Data cache setup failed.`, SCOPE)
                    this._failSetup('Data cache setup failed')
                    return
                }
                Log.debug(`Data cache setup complete.`, SCOPE)
            }
            // Default montage ('rec') needs the mutex/cache in place;
            // adding it before `cacheSignals` ensures it's the active
            // montage by the time signals start arriving.
            await this._applyDefaultMontages()
            if (this._isSetupSuperseded(generation)) {
                return this._releaseSupersededSetup()
            }
            Log.debug(`ACC recording initial setup complete.`, SCOPE)
            const cacheOk = await this.cacheSignals()
            if (this._isSetupSuperseded(generation)) {
                return this._releaseSupersededSetup()
            }
            if (cacheOk === false) {
                // The error reason is the one carrier of the user-facing wording, hint included: the log entry is
                // raised without `announce`, since a host that reports a failed resource from its reason, as the
                // interface does, would otherwise tell the user twice.
                Log.error(
                    `Signal caching failed for ${this.name}.`,
                    SCOPE,
                    new Error(`Signal caching failed for ${this.name}.`),
                )
                this._failSetup(this._errorReason || SIGNAL_CACHING_FAILED)
            }
            this.dispatchEvent(BiosignalResourceEvents.SIGNAL_CACHING_COMPLETE)
        }
    }

    /** Start playback of the loaded buffer from its beginning, dispatching the playback-started events. */
    protected async _startPlayback (): Promise<boolean> {
        try {
            this.dispatchPayloadEvent(
                AccRecording.EVENTS.AUDIO_PLAYBACK_STARTED,
                { position: this.playbackPosition },
                'before',
            )
            await this._audio.play(0)
            this.isAudioPlaying = true
            this.dispatchPayloadEvent(AccRecording.EVENTS.AUDIO_PLAYBACK_STARTED, { position: this.playbackPosition })
            return true
        } catch (err) {
            Log.error(`Playing audio failed: ${(err as Error).message}`, SCOPE)
        }
        return false
    }

    /**
     * Supersede the setup in progress, if there is one: its run stops at its next check, and the next call to
     * {@link _completeSetup} starts a run of its own. `unload` and `destroy` call this before anything they await,
     * beside core's `_supersedeLoad`.
     */
    protected _supersedeSetup () {
        this._setupGeneration++
        this._setupRun = null
    }

    async addCascadeMontagesFromEntries (entries: AccCascadeEntry[]): Promise<string[]> {
        if (!entries?.length || !this._setup) {
            return []
        }
        const setup = this._setup
        const added: string[] = []
        for (const entry of entries) {
            const montageName = `cascade:${entry.id}`
            if (this.montages.find(m => m.name === montageName)) {
                continue
            }
            // Match against `setup.derivations` first (so magnitude-derivation
            // labels like `Wrist |a|` resolve) and fall back to source channels.
            const inDerivations = entry.candidates.find(c =>
                setup.derivations?.some(d => d.name === c || d.label === c),
            )
            const inChannels = entry.candidates.find(c =>
                setup.channels.some(chan => chan.name === c || chan.label === c),
            )
            const chosenSource = inDerivations ?? inChannels
            if (!chosenSource) {
                Log.debug(
                    `No cascade source resolved for '${entry.label}' from candidates ` +
                    `[${entry.candidates.join(', ')}].`,
                    SCOPE,
                )
                continue
            }
            const created = await this.addCascadeMontage(
                montageName,
                entry.label,
                setup,
                chosenSource,
                entry.rowCount,
                entry.pageLength,
            )
            if (created) {
                if (typeof entry.sensitivity === 'number') {
                    created.sensitivity = entry.sensitivity
                }
                if (typeof entry.highpass === 'number') {
                    await created.setHighpassFilter(entry.highpass)
                }
                if (typeof entry.lowpass === 'number') {
                    await created.setLowpassFilter(entry.lowpass)
                }
                added.push(montageName)
                Log.debug(
                    `Added cascade montage '${entry.label}' for source '${chosenSource}'.`,
                    SCOPE,
                )
            }
        }
        return added
    }

    async addMontage (
        name: string,
        label: string,
        setup: BiosignalSetup | string,
        template?: BiosignalMontageTemplate,
        config?: ConfigMapChannels,
    ): Promise<BiosignalMontage | null> {
        const montage = this._montages.find(m => m.name === name) || null
        if (this._mutexProps && this._service?.bufferRangeStart === INDEX_NOT_ASSIGNED) {
            Log.error(`Cannot add a montage before buffer has been initialized.`, SCOPE)
            return null
        }
        if (montage) {
            Log.debug(`Montage '${name}' already exists.`, SCOPE)
            return montage
        }
        let resolvedSetup: BiosignalSetup
        if (typeof setup === 'string') {
            if (this._setup?.name === setup) {
                resolvedSetup = this._setup
            } else {
                Log.error(`Setup '${setup}' not found.`, SCOPE)
                return null
            }
        } else {
            resolvedSetup = setup
        }
        const created = new AccMontage(
            name,
            this,
            resolvedSetup,
            template,
            this._memoryManager || undefined,
            { label } as ConfigBiosignalMontage,
        )
        created.mapChannels(config)
        if (this._mutexProps) {
            await created.setupServiceWithInputMutex(this._mutexProps)
        } else if (this._cacheProps) {
            await created.setupServiceWithCache(this._cacheProps)
        }
        created.setInterruptions(this._interruptions)
        this._setPropertyValue('montages', [...this._montages, created])
        return created
    }

    destroy (): Promise<void> {
        this._audio.destroy()
        this._getWorker = null
        // A cache setup still running stops at its next check, and is not one a later call may join.
        this._supersedeSetup()
        return super.destroy()
    }

    getMainProperties () {
        const props = super.getMainProperties()
        if (props.size) {
            return props
        } else if (this.state === 'ready') {
            props.set('duration', this._totalDuration)
            props.set('signals', this._channels.length)
        }
        return props
    }

    pauseAudio (): boolean {
        try {
            this.dispatchPayloadEvent(
                AccRecording.EVENTS.AUDIO_PLAYBACK_PAUSED,
                { position: this.playbackPosition },
                'before',
            )
            this._audio.pause()
            this.isAudioPlaying = false
            this.dispatchPayloadEvent(
                AccRecording.EVENTS.AUDIO_PLAYBACK_PAUSED,
                { position: this.playbackPosition },
            )
            return true
        } catch (err) {
            Log.error(`Pausing audio failed: ${(err as Error).message}`, SCOPE)
        }
        return false
    }

    async playAudio (
        position = 0,
        range?: [number, number],
        method?: AudioSynthesisMethod,
    ): Promise<boolean> {
        // Tear down any current playback so the player re-arms from the freshly synthesised buffer.
        this._audio.stop()
        if (range !== undefined) {
            // Selected segment → spectral-tone: a looping steady tone, no windowed continuation, no cursor follow.
            this._audioContinue = false
            this._audioWindowStart = 0
            const prepared = await this.prepareAudio(range, method ?? 'spectral-tone')
            if (!prepared) {
                return false
            }
            return this._startPlayback()
        }
        // No selection → stethoscope from `position`, played in bounded windows that continue automatically.
        this._audioContinue = true
        // The stethoscope is time-preserving — undo any speed-up the segment tone
        // left on the shared player so it plays back at the recorded rate.
        this._audio.setPlaybackRate(1)
        const started = await this._playStethoscopeWindow(position)
        if (started) {
            this.isAudioPlaying = true
            this.dispatchPayloadEvent(AccRecording.EVENTS.AUDIO_PLAYBACK_STARTED, { position })
        }
        return started
    }

    /**
     * Synthesise a steady spectral tone from a pre-loaded signal segment and
     * play it on a loop through the shared audio player. The caller (the
     * analysis window) already holds the selected segment's samples, so unlike
     * {@link playAudio} with a range this never re-reads them from the signal
     * worker — sidestepping the bounds arithmetic on the read path entirely.
     * @param signal - Time-domain samples of the segment to sonify.
     * @param samplingRate - Sampling rate of `signal` in Hz.
     */
    /**
     * Play a pre-synthesised buffer on a loop through the shared audio player.
     * Pairs with {@link synthesizeSegment}: the analysis window renders the tone
     * (so it can also draw its waveform) and hands the buffer here to play.
     * @param buffer - The rendered audio buffer to loop.
     */
    async playBuffer (buffer: AudioBuffer): Promise<boolean> {
        this._audio.stop()
        this._audioContinue = false
        this._audioWindowStart = 0
        this._audio.setBuffer(buffer, true)
        return this._startPlayback()
    }

    /**
     * Load the recording; see {@link load}.
     */
    prepare (options?: ConfigStudyLoader) {
        return this.load(options)
    }

    /**
     * Synthesise audio from the magnitude signal and load it into the player. Picks `spectral-tone` when a segment
     * `range` is given (a steady tone from that clean window) and `stethoscope` otherwise (time-preserving
     * sonification of the whole signal); an explicit `method` overrides the selection-based default.
     * @param range - Optional [start, end] segment in seconds; when given, the default method becomes `spectral-tone`.
     * @param method - Optional explicit synthesis method key, overriding the selection-based default.
     * @returns Promise resolving true when a buffer was prepared, false when no magnitude signal is available.
     */
    async prepareAudio (range?: [number, number], method?: AudioSynthesisMethod): Promise<boolean> {
        if (!this._service) {
            return false
        }
        const magnitudeIndex = this._magnitudeSignalIndex()
        if (magnitudeIndex < 0) {
            Log.warn(`No magnitude derivation available for audio synthesis.`, SCOPE)
            return false
        }
        // Clamp the requested range to the readable data extent. A plot
        // selection can reach the data end or slip just past it (pixel
        // rounding, a drag into the trailing margin); the stethoscope path is
        // already bounded by _dataDuration, but a passed-in segment is not, and
        // reading past the cached buffer throws "offset is out of bounds" in
        // the signal worker. (The old CSV reader's padded cache hid this; an
        // EDF cache is sized exactly to the data.)
        const dataEnd = this._dataDuration
        const rangeStart = range ? Math.max(0, Math.min(range[0], dataEnd)) : 0
        const rangeEnd = range ? Math.max(0, Math.min(range[1], dataEnd)) : dataEnd
        if (rangeEnd <= rangeStart) {
            Log.warn(`Audio synthesis range is empty after clamping to the data extent.`, SCOPE)
            return false
        }
        const signalRange: [number, number] = [rangeStart, rangeEnd]
        const signals = await this._service.getSignals(signalRange)
        const magnitude = signals?.signals[magnitudeIndex]?.data
        if (!magnitude) {
            Log.warn(`Magnitude signal could not be retrieved for audio synthesis.`, SCOPE)
            return false
        }
        const chosenMethod: AudioSynthesisMethod = method ?? (range ? 'spectral-tone' : 'stethoscope')
        const synthesizer = getSynthesizer(chosenMethod)
        if (!synthesizer) {
            Log.warn(`Unknown audio synthesis method '${chosenMethod}'.`, SCOPE)
            return false
        }
        // stethoscope derives its (time-preserving) duration from the signal length; spectral-tone uses its own
        // fixed sustain — so neither needs an explicit duration here.
        const buffer = await synthesizer.synthesize([magnitude], this._samplingRate || 0)
        // spectral-tone is a steady snapshot: loop it so it sustains until stopped. stethoscope evolves over time and
        // auto-continues window by window, so it must not loop.
        this._audio.setBuffer(buffer, chosenMethod === 'spectral-tone')
        return true
    }

    async resumeAudio (): Promise<boolean> {
        // Only resume a paused stethoscope. After a segment tone (which loads its
        // own looping buffer and clears continuation) there is nothing to resume,
        // so the caller falls back to a fresh stethoscope window from the cursor.
        if (!this._audio.hasStarted || !this._audioContinue) {
            return false
        }
        try {
            await this._audio.play(0)
            this.isAudioPlaying = true
            this.dispatchPayloadEvent(AccRecording.EVENTS.AUDIO_PLAYBACK_STARTED, { position: this.playbackPosition })
            return true
        } catch (err) {
            Log.error(`Resuming audio failed: ${(err as Error).message}`, SCOPE)
        }
        return false
    }

    rewindAudio (): boolean {
        try {
            this.dispatchEvent(AccRecording.EVENTS.AUDIO_PLAYBACK_STOPPED, 'before')
            this._audioContinue = false
            this._audioWindowStart = 0
            this._audio.stop()
            this.isAudioPlaying = false
            this.dispatchEvent(AccRecording.EVENTS.AUDIO_PLAYBACK_STOPPED)
            return true
        } catch (err) {
            Log.error(`Rewinding audio failed: ${(err as Error).message}`, SCOPE)
        }
        return false
    }

    setAudioGain (gain: number): void {
        this._audio.setGain(gain)
    }

    setAudioPlaybackRate (rate: number): void {
        this._audio.setPlaybackRate(rate)
    }

    /**
     * Synthesise a steady spectral tone from a pre-loaded signal segment and
     * return the rendered buffer, without playing it (the caller draws it and
     * hands it to {@link playBuffer}). An explicit `speedUp` scales every peak
     * by the same fixed multiplier (peak × speedUp) instead of normalising the
     * dominant peak to a target, so pitch tracks the tremor frequency (slow
     * lower, fast higher) while multiple prominent peaks stack into a dissonant
     * cluster.
     * @param signal - Time-domain samples of the segment to sonify.
     * @param samplingRate - Sampling rate of `signal` in Hz.
     * @param speedUp - Fixed frequency multiplier; omitted falls back to the synthesizer's target fundamental.
     */
    async synthesizeSegment (
        signal: Float32Array,
        samplingRate: number,
        speedUp?: number,
    ): Promise<AudioBuffer | null> {
        if (!signal?.length) {
            return null
        }
        const synthesizer = getSynthesizer('spectral-tone')
        if (!synthesizer) {
            return null
        }
        const opts: SpectralToneSynthesisOptions = speedUp ? { speedUp } : {}
        return synthesizer.synthesize([signal], samplingRate || this._samplingRate || 0, opts)
    }

    unload () {
        // A cache setup still running was commissioning what the unload releases: it stops at its next check, and the
        // next activation starts its own rather than joining it.
        this._supersedeSetup()
        return super.unload()
    }
}
