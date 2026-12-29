/**
 * `/loop`: run one prompt again and again in the current Session, on a fixed interval or at a
 * pace the model picks, over the Host Schedule service.
 *
 * A fixed loop is one recurring Host task that ends 7 days after it starts. A self-paced loop
 * is a chain of one-shot Host tasks: each run ends with the model calling `loop_wakeup`, which
 * books the next run. Both deliver to the Session that started them and end
 * {@link LOOP_LIFETIME_MS} after they start: a fixed loop through its rrule `UNTIL`, a self-paced
 * loop through the end time its run text carries. That end, or the title prefix
 * {@link LOOP_TITLE_PREFIX}, identifies a loop task, so one the model retitled still counts.
 *
 * A loop follows its Session, not a terminal: the TUI pauses a Session's loops when it leaves the
 * Session and resumes them when it opens the Session again, deleting the ones past their end. A loop
 * paused any other way, such as with `/loop pause`, stays paused until it is resumed; the Host plugin
 * tells the two apart with an {@link AutoPauseRecord}.
 *
 * The `/loop` listing also shows the Session's other active tasks, since the model can start its
 * own recurring task with `schedule_create`. Each row's pace is read from the task's timing, not its title.
 */

import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { ScheduleCatalogEntry, ScheduleCreateRequest } from '@deepseek-ai/dsh-schedule/client'

/** Title prefix of every Host task that belongs to a `/loop`. */
export const LOOP_TITLE_PREFIX = '/loop · '
/** Title prefix of the pending run of a self-paced loop. */
export const SELF_PACED_TITLE_PREFIX = `${LOOP_TITLE_PREFIX}self-paced · `
/** The model tool that books the next run of a self-paced loop. */
export const LOOP_WAKEUP_TOOL = 'loop_wakeup'
/** Shortest wait between two self-paced runs, in seconds; also the Host's per-task delivery floor. */
export const MIN_WAKEUP_SECONDS = 60
/** Longest wait between two self-paced runs, in seconds. */
export const MAX_WAKEUP_SECONDS = 3600
/** How long a loop keeps running after it starts, in milliseconds, paused time included. */
export const LOOP_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000

/** Schedule task titles are bounded by the Host. */
const MAX_TITLE_CHARS = 120
const SECONDS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86_400 }
const LEADING_INTERVAL = /^(\d+)([smhd])(?:\s+|$)/u
const TRAILING_INTERVAL = /\s+every\s+(\d+\s*)?(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\s*$/iu

/** What one `/loop` line asks for. */
export type LoopCommand =
  | { readonly kind: 'list' }
  | { readonly kind: 'stop' | 'pause' | 'resume'; readonly which: 'all' | number }
  /** `intervalSeconds` is undefined for a self-paced loop. */
  | { readonly kind: 'start'; readonly prompt: string; readonly intervalSeconds?: number }
  | { readonly kind: 'invalid'; readonly message: string }

/**
 * Read the text after `/loop`.
 *
 * The interval is a leading token such as `5m` (units `s`, `m`, `h`, `d`) or a trailing clause
 * such as `every 2 hours`; without one the loop is self-paced. `stop`, `pause`, or `resume` alone,
 * with `all`, or with a list number acts on the Session's loops instead.
 * @param args - text after `/loop`, untrimmed.
 * @returns the parsed request.
 */
export function parseLoopCommand(args: string): LoopCommand {
  const text = args.trim()
  if (text === '') return { kind: 'list' }
  const action = /^(stop|pause|resume)(?:\s+(all|\d+))?$/iu.exec(text)
  if (action !== null) {
    const which = action[2]
    return {
      kind: (action[1] ?? '').toLowerCase() as 'stop' | 'pause' | 'resume',
      which: which === undefined || which.toLowerCase() === 'all' ? 'all' : Number(which),
    }
  }
  const leading = LEADING_INTERVAL.exec(text)
  if (leading !== null) {
    return start(text.slice(leading[0].length), Number(leading[1]) * (SECONDS[leading[2] ?? 's'] ?? 1))
  }
  const trailing = TRAILING_INTERVAL.exec(text)
  if (trailing !== null) {
    const count = trailing[1] === undefined ? 1 : Number(trailing[1].trim())
    // Every unit spelling starts with its one-letter form.
    const unit = (trailing[2] ?? 's').toLowerCase().charAt(0)
    return start(text.slice(0, trailing.index), count * (SECONDS[unit] ?? 1))
  }
  return start(text, undefined)
}

function start(prompt: string, intervalSeconds: number | undefined): LoopCommand {
  const text = prompt.trim()
  if (text === '') return { kind: 'invalid', message: 'Usage: /loop [interval] <prompt>, for example /loop 5m check the build' }
  if (text.startsWith('/')) {
    return { kind: 'invalid', message: 'A loop repeats a prompt; it cannot repeat a slash command in the TUI' }
  }
  if (intervalSeconds === undefined) return { kind: 'start', prompt: text }
  if (intervalSeconds <= 0) return { kind: 'invalid', message: 'The loop interval must be longer than zero' }
  return { kind: 'start', prompt: text, intervalSeconds }
}

/**
 * The interval a fixed loop actually uses: whole minutes, at least one, since the Host delivers
 * one task at most once a minute.
 * @param seconds - the requested interval.
 * @returns the interval in minutes.
 */
export function loopIntervalMinutes(seconds: number): number {
  return Math.max(1, Math.ceil(seconds / 60))
}

/**
 * A short label for an interval in minutes, such as `5m`, `2h`, or `1d`.
 * @param minutes - the interval.
 * @returns the label.
 */
export function intervalLabel(minutes: number): string {
  if (minutes % 1440 === 0) return `${String(minutes / 1440)}d`
  if (minutes % 60 === 0) return `${String(minutes / 60)}h`
  return `${String(minutes)}m`
}

/**
 * The Host task title of a loop: the prefix, the pace, and the start of the prompt.
 * @param pace - `every 5m` or `self-paced`.
 * @param prompt - the repeated prompt.
 * @returns a title within the Host's length bound.
 */
export function loopTitle(pace: string, prompt: string): string {
  const head = `${LOOP_TITLE_PREFIX}${pace} · `
  const summary = prompt.replace(/\s+/gu, ' ').trim()
  // The Host counts UTF-16 units; the cut still falls between code points.
  const room = MAX_TITLE_CHARS - head.length
  if (summary.length <= room) return head + summary
  let cut = ''
  for (const char of summary) {
    if (cut.length + char.length > room - 1) break
    cut += char
  }
  return `${head}${cut}…`
}

/**
 * The request that creates a fixed loop: a recurring task delivering `prompt` to `sessionId`
 * every interval after now, until 7 days from now.
 * @param prompt - the repeated prompt.
 * @param intervalSeconds - the requested interval.
 * @param sessionId - the Session that receives each run.
 * @param now - the start time in epoch milliseconds.
 * @returns the Schedule create request.
 */
export function fixedLoopRequest(prompt: string, intervalSeconds: number, sessionId: SessionId, now: number): ScheduleCreateRequest {
  const minutes = loopIntervalMinutes(intervalSeconds)
  const rrule = [
    `DTSTART:${rruleInstant(now)}`,
    `RRULE:FREQ=MINUTELY;INTERVAL=${String(minutes)};UNTIL=${rruleInstant(now + LOOP_LIFETIME_MS)}`,
  ].join('\n')
  return {
    title: loopTitle(`every ${intervalLabel(minutes)}`, prompt),
    prompt,
    timing: { kind: 'rrule', rrule },
    target: { kind: 'session', sessionId },
  }
}

/**
 * The text of one self-paced run: the prompt, then how to keep the loop going or end it, and
 * when the loop ends. The TUI sends it for the first run and `loop_wakeup` books it for every
 * later one, carrying the end time forward.
 * @param prompt - the repeated prompt.
 * @param endsAt - when the loop ends, in epoch milliseconds.
 * @returns model-visible text.
 */
export function selfPacedRunText(prompt: string, endsAt: number): string {
  return [
    prompt,
    '',
    `${RUN_NOTE} The user asked for it to repeat, so finishing this run does not end the loop.`,
    `When this run is done, call ${LOOP_WAKEUP_TOOL} with this prompt unchanged and a delay_seconds from ${String(MIN_WAKEUP_SECONDS)} to`,
    `${String(MAX_WAKEUP_SECONDS)} that fits how soon the result can change. Call it with stop: true only when the prompt names an end, such as a`,
    'condition to reach or an event to wait for, and that end has come, or when the user asks to stop.',
    'A prompt that names no end keeps repeating, however simple it is.',
    `${ENDS_AT_LABEL}${new Date(endsAt).toISOString()}.)`,
  ].join('\n')
}

const RUN_NOTE = '(This prompt runs in a /loop with no fixed interval.'
const ENDS_AT_LABEL = 'The loop ends at '

/**
 * When a loop task ends: the `UNTIL` of a fixed loop's rrule, or the end time a self-paced run
 * text carries.
 * @param entry - a Host task.
 * @returns epoch milliseconds, or undefined when the task states no end.
 */
export function loopEndsAt(entry: ScheduleCatalogEntry): number | undefined {
  if (entry.kind === 'rrule') {
    const until = /;UNTIL=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/u.exec(entry.rrule)
    if (until === null) return undefined
    const [year, month, day, hour, minute, second] = until.slice(1).map(Number)
    return Date.UTC(year ?? 0, (month ?? 1) - 1, day, hour, minute, second)
  }
  return runTextEndsAt(entry.prompt)
}

function runTextEndsAt(text: string): number | undefined {
  const index = text.lastIndexOf(ENDS_AT_LABEL)
  if (index < 0) return undefined
  const time = Date.parse(text.slice(index + ENDS_AT_LABEL.length).trimEnd().replace(/\.\)$/u, ''))
  return Number.isNaN(time) ? undefined : time
}

/**
 * Every task of one Session, in any status, that belongs to a loop: recognized by
 * {@link isLoopTask}, or listed in `owned` because this terminal created it.
 * @param catalog - every Host task.
 * @param sessionId - the Session.
 * @param owned - ids of loop tasks this terminal created.
 * @returns the loop tasks.
 */
export function loopTasks(
  catalog: readonly ScheduleCatalogEntry[], sessionId: SessionId, owned: ReadonlySet<string> = new Set(),
): ScheduleCatalogEntry[] {
  return catalog.filter(entry => entry.target.kind === 'session'
    && entry.target.sessionId === sessionId
    && (isLoopTask(entry) || owned.has(entry.id)))
}

/**
 * The repeated prompt inside a self-paced run's text, for display.
 * @param text - a run text, or any other prompt.
 * @returns the prompt alone; other text unchanged.
 */
export function promptOfRunText(text: string): string {
  const marker = text.indexOf(`\n\n${RUN_NOTE}`)
  return marker < 0 ? text : text.slice(0, marker)
}

/**
 * Every active or paused task that delivers to one Session, oldest first: what `/loop` lists,
 * pauses, resumes, and stops. The order stays the same as tasks run, so a list number keeps naming
 * the same task; a new task is listed last.
 * @param catalog - every Host task.
 * @param sessionId - the Session.
 * @returns its tasks, loops and others alike.
 */
export function sessionSchedules(catalog: readonly ScheduleCatalogEntry[], sessionId: SessionId): ScheduleCatalogEntry[] {
  return catalog
    .filter(entry => entry.status !== 'ended'
      && entry.target.kind === 'session'
      && entry.target.sessionId === sessionId)
    .sort((left, right) => startedAt(left) - startedAt(right) || left.id.localeCompare(right.id))
}

/**
 * When a task's loop or schedule started. A self-paced loop books a new task for every run, so its
 * start is read from the end time its runs carry forward; any other task started when it was created.
 */
function startedAt(entry: ScheduleCatalogEntry): number {
  const endsAt = isSelfPacedTask(entry) ? loopEndsAt(entry) : undefined
  if (endsAt !== undefined) return endsAt - LOOP_LIFETIME_MS
  return Date.parse(entry.createdAt ?? entry.scheduledAt)
}

/**
 * Whether a task belongs to another Session, so the model of this one must not see or change it.
 * A `/loop` belongs to the Session it delivers to, even when another Session has edited it. Any other
 * task that delivers to another Session stays reachable from the Sessions Schedule records as involved,
 * such as the one that created it. A task that opens a new Session belongs to no Session.
 * @param entry - a Host task.
 * @param sessionId - the calling Session.
 * @returns true when the task is out of reach.
 */
export function isForeignTask(entry: ScheduleCatalogEntry, sessionId: SessionId): boolean {
  if (entry.target.kind !== 'session' || entry.target.sessionId === sessionId) return false
  return isLoopTask(entry) || !entry.involvedSessionIds.includes(sessionId)
}

/**
 * The active or paused loop tasks of one Session, oldest first.
 * @param catalog - every Host task.
 * @param sessionId - the Session.
 * @returns its loop tasks.
 */
export function sessionLoops(catalog: readonly ScheduleCatalogEntry[], sessionId: SessionId): ScheduleCatalogEntry[] {
  return sessionSchedules(catalog, sessionId).filter(isLoopTask)
}

/**
 * Whether a task belongs to a `/loop`, by its title prefix, its self-paced run text, or an rrule
 * that ends exactly {@link LOOP_LIFETIME_MS} after it starts.
 * @param entry - a Host task.
 * @returns true for a loop task, also after the model retitled it.
 */
export function isLoopTask(entry: ScheduleCatalogEntry): boolean {
  if (entry.title.startsWith(LOOP_TITLE_PREFIX) || isSelfPacedTask(entry)) return true
  if (entry.kind !== 'rrule') return false
  const start = /^DTSTART:(\d{8}T\d{6}Z)$/mu.exec(entry.rrule)?.[1]
  const endsAt = loopEndsAt(entry)
  return start !== undefined && endsAt !== undefined && start === rruleInstant(endsAt - LOOP_LIFETIME_MS)
}

/**
 * How often a task runs, read from its timing: `self-paced`, `once`, `every 15m`, `daily 09:00`,
 * and so on. An rrule other than a plain secondly to daily interval reads as `rrule`.
 * @param entry - a Host task.
 * @returns the pace label.
 */
export function schedulePace(entry: ScheduleCatalogEntry): string {
  if (isSelfPacedTask(entry)) return 'self-paced'
  switch (entry.kind) {
    case 'after':
    case 'at':
      return 'once'
    case 'every':
      return `every ${durationLabel(entry.everySeconds)}`
    case 'daily':
      return `daily ${entry.time}`
    case 'weekly':
      return `weekly ${entry.time}`
    case 'cron':
      return `cron ${entry.expression}`
    case 'rrule': {
      const seconds = recurrenceSeconds(entry)
      return seconds === undefined ? 'rrule' : `every ${durationLabel(seconds)}`
    }
  }
}

/** The interval of a plain secondly to daily rrule, or undefined for any other timing. */
function recurrenceSeconds(entry: ScheduleCatalogEntry): number | undefined {
  if (entry.kind !== 'rrule') return undefined
  const rule = /(?:^|\n)RRULE:(.*)$/mu.exec(entry.rrule)?.[1] ?? ''
  const unit = RRULE_UNIT_SECONDS[/(?:^|;)FREQ=([A-Z]+)/u.exec(rule)?.[1] ?? '']
  return unit === undefined ? undefined : unit * Number(/(?:^|;)INTERVAL=(\d+)/u.exec(rule)?.[1] ?? '1')
}

/**
 * Whether a task runs more than once.
 * @param entry - a Host task.
 * @returns false for a one-shot task, including an rrule limited to one run.
 */
export function isRepeatingTask(entry: ScheduleCatalogEntry): boolean {
  if (entry.kind === 'after' || entry.kind === 'at') return false
  return entry.kind !== 'rrule' || !/;COUNT=1(?:;|$)/mu.test(entry.rrule)
}

const RRULE_UNIT_SECONDS: Readonly<Record<string, number>> = { SECONDLY: 1, MINUTELY: 60, HOURLY: 3600, DAILY: 86_400 }

function durationLabel(seconds: number): string {
  if (seconds % 86_400 === 0) return `${String(seconds / 86_400)}d`
  if (seconds % 3600 === 0) return `${String(seconds / 3600)}h`
  if (seconds % 60 === 0) return `${String(seconds / 60)}m`
  return `${String(seconds)}s`
}

/**
 * One line per task for `/loop`, numbered for `/loop pause`, `resume`, and `stop`. A `/loop` task shows `loop` and
 * its prompt summary; any other task shows `schedule` and its own title.
 * @param entries - the Session's tasks, in list order.
 * @param now - the current time in epoch milliseconds.
 * @returns the listing.
 */
export function describeLoops(entries: readonly ScheduleCatalogEntry[], now: number): string {
  if (entries.length === 0) return 'No loops or scheduled tasks in this session. Start a loop with /loop [interval] <prompt>'
  return [
    ...entries.map((entry, index) => {
      const loop = isLoopTask(entry)
      // A loop title repeats the pace it started with; the pace shown is read from the timing.
      const name = loop ? entry.title.replace(/^\/loop · [^·]+ · /u, '') : entry.title
      const next = entry.status === 'paused' ? 'paused' : `next run ${untilLabel(Date.parse(entry.scheduledAt) - now)}`
      return `${String(index + 1)}. [${loop ? 'loop' : 'schedule'}] ${schedulePace(entry)} · ${name}  (${next})`
    }),
    '',
    '/loop pause <n>, /loop resume <n>, and /loop stop <n> act on one; without a number, on all',
  ].join('\n')
}

function untilLabel(ms: number): string {
  if (ms <= 0) return 'now'
  const minutes = Math.ceil(ms / 60_000)
  if (minutes < 60) return `in ${String(minutes)}m`
  const hours = Math.floor(minutes / 60)
  return `in ${String(hours)}h${minutes % 60 === 0 ? '' : `${String(minutes % 60)}m`}`
}

/**
 * The prompt a scheduled message carries, for the transcript. Schedule frames a delivery as
 * `[SCHEDULE REMINDER]` with a `reminder_prompt_json:` line, or as a batch with `reminders_json:`.
 * @param text - the delivered message text.
 * @returns the prompts it carries, or undefined when the text is not a schedule framing.
 */
export function scheduledPrompts(text: string): string[] | undefined {
  return framedPrompts(text)?.map(promptOfRunText)
}

/**
 * The self-paced run a delivered message starts: the text the TUI sent for the first run, or the
 * Schedule reminder of a later one.
 * @param text - a user message.
 * @returns the loop it belongs to, or undefined when the message starts no self-paced run.
 */
export function selfPacedRunOf(text: string): SelfPacedRun | undefined {
  for (const run of (framedPrompts(text) ?? [text]).reverse()) {
    const prompt = promptOfRunText(run)
    const endsAt = prompt === run ? undefined : runTextEndsAt(run)
    if (endsAt !== undefined) return { prompt: prompt.trim(), endsAt }
  }
  return undefined
}

/** The prompts of a Schedule framing as booked, including the note of a self-paced run. */
function framedPrompts(text: string): string[] | undefined {
  const lines = text.split('\n')
  if (lines[0] === '[SCHEDULE REMINDER]') {
    const prompt = framedJson(lines, 'reminder_prompt_json: ')
    return typeof prompt === 'string' ? [prompt] : undefined
  }
  if (lines[0] === '[SCHEDULE REMINDER BATCH]') {
    const items = framedJson(lines, 'reminders_json: ')
    if (!Array.isArray(items)) return undefined
    return items.flatMap((item: unknown) => {
      if (typeof item !== 'object' || item === null || !('reminder_prompt' in item)) return []
      const prompt = item.reminder_prompt
      return typeof prompt === 'string' ? [prompt] : []
    })
  }
  return undefined
}

function framedJson(lines: readonly string[], label: string): unknown {
  const line = lines.find(item => item.startsWith(label))
  if (line === undefined) return undefined
  try {
    return JSON.parse(line.slice(label.length))
  } catch (error) {
    // Malformed framing JSON reads as no prompt; the transcript then shows nothing for it.
    void error
    return undefined
  }
}

/**
 * An RFC 5545 UTC date-time, whole seconds: `20261207T030405Z`.
 * @param ms - epoch milliseconds.
 * @returns the instant.
 */
function rruleInstant(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '')
}

/** The Host command, registered by the `loop_wakeup` plugin, through which the TUI edits a Session's loop tasks. */
export const LOOP_COMMAND = 'tui-loop'
/** Error text of {@link LOOP_COMMAND} for input it does not know. */
export const INVALID_LOOP_REQUEST = 'invalid tui-loop request'
/** What the TUI steers into a running self-paced run when the user stops its loop. */
export const LOOP_STOPPED_STEER = 'The user stopped /loop. Do not call loop_wakeup again; finish this run without booking another.'

/**
 * Schedule writes the loop lifecycle needs. The Host command implements them as the receiving
 * Session, so Schedule sends that Session no change notice; the TUI's fallback uses the Remote.
 */
export interface LoopScheduleApi {
  /** @returns every Host task. */
  catalog(): Promise<readonly ScheduleCatalogEntry[]>
  /**
   * @param request - the task to create.
   * @returns the stored task.
   */
  create(request: ScheduleCreateRequest): Promise<ScheduleCatalogEntry>
  /**
   * @param id - the task.
   * @param active - false pauses, true resumes.
   */
  setActive(id: ScheduleCatalogEntry['id'], active: boolean): Promise<void>
  /** @param id - the task to delete. */
  remove(id: ScheduleCatalogEntry['id']): Promise<void>
}

/**
 * {@link LoopScheduleApi} over the Remote Schedule methods. Schedule then sends the Session a
 * change notice for each write.
 * @param remote - Remote Schedule methods.
 * @param remote.scheduleCatalog - lists every task.
 * @param remote.createSchedule - creates a task.
 * @param remote.setScheduleActive - pauses or resumes a task.
 * @param remote.deleteSchedule - deletes a task.
 * @returns the writes.
 */
export function remoteLoopApi(remote: {
  scheduleCatalog(): Promise<readonly ScheduleCatalogEntry[]>
  createSchedule(request: ScheduleCreateRequest): Promise<ScheduleCatalogEntry>
  setScheduleActive(id: ScheduleCatalogEntry['id'], active: boolean): Promise<void>
  deleteSchedule(id: ScheduleCatalogEntry['id']): Promise<void>
}): LoopScheduleApi {
  return {
    catalog: () => remote.scheduleCatalog(),
    create: request => remote.createSchedule(request),
    setActive: (id, active) => remote.setScheduleActive(id, active),
    remove: id => remote.deleteSchedule(id),
  }
}

/** One delivered run of a self-paced loop. */
export interface SelfPacedRun {
  readonly prompt: string
  /** When the loop ends, in epoch milliseconds. */
  readonly endsAt: number
}

/** What the `delete` request of {@link LOOP_COMMAND} reports. */
export interface LoopDeleteResult {
  /** Whether a self-paced run is still at work or queued, and can book the next one. */
  readonly inFlight: boolean
}

/** What resuming a Session's loops did. */
export interface LoopResumeResult {
  /** Loops that run in the Session now. */
  readonly running: number
  /** Paused loops Schedule did not resume; they stay paused. */
  readonly failed: number
  /** Loops left paused because something other than leaving the Session paused them. */
  readonly paused: number
}

/** What pausing chosen tasks did. */
export interface LoopHoldResult {
  /** Tasks that ran and are paused now, counting a self-paced run still at work. */
  readonly paused: number
  /** Whether opening the Session again leaves the loops paused; false without a current Host plugin. */
  readonly kept: boolean
}

/** What resuming chosen tasks did. */
export interface LoopReleaseResult {
  /** Tasks that run now. */
  readonly running: number
  /** Tasks Schedule did not resume; they stay paused. */
  readonly failed: number
  /** Loops deleted because their 7 days are over. */
  readonly ended: number
}

/** The loop tasks of one Session that were paused because the TUI left it, so opening it resumes only those. */
export interface AutoPauseRecord {
  /** @returns the recorded task ids. */
  ids(): readonly string[]
  /** @param ids - the task ids to record in place of the current ones. */
  replace(ids: readonly string[]): Promise<void>
}

/** One request of the {@link LOOP_COMMAND} Host command, always about the receiving Session. */
export type LoopCommandRequest =
  | { readonly op: 'create'; readonly request: ScheduleCreateRequest }
  | { readonly op: 'delete'; readonly ids: readonly string[] }
  | { readonly op: 'pause'; readonly owned: readonly string[] }
  | { readonly op: 'resume'; readonly owned: readonly string[] }
  /** Pause the tasks with these ids; `all` also holds a self-paced run at work, which has no active task. */
  | { readonly op: 'hold'; readonly ids: readonly string[]; readonly all: boolean }
  /** Resume the tasks with these ids. */
  | { readonly op: 'release'; readonly ids: readonly string[] }

/**
 * Pause the loops of a Session the TUI is leaving. When a self-paced run is in flight and has
 * booked nothing yet, a paused run is booked in its place; `loop_wakeup` then keeps the run it
 * books paused too.
 * @param api - Schedule writes.
 * @param sessionId - the Session being left.
 * @param owned - ids of loop tasks this terminal created.
 * @param inFlight - the delivered self-paced run that has not called `loop_wakeup` yet, if any.
 * @param record - receives the ids of the loops this pauses.
 */
export async function pauseSessionLoops(
  api: LoopScheduleApi, sessionId: SessionId, owned: ReadonlySet<string>, inFlight?: SelfPacedRun, record?: AutoPauseRecord,
): Promise<void> {
  const tasks = loopTasks(await api.catalog(), sessionId, owned)
  const active = tasks.filter(item => item.status === 'active').map(item => item.id)
  // Recorded first: a loop recorded but still active is harmless, one paused but unrecorded would not resume.
  await record?.replace([...new Set([...record.ids(), ...active])])
  for (const id of active) await api.setActive(id, false)
  const standIn = await bookPausedRun(api, sessionId, tasks, inFlight)
  if (standIn !== undefined) await record?.replace([...record.ids(), standIn])
}

/**
 * Book a paused run in place of a self-paced run at work, so the run it books itself stays paused.
 * @returns the booked task, or undefined when no run is at work, a run is already booked, or the loop is ending.
 */
async function bookPausedRun(
  api: LoopScheduleApi, sessionId: SessionId, tasks: readonly ScheduleCatalogEntry[], inFlight: SelfPacedRun | undefined,
): Promise<ScheduleCatalogEntry['id'] | undefined> {
  if (inFlight === undefined || tasks.some(item => isSelfPacedTask(item) && item.status !== 'ended')) return undefined
  if (!fitsBeforeEnd(inFlight.endsAt, MIN_WAKEUP_SECONDS)) return undefined
  const task = await api.create(selfPacedRunRequest(inFlight, sessionId, MIN_WAKEUP_SECONDS))
  await api.setActive(task.id, false)
  return task.id
}

/**
 * Pause chosen tasks of a Session until they are resumed: `/loop pause`.
 * @param api - Schedule writes.
 * @param sessionId - the Session.
 * @param ids - the tasks to pause; ids of other Sessions' tasks are ignored.
 * @param inFlight - a self-paced run at work to hold too, if any.
 * @returns how many tasks ran and are paused now.
 */
export async function holdTasks(
  api: LoopScheduleApi, sessionId: SessionId, ids: readonly string[], inFlight?: SelfPacedRun,
): Promise<number> {
  const tasks = sessionSchedules(await api.catalog(), sessionId)
  const active = tasks.filter(item => item.status === 'active' && ids.includes(item.id))
  for (const entry of active) await api.setActive(entry.id, false)
  return active.length + (await bookPausedRun(api, sessionId, tasks, inFlight) === undefined ? 0 : 1)
}

/**
 * Resume chosen paused tasks of a Session: `/loop resume`. A loop past its 7-day end is deleted.
 * @param api - Schedule writes.
 * @param sessionId - the Session.
 * @param ids - the tasks to resume; ids of other Sessions' tasks are ignored.
 * @param inFlight - the delivered self-paced run that has not called `loop_wakeup` yet, if any.
 * @returns what happened to them.
 */
export async function releaseTasks(
  api: LoopScheduleApi, sessionId: SessionId, ids: readonly string[], inFlight?: SelfPacedRun,
): Promise<LoopReleaseResult> {
  let running = 0
  let failed = 0
  let ended = 0
  const paused = sessionSchedules(await api.catalog(), sessionId).filter(item => item.status === 'paused' && ids.includes(item.id))
  for (const entry of paused) {
    try {
      if (!isLoopTask(entry)) await api.setActive(entry.id, true)
      else if (!await resumeLoopTask(api, sessionId, entry, inFlight)) {
        ended++
        continue
      }
      running++
    } catch (error) {
      // Counted for the caller; the task stays paused and /loop lists it.
      void error
      failed++
    }
  }
  return { running, failed, ended }
}

/**
 * Whether a run booked now is delivered before its loop ends.
 * @param endsAt - when the loop ends, in epoch milliseconds.
 * @param delaySeconds - the wait before the run.
 * @returns false when the run would come at or after the end.
 */
export function fitsBeforeEnd(endsAt: number, delaySeconds: number): boolean {
  return Date.now() + delaySeconds * 1000 < endsAt
}

/**
 * The request that books the next run of a self-paced loop.
 * @param run - the loop's prompt and end time.
 * @param sessionId - the Session that receives the run.
 * @param delaySeconds - the wait before it.
 * @returns the Schedule create request.
 */
export function selfPacedRunRequest(run: SelfPacedRun, sessionId: SessionId, delaySeconds: number): ScheduleCreateRequest {
  return {
    title: loopTitle('self-paced', run.prompt),
    prompt: selfPacedRunText(run.prompt, run.endsAt),
    timing: { kind: 'after', after_seconds: delaySeconds },
    target: { kind: 'session', sessionId },
  }
}

/**
 * Resume the loops paused because the TUI left the Session, and delete the ones that ended or are
 * past their 7-day end. A loop that cannot be resumed stays paused and does not keep the others from
 * resuming.
 * @param api - Schedule writes.
 * @param sessionId - the Session being opened.
 * @param owned - ids of loop tasks this terminal created.
 * @param inFlight - the delivered self-paced run that has not called `loop_wakeup` yet, if any.
 * @param record - the loops leaving had paused, reduced to the ones that could not be resumed;
 * without it every paused loop is resumed.
 * @returns how many loops run in the Session now, could not be resumed, and were left paused.
 */
export async function resumeSessionLoops(
  api: LoopScheduleApi, sessionId: SessionId, owned: ReadonlySet<string>, inFlight?: SelfPacedRun, record?: AutoPauseRecord,
): Promise<LoopResumeResult> {
  let running = 0
  let paused = 0
  const failed: string[] = []
  const autoPaused = record?.ids()
  for (const entry of loopTasks(await api.catalog(), sessionId, owned)) {
    const endsAt = loopEndsAt(entry)
    const over = endsAt !== undefined && endsAt <= Date.now()
    if (entry.status === 'paused' && !over && autoPaused?.includes(entry.id) === false) {
      paused++
      continue
    }
    try {
      if (await resumeLoopTask(api, sessionId, entry, inFlight)) running++
    } catch (error) {
      // Counted for the caller; the task stays paused and /loop lists it.
      void error
      failed.push(entry.id)
    }
  }
  await record?.replace(failed)
  return { running, failed: failed.length, paused }
}

/** Resume one loop task or delete it when its loop is over; returns whether the loop runs. */
async function resumeLoopTask(
  api: LoopScheduleApi, sessionId: SessionId, entry: ScheduleCatalogEntry, inFlight: SelfPacedRun | undefined,
): Promise<boolean> {
  const now = Date.now()
  const endsAt = loopEndsAt(entry)
  if (entry.status === 'ended' || (endsAt !== undefined && endsAt <= now)) {
    await api.remove(entry.id)
    return false
  }
  if (entry.status !== 'paused') return true
  if (inFlight !== undefined && isSelfPacedTask(entry)) {
    // The run still at work books the next one; resuming this stand-in would deliver beside it.
    await api.remove(entry.id)
    return true
  }
  if ((entry.kind === 'after' || entry.kind === 'at') && Date.parse(entry.scheduledAt) <= now) {
    // Schedule does not resume a one-shot task whose time passed while it was paused.
    const due = endsAt === undefined || fitsBeforeEnd(endsAt, MIN_WAKEUP_SECONDS)
    if (due) {
      await api.create({
        title: entry.title,
        prompt: entry.prompt,
        timing: { kind: 'after', after_seconds: MIN_WAKEUP_SECONDS },
        target: { kind: 'session', sessionId },
      })
    }
    await api.remove(entry.id)
    return due
  }
  try {
    await api.setActive(entry.id, true)
  } catch (error) {
    const interval = recurrenceSeconds(entry)
    if (endsAt === undefined || interval === undefined || fitsBeforeEnd(endsAt, interval)) throw error
    // Less than one interval is left and Schedule found no run in it: the loop is over.
    await api.remove(entry.id)
    return false
  }
  return true
}

/**
 * Read one {@link LOOP_COMMAND} request from its JSON input.
 * @param text - the command input.
 * @returns the request, or undefined when the input is not one.
 */
export function parseLoopCommandRequest(text: string): LoopCommandRequest | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    // Input that is not JSON is not a request; the command reports it as invalid.
    void error
    return undefined
  }
  if (typeof value !== 'object' || value === null || !('op' in value)) return undefined
  const strings = (items: unknown): items is string[] => Array.isArray(items) && items.every(item => typeof item === 'string')
  switch (value.op) {
    case 'create':
      return 'request' in value && typeof value.request === 'object' && value.request !== null
        ? { op: 'create', request: value.request as ScheduleCreateRequest }
        : undefined
    case 'delete':
      return 'ids' in value && strings(value.ids) ? { op: 'delete', ids: value.ids } : undefined
    case 'resume':
      return 'owned' in value && strings(value.owned) ? { op: 'resume', owned: value.owned } : undefined
    case 'pause':
      return 'owned' in value && strings(value.owned) ? { op: 'pause', owned: value.owned } : undefined
    case 'hold':
      return 'ids' in value && strings(value.ids) && 'all' in value && typeof value.all === 'boolean'
        ? { op: 'hold', ids: value.ids, all: value.all }
        : undefined
    case 'release':
      return 'ids' in value && strings(value.ids) ? { op: 'release', ids: value.ids } : undefined
    default:
      return undefined
  }
}

/**
 * Whether a task is a link of a self-paced loop.
 * @param entry - a Host task.
 * @returns true for a task titled as a self-paced loop run or carrying the run text of one.
 */
export function isSelfPacedTask(entry: ScheduleCatalogEntry): boolean {
  return entry.title.startsWith(SELF_PACED_TITLE_PREFIX) || promptOfRunText(entry.prompt) !== entry.prompt
}
