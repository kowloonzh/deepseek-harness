/**
 * What the TUI and its swarm Host plugin share: the Host command behind `/swarm`, its requests,
 * and the board it answers with.
 *
 * Swarm mode belongs to one Session. While it is on, the plugin (`host/swarm.ts`) tells the
 * Session's root agent to coordinate subagents instead of doing the work itself. It stays on,
 * across resume and Host restarts, until `/swarm off`.
 */

/** The Host command behind `/swarm`; the TUI hides it from menus and the transcript. */
export const SWARM_COMMAND = 'tui-swarm'

/** Key of the Session projection holding whether swarm mode is on. */
export const SWARM_PROJECTION = 'tuiSwarm'

/** Argument of {@link SWARM_COMMAND}: switch the mode, or read the board. */
export type SwarmCommandRequest = 'on' | 'off' | 'board'

/** One subagent of the Session. */
export interface SwarmMember {
  readonly name: string
  /** `running` while a turn executes, `idle` otherwise; `unreadable` when its record cannot be read. */
  readonly status: 'running' | 'idle' | 'unreadable'
  readonly description?: string | undefined
}

/** One task of the Session's shared task board. */
export interface SwarmTask {
  readonly subject: string
  readonly status: 'pending' | 'in_progress' | 'completed'
  readonly owner?: string | undefined
  /** Whether a pending task still waits for another one. */
  readonly blocked: boolean
}

/** What {@link SWARM_COMMAND} answers with, as JSON. */
export interface SwarmBoard {
  readonly on: boolean
  /** Subagents running now and the most that can run at once. */
  readonly running: number
  readonly limit: number
  readonly members: readonly SwarmMember[]
  /** Undefined while Agent Teams, which owns the shared task board, is off or missing. */
  readonly tasks?: readonly SwarmTask[] | undefined
}

/** One `/swarm` line: a request for the Host, or a task that also turns the mode on. */
export type SwarmLine =
  | { readonly kind: 'request'; readonly request: SwarmCommandRequest }
  | { readonly kind: 'task'; readonly task: string }

/**
 * Parse the argument text of `/swarm`. Without arguments it turns the mode on.
 * @param text - what follows `/swarm`.
 * @returns the request or the task.
 */
export function parseSwarmArguments(text: string): SwarmLine {
  const trimmed = text.trim()
  if (trimmed === '') return { kind: 'request', request: 'on' }
  const request = parseSwarmCommandRequest(trimmed)
  return request === undefined ? { kind: 'task', task: trimmed } : { kind: 'request', request }
}

/**
 * Read a request the Host command received.
 * @param text - the command's raw input.
 * @returns the request, or undefined when it is not one.
 */
export function parseSwarmCommandRequest(text: string): SwarmCommandRequest | undefined {
  const trimmed = text.trim()
  return trimmed === 'on' || trimmed === 'off' || trimmed === 'board' ? trimmed : undefined
}

const TASK_MARKS = { completed: '[x]', in_progress: '[>]', pending: '[ ]' } as const

/**
 * The board as transcript text: members with their state, then tasks with their progress.
 * @param board - the Host's answer.
 * @returns the text, one line per member and task.
 */
export function describeSwarmBoard(board: SwarmBoard): string {
  const lines = [
    `Swarm: ${board.on ? 'on' : 'off'} · ${String(board.running)}/${String(board.limit)} subagents running`,
    board.members.length === 0 ? 'Members: none yet' : 'Members:',
    ...board.members.map(member =>
      `  ${member.name} · ${member.status}${member.description === undefined ? '' : ` · ${member.description}`}`),
  ]
  const tasks = board.tasks
  if (tasks === undefined) return lines.join('\n')
  if (tasks.length === 0) return [...lines, 'Tasks: none yet'].join('\n')
  const done = tasks.filter(task => task.status === 'completed').length
  return [
    ...lines,
    `Tasks: ${String(done)}/${String(tasks.length)} completed`,
    ...tasks.map((task) => {
      const owner = task.owner === undefined ? '' : ` · ${task.owner}`
      return `  ${TASK_MARKS[task.status]} ${task.subject}${owner}${task.blocked ? ' · blocked' : ''}`
    }),
  ].join('\n')
}
