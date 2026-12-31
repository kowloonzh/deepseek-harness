/** Minimal alternate-screen terminal application over the public DSH Client Remote API. */

import { format } from 'node:util'
import { appendFileSync, readdirSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type {
  SessionId,
  SessionSummary,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  AskUserQuestionAnswerItem,
} from '@deepseek-ai/dsh-user-questions/types'
import type { PromptContentPart } from '@deepseek-ai/dsh-api-session-controller/types'
import type { CommandExecution } from '@deepseek-ai/dsh-commands/types'
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule/client'
import { copyText, readClipboard, type ClipboardImage } from './clipboard.ts'
import { TuiRemoteClient } from './remote.ts'
import { localized, messages } from './locale.ts'
import { ReadlineEditor } from './readline.ts'
import { runShellLine, shellLine, shellResultText } from './shell.ts'
import { HerdrReporter } from './herdr.ts'
import {
  notificationMethod,
  notificationSequence,
  RESTORE_TITLE,
  SAVE_TITLE,
  terminalTitle,
  TITLE_SPINNER_INTERVAL_MS,
  titleSequence,
  turnCompleteMessage,
  type NotificationMethod,
} from './terminal-signals.ts'
import { magpieProvider, readMagpieQuota, type QuotaWindow } from './quota.ts'
import { describeSwarmBoard, parseSwarmArguments, SWARM_COMMAND, type SwarmBoard, type SwarmRecovery } from './swarm.ts'
import { isLoopbackUrl, MEMORY_ENTRY, NEXT_PROMPT_COMMAND, setHostPluginDisabled, SUGGEST_ENV } from './suggest.ts'
import { MEMORY_COMMAND, parseMemoryArguments, type MemoryStatus } from './memory.ts'
import { exportTarget } from './export.ts'
import {
  LOOP_COMMAND,
  LOOP_LIFETIME_MS,
  INVALID_LOOP_REQUEST,
  LOOP_STOPPED_STEER,
  describeLoops,
  fixedLoopRequest,
  holdTasks,
  isSelfPacedTask,
  intervalLabel,
  loopIntervalMinutes,
  loopTasks,
  parseLoopCommand,
  pauseSessionLoops,
  releaseTasks,
  remoteLoopApi,
  resumeSessionLoops,
  selfPacedRunText,
  sessionSchedules,
} from './loop.ts'
import type {
  LoopCommandRequest, LoopDeleteResult, LoopHoldResult, LoopReleaseResult, LoopResumeResult, LoopScheduleApi,
} from './loop.ts'
import { TuiError } from './error.ts'
import {
  moveCursorByRow,
  selectedText,
  LATEST,
  TerminalRenderer,
  type RenderedFrame,
  type TranscriptPosition,
  type TerminalPoint,
  type TerminalSelection,
} from './render.ts'
import {
  applyFollowFrame,
  applyControlFrame,
  applySessionState,
  applySummary,
  initialTranscript,
  INTERNAL_COMMANDS,
  steerResend,
  type QueuePrompt,
  type TranscriptItem,
  type TranscriptState,
} from './transcript.ts'
import {
  defaultEffortIndex,
  modelChoices,
  type ApprovalUiRequest,
  type ApprovalPrompt,
  type ModelChoice,
  type ModelPicker,
  type Overlay,
  type PendingSubmission,
  type QuestionPrompt,
  type QuestionUiRequest,
  type SlashSuggestion,
  type SessionPicker,
  STATUS_TABS,
  type StatusTab,
  resolveLaunchModel,
  lookupSessions,
  type LaunchModel,
} from './ui.ts'

/** A paste longer than this many characters collapses to a placeholder, as codex's composer does. */
const LARGE_PASTE_CHARS = 1000
/** How long `/exit` waits for the host to confirm it cancelled the running turn. */
const EXIT_CANCEL_WAIT_MS = 3000
const LOCAL_COMMANDS = ['help', 'new', 'resume', 'rename', 'model', 'status', 'context', 'queue', 'loop', 'memory', 'swarm', 'retry', 'export', 'exit'] as const
/**
 * Aliases the terminal accepts without listing them in the slash menu.
 * `/quit` and `/q` are kept so existing habits, launcher scripts, and panes keep working.
 */
const LOCAL_COMMAND_ALIASES: Readonly<Record<string, (typeof LOCAL_COMMANDS)[number]>> = {
  quit: 'exit',
  q: 'exit',
}
const LOCAL_COMMAND_DESCRIPTIONS: Readonly<Record<(typeof LOCAL_COMMANDS)[number], string>> = {
  help: 'Show commands',
  new: 'Create a new session',
  resume: 'Choose a recent session',
  rename: 'Name the current session: /rename <name>',
  model: 'Choose a model',
  status: 'Show session status',
  context: 'Show context and token usage',
  queue: 'Manage pending messages',
  loop: 'Repeat a prompt on an interval or at the model\'s pace; /loop lists; /loop pause, resume, and stop act on them',
  memory: 'Show memory status; run learns from past sessions now, note adds a note, off/on unloads or loads it',
  swarm: 'Have subagents do this session\'s work while the model coordinates, until /swarm off; /swarm board shows them',
  retry: 'Continue the latest failed turn',
  export: 'Save this session as Markdown (or `zip` for the raw log) and show where',
  exit: 'Interrupt the running turn and exit the TUI',
}
const MOUSE_TRACKING_ON = '\u001b[?1000h\u001b[?1002h\u001b[?1006h'
const MOUSE_TRACKING_OFF = '\u001b[?1000l\u001b[?1002l\u001b[?1006l'
const DEFAULT_IMAGE_LIMITS = {
  maxImageBytes: 50 * 1024 * 1024,
  maxImagesPerMessage: 20,
  maxMessageImageBytes: 200 * 1024 * 1024,
} as const
/** Inbox target for a submission that starts its own turn, used where no turn can be running. */
const QUEUE_MODE = 'queue' as const
/** The one line that waits for an idle agent; with arguments the Host answers with its usage. */
const COMPACT_LINE = '/compact'
/** Waits before `/compact` is sent again after a refusal with no turn running, in milliseconds. */
const COMPACT_RETRY_DELAYS_MS = [500, 2000, 8000] as const

/** A `/compact` the terminal holds until the agent is idle. */
interface QueuedCompact {
  /** Refusals so far with no turn running. */
  readonly refusals: number
  /** Set while the next try waits for its delay rather than for the turn to end. */
  readonly timer?: NodeJS.Timeout
}
/** How long leaving waits for the current Session's loops to be paused before closing the connection. */
const LOOP_RELEASE_WAIT_MS = 2_000
/** Grace after `stop` for `dispose` to finish before the process exits anyway. */
const FINAL_EXIT_GRACE_MS = 3_000
/**
 * How often a dropped connection looks for the Host's newest URL. A restarted Host mints a fresh
 * launch token, so the old login never works again and only a new connection gets back in.
 */
const RECONNECT_POLL_MS = 1_000
/** Why Escape left unread steer messages pending. */
const STEERS_KEPT = {
  compacting: messages.steersKeptAfterCompaction,
  'behind-queue': messages.steersKeptBehindQueue,
  attachments: messages.steersKeptWithAttachments,
} as const

/** A lone Escape byte, which may be the first half of an Alt-modified key. */
const ESCAPE_PREFIX = '\u001b'
/**
 * How long a lone Escape waits for a partner byte.
 *
 * Long enough to span the gap between two reads of one keypress, short enough that a real
 * Escape still feels immediate.
 */
const ESCAPE_PREFIX_WINDOW_MS = 25

function compareSlashSuggestions(
  query: string,
  left: SlashSuggestion,
  right: SlashSuggestion,
): number {
  const match = slashMatchRank(query, left) - slashMatchRank(query, right)
  if (match !== 0) return match
  const source = slashSourceRank(left) - slashSourceRank(right)
  if (source !== 0) return source
  if (left.source === 'local' && right.source === 'local') {
    const leftIndex = LOCAL_COMMANDS.findIndex(command => command === left.name)
    const rightIndex = LOCAL_COMMANDS.findIndex(command => command === right.name)
    return leftIndex - rightIndex
  }
  return left.name.localeCompare(right.name)
}

function slashMatchRank(query: string, suggestion: SlashSuggestion): number {
  if (query === '') return 0
  const name = suggestion.name.toLowerCase()
  if (name === query) return 0
  if (name.startsWith(query)) return 1
  if (suggestion.description.toLowerCase().includes(query)) return 2
  return 3
}

function slashSourceRank(suggestion: SlashSuggestion): number {
  if (suggestion.source === 'local') return 0
  if (suggestion.source === 'command') return 1
  return 2
}

/** Parsed TUI-only arguments. */
export interface TuiArguments {
  readonly help: boolean
  readonly resume: string | true | undefined
  /** Initial prompt submitted once the Session is open and the terminal is raw. */
  readonly prompt: string | undefined
  /** `--model`: the model to select for the Session before anything is sent. */
  readonly model?: string | undefined
  /** `--effort`: the reasoning depth to select with it. */
  readonly effort?: string | undefined
  /** `--running`: print the Sessions with running work and exit, without a terminal. */
  readonly running?: true
}

/** Parse arguments after `dsh tui`. */
export function parseTuiArguments(args: readonly string[]): TuiArguments {
  let resume: string | true | undefined
  let prompt: string | undefined
  let model: string | undefined
  let effort: string | undefined
  let running = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === undefined) continue
    const valued = /^(--model|--effort)=(.*)$/su.exec(arg)
    if (valued !== null) {
      if (valued[1] === '--model') model = valued[2]
      else effort = valued[2]
      continue
    }
    if (arg === '--model' || arg === '-m' || arg === '--effort' || arg === '-e') {
      const next = args[index + 1]
      if (next !== undefined) {
        if (arg === '--model' || arg === '-m') model = next
        else effort = next
        index += 1
      }
      continue
    }
    if (arg === '--help' || arg === '-h') return { help: true, resume: undefined, prompt: undefined }
    if (arg === '--running') {
      running = true
      continue
    }
    if (arg === '--prompt' || arg === '-p') {
      const next = args[index + 1]
      if (next !== undefined) {
        prompt = next
        index += 1
      }
      continue
    }
    if (arg === '--resume' || arg === '-r') {
      const next = args[index + 1]
      if (next !== undefined && !next.startsWith('-')) {
        resume = next
        index += 1
      } else {
        resume = true
      }
      continue
    }
    if (arg.startsWith('--resume=')) {
      const value = arg.slice('--resume='.length)
      resume = value === '' ? true : value
    }
  }
  return {
    help: false,
    resume,
    prompt,
    ...(model === undefined || model === '' ? {} : { model }),
    ...(effort === undefined || effort === '' ? {} : { effort }),
    ...(running ? { running } : {}),
  }
}

/** Terminal application over one connected Remote client and owned host. */
export class TuiApp {
  private state: TranscriptState = initialTranscript()
  private defaultModel: TranscriptState['model']
  /** `--model` / `--effort`, applied once to the first Session. */
  private launchModel: LaunchModel | undefined
  private readonly editor = new ReadlineEditor()
  private draftImages: ClipboardImage[] = []
  private history: string[] = []
  private historyIndex = 0
  /** Column a run of Up/Down moves keeps to, and the cursor the last of them left. */
  private rowGoal: { readonly cursor: number; readonly column: number } | undefined
  /** A left press landed on the "back to bottom" control and has not been released yet. */
  private followPressed = false
  /** The command that started this TUI: `dsh tui`, or `dsh-tui` from the standalone package. */
  private command = 'dsh tui'
  private overlay: Overlay | undefined
  private readonly queuedInteractions: Array<ApprovalPrompt | QuestionPrompt> = []
  /** Loop pauses and resumes of Session switches, in switch order; never rejects. */
  private loopSwitches: Promise<void> = Promise.resolve()
  /** Fixed-loop tasks this terminal created, paused and resumed even after the model retitles them. */
  private readonly startedLoopTasks = new Set<ScheduleCatalogEntry['id']>()
  /** Pausing of this terminal's loops, started when it stops; settles within {@link LOOP_RELEASE_WAIT_MS}. */
  private loopRelease: Promise<void> = Promise.resolve()
  /** Where the transcript view sits; a reading position stays on its content as rows arrive. */
  private position: TranscriptPosition = LATEST
  /** The position a mouse press left, restored when the press turns out to be a plain click. */
  private positionBeforePress: TranscriptPosition | undefined
  /** When the running turn started, for the status row's elapsed time. */
  private runningSince: number | undefined
  /** Repaints the status row's elapsed time once a second while a turn runs. */
  private runningTicker: ReturnType<typeof setInterval> | undefined
  private readonly renderer = new TerminalRenderer()
  private readonly expandedTools = { value: false }
  private notice: string | undefined
  private followAbort: AbortController | undefined
  private readonly subscriptions = new Set<Promise<void>>()
  private renderTimer: NodeJS.Timeout | undefined
  /** A lone Escape byte held until its partner arrives or the window closes. */
  private pendingEscape = ''
  private escapeTimer: NodeJS.Timeout | undefined
  private renderMode: 'full' | 'incremental' = 'full'
  private stopped = false
  private ctrlCPending = false
  private clipboardBusy = false
  private selection: (TerminalSelection & { dragging: boolean }) | undefined
  private lastFrame: RenderedFrame | undefined
  private submission: PendingSubmission | undefined
  /** Keys pressed while {@link submission} waits for the Host, in order; see {@link settleSubmission}. */
  private heldKeys: { readonly sequence: string; readonly key: Key }[] = []
  /** While held keys are replayed after an accepted submission. */
  private replayingKeys = false
  /** A `/compact` waiting for the agent to be idle; it lives in this terminal only. */
  private queuedCompact: QueuedCompact | undefined
  /** A `/compact` is at the Host; another one meanwhile would only be refused. */
  private compacting = false
  private queueEditId: string | undefined
  private slashSuggestions: SlashSuggestion[] = []
  private slashIndex = 0
  private slashLoading = false
  private slashCatalogAbort: AbortController | undefined
  private readonly terminalCleanup: () => void
  private readonly herdr: HerdrReporter
  /** Non-interactive bootstrap requested by `--prompt`; cleared once accepted. */
  private bootstrap: { readonly prompt: string; readonly thenExit: boolean } | undefined
  /** A `--prompt` submission may be aborted while it is in flight. */
  private bootstrapPending = false
  /** This app was launched by the manager with `--prompt`; its exit is one-shot. */
  private readonly bootstrapRun: boolean
  /** Upper bound on teardown after `stop`, so a stuck host close cannot trap the terminal. */
  private exitTimer: NodeJS.Timeout | undefined
  /** The Remote client once the host is up; the screen and input work before it. */
  private connection: TuiRemoteClient | undefined
  /** Runs while the carrier is down, trying the Host's newest URL. */
  private connectionTrouble: NodeJS.Timeout | undefined
  private reconnecting = false
  /** The open Session has not been checked yet for subagents that a Host stop cut off. */
  private swarmUnchecked = false
  private unwatchConnection: (() => void) | undefined
  /** Connects to the Host's current URL when it changed; undefined when there is no source of URLs. */
  private readonly reconnect: (() => Promise<TuiRemoteClient | undefined>) | undefined
  /** Settles with the first Session once it opens. */
  private readonly sessionReady: Promise<SessionId>
  private resolveSessionReady: (sessionId: SessionId) => void = () => {}
  private readonly exited: Promise<number>
  /** Large pastes behind their `[Pasted Content N chars]` placeholders, expanded on send. */
  private readonly pastes = new Map<string, string>()
  /** Whether the terminal has focus; it reports changes once focus tracking is on. */
  private focused = true
  private readonly notifyMethod: NotificationMethod
  private readonly env: NodeJS.ProcessEnv
  /** Whether the last report saw a running turn, to notice the moment it ends. */
  private wasRunning = false
  /** The model's guess at the next message, for the Session it was made in. */
  private suggestion: { readonly sessionId: SessionId; readonly text: string } | undefined
  /** Bumped whenever a pending guess goes stale, so a late answer is dropped. */
  private suggestionRequest = 0
  /** Allowance windows of the magpie subscription serving the model, as last read. */
  private quota: QuotaWindow[] = []
  /** The magpie provider `quota` belongs to. */
  private quotaProvider: string | undefined
  private quotaTimer: ReturnType<typeof setInterval> | undefined
  private quotaReading = false
  /** No `magpie` command on this machine. */
  private quotaMissing = false
  /** The approval or question already announced, so each one notifies once. */
  private announcedInteraction: unknown
  private titleFrame = 0
  private titleTicker: ReturnType<typeof setInterval> | undefined
  private lastTitle = ''
  /** The first Escape of an idle, empty composer arms the backtrack gesture. */
  private backtrackPrimed = false
  /** A Session just forked by backtrack, whose first state report clears carried-over input. */
  private forkCleanup: SessionId | undefined
  /** Backtrack selection: which user message, counted back from the newest (0). */
  private backtrack: { readonly back: number } | undefined

  private constructor(
    private readonly hostClose: () => Promise<void>,
    private readonly stdin: NodeJS.ReadStream,
    private readonly stdout: NodeJS.WriteStream,
    env: NodeJS.ProcessEnv,
    bootstrap?: { readonly prompt: string; readonly thenExit: boolean },
    reconnect?: () => Promise<TuiRemoteClient | undefined>,
  ) {
    this.reconnect = reconnect
    this.env = env
    this.notifyMethod = notificationMethod(env)
    this.terminalCleanup = this.enterTerminal()
    this.herdr = new HerdrReporter(env)
    this.bootstrap = bootstrap
    this.bootstrapRun = bootstrap !== undefined
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve
    })
    this.sessionReady = new Promise((resolve) => {
      this.resolveSessionReady = resolve
    })
  }

  /**
   * The connected Remote client. Every caller runs once a Session is open, which needs the
   * connection first; the startup frame and its input never reach it.
   * @returns the client.
   */
  private get remote(): TuiRemoteClient {
    if (this.connection === undefined) throw new TuiError('NOT_CONNECTED', 'the session host is still starting')
    return this.connection
  }

  private get input(): string {
    return this.editor.text
  }

  private get inputCursor(): number {
    return this.editor.cursor
  }

  /**
   * Connect and run until the user exits or a signal stops the application.
   * @param options - Remote client, host cleanup, optional bootstrap prompt, and terminal streams.
   * @returns process exit code.
   */
  static async run(options: {
    /** The client, or its connection still under way: the screen opens without waiting. */
    readonly remote: TuiRemoteClient | Promise<TuiRemoteClient>
    readonly hostClose: () => Promise<void>
    readonly resume: string | true | undefined
    readonly prompt?: string | undefined
    /** `--model` and `--effort`, selected for the Session before the prompt is sent. */
    readonly launchModel?: LaunchModel | undefined
    /**
     * Connect again after the Host restarted: resolves with a client on the Host's newest URL,
     * or undefined while that URL is the one already in use or not there yet.
     */
    readonly reconnect?: (() => Promise<TuiRemoteClient | undefined>) | undefined
    readonly stdin?: NodeJS.ReadStream
    readonly stdout?: NodeJS.WriteStream
    readonly env?: NodeJS.ProcessEnv
    readonly onApp?: (app: TuiApp) => void
    /** The command that started this TUI, quoted in the resume hint printed on exit. */
    readonly command?: string
  }): Promise<number> {
    const app = new TuiApp(
      options.hostClose,
      options.stdin ?? process.stdin,
      options.stdout ?? process.stdout,
      options.env ?? process.env,
      options.prompt === undefined ? undefined : { prompt: options.prompt, thenExit: true },
      options.reconnect,
    )
    if (options.command !== undefined) app.command = options.command
    app.launchModel = options.launchModel
    options.onApp?.(app)
    const restoreConsole = app.captureConsole()
    try {
      // Starting the host takes seconds; the composer is usable meanwhile.
      app.bindInput()
      app.bindSignals()
      app.setNotice(messages.starting)
      const connected = await Promise.race([
        Promise.resolve(options.remote).then(remote => ({ remote })),
        app.exited.then(code => ({ code })),
      ])
      if ('code' in connected) {
        // Quit before the host was up: release the connection when it arrives.
        void Promise.resolve(options.remote).then(remote => remote.close()).catch(() => {})
        return connected.code
      }
      app.connection = connected.remote
      app.watchConnection()
      await app.openInitialSession(options.resume)
      if (app.notice === messages.starting) app.setNotice(undefined)
      app.requestRender()
      app.startBootstrap()
      return await app.exited
    } catch (error) {
      // A failed start (a --model that cannot be selected, a Session that cannot open) must
      // release the tickers, signal handlers, and input it holds, or the process never exits.
      app.stop(1)
      throw error
    } finally {
      await app.dispose()
      restoreConsole()
    }
  }

  /**
   * Keep library console output off the frame, which it would tear: the carrier's retry log is
   * dropped, since the status row reports the connection, and anything else becomes the notice.
   * @returns a function that puts the console back.
   */
  private captureConsole(): () => void {
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
    const saved = methods.map(name => console[name])
    for (const name of methods) {
      console[name] = (...args: unknown[]) => {
        const text = format(...args)
        if (text.startsWith('[connection]')) return
        const line = text.split('\n', 1)[0]?.trim() ?? ''
        if (line !== '' && !this.stopped) this.setNotice(line)
      }
    }
    return () => {
      methods.forEach((name, index) => { console[name] = saved[index] ?? console[name] })
    }
  }

  /** Follow the Remote carrier, so a dropped Host connection is noticed even while idle. */
  private watchConnection(): void {
    this.unwatchConnection = this.remote.onConnectionState(() => {
      if (this.remote.connectionState() === 'connected') {
        if (this.connectionTrouble !== undefined) this.recoverConnection()
      } else this.connectionLost()
    })
  }

  /**
   * The carrier dropped, or a stream failed with it. Until it is back, keep trying: the old
   * carrier comes back by itself after a blip, and a restarted Host is reached on its new URL.
   */
  private connectionLost(): void {
    if (this.stopped || this.connectionTrouble !== undefined) return
    this.setNotice(this.reconnect === undefined ? messages.reconnectingSameUrl : messages.reconnecting)
    this.connectionTrouble = setInterval(() => { void this.tryNewHost() }, RECONNECT_POLL_MS)
    void this.tryNewHost()
  }

  private async tryNewHost(): Promise<void> {
    if (this.reconnect === undefined || this.reconnecting || this.stopped) return
    this.reconnecting = true
    try {
      const next = await this.reconnect()
      if (next === undefined) return
      if (!this.stillReconnecting()) {
        void next.close().catch(() => {})
        return
      }
      const previous = this.connection
      this.unwatchConnection?.()
      this.connection = next
      this.watchConnection()
      // The old client would retry its stale login forever; its streams are dead already.
      void previous?.close().catch(() => {})
      void this.loadDefaultModel()
      this.recoverConnection()
    } catch {
      // The new Host may still be starting; the next tick tries again.
    } finally {
      this.reconnecting = false
    }
  }

  /** Read through a method: the await before it may have stopped the app or the retrying. */
  private stillReconnecting(): boolean {
    return !this.stopped && this.connectionTrouble !== undefined
  }

  /** The connection is back: the streams ended with the old one, so open the Session again. */
  private recoverConnection(): void {
    if (this.connectionTrouble !== undefined) clearInterval(this.connectionTrouble)
    this.connectionTrouble = undefined
    const sessionId = this.state.sessionId
    if (sessionId !== undefined) this.switchSession(sessionId, false)
    this.setNotice(messages.reconnected)
  }

  /**
   * A stream ended with an error. One that went down with the carrier is the connection's
   * business, not a failure to show in the transcript.
   */
  private streamFailed(error: unknown): void {
    const carrier = error instanceof Error && error.name === 'RemoteStreamCarrierError'
    if (carrier || this.connectionTrouble !== undefined || this.remote.connectionState() !== 'connected') {
      this.connectionLost()
      return
    }
    this.addError(error)
  }

  private async openInitialSession(resume: string | true | undefined): Promise<void> {
    void this.loadDefaultModel()
    // Only a resume needs the saved Sessions; a fresh launch goes straight to creating one.
    const summaries = resume === undefined ? [] : await this.remote.listSessions()
    let sessionId: SessionId | undefined
    if (typeof resume === 'string') {
      sessionId = brandString<SessionId>(resume)
    } else if (resume === true) {
      sessionId = summaries[0]?.sessionId
    } else {
      sessionId = undefined
    }
    if (sessionId === undefined) {
      sessionId = await this.remote.createSession(process.cwd())
    }
    const summary = summaries.find(item => item.sessionId === sessionId)
    // A prompt sent during startup is shown as sending until it goes out.
    const pending = this.submission
    this.switchSession(sessionId, false)
    this.submission = pending
    if (summary !== undefined) this.state = applySummary(this.state, summary)
    await this.applyLaunchModel()
    this.resolveSessionReady(sessionId)
  }

  /**
   * Select the `--model` / `--effort` route before anything is sent. With `--prompt` a model
   * that cannot be selected stops the TUI, since the task would otherwise run on another model;
   * an interactive launch reports it and keeps the Session's model.
   */
  private async applyLaunchModel(): Promise<void> {
    const launch = this.launchModel
    this.launchModel = undefined
    if (launch === undefined || (launch.model === undefined && launch.effort === undefined)) return
    let failure: string | undefined
    try {
      const resolved = resolveLaunchModel(await this.remote.modelCatalog(), launch)
      if ('error' in resolved) failure = resolved.error
      else if (!await this.selectModel(resolved.choice, resolved.effort)) failure = 'the Host did not accept the model'
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
    if (failure === undefined) return
    if (this.bootstrap?.thenExit === true) throw new TuiError('MODEL_UNAVAILABLE', failure)
    this.addError(new TuiError('MODEL_UNAVAILABLE', failure))
  }

  private async loadDefaultModel(): Promise<void> {
    try {
      this.defaultModel = (await this.remote.modelCatalog()).default
      if (this.state.model === undefined && this.state.sessionId !== undefined) {
        this.state = { ...this.state, model: this.defaultModel }
        this.requestRender()
      }
    } catch (error) {
      this.setNotice(friendlyError(error))
    }
  }

  private bindInput(): void {
    this.stdin.on('data', this.onData)
    this.stdout.on('resize', this.onResize)
  }

  private readonly onResize = (): void => {
    // A resized terminal invalidates every row position, and the pane that resized the tty
    // may not have reported the new size when the pending incremental frame was queued.
    // Rebuilding the whole screen makes the paint independent of whether that frame ran
    // against the previous dimensions. A selection is held in screen cells, which the
    // rewrapped transcript no longer lines up with, so it is dropped.
    this.selection = undefined
    this.requestRender(false)
  }

  private readonly onData = (data: Buffer): void => {
    // `DSH_TUI_DEBUG_INPUT` records the bytes each keypress delivers, which is how a terminal
    // that never reports a key (Alt+Enter on some layouts) is told apart from a binding that
    // ignores it.
    const tracePath = process.env.DSH_TUI_DEBUG_INPUT
    if (tracePath !== undefined && tracePath !== '') {
      appendFileSync(tracePath, `${JSON.stringify(data.toString())}\n`)
    }
    const text = this.pendingEscape + data.toString()
    this.pendingEscape = ''
    // A terminal sends Alt+Enter as Escape followed by carriage return, and the two can
    // arrive in separate reads. Held alone that Escape is the interrupt key and the carriage
    // return is a queued send, so the gesture would look inert; holding the escape for one
    // short window lets the pair decode as a single key.
    if (text === ESCAPE_PREFIX) {
      this.pendingEscape = text
      this.escapeTimer ??= setTimeout(() => {
        this.escapeTimer = undefined
        const held = this.pendingEscape
        this.pendingEscape = ''
        if (held === '') return
        for (const key of decodeTerminalInput(held)) this.onKeypress(key.sequence ?? '', key)
      }, ESCAPE_PREFIX_WINDOW_MS)
      return
    }
    for (const key of decodeTerminalInput(text)) {
      this.onKeypress(key.sequence ?? '', key)
    }
  }

  private bindSignals(): void {
    process.once('SIGTERM', this.onSignal)
    process.once('SIGINT', this.onSignal)
  }

  private readonly onSignal = (): void => {
    // Server exit status carries SIGTERM (143); normal exits must not look killed.
    this.stop(143)
  }

  private readonly onKeypress = (sequence: string, key: Key): void => {
    if (this.stopped) return
    if (key.name === 'paste-start' || key.name === 'paste-end') return
    if (key.name === 'focus-in' || key.name === 'focus-out') {
      this.focused = key.name === 'focus-in'
      return
    }
    if (key.name === 'key-release') return
    if (key.mouse !== undefined) {
      this.handleMouse(key.mouse)
      return
    }
    if ((key.ctrl || key.super) && key.name === 'c' && this.selection !== undefined) {
      void this.copySelection(true)
      return
    }
    // Cmd (Super) chords belong to the terminal or the desktop; one that arrives here is not text.
    if (key.super) return
    if (key.ctrl && key.name === 'c' && this.bootstrapPending) {
      void this.interrupt()
      return
    }
    if (key.name === 'escape' && this.bootstrapPending) {
      void this.interrupt()
      this.requestRender()
      return
    }
    if (this.selection !== undefined) this.clearSelection()
    if (this.submission !== undefined) {
      // An open overlay takes no key meanwhile, and the key must not reach the composer instead.
      if (this.overlay === undefined) this.heldKeys.push({ sequence, key })
      return
    }
    if (!(key.ctrl && key.name === 'c')) this.ctrlCPending = false
    if (this.overlay !== undefined) {
      this.handleOverlayKey(sequence, key)
      this.requestRender()
      return
    }
    if (this.backtrack !== undefined) {
      this.handleBacktrackKey(key)
      return
    }
    if (key.name !== 'escape') this.backtrackPrimed = false
    const vertical = key.name === 'up' || key.name === 'down' || (key.ctrl && (key.name === 'p' || key.name === 'n'))
    if (!vertical) this.rowGoal = undefined
    if (key.ctrl && key.name === 'c') {
      this.handleCtrlC()
      return
    }
    if (key.ctrl && key.name === 'd' && this.input === '') {
      this.stop(0)
      return
    }
    if (key.ctrl && key.name === 'd') {
      this.editor.deleteForward()
      this.requestRender()
      return
    }
    if ((key.ctrl || key.meta) && key.name === 'v') {
      void this.pasteClipboard()
      return
    }
    if (key.name === 'escape') {
      if (this.queueEditId !== undefined) {
        this.queueEditId = undefined
        this.editor.clear()
        this.setNotice(messages.queueEditCancelled)
        return
      }
      if (this.position.kind === 'reading') {
        this.position = LATEST
        this.requestRender()
        return
      }
      if (this.queuedCompact !== undefined) {
        this.dropQueuedCompact()
        this.setNotice(messages.compactCancelled)
        return
      }
      // Escape stops things: it clears the notice, and it interrupts a running turn. Steer
      // messages still waiting for a step boundary are then sent at once as a new turn, as
      // codex does; sending the draft is Enter's job, and interrupting with it Ctrl+Enter's.
      if (this.state.running) void this.interruptAndSendSteers()
      else if (this.input === '' && this.draftImages.length === 0 && this.userItems().length > 0) {
        // codex's backtrack: Esc on an idle, empty composer arms it, a second Esc selects the
        // latest message to start over from.
        if (this.backtrackPrimed) this.moveBacktrack(0)
        else this.setNotice(messages.backtrackHint)
        this.backtrackPrimed = !this.backtrackPrimed
      } else this.setNotice(undefined)
      this.requestRender()
      return
    }
    if (this.slashMenuOpen()) {
      const suggestions = this.visibleSlashSuggestions()
      // A recalled `/command` opens the menu too; until it is edited, Up/Down keep walking
      // history rather than the menu, as codex does.
      if ((key.name === 'up' || key.name === 'down') && this.browsingHistory()) {
        this.moveHistory(key.name === 'up' ? -1 : 1)
        return
      }
      if (key.name === 'up') {
        this.slashIndex = Math.max(0, this.slashIndex - 1)
        this.requestRender()
        return
      }
      if (key.name === 'down') {
        this.slashIndex = Math.min(Math.max(0, suggestions.length - 1), this.slashIndex + 1)
        this.requestRender()
        return
      }
      if (key.name === 'tab' && suggestions.length > 0) {
        this.acceptSlashSuggestion(false)
        return
      }
      if ((key.name === 'return' || key.name === 'enter') && !key.ctrl && !key.meta && !key.shift
        && suggestions.length > 0) {
        this.acceptSlashSuggestion(true)
        return
      }
    }
    if (key.ctrl && key.name === 'o') {
      this.expandedTools.value = !this.expandedTools.value
      this.requestRender()
      return
    }
    // Ctrl+Home and Ctrl+End jump to either end of the transcript, as codex's keys do.
    if (key.ctrl && key.name === 'home') {
      this.selection = undefined
      this.scrollBy(Number.NEGATIVE_INFINITY)
      this.requestRender()
      return
    }
    if (key.ctrl && key.name === 'end') {
      this.selection = undefined
      this.position = LATEST
      this.requestRender()
      return
    }
    if (key.name === 'pageup') {
      this.selection = undefined
      this.scrollBy(-this.pageRows())
      this.requestRender()
      return
    }
    if (key.meta && key.name === 'up') {
      void this.recallLatestQueue()
      return
    }
    if (key.name === 'pagedown') {
      this.selection = undefined
      this.scrollBy(this.pageRows())
      this.requestRender()
      return
    }
    if (key.name === 'wheel-up') {
      this.selection = undefined
      this.scrollBy(-1)
      this.requestRender()
      return
    }
    if (key.name === 'wheel-down') {
      this.selection = undefined
      this.scrollBy(1)
      this.requestRender()
      return
    }
    if (key.name === 'mouse-other') return
    // History is oldest-first with the index one past the newest entry, so Up (and Ctrl+P)
    // steps back to older messages and Down (Ctrl+N) forward to the empty draft. In any other
    // draft they move between its rows.
    if (vertical) {
      const direction = key.name === 'up' || key.name === 'p' ? -1 : 1
      if (this.walksHistory(direction)) this.moveHistory(direction)
      else this.moveRow(direction)
      return
    }
    if (key.name === 'left') {
      if (key.meta || key.ctrl) this.editor.moveWordLeft()
      else this.editor.moveLeft()
      this.requestRender()
      return
    }
    if (key.name === 'right') {
      // As in fish's autosuggestions, Right on an empty composer accepts the dim guess.
      if (!key.meta && !key.ctrl && this.takeSuggestion()) return
      if (key.meta || key.ctrl) this.editor.moveWordRight()
      else this.editor.moveRight()
      this.requestRender()
      return
    }
    if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
      this.editor.moveLineStart()
      this.requestRender()
      return
    }
    if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
      this.editor.moveLineEnd()
      this.requestRender()
      return
    }
    if (key.ctrl && key.name === 'b') {
      this.editor.moveLeft()
      this.requestRender()
      return
    }
    if (key.ctrl && key.name === 'f') {
      this.editor.moveRight()
      this.requestRender()
      return
    }
    if (key.meta && key.name === 'b') {
      this.editor.moveWordLeft()
      this.requestRender()
      return
    }
    if (key.meta && key.name === 'f') {
      this.editor.moveWordRight()
      this.requestRender()
      return
    }
    if (key.ctrl && key.name === 'u') {
      this.editor.killToLineStart()
      this.slashIndex = 0
      this.requestRender()
      return
    }
    if (key.ctrl && key.name === 'k') {
      this.editor.killToLineEnd()
      this.slashIndex = 0
      this.requestRender()
      return
    }
    if (key.ctrl && key.name === 'w') {
      this.editor.killWordBackward()
      this.slashIndex = 0
      this.requestRender()
      return
    }
    if (key.meta && key.name === 'd') {
      this.editor.killWordForward()
      this.slashIndex = 0
      this.requestRender()
      return
    }
    if (key.ctrl && key.name === 'y') {
      this.editor.yank()
      this.slashIndex = 0
      this.requestRender()
      return
    }
    if (key.meta && key.name === 'y') {
      this.editor.yankPop()
      this.slashIndex = 0
      this.requestRender()
      return
    }
    if (key.name === 'backspace') {
      if (key.meta) {
        this.editor.killWordBackward()
        this.requestRender()
        return
      }
      if (this.input === '' && this.draftImages.length > 0) {
        this.draftImages = this.draftImages.slice(0, -1)
        this.setNotice(undefined)
        return
      }
      this.deleteBackward()
      return
    }
    if (key.name === 'delete') {
      this.deleteForward()
      return
    }
    if (key.name === 'tab') {
      if (this.takeSuggestion()) return
      this.completeInput()
      return
    }
    if (key.name === 'return' || key.name === 'enter') {
      if (key.meta) {
        this.insertText('\n')
      } else if (key.ctrl) {
        // Interrupt the running turn, then send: the escape hatch from a turn that is already
        // on the wrong track.
        void this.submit(this.state.running ? 'steer' : 'queue', true)
      } else if (key.shift) {
        this.insertText('\n')
      } else {
        // Enter hands the message to whatever is running: a running turn reads it at its next
        // step boundary, and an idle one starts a turn with it. Nothing is deferred, so there
        // is no separate queue gesture.
        // A replayed Enter follows a prompt the Host accepted, whose turn may not be reported yet.
        void this.submit(this.state.running || this.replayingKeys ? 'steer' : 'queue')
      }
      return
    }
    if (!key.ctrl && !key.meta && sequence !== '' && !isNavigationSequence(sequence)) {
      if (key.paste === true) this.insertPaste(sequence)
      else this.insertText(sequence.replaceAll('\r', '\n'))
    }
  }

  private userItems(): TranscriptItem[] {
    return this.state.items.filter(item => item.kind === 'user')
  }

  /**
   * Select the user message `back` steps before the newest and bring it into view.
   * @param back - 0 for the newest message.
   */
  private moveBacktrack(back: number): void {
    const users = this.userItems()
    const item = users[users.length - 1 - back]
    if (item === undefined) return
    this.backtrack = { back }
    this.position = { kind: 'reading', key: item.id, offset: 0, span: 1, index: 0 }
    this.setNotice(messages.backtrackSelecting)
    this.requestRender()
  }

  private handleBacktrackKey(key: Key): void {
    const back = this.backtrack?.back ?? 0
    if (key.name === 'escape' || key.name === 'up') {
      this.moveBacktrack(Math.min(back + 1, this.userItems().length - 1))
      return
    }
    if (key.name === 'down' && back > 0) {
      this.moveBacktrack(back - 1)
      return
    }
    const users = this.userItems()
    const item = users[users.length - 1 - back]
    this.backtrack = undefined
    this.position = LATEST
    this.setNotice(undefined)
    if ((key.name === 'return' || key.name === 'enter') && item !== undefined) void this.forkFrom(item)
    this.requestRender()
  }

  /**
   * Start over from a user message: fork the Session just before it, open the fork, and put the
   * message back in the composer for editing. The source Session stays as it was.
   * @param item - the selected user message.
   */
  private async forkFrom(item: TranscriptItem): Promise<void> {
    const source = this.state.sessionId
    if (source === undefined || this.state.running) return
    try {
      const sessionId = item.forkSeq !== undefined && item.forkSeq >= 1
        ? await this.remote.forkSession(source, item.forkSeq)
        : await this.remote.createSession(this.state.cwd)
      this.forkCleanup = sessionId
      this.switchSession(sessionId, true)
      this.editor.setText(item.text)
      this.setNotice(messages.backtrackForked)
    } catch (error) {
      this.addError(error)
    }
    this.requestRender()
  }

  /**
   * Remove queued input a fork carried over from its source, so sending the edited message does
   * not run the original one with it.
   * @param sessionId - the forked Session.
   */
  private async dropForkedQueue(sessionId: SessionId): Promise<void> {
    for (const item of this.state.queue.filter(candidate => candidate.placement !== 'context')) {
      try {
        await this.remote.updateQueue(sessionId, item.id, { kind: 'remove' })
      } catch (error) {
        this.addError(error)
      }
    }
    if (this.state.sessionId === sessionId) {
      this.state = { ...this.state, queue: this.state.queue.filter(candidate => candidate.placement === 'context') }
      this.requestRender()
    }
  }

  private handleCtrlC(): void {
    if (this.state.running) {
      void this.interrupt()
      return
    }
    if (this.input !== '' || this.draftImages.length > 0) {
      this.editor.clear()
      this.draftImages = []
      this.queueEditId = undefined
      this.requestRender()
      return
    }
    if (this.ctrlCPending) {
      this.stop(0)
      return
    }
    // A bootstrap run is one-shot: a single Ctrl+C ends it instead of arming a
    // second press, so a `--prompt` worker cannot linger in a pane.
    if (this.bootstrapRun) {
      this.stop(0)
      return
    }
    this.ctrlCPending = true
    this.setNotice(messages.exitHint)
  }

  private handleOverlayKey(sequence: string, key: Key): void {
    const overlay = this.overlay
    if (overlay === undefined) return
    if (overlay.kind === 'status') {
      const at = STATUS_TABS.indexOf(overlay.tab)
      const step = key.name === 'right' || (key.name === 'tab' && key.shift !== true)
        ? 1
        : key.name === 'left' || (key.name === 'tab' && key.shift === true) ? -1 : 0
      if (step !== 0) overlay.tab = STATUS_TABS[(at + step + STATUS_TABS.length) % STATUS_TABS.length] ?? overlay.tab
      else if (key.name === 'escape' || key.name === 'return' || key.name === 'enter' || sequence === 'q'
        || (key.ctrl && key.name === 'c')) this.closeOverlay()
      return
    }
    if (overlay.kind === 'swarm') {
      const last = Math.max(0, overlay.text.split('\n').length - 1)
      const step = key.name === 'up' ? -1 : key.name === 'down' ? 1
        : key.name === 'pageup' ? -10 : key.name === 'pagedown' ? 10 : 0
      if (step !== 0) overlay.offset = Math.max(0, Math.min(last, overlay.offset + step))
      else if (key.name === 'escape' || key.name === 'return' || key.name === 'enter' || sequence === 'q'
        || (key.ctrl && key.name === 'c')) this.closeOverlay()
      return
    }
    if (overlay.kind === 'sessions') {
      if (key.name === 'up') overlay.index = Math.max(0, overlay.index - 1)
      else if (key.name === 'down') overlay.index = Math.min(overlay.items.length - 1, overlay.index + 1)
      else if (key.name === 'return' || key.name === 'enter') {
        const selected = overlay.items[overlay.index]
        if (selected !== undefined) this.switchSession(selected.sessionId, true)
      } else if (key.name === 'escape') this.closeOverlay()
      return
    }
    if (overlay.kind === 'models') {
      if (overlay.stage === 'model') {
        if (key.name === 'up') overlay.index = Math.max(0, overlay.index - 1)
        else if (key.name === 'down') overlay.index = Math.min(overlay.items.length - 1, overlay.index + 1)
        else if (key.name === 'return' || key.name === 'enter') this.advanceModelPicker(overlay)
        else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) this.closeOverlay()
        return
      }
      const chosen = overlay.chosen
      const efforts = chosen?.efforts ?? []
      if (key.name === 'up') overlay.effortIndex = Math.max(0, overlay.effortIndex - 1)
      else if (key.name === 'down') overlay.effortIndex = Math.min(efforts.length - 1, overlay.effortIndex + 1)
      else if (key.name === 'return' || key.name === 'enter') {
        if (chosen !== undefined) void this.selectModel(chosen, efforts[overlay.effortIndex]?.id)
      } else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        // Back to the model stage keeps the highlighted route in place.
        overlay.stage = 'model'
        overlay.effortIndex = 0
        this.requestRender()
      }
      return
    }
    if (overlay.kind === 'queue') {
      if (key.name === 'up') overlay.index = Math.max(0, overlay.index - 1)
      else if (key.name === 'down') overlay.index = Math.min(overlay.items.length - 1, overlay.index + 1)
      else if (key.name === 'escape') this.closeOverlay()
      else if (sequence === 'e') {
        const selected = overlay.items[overlay.index]
        if (selected !== undefined) this.beginQueueEdit(selected)
      } else if (sequence === 'd' || key.name === 'delete') {
        const selected = overlay.items[overlay.index]
        if (selected !== undefined) void this.removeQueueItem(selected)
      }
      return
    }
    if (overlay.kind === 'approval') {
      if (key.name === 'return' || key.name === 'enter') {
        overlay.resolve('allowed-once')
        this.closeOverlay()
      } else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        overlay.resolve('rejected')
        this.closeOverlay()
      }
      return
    }
    this.handleQuestionKey(overlay, sequence, key)
  }

  private handleQuestionKey(prompt: QuestionPrompt, sequence: string, key: Key): void {
    const progress = prompt.progress[prompt.questionIndex]
    if (progress === undefined) return
    const options = progress.question.options ?? []
    // Esc while typing goes back to the options; with none to go back to, it cancels.
    const cancel = (key.ctrl && key.name === 'c')
      || (key.name === 'escape' && (progress.mode === 'options' || options.length === 0))
    if (cancel) {
      prompt.reject(new Error('question cancelled by user'))
      this.closeOverlay()
      return
    }
    if (progress.mode === 'custom') {
      if (key.name === 'escape' && options.length > 0) {
        progress.mode = 'options'
        progress.index = options.length
      } else if (key.name === 'return' || key.name === 'enter') {
        if (progress.custom.trim() !== '' || options.length === 0) this.commitQuestion(prompt)
      } else if (key.name === 'backspace') progress.custom = Array.from(progress.custom).slice(0, -1).join('')
      else if (!key.ctrl && !key.meta && sequence !== '') progress.custom += sequence
      return
    }
    // Rows are the options, then one free-text row, as in Claude Code's prompt.
    const multi = progress.question.multiSelect === true
    const choose = (index: number): void => {
      progress.index = index
      const option = options[index]
      if (option === undefined) {
        progress.mode = 'custom'
        return
      }
      if (multi) {
        if (progress.selected.has(option.label)) progress.selected.delete(option.label)
        else progress.selected.add(option.label)
        return
      }
      progress.selected.clear()
      progress.selected.add(option.label)
      this.commitQuestion(prompt)
    }
    const digit = /^[1-9]$/u.test(sequence) && !key.ctrl && !key.meta ? Number(sequence) - 1 : undefined
    if (key.name === 'up') progress.index = Math.max(0, progress.index - 1)
    else if (key.name === 'down') progress.index = Math.min(options.length, progress.index + 1)
    else if (digit !== undefined && digit <= options.length) choose(digit)
    else if (key.name === 'space' && multi && progress.index < options.length) choose(progress.index)
    else if (key.name === 'tab') progress.mode = 'custom'
    else if (key.name === 'return' || key.name === 'enter') {
      if (!multi || progress.index === options.length) choose(progress.index)
      else {
        const option = options[progress.index]
        if (progress.selected.size === 0 && option !== undefined) progress.selected.add(option.label)
        this.commitQuestion(prompt)
      }
    }
  }

  private commitQuestion(prompt: QuestionPrompt): void {
    if (commitQuestionAnswer(prompt)) this.closeOverlay()
  }

  private async interrupt(): Promise<void> {
    if (this.state.sessionId === undefined) return
    try {
      await this.remote.cancel(this.state.sessionId)
      this.state = { ...this.state, running: false }
      this.setNotice(messages.interrupted)
    } catch (error) {
      this.addError(error)
    }
  }

  /**
   * Cancel the running turn on the way out, waiting a bounded time for the host to confirm so
   * a host that does not answer cannot keep the terminal open.
   * @param sessionId - the Session whose turn is running.
   */
  private async cancelForExit(sessionId: SessionId): Promise<void> {
    this.setNotice(messages.interrupting)
    this.requestRender()
    let timer: NodeJS.Timeout | undefined
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, EXIT_CANCEL_WAIT_MS)
      timer.unref()
    })
    try {
      await Promise.race([this.remote.cancel(sessionId).catch(() => {}), bound])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Interrupt the turn, then send the steer messages it had not read yet as one new turn.
   *
   * The Host keeps pending input across a cancel but does not start a turn for it, so they
   * would otherwise wait for the next message. They are removed and resent merged in order.
   * They stay where they are when {@link steerResend} finds they cannot be resent faithfully.
   */
  private async interruptAndSendSteers(): Promise<void> {
    const sessionId = this.state.sessionId
    if (sessionId === undefined) return
    const plan = steerResend(this.state.queue, this.state.compacting)
    await this.interrupt()
    if (plan.kind === 'none' || this.state.sessionId !== sessionId) return
    if (plan.kind !== 'send') {
      this.setNotice(STEERS_KEPT[plan.kind])
      this.requestRender()
      return
    }
    const removed: QueuePrompt[] = []
    try {
      for (const item of plan.items) {
        await this.remote.updateQueue(sessionId, item.id, { kind: 'remove' })
        removed.push(item)
      }
      this.state = { ...this.state, queue: this.state.queue.filter(item => !removed.includes(item)) }
      // A cancelled turn that is still winding down takes this as the next turn and starts it
      // once it settles.
      await this.remote.prompt(sessionId, buildPromptContent(plan.text, []), QUEUE_MODE)
      this.setNotice(localized.steersSent(plan.items.length))
    } catch (error) {
      // Whatever was already taken out of the queue goes back to the composer, not lost.
      const lost = removed.map(item => item.text.trim()).filter(part => part !== '').join('\n\n')
      if (lost !== '' && this.input === '' && this.state.sessionId === sessionId) this.editor.setText(lost)
      this.addError(error)
    }
    this.requestRender()
  }

  private async removeQueueItem(item: QueuePrompt): Promise<void> {
    if (this.state.sessionId === undefined) return
    try {
      await this.remote.updateQueue(this.state.sessionId, item.id, { kind: 'remove' })
      this.state = { ...this.state, queue: this.state.queue.filter(candidate => candidate.id !== item.id) }
      this.closeOverlay()
      this.setNotice(messages.queueRemoved)
    } catch (error) {
      this.addError(error)
    }
  }

  private beginQueueEdit(item: QueuePrompt): void {
    if (this.input !== '' || this.draftImages.length > 0) {
      this.setNotice(messages.queueDraftNotEmpty)
      return
    }
    if (!item.editable) {
      this.setNotice(messages.queueEditUnsupported)
      return
    }
    this.queueEditId = item.id
    this.editor.setText(item.text)
    this.draftImages = []
    this.closeOverlay()
    this.setNotice(messages.queueEditing)
  }

  private async recallLatestQueue(): Promise<void> {
    if (this.input !== '' || this.draftImages.length > 0) {
      this.setNotice(messages.queueDraftNotEmpty)
      return
    }
    const item = [...this.state.queue].reverse().find(candidate => candidate.editable)
    if (item === undefined) {
      this.setNotice(messages.queueRecallUnavailable)
      return
    }
    await this.removeQueueItemForRecall(item)
  }

  private async removeQueueItemForRecall(item: QueuePrompt): Promise<void> {
    if (this.state.sessionId === undefined) return
    try {
      await this.remote.updateQueue(this.state.sessionId, item.id, { kind: 'remove' })
      this.state = { ...this.state, queue: this.state.queue.filter(candidate => candidate.id !== item.id) }
      this.editor.setText(item.text)
      this.draftImages = []
      this.setNotice(messages.queueRecalled)
    } catch (error) {
      this.addError(error)
    }
  }

  /**
   * End a submission and act on the keys pressed meanwhile. They are handled as if pressed now when
   * the Host accepted it. Otherwise, or when an overlay opened meanwhile, only their text goes to
   * the composer and nothing is sent: an Enter must neither resend a failed draft nor answer an
   * approval the user had not seen.
   * @param own - the submission that ended; another one or a Session switch may have replaced it.
   * @param accepted - whether the Host accepted it.
   */
  private settleSubmission(own: PendingSubmission, accepted: boolean): void {
    if (this.submission !== undefined && this.submission !== own) return
    const replay = accepted && this.submission === own && this.overlay === undefined
    this.submission = undefined
    if (replay) {
      this.replayingKeys = true
      try {
        // A replayed Enter starts the next submission, which keeps the remaining keys held.
        for (let held = this.heldKeys.shift(); held !== undefined; held = this.sending() ? undefined : this.heldKeys.shift()) {
          this.onKeypress(held.sequence, held.key)
        }
      } finally {
        this.replayingKeys = false
      }
    } else {
      const keys = this.heldKeys
      this.heldKeys = []
      this.keepHeldText(keys)
    }
    this.requestRender()
  }

  private sending(): boolean {
    return this.submission !== undefined
  }

  /** Put the text of held keys into the composer, below a draft that is already there. */
  private keepHeldText(keys: readonly { readonly sequence: string; readonly key: Key }[]): void {
    let separated = this.input === ''
    for (const { sequence, key } of keys) {
      const enter = key.name === 'return' || key.name === 'enter'
      const text = enter ? '\n' : sequence
      if (key.name === 'backspace') {
        if (separated && this.input !== '') this.deleteBackward()
        continue
      }
      if (!enter && (key.ctrl === true || key.meta === true || key.name === 'tab' || text === '' || isNavigationSequence(text))) continue
      if (!separated) this.insertText('\n')
      separated = true
      if (key.paste === true) this.insertPaste(text)
      else this.insertText(text)
    }
  }

  private async retryTurn(): Promise<void> {
    if (this.state.sessionId === undefined || this.state.running || this.submission !== undefined) return
    if (this.state.retryAvailable === false) {
      this.setNotice(messages.retryUnavailable)
      return
    }
    const submission: PendingSubmission = { mode: 'queue', text: messages.continueGenerating, imageCount: 0 }
    this.submission = submission
    this.requestRender()
    let accepted = false
    try {
      await this.remote.prompt(this.state.sessionId, [], 'queue')
      accepted = true
      this.setNotice(messages.continueRequested)
    } catch (error) {
      this.addError(error)
    } finally {
      this.settleSubmission(submission, accepted)
    }
  }

  private async pasteClipboard(): Promise<void> {
    if (this.clipboardBusy) return
    this.clipboardBusy = true
    this.setNotice(messages.clipboardReading)
    try {
      const limits = this.state.imageLimits ?? DEFAULT_IMAGE_LIMITS
      const content = await readClipboard({ maxImageBytes: limits.maxImageBytes })
      if (content === undefined) {
        this.setNotice(messages.clipboardEmpty)
        return
      }
      if (content.kind === 'text') {
        this.insertPaste(content.text)
        this.setNotice(undefined)
        return
      }
      if (this.draftImages.length >= limits.maxImagesPerMessage) {
        this.setNotice(localized.imageCountLimit(limits.maxImagesPerMessage))
        return
      }
      const bytes = this.draftImages.reduce((sum, image) => sum + image.bytes, content.bytes)
      if (bytes > limits.maxMessageImageBytes) {
        this.setNotice(localized.imageMessageLimit(Math.floor(limits.maxMessageImageBytes / (1024 * 1024))))
        return
      }
      const ordinal = this.draftImages.length + 1
      const name = content.name.replace(/^pasted-image/u, `pasted-image-${String(ordinal)}`)
      this.draftImages = [...this.draftImages, { ...content, name }]
      this.setNotice(localized.imageAdded(ordinal, name))
    } catch (error) {
      this.setNotice(error instanceof Error ? error.message : String(error))
    } finally {
      this.clipboardBusy = false
    }
  }

  private async submit(mode: 'queue' | 'steer', interruptFirst = false): Promise<void> {
    const rawText = this.expandPastes(this.input)
    const text = rawText.trim()
    const images = this.draftImages
    if (this.submission !== undefined) return
    if (text === '' && images.length === 0) return
    if (this.state.sessionId === undefined) {
      await this.submitBeforeSession(rawText, text, images)
      return
    }
    if (text.startsWith('/') && images.length > 0 && this.localCommandName(text) !== undefined) {
      this.setNotice(messages.imagesWithLocalCommand)
      return
    }
    const shell = shellLine(text)
    if (shell !== undefined) {
      if (images.length > 0) {
        this.setNotice(localized.shellImagesUnsupported)
        return
      }
      this.history.push(text)
      this.historyIndex = this.history.length
      this.editor.clear()
      this.position = LATEST
      await this.runShell(shell.command)
      this.requestRender()
      return
    }
    if (this.queueEditId !== undefined) {
      await this.commitQueueEdit(rawText.trim())
      return
    }
    if (text.startsWith('/')) {
      this.history.push(text)
      this.historyIndex = this.history.length
      this.editor.clear()
      this.position = LATEST
      if (this.localCommandName(text) !== undefined) await this.runTerminalCommand(text)
      else await this.runSlashLine(text, this.state.sessionId)
      this.requestRender()
      return
    }
    const submission: PendingSubmission = {
      mode,
      text: text === '' ? localized.imageOnlyPrompt(images.length) : text,
      imageCount: images.length,
    }
    this.submission = submission
    this.requestRender()
    let accepted = false
    try {
      if (interruptFirst && this.state.running) await this.interrupt()
      await this.remote.prompt(
        this.state.sessionId,
        buildPromptContent(rawText, images),
        mode,
      )
      accepted = true
      this.history.push(text === '' ? localized.imageOnlyPrompt(images.length) : text)
      this.historyIndex = this.history.length
      this.editor.clear()
      this.draftImages = []
      this.position = LATEST
      this.setNotice(undefined)
    } catch (error) {
      this.addError(error)
    } finally {
      this.settleSubmission(submission, accepted)
    }
  }

  /**
   * Enter while the host is still starting: a prompt waits, shown as sending, and goes out as
   * soon as the Session opens. `/exit` and `/help` work at once; other commands need the Session.
   */
  private async submitBeforeSession(rawText: string, text: string, images: readonly ClipboardImage[]): Promise<void> {
    if (text.startsWith('/') || shellLine(text) !== undefined) {
      const name = text.startsWith('/') ? this.localCommandName(text) : undefined
      if (name === 'exit' || name === 'help') {
        this.editor.clear()
        await this.runTerminalCommand(text)
      } else {
        this.setNotice(messages.starting)
      }
      this.requestRender()
      return
    }
    const display = text === '' ? localized.imageOnlyPrompt(images.length) : text
    const submission: PendingSubmission = { mode: QUEUE_MODE, text: display, imageCount: images.length }
    this.submission = submission
    this.history.push(display)
    this.historyIndex = this.history.length
    this.editor.clear()
    this.draftImages = []
    this.requestRender()
    const sessionId = await this.sessionReady
    let accepted = false
    try {
      await this.remote.prompt(sessionId, buildPromptContent(rawText, images), QUEUE_MODE)
      accepted = true
      this.setNotice(undefined)
    } catch (error) {
      // Give the words back rather than lose them.
      if (this.input === '') this.editor.setText(rawText)
      this.addError(error)
    } finally {
      this.settleSubmission(submission, accepted)
    }
  }

  private async commitQueueEdit(text: string): Promise<void> {
    if (this.state.sessionId === undefined || this.queueEditId === undefined) return
    if (text === '') {
      this.setNotice(messages.queueEditEmpty)
      return
    }
    try {
      await this.remote.updateQueue(this.state.sessionId, this.queueEditId, {
        kind: 'edit',
        content: [{ type: 'text', text }],
      })
      const edited = this.queueEditId
      this.queueEditId = undefined
      this.editor.clear()
      this.state = {
        ...this.state,
        queue: this.state.queue.map(item => item.id === edited ? { ...item, text } : item),
      }
      this.setNotice(messages.queueEditSaved)
    } catch (error) {
      this.addError(error)
    }
  }

  /**
   * Run one `!` line in this process and print what it produced.
   *
   * The command never reaches the Host or the model, so its output is transcript text
   * only. A non-zero exit is still a finished command: the status line carries the code
   * and nothing here raises a notice.
   * @param command - the shell command line after the leading `!`.
   */
  private async runShell(command: string): Promise<void> {
    this.setNotice(localized.shellRunning(command))
    try {
      const result = await runShellLine(command, { cwd: process.cwd() })
      this.addSystem(shellResultText(command, result))
    } catch (error: unknown) {
      this.addError(error)
    } finally {
      this.setNotice(undefined)
      this.requestRender()
    }
  }

  /**
   * Run one terminal builtin. A line whose leading token no local command owns belongs to
   * the Host and never reaches this method.
   * @param line - trimmed draft whose leading token names a local command.
   */
  private async runTerminalCommand(line: string): Promise<void> {
    const [name] = line.slice(1).split(/\s+/u, 1)
    if (name === 'help') {
      this.addSystem(messages.help)
      return
    }
    // `/exit` is the command launchers send to stop a worker; `/quit` and `/q`
    // stay as aliases so existing habits keep working.
    if (name === 'exit' || name === 'quit' || name === 'q') {
      // A host that outlives this terminal (`DSH_URL`) would keep the turn running after the
      // terminal is gone; leaving ends it too.
      if (this.state.running && this.state.sessionId !== undefined) await this.cancelForExit(this.state.sessionId)
      this.stop(0)
      return
    }
    if (this.state.sessionId === undefined) return
    if (name === 'new') {
      const id = await this.remote.createSession(process.cwd())
      this.switchSession(id, true)
      return
    }
    if (name === 'resume') {
      await this.resumeCommand(line.slice(1 + 'resume'.length).trim())
      return
    }
    if (name === 'model') {
      this.overlay = {
        kind: 'models',
        items: modelChoices(await this.remote.modelCatalog()),
        index: 0,
        stage: 'model',
        effortIndex: 0,
      }
      return
    }
    if (name === 'status') {
      this.showStatus('status')
      return
    }
    if (name === 'context') {
      this.showStatus('context')
      return
    }
    if (name === 'queue') {
      if (this.state.queue.length === 0) {
        this.addSystem(this.queuedCompact === undefined ? messages.queueEmpty : messages.queueOnlyCompact)
        return
      }
      this.overlay = { kind: 'queue', items: [...this.state.queue], index: 0 }
      return
    }
    if (name === 'retry') {
      await this.retryTurn()
      return
    }
    if (name === 'loop') {
      await this.runLoop(line.slice(1 + 'loop'.length), this.state.sessionId)
      return
    }
    if (name === 'rename') {
      await this.renameSession(line.slice(1 + 'rename'.length).trim())
      return
    }
    if (name === 'memory') {
      await this.runMemory(line.slice(1 + 'memory'.length).trim())
      return
    }
    if (name === 'swarm') {
      await this.runSwarm(line.slice(1 + 'swarm'.length), this.state.sessionId)
      return
    }
    if (name === 'export') {
      await this.exportSession(line.slice(1 + 'export'.length).trim())
      return
    }
  }

  /**
   * `/resume`: list every Session, open the one an id names, or list the Sessions a term matches.
   * @param term - the trimmed text after `/resume`; empty lists every Session.
   */
  private async resumeCommand(term: string): Promise<void> {
    const items = await this.remote.listSessions()
    if (items.length === 0) {
      this.addSystem(messages.noSavedSessions)
      return
    }
    if (term === '') {
      this.overlay = { kind: 'sessions', items, index: 0 }
      return
    }
    const found = lookupSessions(items, term)
    if (found.kind === 'open') {
      this.switchSession(found.sessionId, true)
      return
    }
    if (found.items.length === 0) {
      this.addSystem(messages.noSessionsMatch(term))
      return
    }
    this.overlay = { kind: 'sessions', items: found.items, index: 0, query: term }
  }

  /**
   * Give the current Session a user-owned title through the Host, which stops it from being
   * retitled automatically, and show the title the Host accepted.
   * @param title - the text after `/rename`; blank shows the usage and the current title.
   */
  private async renameSession(title: string): Promise<void> {
    const sessionId = this.state.sessionId
    if (sessionId === undefined) {
      this.setNotice(messages.renameNoSession)
      return
    }
    if (title === '') {
      this.addSystem(localized.renameUsage(this.state.title))
      return
    }
    try {
      const accepted = await this.remote.renameSession(sessionId, title)
      if (this.state.sessionId === sessionId) this.state = { ...this.state, title: accepted }
      this.setNotice(localized.renamed(accepted))
    } catch (error) {
      this.addError(error)
    }
  }

  /**
   * `/memory`: show the memory plugin's status, start a pass, add a note, or unload or load the
   * plugin through the Web profile patch.
   * @param args - text after `/memory`.
   */
  private async runMemory(args: string): Promise<void> {
    if (args === 'off' || args === 'on') {
      const configured = this.env.DSH_URL?.trim()
      if (configured !== undefined && configured !== '' && !isLoopbackUrl(configured)) {
        this.setNotice(messages.memoryRemoteHost)
        return
      }
      try {
        this.addSystem({
          switched: args === 'off' ? messages.memoryOff : messages.memoryOn,
          missing: messages.memoryProfileMissing,
          edited: messages.memoryProfileLocked,
          busy: messages.memoryProfileBusy,
        }[setHostPluginDisabled(MEMORY_ENTRY, args === 'off', undefined, this.env)])
      } catch (error) {
        this.addError(error)
      }
      return
    }
    const request = parseMemoryArguments(args)
    if (request === undefined) {
      this.setNotice(messages.memoryUsage)
      return
    }
    const sessionId = this.state.sessionId
    if (sessionId === undefined) {
      this.setNotice(messages.memoryNoSession)
      return
    }
    try {
      const execution = await this.remote.command(sessionId, `/${MEMORY_COMMAND} ${JSON.stringify(request)}`)
      if (execution === undefined) {
        this.addSystem(messages.memoryUnavailable)
        return
      }
      if (execution.result.kind !== 'success') throw new Error(execution.result.text)
      const status = localized.memoryStatus(JSON.parse(execution.result.text ?? '{}') as MemoryStatus)
      this.addSystem(request.op === 'run' ? localized.memoryRunStarted(status) : request.op === 'note' ? localized.memoryNoted(status) : status)
    } catch (error) {
      this.addError(error)
    }
  }

  /**
   * `/swarm`: switch the Session's swarm mode, show its board, or turn the mode on and send a task.
   * The task goes out only after the Host switched, so its turn runs with the coordinator instructions.
   * @param args - text after `/swarm`.
   * @param sessionId - the current Session.
   */
  private async runSwarm(args: string, sessionId: SessionId): Promise<void> {
    const line = parseSwarmArguments(args)
    const request = line.kind === 'task' ? 'on' : line.request
    const images = line.kind === 'task' ? this.draftImages : []
    const announce = this.state.swarm !== true
    try {
      const execution = await this.remote.command(sessionId, `/${SWARM_COMMAND} ${request}`)
      if (execution === undefined) {
        this.addSystem(messages.swarmUnavailable)
        return
      }
      if (execution.result.kind !== 'success') throw new Error(execution.result.text)
      if (line.kind === 'task') {
        await this.remote.prompt(sessionId, buildPromptContent(line.task, images), QUEUE_MODE)
        if (images.length > 0) this.draftImages = []
        if (announce) this.setNotice(messages.swarmOnNotice)
        return
      }
      if (request === 'board') {
        // Like /status, the board is a panel that Esc closes, not transcript text.
        const text = describeSwarmBoard(JSON.parse(execution.result.text ?? '') as SwarmBoard)
        if (this.overlay === undefined || this.overlay.kind === 'swarm') {
          this.overlay = { kind: 'swarm', text, offset: 0 }
          this.requestRender()
        } else this.addSystem(text)
      }
      else this.addSystem(request === 'on' ? messages.swarmOn : messages.swarmOff)
    } catch (error) {
      this.addError(error)
    }
  }

  /**
   * Run one `/loop` line: list, start, pause, resume, or stop loops in the current Session.
   * @param args - text after `/loop`.
   * @param sessionId - the current Session.
   */
  private async runLoop(args: string, sessionId: SessionId): Promise<void> {
    const command = parseLoopCommand(args)
    try {
      switch (command.kind) {
        case 'invalid':
          this.setNotice(command.message)
          return
        case 'list':
          this.addSystem(describeLoops(await this.sessionSchedules(sessionId), Date.now()))
          return
        case 'stop':
          await this.stopLoops(sessionId, command.which)
          return
        case 'pause':
          await this.holdLoops(sessionId, command.which)
          return
        case 'resume':
          await this.releaseHeldLoops(sessionId, command.which)
          return
        case 'start':
          await this.startLoop(sessionId, command.prompt, command.intervalSeconds)
          return
        default: {
          const unreachable: never = command
          throw new Error(`unknown loop command ${JSON.stringify(unreachable)}`)
        }
      }
    } catch (error) {
      this.addError(error)
    }
  }

  private async sessionSchedules(sessionId: SessionId): Promise<ScheduleCatalogEntry[]> {
    return sessionSchedules(await this.remote.scheduleCatalog(), sessionId)
  }

  /**
   * Start a loop and send its first run now. A fixed loop is one recurring Host task; a
   * self-paced loop's later runs are booked by the model through `loop_wakeup`.
   */
  private async startLoop(sessionId: SessionId, prompt: string, intervalSeconds: number | undefined): Promise<void> {
    const remote = this.remote
    if (intervalSeconds === undefined) {
      const earlier = loopTasks(await remote.scheduleCatalog(), sessionId).filter(isSelfPacedTask).map(entry => entry.id)
      const endsAt = Date.now() + LOOP_LIFETIME_MS
      await remote.prompt(sessionId, buildPromptContent(selfPacedRunText(prompt, endsAt), []), QUEUE_MODE)
      // The new loop replaces the Session's earlier one once its first run is accepted.
      if (earlier.length > 0) {
        await this.loopRequest<LoopDeleteResult | null>(remote, sessionId, { op: 'delete', ids: earlier }, async (api) => {
          for (const id of earlier) await api.remove(id)
          return null
        })
      }
      this.addSystem(localized.selfPacedLoopStarted)
      return
    }
    const request = fixedLoopRequest(prompt, intervalSeconds, sessionId, Date.now())
    const task = await this.loopRequest(remote, sessionId, { op: 'create', request }, api => api.create(request))
    this.startedLoopTasks.add(task.id)
    const minutes = loopIntervalMinutes(intervalSeconds)
    this.addSystem(localized.fixedLoopStarted(intervalLabel(minutes), minutes * 60 !== intervalSeconds, task.scheduledAt))
    await remote.prompt(sessionId, buildPromptContent(prompt, []), QUEUE_MODE)
  }

  /**
   * Stop one listed loop or every loop of the Session. A self-paced run still at work has no
   * active task and would book the next run, so stopping its loop also tells it not to.
   */
  private async stopLoops(sessionId: SessionId, which: 'all' | number): Promise<void> {
    const chosen = await this.chosenLoops(sessionId, which)
    if (chosen === undefined) return
    const ids = chosen.map(entry => entry.id)
    const selfPaced = chosen.some(isSelfPacedTask)
    const deleted = await this.loopRequest<LoopDeleteResult | null>(this.remote, sessionId, { op: 'delete', ids }, async (api) => {
      for (const id of ids) await api.remove(id)
      return null
    })
    // Without an answer from the Host plugin, a running turn counts as the run of a stopped self-paced loop.
    const endsRun = (which === 'all' || selfPaced) && this.state.running && (deleted?.inFlight ?? selfPaced)
    if (endsRun) {
      await this.remote.prompt(sessionId, buildPromptContent(LOOP_STOPPED_STEER, []), 'steer')
    }
    this.addSystem(localized.loopsStopped(chosen.length + (endsRun && !selfPaced ? 1 : 0)))
  }

  /** The listed tasks a `/loop` number or `all` names, or undefined after telling the user that none has the number. */
  private async chosenLoops(sessionId: SessionId, which: 'all' | number): Promise<ScheduleCatalogEntry[] | undefined> {
    const loops = await this.sessionSchedules(sessionId)
    if (which === 'all') return loops
    const chosen = loops.slice(Math.max(0, which - 1), which)
    if (chosen.length > 0) return chosen
    this.setNotice(localized.noSuchLoop(which, loops.length))
    return undefined
  }

  /** Pause one listed loop or every loop of the Session until `/loop resume`, also across leaving the Session. */
  private async holdLoops(sessionId: SessionId, which: 'all' | number): Promise<void> {
    const chosen = await this.chosenLoops(sessionId, which)
    if (chosen === undefined) return
    const ids = chosen.map(entry => entry.id)
    const { paused, kept } = await this.loopRequest<LoopHoldResult>(this.remote, sessionId, { op: 'hold', ids, all: which === 'all' },
      async api => ({ paused: await holdTasks(api, sessionId, ids), kept: false }))
    if (paused === 0) this.setNotice(localized.noLoopToPause)
    else this.addSystem(localized.loopsPaused(paused, kept))
  }

  /** Resume one listed loop or every paused loop of the Session. */
  private async releaseHeldLoops(sessionId: SessionId, which: 'all' | number): Promise<void> {
    const chosen = await this.chosenLoops(sessionId, which)
    if (chosen === undefined) return
    const ids = chosen.map(entry => entry.id)
    const { running, failed, ended } = await this.loopRequest<LoopReleaseResult>(this.remote, sessionId, { op: 'release', ids },
      api => releaseTasks(api, sessionId, ids))
    if (running + failed + ended === 0) {
      this.setNotice(localized.noLoopToResume)
      return
    }
    if (running > 0) this.addSystem(localized.loopsReleased(running))
    if (ended > 0) this.addSystem(localized.loopsEnded(ended))
    if (failed > 0) this.addSystem(localized.loopsNotResumed(failed))
  }

  /**
   * Run one loop task write through the Host's {@link LOOP_COMMAND}, which acts as the Session so
   * Schedule sends it no change notice. A Host whose `tui-loop` plugin predates the command or this
   * request runs `fallback` over the Remote instead, and the Session then receives the notices.
   * @param remote - the Host connection.
   * @param sessionId - the Session the request is about.
   * @param request - the command request.
   * @param fallback - the same write over the Remote.
   * @returns the request's result.
   */
  private async loopRequest<T>(
    remote: TuiRemoteClient, sessionId: SessionId, request: LoopCommandRequest, fallback: (api: LoopScheduleApi) => Promise<T>,
  ): Promise<T> {
    const execution = await remote.command(sessionId, `/${LOOP_COMMAND} ${JSON.stringify(request)}`)
    if (execution === undefined || execution.result.text === INVALID_LOOP_REQUEST) return fallback(remoteLoopApi(remote))
    if (execution.result.kind !== 'success') throw new Error(execution.result.text)
    // The command answers with the JSON of the same value the fallback returns.
    return JSON.parse(execution.result.text ?? 'null') as T
  }

  /**
   * Pause the loops of a Session this terminal is leaving, so they do not run while no one has
   * it open; {@link resumeLoops} starts them again.
   * @param remote - the Host connection.
   * @param sessionId - the Session being left.
   */
  private async pauseLoops(remote: TuiRemoteClient, sessionId: SessionId): Promise<void> {
    const owned = [...this.startedLoopTasks]
    await this.loopRequest(remote, sessionId, { op: 'pause', owned },
      async (api) => { await pauseSessionLoops(api, sessionId, new Set(owned)); return null })
  }

  /**
   * Pause the current Session's loops as the terminal exits. Bounded so a stalled Host cannot
   * hold the exit.
   */
  private async releaseLoops(): Promise<void> {
    const sessionId = this.state.sessionId
    const connection = this.connection
    if (sessionId === undefined || connection === undefined) return
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, LOOP_RELEASE_WAIT_MS) })
    try {
      await Promise.race([this.loopSwitches.then(() => this.pauseLoops(connection, sessionId)), timeout])
    } catch (error) {
      // Leaving goes on; loops left active keep running until the next TUI opens the Session.
      void error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Once per opening, also after a reconnect, as soon as the Host says whether swarm mode is on:
   * have the Host tell the coordinator about subagents that a Host stop cut off.
   */
  private checkSwarm(): void {
    const { sessionId, swarm } = this.state
    if (!this.swarmUnchecked || sessionId === undefined || swarm === undefined) return
    this.swarmUnchecked = false
    if (swarm) void this.recoverSwarm(sessionId)
  }

  private async recoverSwarm(sessionId: SessionId): Promise<void> {
    try {
      const execution = await this.remote.command(sessionId, `/${SWARM_COMMAND} recover`)
      // A Host still running an older plugin answers with an error.
      if (execution?.result.kind !== 'success' || this.state.sessionId !== sessionId) return
      const { interrupted } = JSON.parse(execution.result.text ?? '') as SwarmRecovery
      if (interrupted.length > 0) this.addSystem(localized.swarmInterrupted(interrupted))
    } catch (error) {
      this.streamFailed(error)
    }
  }

  /** Pause the loops of the Session this terminal switches away from. */
  private async leaveSession(sessionId: SessionId): Promise<void> {
    try {
      await this.pauseLoops(this.remote, sessionId)
    } catch (error) {
      this.addError(error)
    }
  }

  /**
   * Resume the loops paused by leaving this Session, delete the ones past their 7-day end, and say
   * how many run and how many stay paused.
   */
  private async resumeLoops(sessionId: SessionId): Promise<void> {
    if (this.state.sessionId !== sessionId) return
    try {
      const owned = [...this.startedLoopTasks]
      const result = await this.loopRequest<LoopResumeResult | number>(this.remote, sessionId, { op: 'resume', owned },
        api => resumeSessionLoops(api, sessionId, new Set(owned)))
      // A Host still running an older plugin answers without the paused loops, or with the number of running loops alone.
      const { running, failed, paused = 0 }: Partial<LoopResumeResult> & Omit<LoopResumeResult, 'paused'>
        = typeof result === 'number' ? { running: result, failed: 0 } : result
      if (this.state.sessionId !== sessionId) return
      if (running > 0) this.addSystem(localized.loopsResumed(running))
      if (failed > 0) this.addSystem(localized.loopsNotResumed(failed))
      if (paused > 0) this.addSystem(localized.loopsStayPaused(paused))
    } catch (error) {
      // The resume is best effort; /loop still lists paused loops and /loop stop ends them.
      void error
    }
  }

  /**
   * Save the Session to a file through the Host's export routes and name the file.
   * @param args - text after `/export`: empty, `zip`, or a path.
   */
  private async exportSession(args: string): Promise<void> {
    const sessionId = this.state.sessionId
    if (sessionId === undefined) {
      this.setNotice(messages.exportNoSession)
      return
    }
    const target = exportTarget(args, String(sessionId), this.state.cwd, this.env)
    this.setNotice(messages.exporting)
    try {
      const bytes = await this.remote.exportSession(sessionId, target.format)
      await mkdir(dirname(target.path), { recursive: true })
      await writeFile(target.path, bytes)
      this.addSystem(localized.exported(target.path, target.format))
      this.setNotice(undefined)
    } catch (error) {
      this.addError(error)
    }
  }

  /**
   * The local command a `/` line names, or undefined when the Host owns it (including skills).
   * Local commands run in the terminal itself and never carry the composer's images.
   * @param line - trimmed draft beginning with `/`.
   * @returns the bare local command name when the line is one, else undefined.
   */
  private localCommandName(line: string): (typeof LOCAL_COMMANDS)[number] | undefined {
    return terminalCommandName(line)
  }

  /**
   * Execute one slash line whose leading token no local command owns, following
   * {@link slashRoute}.
   * @param line - the complete slash line.
   * @param sessionId - Session receiving the line.
   */
  private async runSlashLine(line: string, sessionId: SessionId): Promise<void> {
    const images = this.draftImages
    switch (slashRoute(line, images.length, this.slashSuggestions)) {
      case 'prompt':
        await this.submitDirectPrompt(line, false, images)
        return
      case 'refuse':
        this.setNotice(messages.attachmentsUnsupported(slashName(line)))
        return
      case 'command':
        if (line === COMPACT_LINE) await this.compact(sessionId)
        else await this.runHostCommand(line, sessionId)
    }
  }

  /**
   * Run `/compact`, or keep it until the agent is idle: the Host refuses it during a turn.
   * @param sessionId - Session to compact.
   */
  private async compact(sessionId: SessionId): Promise<void> {
    if (this.queuedCompact !== undefined || this.compacting) return
    if (this.state.running) {
      this.queuedCompact = { refusals: 0 }
      this.requestRender()
      return
    }
    await this.sendCompact(sessionId, 0)
  }

  /**
   * Send `/compact` and queue it again when the Host still finds the agent busy: a turn may have
   * just started, or an interrupted one may still be winding down.
   * @param sessionId - Session to compact.
   * @param refusals - refusals so far with no turn running; past the last retry the Host's reason stands.
   */
  private async sendCompact(sessionId: SessionId, refusals: number): Promise<void> {
    this.compacting = true
    const execution = await this.runHostCommand(COMPACT_LINE, sessionId)
    this.compacting = false
    if (!compactRefusedAsBusy(execution) || this.stopped || this.state.sessionId !== sessionId) return
    if (this.state.running) {
      this.queuedCompact = { refusals: 0 }
    } else {
      const delay = COMPACT_RETRY_DELAYS_MS[refusals]
      if (delay === undefined) return
      const timer = setTimeout(() => {
        this.queuedCompact = { refusals: refusals + 1 }
        this.runQueuedCompact()
      }, delay)
      timer.unref()
      this.queuedCompact = { refusals, timer }
    }
    this.requestRender()
  }

  /** Send the queued `/compact` once no turn runs; called whenever the Host reports the run state. */
  private runQueuedCompact(): void {
    const queued = this.queuedCompact
    const sessionId = this.state.sessionId
    if (queued === undefined || queued.timer !== undefined || sessionId === undefined) return
    if (this.stopped || this.state.running) return
    this.queuedCompact = undefined
    void this.sendCompact(sessionId, queued.refusals)
  }

  private dropQueuedCompact(): void {
    clearTimeout(this.queuedCompact?.timer)
    this.queuedCompact = undefined
  }

  /**
   * Run one slash line through the Host's command executor.
   * Staged images are submitted as encoded command attachments, which only a command
   * declaring `input.attachments` accepts. A Host error keeps them staged so the line can
   * be corrected; a settled command consumes them exactly as a sent prompt would.
   * @param line - the complete slash line.
   * @param sessionId - Session receiving the line, already known to exist.
   * @returns what the command reported, or undefined when none ran to its end.
   */
  private async runHostCommand(line: string, sessionId: SessionId): Promise<CommandExecution | undefined> {
    const images = this.draftImages
    const imageCount = images.length
    const submission: PendingSubmission | undefined = imageCount === 0
      ? undefined
      : { mode: this.state.running ? 'steer' : 'queue', text: line, imageCount }
    if (submission !== undefined) {
      this.submission = submission
      this.requestRender()
    }
    let accepted = false
    // A Host command such as /compact can take a while and shows nothing until it settles.
    this.setNotice(localized.commandRunning(slashName(line)))
    try {
      const result = await this.remote.command(sessionId, line, images.map(image => ({
        type: 'image' as const,
        mediaType: image.mediaType,
        data: image.data,
        name: image.name,
      })))
      if (result === undefined) {
        this.submission = undefined
        await this.submitDirectPrompt(line, false, images)
        return undefined
      }
      accepted = true
      if (imageCount > 0) this.draftImages = []
      // The result needs no row here: the Host logs it as `command/done`, which the transcript shows.
      return result
    } catch (error) {
      this.addError(error)
      return undefined
    } finally {
      if (this.notice === localized.commandRunning(slashName(line))) this.setNotice(undefined)
      if (submission !== undefined) this.settleSubmission(submission, accepted)
      this.requestRender()
    }
  }

  /**
   * Submit `--prompt` text once the terminal is interactive, then exit when the turn ends.
   * The submission is immediate, so it does not depend on a paste being submitted by Enter.
   * @param prompt - bootstrap prompt; defaults to the launcher-supplied one.
   * @returns the prompt actually submitted, or undefined when none was pending.
   */
  async submitBootstrap(prompt?: string): Promise<string | undefined> {
    const text = prompt ?? this.bootstrap?.prompt
    if (text === undefined || text.trim() === '' || this.state.sessionId === undefined) return undefined
    const thenExit = this.bootstrap?.thenExit ?? false
    this.bootstrap = undefined
    this.bootstrapPending = true
    this.setNotice(undefined)
    try {
      await this.submitDirectPrompt(text, thenExit)
    } finally {
      this.bootstrapPending = false
    }
    return text
  }

  private startBootstrap(): void {
    if (this.bootstrap === undefined) return
    void this.submitBootstrap()
  }

  private async submitDirectPrompt(
    text: string,
    thenExit = false,
    images: readonly ClipboardImage[] = [],
  ): Promise<void> {
    if (this.state.sessionId === undefined || this.submission !== undefined) return
    const submission: PendingSubmission = { mode: QUEUE_MODE, text, imageCount: images.length }
    this.submission = submission
    this.requestRender()
    let accepted = false
    try {
      await this.remote.prompt(this.state.sessionId, buildPromptContent(text, images), QUEUE_MODE)
      accepted = true
      this.history.push(text)
      this.historyIndex = this.history.length
      if (images.length > 0) this.draftImages = []
      this.setNotice(undefined)
    } catch (error) {
      this.addError(error)
      return
    } finally {
      this.settleSubmission(submission, accepted)
    }
    if (thenExit) this.exitAfterTurn()
  }

  /**
   * Stop once the accepted turn settles: exit as soon as this app observes the
   * Session leave `running`, with a bounded fallback for a turn that never runs.
   */
  private exitAfterTurn(): void {
    const poll = (): void => {
      if (this.stopped) return
      if (!this.state.running) {
        clearInterval(timer)
        this.stop(0)
      }
    }
    const timer = setInterval(poll, 200)
    setTimeout(() => {
      clearInterval(timer)
      if (!this.stopped) this.stop(0)
    }, 6 * 60 * 60 * 1000).unref()
  }

  /** Open `/status` on one tab; the panel reads the live state, so it follows the turn. */
  private showStatus(tab: StatusTab): void {
    this.overlay = { kind: 'status', tab }
    this.requestRender()
  }

  /**
   * Advance the model stage: a route with reasoning depths moves on to the depth stage,
   * while a route without them is selected directly because it has nothing else to choose.
   * @param overlay - the open model picker, mutated in place.
   */
  private advanceModelPicker(overlay: Extract<Overlay, { kind: 'models' }>): void {
    const selected = overlay.items[overlay.index]
    if (selected === undefined) return
    if (selected.efforts.length === 0) {
      void this.selectModel(selected)
      return
    }
    const current = this.state.model?.provider === selected.provider && this.state.model.model === selected.model
      ? this.state.model.reasoningEffort
      : undefined
    this.overlay = {
      ...overlay,
      stage: 'effort',
      chosen: selected,
      effortIndex: defaultEffortIndex(selected, current),
    }
    this.requestRender()
  }

  /**
   * Select a route and, when it accepts one, a reasoning depth.
   * @param choice - the route.
   * @param effort - depth identifier, or undefined to let the host apply its default.
   */
  private async selectModel(choice: ModelChoice, effort?: string): Promise<boolean> {
    if (this.state.sessionId === undefined) return false
    this.closeOverlay()
    try {
      await this.remote.selectModel(this.state.sessionId, choice.provider, choice.model, effort)
      this.state = {
        ...this.state,
        model: {
          provider: choice.provider,
          model: choice.model,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        },
      }
      this.addSystem(localized.selectedModel(choice.provider, choice.model, effort))
      return true
    } catch (error) {
      this.addError(error)
      return false
    }
  }

  private switchSession(sessionId: SessionId, announce: boolean): void {
    const left = this.state.sessionId
    // One after another, so a Session left and opened again quickly ends up resumed.
    this.loopSwitches = this.loopSwitches.then(async () => {
      if (left !== undefined && left !== sessionId) await this.leaveSession(left)
      await this.resumeLoops(sessionId)
    })
    this.closeOverlay()
    this.followAbort?.abort()
    const abort = new AbortController()
    this.followAbort = abort
    this.queueEditId = undefined
    this.submission = undefined
    this.backtrack = undefined
    this.backtrackPrimed = false
    this.swarmUnchecked = true
    // A different Session's idle state is not this turn ending.
    this.wasRunning = false
    this.state = { ...initialTranscript(), sessionId, cwd: process.cwd(), model: this.defaultModel }
    this.slashSuggestions = this.localSlashSuggestions()
    this.slashIndex = 0
    this.position = LATEST
    if (announce) this.addSystem(localized.opened(sessionId))
    // A reconnect opens the same Session again and keeps it.
    if (left !== sessionId && this.queuedCompact !== undefined) {
      this.dropQueuedCompact()
      this.addSystem(messages.compactDropped)
    }
    for (const task of [this.consumeFollow(sessionId, abort), this.consumeControl(abort), this.consumeState(sessionId, abort)]) {
      this.subscriptions.add(task)
      void task.finally(() => { this.subscriptions.delete(task) })
    }
    void this.refreshSlashCatalog(sessionId)
    // The transcript is a different one, so nothing on screen is reusable.
    this.requestRender(false)
  }

  private localSlashSuggestions(): SlashSuggestion[] {
    return LOCAL_COMMANDS.map(name => ({
      name,
      description: LOCAL_COMMAND_DESCRIPTIONS[name],
      source: 'local' as const,
    }))
  }

  /**
   * The command name typed between a leading `/` and the cursor, and the text after the
   * cursor. The menu therefore also opens for a `/` typed in front of text already there.
   */
  private slashToken(): { readonly name: string; readonly rest: string } | undefined {
    if (!this.input.startsWith('/') || this.inputCursor < 1) return undefined
    const characters = Array.from(this.input)
    const name = characters.slice(1, this.inputCursor).join('')
    if (/\s/u.test(name)) return undefined
    return { name, rest: characters.slice(this.inputCursor).join('') }
  }

  private slashMenuOpen(): boolean {
    return this.slashToken() !== undefined && (this.slashLoading || this.visibleSlashSuggestions().length > 0)
  }

  private visibleSlashSuggestions(): SlashSuggestion[] {
    const token = this.slashToken()
    if (token === undefined) return []
    const query = token.name.toLowerCase()
    return this.slashSuggestions
      .filter(suggestion =>
        suggestion.name.toLowerCase().startsWith(query)
        || (query !== '' && suggestion.description.toLowerCase().includes(query)))
      .sort((left, right) => compareSlashSuggestions(query, left, right))
  }

  private acceptSlashSuggestion(run: boolean): void {
    const suggestions = this.visibleSlashSuggestions()
    const selected = suggestions[Math.min(this.slashIndex, Math.max(0, suggestions.length - 1))]
    if (selected === undefined) return
    this.replaceSlashName(selected.name, run)
    this.slashIndex = 0
    if (run) void this.submit(this.state.running ? 'steer' : 'queue')
    else this.requestRender()
  }

  /**
   * Put a command name in place of the text before the cursor and keep the text after it,
   * separated by one space, with the cursor after that space.
   * @param name - command name without its slash.
   * @param run - the draft is sent next, so no space is added after a bare command.
   */
  private replaceSlashName(name: string, run: boolean): void {
    const rest = this.slashToken()?.rest ?? ''
    const head = `/${name}`
    if (rest === '') this.editor.setText(`${head}${run ? '' : ' '}`)
    else this.editor.setText(`${head}${/^\s/u.test(rest) ? '' : ' '}${rest}`, Array.from(head).length + 1)
  }

  private async refreshSlashCatalog(sessionId: SessionId): Promise<void> {
    this.slashCatalogAbort?.abort()
    const abort = new AbortController()
    this.slashCatalogAbort = abort
    this.slashLoading = true
    this.requestRender()
    try {
      const [commands, skills] = await Promise.allSettled([
        this.remote.listCommands(sessionId),
        this.remote.listSkills(sessionId, abort.signal),
      ])
      if (abort.signal.aborted || this.state.sessionId !== sessionId) return
      const merged = new Map(this.localSlashSuggestions().map(item => [item.name, item]))
      if (commands.status === 'fulfilled') {
        for (const command of commands.value) {
          if (INTERNAL_COMMANDS.has(command.name)) continue
          if (!merged.has(command.name)) {
            merged.set(command.name, {
              name: command.name,
              description: command.description,
              source: 'command',
              ...(command.attachments === true ? { attachments: true } : {}),
            })
          }
        }
      }
      if (skills.status === 'fulfilled') {
        for (const skill of skills.value) {
          if (!merged.has(skill.name)) {
            merged.set(skill.name, { ...skill, source: 'skill' })
          }
        }
      }
      this.slashSuggestions = [...merged.values()]
      this.slashIndex = Math.min(this.slashIndex, Math.max(0, this.slashSuggestions.length - 1))
    } finally {
      if (!abort.signal.aborted && this.state.sessionId === sessionId) {
        this.slashLoading = false
        this.requestRender()
      }
    }
  }

  private async consumeControl(abort: AbortController): Promise<void> {
    try {
      for await (const frame of this.remote.control(abort.signal)) {
        if (abort.signal.aborted) break
        this.state = applyControlFrame(this.state, frame)
        this.checkSwarm()
        this.requestRender()
      }
    } catch (error) {
      if (!abort.signal.aborted) this.streamFailed(error)
    }
  }

  private async consumeState(sessionId: SessionId, abort: AbortController): Promise<void> {
    try {
      for await (const state of this.remote.observeState(sessionId, abort.signal)) {
        if (abort.signal.aborted) break
        if (this.state.sessionId !== sessionId) continue
        this.state = applySessionState(this.state, state)
        if (this.forkCleanup === sessionId) {
          this.forkCleanup = undefined
          void this.dropForkedQueue(sessionId)
        }
        this.runQueuedCompact()
        this.requestRender()
      }
    } catch (error) {
      if (!abort.signal.aborted) this.streamFailed(error)
    }
  }

  private async consumeFollow(sessionId: SessionId, abort: AbortController): Promise<void> {
    try {
      const stream = this.remote.followSession(sessionId, abort.signal)
      for await (const frame of stream) {
        if (abort.signal.aborted) break
        this.state = applyFollowFrame(this.state, frame)
        this.checkSwarm()
        if (frame.type === 'event' && frame.event.type === 'turn/end') void this.refreshSummary()
        this.requestRender()
      }
    } catch (error) {
      if (!abort.signal.aborted) this.streamFailed(error)
    }
  }

  private async refreshSummary(): Promise<void> {
    if (this.state.sessionId === undefined) return
    try {
      const summaries = await this.remote.listSessions()
      const summary = summaries.find(item => item.sessionId === this.state.sessionId)
      if (summary !== undefined) this.state = applySummary(this.state, summary)
      this.requestRender()
    } catch (error) {
      if (!(error instanceof Error)) throw error
    }
  }

  /** Whether the draft is a history entry recalled unchanged. */
  private browsingHistory(): boolean {
    return this.historyIndex < this.history.length && this.editor.text === this.history[this.historyIndex]
  }

  /**
   * Whether Up or Down steps through history, by codex's rule: the composer is empty, or it holds a
   * recalled entry unchanged with the cursor at either end. A draft being written is never replaced.
   */
  private walksHistory(direction: -1 | 1): boolean {
    if (this.input === '') return true
    if (!this.browsingHistory() || direction < 0 && this.historyIndex === 0) return false
    const start = this.input.startsWith('!') ? 1 : 0
    return this.inputCursor <= start || this.inputCursor === Array.from(this.input).length
  }

  private moveRow(direction: -1 | 1): void {
    const goal = this.rowGoal?.cursor === this.inputCursor ? this.rowGoal.column : undefined
    const next = moveCursorByRow(this.input, this.inputCursor, this.stdout.columns, direction, goal)
    this.editor.moveTo(next.cursor)
    this.rowGoal = next.goal === undefined ? undefined : { cursor: next.cursor, column: next.goal }
    this.requestRender()
  }

  private moveHistory(direction: number): void {
    if (this.history.length === 0) return
    this.historyIndex = Math.min(this.history.length, Math.max(0, this.historyIndex + direction))
    this.editor.setText(this.historyIndex >= this.history.length ? '' : this.history[this.historyIndex] ?? '')
    this.slashIndex = 0
    this.requestRender()
  }

  private insertText(text: string): void {
    this.editor.insert(text)
    this.slashIndex = 0
    this.position = LATEST
    this.requestRender()
  }

  /**
   * Insert pasted text; a paste longer than codex's threshold stays out of the composer behind a
   * `[Pasted Content N chars]` placeholder, with `#2`, `#3` for repeats of the same size, and is
   * expanded when the message is sent.
   * @param text - the pasted text.
   */
  private insertPaste(text: string): void {
    const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
    const count = Array.from(normalized).length
    if (count <= LARGE_PASTE_CHARS) {
      this.insertText(normalized)
      return
    }
    // Placeholders deleted from the draft free their names again.
    for (const placeholder of this.pastes.keys()) {
      if (!this.input.includes(placeholder)) this.pastes.delete(placeholder)
    }
    const base = `[Pasted Content ${String(count)} chars]`
    let placeholder = base
    for (let suffix = 2; this.pastes.has(placeholder); suffix += 1) placeholder = `${base} #${String(suffix)}`
    this.pastes.set(placeholder, normalized)
    this.insertText(placeholder)
  }

  /**
   * The draft with every paste placeholder it still holds replaced by the pasted text.
   * @param text - the draft.
   * @returns the text to send.
   */
  private expandPastes(text: string): string {
    let expanded = text
    for (const [placeholder, pasted] of this.pastes) expanded = expanded.replaceAll(placeholder, () => pasted)
    return expanded
  }

  private deleteBackward(): void {
    // A placeholder is one element: Backspace at its end removes all of it, as in codex.
    const before = Array.from(this.input).slice(0, this.inputCursor).join('')
    const placeholder = [...this.pastes.keys()].find(name => before.endsWith(name))
    if (placeholder !== undefined) {
      for (let index = 0; index < Array.from(placeholder).length; index += 1) this.editor.deleteBackward()
      this.pastes.delete(placeholder)
      this.slashIndex = 0
      this.requestRender()
      return
    }
    this.editor.deleteBackward()
    this.slashIndex = 0
    this.requestRender()
  }

  private deleteForward(): void {
    this.editor.deleteForward()
    this.slashIndex = 0
    this.requestRender()
  }

  /**
   * Ask the Host for a guess at the next message, now that a turn ended. The guess comes from
   * the plugin the TUI keeps in the Web profile; without it the command does not resolve and
   * nothing shows.
   */
  private requestSuggestion(): void {
    const sessionId = this.state.sessionId
    if (sessionId === undefined || this.env[SUGGEST_ENV] === 'off') return
    this.dropSuggestion()
    const request = this.suggestionRequest
    void this.remote.command(sessionId, `/${NEXT_PROMPT_COMMAND}`).then((execution) => {
      if (request !== this.suggestionRequest || this.state.sessionId !== sessionId || this.state.running) return
      const text = execution?.result.kind === 'success' ? execution.result.text?.trim() ?? '' : ''
      if (text === '') return
      this.suggestion = { sessionId, text }
      this.requestRender()
    }, () => {
      // A guess that failed is simply not shown.
    })
  }

  private dropSuggestion(): void {
    this.suggestionRequest++
    if (this.suggestion === undefined) return
    this.suggestion = undefined
    this.requestRender()
  }

  /** The guess to draw in the composer: only for this Session, when nothing else is there. */
  private shownSuggestion(): string | undefined {
    const suggestion = this.suggestion
    if (suggestion === undefined || suggestion.sessionId !== this.state.sessionId) return undefined
    if (this.state.running || this.overlay !== undefined || this.submission !== undefined) return undefined
    if (this.input !== '' || this.draftImages.length > 0) return undefined
    return suggestion.text
  }

  /** Right or Tab on an empty composer: put the shown guess in it, to send or edit. */
  private takeSuggestion(): boolean {
    const text = this.shownSuggestion()
    if (text === undefined) return false
    this.suggestion = undefined
    this.editor.setText(text)
    this.requestRender()
    return true
  }

  private completeInput(): void {
    const token = this.slashToken()
    if (token !== undefined) {
      // The catalog carries local commands, Host commands, and skills; a skill or Host
      // command completes to its name plus a space so arguments can follow.
      const prefix = token.name.toLowerCase()
      const candidate = this.visibleSlashSuggestions().find(
        suggestion => suggestion.name.toLowerCase().startsWith(prefix),
      ) ?? this.slashSuggestions.find(
        suggestion => suggestion.name.toLowerCase().startsWith(prefix),
      )
      if (candidate === undefined) return
      this.replaceSlashName(candidate.name, false)
      this.slashIndex = 0
      this.requestRender()
      return
    }
    const at = this.input.lastIndexOf('@')
    if (at < 0 || (at > 0 && !/\s/u.test(this.input[at - 1] ?? ''))) return
    const fragment = this.input.slice(at + 1)
    const resolved = resolveCompletion(process.cwd(), fragment)
    if (resolved === undefined) return
    this.editor.setText(`${this.input.slice(0, at + 1)}${resolved}`)
    this.requestRender()
  }

  /**
   * Schedule a repaint, repainting only changed rows unless an override asks for a full one.
   * A full repaint clears the whole screen, which is expensive on large terminals, so
   * only the callers that replace the screen wholesale pass `false`.
   * @param incremental - repaint changed rows only; `false` clears and redraws everything.
   */
  private requestRender(incremental = true): void {
    if (!this.stopped && this.state.sessionId !== undefined) {
      const interaction = [this.overlay, ...this.queuedInteractions].find(
        item => item?.kind === 'approval' || item?.kind === 'question',
      )
      this.herdr.update({
        sessionId: this.state.sessionId,
        state: interaction !== undefined ? 'blocked' : this.state.running ? 'working' : 'idle',
        ...(interaction === undefined ? {} : {
          message: interaction.kind === 'approval' ? messages.approvals : messages.question,
        }),
      })
      this.reportActivity(interaction)
    }
    // A queued request must keep the slower full-repaint window: upgrading an
    // incremental wait to a full repaint would clear the screen every 8ms.
    if (this.stopped) return
    if (!incremental) this.renderMode = 'full'
    if (this.renderTimer !== undefined) return
    if (incremental) this.renderMode = 'incremental'
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined
      const mode = this.renderMode
      this.renderMode = 'full'
      this.render(mode === 'incremental')
    }, incremental ? 8 : 33)
  }

  /**
   * Keep the terminal outside the screen current: post a desktop notification when a turn ends
   * or an approval or question starts waiting, and keep the window title in step.
   * @param interaction - the approval or question waiting on the operator, if any.
   */
  private reportActivity(interaction: ApprovalPrompt | QuestionPrompt | Overlay | undefined): void {
    const running = this.state.running
    const provider = magpieProvider(this.state.model)
    // A turn's end is when the allowance moved; a model change may switch subscriptions.
    if (provider !== this.quotaProvider || (this.wasRunning && !running)) this.refreshQuota(provider)
    if (running) this.dropSuggestion()
    else if (this.wasRunning) this.requestSuggestion()
    if (this.wasRunning && !running) {
      const sinceUser = this.state.items.slice(this.state.items.findLastIndex(item => item.kind === 'user') + 1)
      this.notify(turnCompleteMessage(sinceUser.findLast(item => item.kind === 'assistant')?.text))
    }
    this.wasRunning = running
    if (interaction !== undefined && interaction !== this.announcedInteraction) {
      if (interaction.kind === 'approval') this.notify(localized.approvalNotification(interaction.request.toolName))
      else if (interaction.kind === 'question') {
        const question = interaction.progress[0]?.question
        this.notify(localized.questionNotification(question?.header ?? question?.question ?? ''))
      }
    }
    this.announcedInteraction = interaction
    this.updateTitle(interaction !== undefined)
  }

  /**
   * Re-read the allowance of the magpie subscription behind the model, in the background.
   * @param provider - magpie's provider id, or undefined when the model is not served by magpie.
   */
  private refreshQuota(provider: string | undefined): void {
    if (provider !== this.quotaProvider) this.quota = []
    this.quotaProvider = provider
    if (provider === undefined) {
      if (this.quotaTimer !== undefined) clearInterval(this.quotaTimer)
      this.quotaTimer = undefined
      return
    }
    // Without magpie on this machine there is nothing to read: stop asking.
    if (this.quotaMissing) return
    // Windows also move with other agents' use of the same subscription.
    this.quotaTimer ??= setInterval(() => { this.refreshQuota(this.quotaProvider) }, 60_000)
    if (this.quotaReading) return
    this.quotaReading = true
    void readMagpieQuota(provider).then((reading) => {
      this.quotaReading = false
      if (reading.missing) {
        this.quotaMissing = true
        if (this.quotaTimer !== undefined) clearInterval(this.quotaTimer)
        this.quotaTimer = undefined
      }
      if (this.stopped || provider !== this.quotaProvider) return
      this.quota = reading.windows
      this.requestRender()
    })
  }

  /**
   * Post one desktop notification, only while the terminal is unfocused, as codex's default.
   * @param message - notification body.
   */
  private notify(message: string): void {
    if (this.focused || this.stopped) return
    const sequence = notificationSequence(message, this.notifyMethod, this.env)
    if (sequence !== '') this.stdout.write(sequence)
  }

  /**
   * Write the window title when it changed; a running turn animates its spinner.
   * @param actionRequired - an approval or question is waiting.
   */
  private updateTitle(actionRequired: boolean): void {
    if (this.stopped) return
    const animate = this.state.running && !actionRequired
    if (animate) {
      this.titleTicker ??= setInterval(() => {
        this.titleFrame += 1
        this.updateTitle(false)
      }, TITLE_SPINNER_INTERVAL_MS)
    } else if (this.titleTicker !== undefined) {
      clearInterval(this.titleTicker)
      this.titleTicker = undefined
    }
    const title = titleSequence(terminalTitle({
      running: this.state.running,
      actionRequired,
      sessionTitle: this.state.title === initialTranscript().title ? undefined : this.state.title,
      cwd: this.state.cwd,
      frame: this.titleFrame,
    }))
    if (title === '' || title === this.lastTitle) return
    this.lastTitle = title
    this.stdout.write(title)
  }



  private render(incremental: boolean): void {
    const suggestions = this.slashMenuOpen() ? this.visibleSlashSuggestions() : []
    if (this.slashIndex >= suggestions.length) this.slashIndex = 0
    this.trackRunning()
    const frame = this.renderer.render({
      rows: this.stdout.rows,
      columns: this.stdout.columns,
      state: this.state,
      input: this.input,
      cursor: this.inputCursor,
      images: this.draftImages,
      submission: this.submission,
      compactQueued: this.queuedCompact !== undefined,
      slashSuggestions: suggestions,
      slashSuggestionIndex: this.slashIndex,
      slashLoading: this.slashLoading,
      overlay: this.overlay,
      expandedTools: this.expandedTools.value,
      scroll: this.position,
      holdPosition: this.selection !== undefined,
      runningSince: this.runningSince,
      highlightItem: this.backtrackItemId(),
      quota: this.quota,
      notice: this.notice,
      selection: this.selection,
      placeholder: this.shownSuggestion(),
      argumentHint: this.overlay === undefined ? commandArgumentHint(this.input) : undefined,
    }, incremental)
    this.lastFrame = frame
    // The resolved position: re-anchored to the row now on top, or back to Latest once the
    // view reached the bottom.
    this.position = frame.position
    this.stdout.write(frame.paint)
  }

  private backtrackItemId(): string | undefined {
    if (this.backtrack === undefined) return undefined
    const users = this.userItems()
    return users[users.length - 1 - this.backtrack.back]?.id
  }

  /** Start the turn clock and its once-a-second repaint when a turn starts; stop both after. */
  private trackRunning(): void {
    if (this.state.running) {
      this.runningSince ??= Date.now()
      this.runningTicker ??= setInterval(() => { this.requestRender() }, 1000)
      return
    }
    this.runningSince = undefined
    if (this.runningTicker !== undefined) clearInterval(this.runningTicker)
    this.runningTicker = undefined
  }

  /**
   * Move the transcript view, anchoring it to the content it lands on.
   * @param rows - negative toward older content, positive toward the latest.
   */
  private scrollBy(rows: number): void {
    if (this.lastFrame !== undefined) this.position = this.lastFrame.scrollBy(rows)
  }

  /**
   * Rows one page scroll moves: the transcript area less one, so the last row of the old page
   * stays on screen as context, as codex's page keys do.
   * @returns at least one row.
   */
  private pageRows(): number {
    return Math.max(1, (this.lastFrame?.transcriptRows ?? 11) - 1)
  }

  /**
   * The rows currently on screen, without ANSI styling.
   * Incremental frames write only changed rows, so this is the only complete view.
   * @returns screen rows top to bottom, or an empty array before the first frame.
   */
  screenLines(): readonly string[] {
    return this.renderer.screenLines()
  }

  private addSystem(text: string): void {
    this.state = {
      ...this.state,
      items: [...this.state.items, { id: `system-${String(Date.now())}-${String(Math.random())}`, kind: 'system', text }],
    }
    this.requestRender()
  }

  private addError(error: unknown): void {
    const message = friendlyError(error)
    this.state = {
      ...this.state,
      running: false,
      items: [...this.state.items, { id: `error-${String(Date.now())}-${String(Math.random())}`, kind: 'error', text: message }],
    }
    this.setNotice(message)
  }

  private setNotice(message: string | undefined): void {
    this.notice = message
    this.requestRender()
  }

  private closeOverlay(): void {
    this.overlay = this.queuedInteractions.shift()
    this.requestRender()
  }

  requestApproval = (request: ApprovalUiRequest): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'> => {
    return new Promise((resolve) => {
      const prompt: ApprovalPrompt = { kind: 'approval', request, resolve: (outcome) => {
        request.signal?.removeEventListener('abort', aborted)
        resolve(outcome)
      } }
      const aborted = (): void => { prompt.resolve('cancelled'); this.removeQueued(prompt) }
      request.signal?.addEventListener('abort', aborted, { once: true })
      this.enqueueInteraction(prompt)
    })
  }

  requestQuestion = (request: QuestionUiRequest): Promise<{
    answers: AskUserQuestionAnswerItem[]
  }> => {
    return new Promise((resolve, reject) => {
      const prompt = createQuestionPrompt(request, resolve, reject)
      const aborted = (): void => {
        reject(new Error('question request was cancelled'))
        this.removeQueued(prompt)
      }
      request.signal?.addEventListener('abort', aborted, { once: true })
      this.enqueueInteraction(prompt)
    })
  }

  private enqueueInteraction(prompt: ApprovalPrompt | QuestionPrompt): void {
    if (this.overlay === undefined) this.overlay = prompt
    else this.queuedInteractions.push(prompt)
    this.requestRender()
  }

  private removeQueued(prompt: Overlay): void {
    const index = this.queuedInteractions.indexOf(prompt as ApprovalPrompt | QuestionPrompt)
    if (index >= 0) this.queuedInteractions.splice(index, 1)
    if (this.overlay === prompt) this.closeOverlay()
  }

  /**
   * Whether the terminal currently shows this Session, and so answers its prompts.
   * @param sessionId - Session that raised an approval or question.
   * @returns true for the Session on screen.
   */
  showsSession(sessionId: SessionId): boolean {
    return this.state.sessionId === sessionId
  }

  /** Update the running indicator from the Host's Session status event. */
  setRunning(sessionId: SessionId, running: boolean): void {
    if (this.state.sessionId !== sessionId) return
    this.state = { ...this.state, running }
    this.runQueuedCompact()
    this.requestRender()
  }

  /** Surface a Host session error in the transcript. */
  remoteError(sessionId: SessionId, message: string): void {
    if (this.state.sessionId !== sessionId) return
    this.addError(new Error(message))
  }

  private handleMouse(mouse: MouseInput): void {
    if (this.handleFollowControl(mouse)) return
    const region = this.lastFrame?.selectionRegion
    if (region === undefined) {
      this.clearSelection()
      return
    }
    const bottom = region.top + region.rows.length - 1
    if (mouse.action === 'down') {
      if (mouse.button !== 'left' || mouse.row < region.top || mouse.row > bottom) {
        this.clearSelection()
        return
      }
      const point = this.clampSelectionPoint(mouse.column, mouse.row, region.top, bottom)
      this.selection = { anchor: point, head: point, dragging: true }
      // Pin the view to the rows under the pointer, so streamed output cannot slide the text
      // out from under a selection in progress.
      this.positionBeforePress = this.position
      this.scrollBy(0)
      this.requestRender()
      return
    }
    if (mouse.action === 'drag' && this.selection?.dragging === true) {
      this.selection = {
        ...this.selection,
        head: this.clampSelectionPoint(mouse.column, mouse.row, region.top, bottom),
      }
      this.requestRender()
      return
    }
    if (mouse.action === 'up' && mouse.button === 'left' && this.selection?.dragging === true) {
      const { anchor, head } = this.selection
      if (anchor.row === head.row && anchor.column === head.column) {
        // A plain click selects nothing, so it gives back the view it pinned, as codex's
        // `resume_on_empty` does: a click while following the latest keeps following.
        this.selection = undefined
        this.position = this.positionBeforePress ?? this.position
      } else {
        this.selection = { ...this.selection, dragging: false }
        // Copy on release, as codex does: a terminal that reports the mouse to the TUI has no
        // selection of its own, so its copy shortcut may copy nothing.
        void this.copySelection(false)
      }
      this.positionBeforePress = undefined
      this.requestRender()
    }
  }

  /**
   * The "back to bottom" control, as codex's: a left press on it arms it, and releasing on it
   * returns to the latest rows. Hidden controls take no input.
   * @param mouse - the decoded mouse event.
   * @returns whether the control consumed the event.
   */
  private handleFollowControl(mouse: MouseInput): boolean {
    const control = this.lastFrame?.followControl
    const inside = control !== undefined
      && mouse.row === control.row && mouse.column >= control.start && mouse.column <= control.end
    if (mouse.action === 'down' && mouse.button === 'left' && inside) {
      this.followPressed = true
      return true
    }
    if (!this.followPressed) return false
    if (mouse.action === 'up') {
      this.followPressed = false
      if (inside) {
        this.selection = undefined
        this.position = LATEST
        this.requestRender()
      }
    }
    return true
  }

  private clampSelectionPoint(
    column: number,
    row: number,
    top: number,
    bottom: number,
  ): TerminalPoint {
    return {
      column: Math.max(1, Math.min(this.stdout.columns, column)),
      row: Math.max(top, Math.min(bottom, row)),
    }
  }

  private clearSelection(): void {
    if (this.selection === undefined) return
    this.selection = undefined
    this.requestRender()
  }

  /**
   * Copy the selected text.
   * @param clear - whether the highlight goes away once the text is copied.
   */
  private async copySelection(clear: boolean): Promise<void> {
    const text = selectedText(this.lastFrame?.selectionRegion, this.selection)
    if (text.trim() === '') {
      this.setNotice(messages.selectionEmpty)
      return
    }
    try {
      const copied = await copyText(text, {
        env: this.env,
        writeTerminal: (sequence) => { if (!this.stopped) this.stdout.write(sequence) },
      })
      if (clear) this.selection = undefined
      this.setNotice(copied.terminal === 'too-large'
        ? localized.selectionCopiedLocally(text.length)
        : localized.selectionCopied(text.length))
    } catch (error) {
      this.addError(error)
    }
  }

  private enterTerminal(): () => void {
    this.stdin.setRawMode(true)
    this.stdin.resume()
    // Focus reports (1004) let notifications wait until the operator looks away; the title
    // the shell set is pushed so leaving restores it.
    this.stdout.write(`${SAVE_TITLE}\u001b[?1049h\u001b[?2004h\u001b[?1004h${MOUSE_TRACKING_ON}\u001b[>1u\u001b[2J\u001b[H`)
    return () => {
      this.stdin.off('data', this.onData)
      this.stdout.off('resize', this.onResize)
      this.stdin.setRawMode(false)
      this.stdin.pause()
      if (this.titleTicker !== undefined) clearInterval(this.titleTicker)
      this.titleTicker = undefined
      this.stdout.write(`\u001b[<u${MOUSE_TRACKING_OFF}\u001b[?1004l\u001b[?2004l\u001b[?1049l${RESTORE_TITLE}`)
    }
  }

  private resolveExit: (code: number) => void = () => {}

  private stop(code: number): void {
    if (this.stopped) return
    this.stopped = true
    if (this.renderTimer !== undefined) clearTimeout(this.renderTimer)
    if (this.runningTicker !== undefined) clearInterval(this.runningTicker)
    this.runningTicker = undefined
    if (this.titleTicker !== undefined) clearInterval(this.titleTicker)
    this.titleTicker = undefined
    if (this.quotaTimer !== undefined) clearInterval(this.quotaTimer)
    this.quotaTimer = undefined
    if (this.connectionTrouble !== undefined) clearInterval(this.connectionTrouble)
    this.connectionTrouble = undefined
    this.unwatchConnection?.()
    this.followAbort?.abort()
    process.off('SIGTERM', this.onSignal)
    process.off('SIGINT', this.onSignal)
    // Tell the host this frontend is gone instead of leaving the disconnect
    // event as the only signal; the host decides whether the Session survives.
    // The Session's loops do not run while no one has it open, so they are paused first.
    this.loopRelease = this.releaseLoops()
    void this.loopRelease.finally(() => { void this.connection?.close().catch(() => {}) })
    // A stalled host close must not hold the terminal in raw mode forever. The
    // timer stays unref'd so it never keeps a finished process alive on its own.
    this.exitTimer ??= setTimeout(() => {
      this.resolveExit(code)
    }, FINAL_EXIT_GRACE_MS)
    this.exitTimer.unref()
    this.resolveExit(code)
  }

  private async dispose(): Promise<void> {
    const sessionId = this.state.sessionId
    this.terminalCleanup()
    if (sessionId !== undefined) this.stdout.write(localized.resumeSession(String(sessionId), this.command))
    // A fresh install does not have to wait for a child process to go away.
    if (this.exitTimer !== undefined) clearTimeout(this.exitTimer)
    this.followAbort?.abort()
    this.slashCatalogAbort?.abort()
    await Promise.all(this.subscriptions)
    await this.herdr.close()
    await this.loopRelease
    await this.connection?.close().catch(() => {})
    await this.hostClose().catch(() => {})
  }
}

/** Convenience callback object attached to a connected TUI. */
export function interactionHandlers(app: TuiApp): {
  readonly approval: (request: ApprovalUiRequest) => ReturnType<TuiApp['requestApproval']>
  readonly question: (request: QuestionUiRequest) => ReturnType<TuiApp['requestQuestion']>
} {
  return {
    approval: request => app.requestApproval(request),
    question: request => app.requestQuestion(request),
  }
}

/** Create one question overlay with one editor per requested question. */
export function createQuestionPrompt(
  request: QuestionUiRequest,
  resolve: QuestionPrompt['resolve'],
  reject: QuestionPrompt['reject'],
): QuestionPrompt {
  return {
    kind: 'question',
    request,
    questionIndex: 0,
    answers: [],
    progress: request.questions.map(question => ({
      question,
      index: 0,
      mode: (question.options?.length ?? 0) === 0 ? 'custom' : 'options',
      selected: new Set<string>(),
      custom: '',
    })),
    resolve,
    reject,
  }
}

/**
 * Commit the visible question answer and advance or resolve the batch.
 * @param prompt - mutable question overlay.
 * @returns true when the whole batch settled.
 */
export function commitQuestionAnswer(prompt: QuestionPrompt): boolean {
  const progress = prompt.progress[prompt.questionIndex]
  if (progress === undefined) return false
  const custom = progress.custom.trim()
  prompt.answers.push({
    id: progress.question.id,
    selected: [...progress.selected],
    ...(custom === '' ? {} : { custom }),
  })
  if (prompt.questionIndex + 1 < prompt.progress.length) {
    prompt.questionIndex += 1
    return false
  }
  prompt.resolve({ answers: prompt.answers })
  return true
}

/**
 * The terminal's own command a `/` line names, following the aliases the menu omits.
 * @param line - trimmed draft beginning with `/`.
 * @returns the canonical local command name, or undefined when the Host owns the line.
 */
export function terminalCommandName(line: string): (typeof LOCAL_COMMANDS)[number] | undefined {
  const name = slashName(line)
  return LOCAL_COMMANDS.find(command => command === name) ?? LOCAL_COMMAND_ALIASES[name]
}

/** Where one slash line goes once the terminal's own commands decline it. */
type SlashRoute =
  /** A skill gesture is ordinary prompt text: images ride the prompt to the Host pre-step. */
  | 'prompt'
  /** A Host command accepts attachments only when it declares `input.attachments`. */
  | 'command'
  /** Nothing is dispatched, so the draft and its images stay for correction. */
  | 'refuse'

/**
 * Whether the Host refused `/compact` because the agent was busy. The Host reports no code with a
 * command result, so its wording decides; any other failure is final.
 * @param execution - the command's result, if it reported one.
 * @returns true when the same line can succeed later.
 */
function compactRefusedAsBusy(execution: CommandExecution | undefined): boolean {
  return execution?.result.kind === 'error' && execution.result.text.includes('the agent is not idle')
}

/**
 * The bare name a slash line addresses.
 * @param line - the complete slash line.
 * @returns the leading token without its slash.
 */
export function slashName(line: string): string {
  return line.slice(1).split(/\s+/u, 1)[0] ?? ''
}

/**
 * Route one slash line that no terminal-local command owns. With no staged images every
 * line goes to the Host command executor; with images, only a skill (which becomes a
 * prompt) or a command declaring `input.attachments` may carry them, and any other name
 * is refused so the images are never silently dropped.
 * @param line - the complete slash line.
 * @param imageCount - staged composer images.
 * @param suggestions - the session's slash catalog, the only attachment declaration the
 * terminal can see.
 * @returns where the line goes.
 */
export function slashRoute(
  line: string,
  imageCount: number,
  suggestions: readonly SlashSuggestion[],
): SlashRoute {
  if (imageCount === 0) return 'command'
  const name = slashName(line)
  const match = suggestions.find(candidate => candidate.name === name)
  if (match?.source === 'skill') return 'prompt'
  return match?.attachments === true ? 'command' : 'refuse'
}

/**
 * Build prompt content in the canonical Web order.
 * @param text - user-entered text, possibly empty for image-only prompts.
 * @param images - images collected in the composer.
 * @returns images first, followed by non-empty text.
 */
export function buildPromptContent(
  text: string,
  images: readonly ClipboardImage[],
): readonly PromptContentPart[] {
  return [
    ...images.map(image => ({
      type: 'image' as const,
      mediaType: image.mediaType,
      data: image.data,
      name: image.name,
    })),
    ...(text.trim() === '' ? [] : [{ type: 'text' as const, text }]),
  ]
}

interface Key {
  readonly name?: string
  readonly ctrl?: boolean
  readonly meta?: boolean
  /** Cmd on macOS, the Super key elsewhere. */
  readonly super?: boolean
  readonly shift?: boolean
  readonly sequence?: string
  readonly mouse?: MouseInput
  /** Text that arrived inside a bracketed paste. */
  readonly paste?: boolean
}

interface MouseInput {
  readonly action: 'down' | 'drag' | 'up'
  readonly button: 'left' | 'middle' | 'right' | 'none'
  readonly column: number
  readonly row: number
  readonly ctrl?: boolean
  readonly meta?: boolean
  readonly shift?: boolean
}

function isNavigationSequence(sequence: string): boolean {
  return sequence.startsWith('\u001b')
}

/** Decode the key sequences the first TUI accepts from a raw terminal. */
export function decodeTerminalInput(value: string): Key[] {
  const result: Key[] = []
  let text = ''
  let pasting = false
  const flush = (): void => {
    if (text === '') return
    result.push(pasting ? { sequence: text, paste: true } : { sequence: text })
    text = ''
  }
  for (let index = 0; index < value.length;) {
    const char = value[index]
    if (char === undefined) break
    if (char === '\u001b') {
      flush()
      const rest = value.slice(index)
      const mouse = decodeMouseSequence(rest)
      if (mouse !== undefined) {
        result.push(mouse.key)
        index += mouse.length
        continue
      }
      const modified = decodeModifiedKey(rest)
      if (modified !== undefined) {
        result.push(modified.key)
        index += modified.length
        continue
      }
      const known = [
        ['\u001b[200~', { name: 'paste-start' }],
        ['\u001b[I', { name: 'focus-in' }],
        ['\u001b[O', { name: 'focus-out' }],
        ['\u001b[201~', { name: 'paste-end' }],
        ['\u001b\r', { name: 'return', meta: true }],
        ['\u001b\u007f', { name: 'backspace', meta: true }],
        ['\u001b\b', { name: 'backspace', meta: true }],
        ['\u001b[A', { name: 'up' }],
        ['\u001b[B', { name: 'down' }],
        ['\u001b[C', { name: 'right' }],
        ['\u001b[D', { name: 'left' }],
        ['\u001b[1;5C', { name: 'right', ctrl: true }],
        ['\u001b[1;5D', { name: 'left', ctrl: true }],
        ['\u001b[1;3C', { name: 'right', meta: true }],
        ['\u001b[1;3D', { name: 'left', meta: true }],
        ['\u001b[1;3A', { name: 'up', meta: true }],
        ['\u001b[1;3B', { name: 'down', meta: true }],
        ['\u001b[1;5A', { name: 'up', ctrl: true }],
        ['\u001b[1;5H', { name: 'home', ctrl: true }],
        ['\u001b[1;5F', { name: 'end', ctrl: true }],
        ['\u001b[1;5B', { name: 'down', ctrl: true }],
        ['\u001b[H', { name: 'home' }],
        ['\u001b[F', { name: 'end' }],
        ['\u001bOH', { name: 'home' }],
        ['\u001bOF', { name: 'end' }],
        ['\u001b[Z', { name: 'tab', shift: true }],
        ['\u001b[13;2u', { name: 'return', shift: true }],
        ['\u001b[13;5u', { name: 'return', ctrl: true }],
        ['\u001b[27;2;13~', { name: 'return', shift: true }],
        ['\u001b[3~', { name: 'delete' }],
        ['\u001b[5~', { name: 'pageup' }],
        ['\u001b[6~', { name: 'pagedown' }],
      ] as const
      const match = known.find(([sequence]) => rest.startsWith(sequence))
      if (match !== undefined) {
        if (match[1].name === 'paste-start') pasting = true
        if (match[1].name === 'paste-end') {
          flush()
          pasting = false
        }
        result.push(match[1])
        index += match[0].length
      } else {
        const alt = rest[1]
        if (alt !== undefined && alt !== '[' && alt !== 'O') {
          result.push({ name: alt, meta: true, sequence: rest.slice(0, 2) })
          index += 2
        } else {
          result.push({ name: 'escape' })
          index += 1
        }
      }
      continue
    }
    if (pasting) {
      text += char
      index += 1
      continue
    }
    if (char === '\r') {
      flush()
      result.push({ name: 'return' })
      index += 1
      continue
    }
    if (char === '\n') {
      flush()
      result.push({ name: 'return' })
      index += 1
      continue
    }
    if (char === '\t') {
      flush()
      result.push({ name: 'tab' })
      index += 1
      continue
    }
    if (char === '\u007f' || char === '\b') {
      flush()
      result.push({ name: 'backspace' })
      index += 1
      continue
    }
    const control = controlKey(char)
    if (control !== undefined) {
      flush()
      result.push(control)
      index += 1
      continue
    }
    text += char
    index += 1
  }
  flush()
  return result
}

function decodeMouseSequence(sequence: string): { readonly key: Key; readonly length: number } | undefined {
  const match = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])/u.exec(sequence)
  if (match === null) return undefined
  const code = Number(match[1])
  const column = Number(match[2])
  const row = Number(match[3])
  const base = code & ~(4 | 8 | 16 | 32)
  if (base === 64 || base === 65) {
    return {
      key: { name: base === 64 ? 'wheel-up' : 'wheel-down' },
      length: match[0].length,
    }
  }
  const button = base === 0 ? 'left' : base === 1 ? 'middle' : base === 2 ? 'right' : 'none'
  const action = match[4] === 'm' || base === 3 ? 'up' : (code & 32) === 0 ? 'down' : 'drag'
  return {
    key: {
      name: 'mouse',
      mouse: {
        action,
        button,
        column,
        row,
        ...(code & 4 ? { shift: true } : {}),
        ...(code & 8 ? { meta: true } : {}),
        ...(code & 16 ? { ctrl: true } : {}),
      },
    },
    length: match[0].length,
  }
}

function controlKey(char: string): Key | undefined {
  const code = char.charCodeAt(0)
  if (code < 1 || code > 26) return undefined
  return {
    name: String.fromCharCode(96 + code),
    ctrl: true,
    sequence: char,
  }
}

function decodeModifiedKey(sequence: string): { readonly key: Key; readonly length: number } | undefined {
  const kitty = /^\u001b\[(\d+)(?::\d+)?(?:;(\d+)(?::(\d+))?)?(?:;\d+)*u/u.exec(sequence)
  const xterm = /^\u001b\[27;(\d+);(\d+)(?::(\d+))?~/u.exec(sequence)
  const match = kitty ?? xterm
  if (match === null) return undefined
  const codepoint = Number(kitty === null ? match[2] : match[1])
  const modifiers = Math.max(0, Number((kitty === null ? match[1] : match[2]) ?? '1') - 1)
  const event = Number(match[3] ?? '1')
  if (!Number.isInteger(codepoint) || !Number.isFinite(modifiers)) return undefined
  const key = keyFromCodepoint(codepoint, {
    ctrl: (modifiers & 4) !== 0,
    meta: (modifiers & 2) !== 0,
    shift: (modifiers & 1) !== 0,
    ...((modifiers & 8) === 0 ? {} : { super: true }),
  })
  return { key: event === 3 ? { name: 'key-release' } : key, length: match[0].length }
}

function keyFromCodepoint(
  codepoint: number,
  modifiers: Pick<Key, 'ctrl' | 'meta' | 'shift' | 'super'>,
): Key {
  if (codepoint === 106 && modifiers.ctrl) return { name: 'return' }
  const special: Readonly<Record<number, string>> = {
    9: 'tab',
    13: 'return',
    27: 'escape',
    127: 'backspace',
  }
  const text = codepoint >= 32 ? String.fromCodePoint(codepoint) : undefined
  const name = special[codepoint] ?? text?.toLowerCase()
  return {
    ...(name === undefined ? {} : { name }),
    ...modifiers,
    ...(text === undefined || special[codepoint] !== undefined || modifiers.ctrl || modifiers.meta || modifiers.super
      ? {}
      : { sequence: text }),
  }
}

function resolveCompletion(cwd: string, fragment: string): string | undefined {
  const slash = fragment.lastIndexOf('/')
  const directoryPart = slash < 0 ? '' : fragment.slice(0, slash + 1)
  const namePart = slash < 0 ? fragment : fragment.slice(slash + 1)
  const absoluteDirectory = resolve(cwd, directoryPart === '' ? '.' : directoryPart)
  let entries: string[]
  try {
    entries = readdirSync(absoluteDirectory)
  } catch (error) {
    void error
    return undefined
  }
  const matches = entries.filter(name => name.startsWith(namePart)).sort()
  if (matches.length === 0) return undefined
  let common = matches[0] ?? ''
  for (const match of matches.slice(1)) {
    while (!match.startsWith(common)) common = common.slice(0, -1)
  }
  const candidate = `${directoryPart}${common}`
  try {
    const absolute = resolve(cwd, candidate)
    if (statSync(absolute).isDirectory()) return `${candidate}/`
  } catch (error) {
    void error
  }
  return candidate
}

/** Turn stable Host failures into terminal-readable recovery guidance. */
export function friendlyError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  if (!(error instanceof TuiError) || error.remoteCode === undefined) return error.message
  const code = error.remoteCode.toUpperCase()
  if (code.includes('QUOTA')) return `Provider quota is exhausted. ${error.message}`
  if (code.includes('RATE_LIMIT')) return `Provider rate limit reached. ${error.message}`
  if (code.includes('TIMEOUT')) return `The request timed out. ${error.message}`
  if (code.includes('TRANSPORT')) return `The model connection failed. ${error.message}`
  if (code.includes('STREAM_CLOSED')) return `The model stream closed early. ${error.message}`
  if (code.includes('EMPTY_RESPONSE')) return `The model returned no content. ${error.message}`
  return error.message
}

/** Format one model catalog for `/status` and diagnostics. */
export function catalogSummary(catalog: ModelCatalog): string {
  const choices = modelChoices(catalog)
  return choices.map(choice => `${choice.provider}/${choice.model}`).join('\n')
}

/**
 * Model picker factory kept outside the command method for tests.
 * @param catalog - host model catalog.
 * @returns a picker at the model stage, before any route is highlighted for depth.
 */
export function modelPicker(catalog: ModelCatalog): ModelPicker {
  return { kind: 'models', items: modelChoices(catalog), index: 0, stage: 'model', effortIndex: 0 }
}

/** Argument syntax of the local commands that take arguments, shown after the typed name. */
const LOCAL_COMMAND_ARGUMENTS: Partial<Record<(typeof LOCAL_COMMANDS)[number], string>> = {
  resume: '[session ID or search term]',
  rename: '<name>',
  loop: '[interval] <prompt> | pause [n] | resume [n] | stop [n]',
  memory: '[run | note <text> | off | on]',
  swarm: '[<task> | board | off]',
  export: '[zip|path]',
}

/**
 * The argument hint for a draft that is exactly one local command's name, with or without
 * trailing spaces, so the hint disappears as soon as an argument is typed.
 * @param input - the composer draft.
 * @returns the hint, or undefined when the draft is not such a command.
 */
export function commandArgumentHint(input: string): string | undefined {
  const match = /^\/(\S+) *$/u.exec(input)
  const name = match?.[1]
  if (name === undefined) return undefined
  const command = LOCAL_COMMANDS.find(candidate => candidate === name)
  return command === undefined ? undefined : LOCAL_COMMAND_ARGUMENTS[command]
}

/** Session picker factory kept outside the command method for tests. */
export function sessionPicker(items: readonly SessionSummary[]): SessionPicker {
  return { kind: 'sessions', items, index: 0 }
}
