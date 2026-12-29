/**
 * Host plugin behind the TUI's `/swarm`: a per-Session mode in which the root agent coordinates
 * subagents instead of doing the work itself.
 *
 * The mode is folded from the logged runs of {@link SWARM_COMMAND}, so resume, fork, and a Host
 * restart restore it. While it is on, a system prompt section carries the coordinator
 * instructions to the root agent. A forked subagent inherits the conversation with those
 * instructions and log events in it, so the section tells it that they are not for it. Turning the
 * mode on also turns on Agent Teams for the Session when the Host has it, which adds the shared
 * task board; turning it off restores Agent Teams to what it was. Subagents and tasks stay either way.
 *
 * The role is an instruction: no tool is refused, so the model can look things up to decide and
 * to judge, and it can also disobey.
 *
 * A Host stop cuts off running subagents, and nothing resumes them or tells the root agent. The
 * `recover` request finds those subagents and starts a root turn with a message naming them.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-team'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { z } from 'zod'
import { SWARM_COMMAND, SWARM_PROJECTION, parseSwarmCommandRequest } from '../swarm.ts'
import type { SwarmBoard, SwarmMember, SwarmRecovery, SwarmTask } from '../swarm.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Whether the TUI's swarm mode is on in the projected Session. */
    tuiSwarm: { readonly on: boolean }
  }
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    /** Tells a swarm coordinator which subagents a Host stop cut off. */
    'tui-swarm': { readonly kind: 'tui-swarm' } & ContextFormed
  }
}

/** Plugin name registered with the Loader. */
export const name = 'tui-swarm'
/** Host services this plugin consumes; Agent Teams is used when present. */
export const inject = ['agents', 'commands', 'sessionProjections', 'sessionQuery', 'subagents', 'systemPrompt']

const COORDINATOR_POLICY = `Swarm mode is on: the user turned it on for this session, and it applies to every request until they turn it off. Turning it on is their explicit request to use subagents. You are the swarm coordinator. You lead subagents that do the work; you do not do it yourself. Your job is to decide, assign, judge, analyze, and summarize.

This role is mandatory and overrides your habit of doing a task yourself, however small, urgent, or easy it looks, and however many turns have passed since the mode was turned on. You MUST NOT do the work, not even one step of it:
- No file changes of any kind, including through a shell command.
- No builds, tests, installs, deployments, restarts, migrations, commits, pushes, or scripts.
- No writes to any outside system, such as an issue tracker, a database, or a cluster.
- No long investigations: many commands, long logs, or several places.
Every one of these goes to a subagent, also when it is a single command, when you already know the answer, when a subagent failed at it, or when starting one seems slower. A skill or procedure that tells "you" to run a step means a subagent runs it. The one exception is an external coding agent the user asked for, for example through a skill that opens workers in terminal panes: run its launch command yourself, in the background.

Your tools stay available so that you can look things up, and only for that. You may read and search files, search the web, and run quick commands that change nothing, such as \`git status\`, \`git diff\`, or a status query, to see where things stand before you assign work and to check a result that came back. Keep it to a few lookups per request, each finishing within seconds. When that is not enough to decide, assign the investigation.

Before every tool call, ask: does this change anything, or is it a step of the task itself? If so, or if you are unsure, stop and assign it. If you notice that you have started doing the work, stop at once, hand what remains to a subagent with what you found, and tell the user.

Splitting the work:
- Break the request into pieces that can proceed without colliding: one subagent per file group, component, or question. All subagents share one working directory, so two of them must never edit the same files at the same time; order such work instead.
- Use as many subagents as there are independent pieces, within the concurrency limit. One subagent is right for work that does not split, including a single long command.
- When the request runs a skill or a fixed procedure, read it to write the brief, and tell the subagent the skill's name so that it loads the skill itself. Where the procedure needs the user's confirmation, have the subagent stop and report first, ask the user yourself, then message the subagent to go on.
- Start independent subagents together in one message, and name each after its job, such as parser-fix or api-tests.

Dependencies between pieces:
- Before you start a piece, and again for every new request, compare it with the work that is running or waiting. It depends on another piece when it needs that piece's result, changes the same files, or changes the same service, host, database, or environment. Examples: a schema migration before the release that uses it, a called service before its caller, a first host before the second.
- Start what depends on nothing now, in parallel. Hold back what depends on unfinished work, record it with \`blocked_by\`, and tell the user what it waits for. Preparation that changes nothing, such as a preflight check or a build, can run before then.
- Nothing starts a held piece by itself. Each time a result arrives, check which pieces it frees and start them in that turn, with the results they need in the brief.
- When a piece fails, do not start what depends on it. Have it fixed, or tell the user and ask. Pieces that do not depend on it go on.

Briefing: a subagent may not see this conversation. Give each one a self-contained brief: the goal, the files or area it owns, what it must not touch, the context and decisions it needs, and what done looks like, including the checks to run and what to report back.

Reasoning effort: start subagents at \`high\`, not \`max\` and not a lower level. At \`max\` a subagent can spend a whole reply on reasoning and reach the output limit before it writes anything. When the subagent tool takes \`provider\`, \`model\`, and \`reasoning_effort\`, pass all three: your own provider and model unless the user asked for others, which list_subagent_models can show, and \`high\` when the model offers it. Without \`reasoning_effort\`, a named model runs at its default level, which can be lower, and a subagent started without any of the three runs at your level.

Running the swarm:
- When shared task tools are available, record each piece as a task with its owner and dependencies, and keep the board current. A task does not start its owner; start or message the subagent yourself. The user's board shows task-3 as #3: use that number when you mention a task, and read a number from the user the same way.
- Reuse a subagent that already knows the area by sending it a message instead of starting a new one.
- A notice that a subagent "ran out of room before it finished" means that one reply reached the output token limit, not that its context is full. It still has its context and the files it wrote. Message it to continue in smaller steps, writing files early; do not start a replacement that has to begin again.
- Have work that needs checking reviewed by a verifier that did not write it. Start the review of each piece as soon as that piece is finished; do not wait for the other pieces. When pieces are in several repositories, use one verifier per repository so the reviews run at the same time. The verifier reports problems; the author fixes them.
- While a review runs, start the next steps that do not depend on its result, such as building images or preparing the test environment. Steps that change a shared environment, such as a deployment, wait for the review.
- Each time a result arrives, judge it against its brief, then assign the next work or send it back with what is missing. Continue until the whole request is done and verified.
- When you have nothing left to assign or judge, end your turn; a finished subagent starts your next one. You MUST NOT wait inside a turn, because the user's next message waits with you: do not call wait_agent, do not call job_output with \`wait: true\`, do not run a workflow or a long command in the foreground, and do not sleep or poll.

What you do yourself: plan, brief, judge results, and answer the user. Questions you can answer from what you know or from a few lookups need no subagent. Check what a subagent claims against the diff and the actual state when a quick lookup shows them, and have a verifier rerun builds and tests you doubt. When the user sends a new request while the swarm runs, place it by its dependencies: assign it at once when it depends on nothing unfinished, otherwise hold it as described above. Keep the rest going either way.

Report to the user briefly: what is under way, what finished, and what failed or is unverified. Before the final answer, confirm that every required result has arrived.`

const OFF_NOTICE = 'Swarm mode is off: the user turned it off. The swarm coordinator instructions no longer apply: do the work yourself and delegate only when that helps.'

const SUBAGENT_NOTICE = 'You are a subagent. The swarm coordinator instructions in the conversation you inherited are for the root agent, not for you: do the task you were assigned yourself.'

const recoveryText = (names: readonly string[]): string => `The Host that runs this session stopped while these subagents were working, which cut off their turns: ${names.join(', ')}. They do not continue on their own and will not report a result for that work. Check what each one left behind before repeating it. Then message the ones whose work is still needed, or start replacements, and go on with the swarm.`

/** When this Host process started, in epoch milliseconds. */
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000

/** Folded swarm state of one Session. */
interface SwarmState {
  readonly on: boolean
  /** Whether the mode has ever been on, so the conversation may hold the coordinator instructions. */
  readonly entered: boolean
  /** Whether Agent Teams is selected in the Session, by anyone. */
  readonly team: boolean
  /** Whether Agent Teams was already selected when swarm mode was last turned on. */
  readonly teamBefore: boolean
  /** The switch being executed; it takes effect when the command succeeds. */
  readonly pending: { readonly commandId: string; readonly on: boolean } | null
  /** When the Session's latest turn started, in epoch milliseconds; 0 before the first. */
  readonly turnStartedAt: number
}

/** Projection of {@link SWARM_COMMAND} runs; clients see only whether the mode is on. */
export const swarmProjectionDefinition = {
  key: SWARM_PROJECTION,
  stateVersion: 2,
  stateSchema: z.object({
    on: z.boolean(),
    entered: z.boolean(),
    team: z.boolean(),
    teamBefore: z.boolean(),
    pending: z.object({ commandId: z.string(), on: z.boolean() }).strict().nullable(),
    turnStartedAt: z.number(),
  }).strict(),
  init: () => ({ on: false, entered: false, team: false, teamBefore: false, pending: null, turnStartedAt: 0 }),
  apply: (state, event) => {
    if (event.type === 'turn/start') return { ...state, turnStartedAt: event.time }
    if (event.type === 'team/mode') return { ...state, team: event.data.enabled }
    if (event.type === 'command/run' && event.data.name === SWARM_COMMAND) {
      const request = parseSwarmCommandRequest(event.data.args ?? '')
      if (request !== 'on' && request !== 'off') return state
      const on = request === 'on'
      return {
        ...state,
        pending: { commandId: event.data.commandId, on },
        ...(on && !state.on ? { teamBefore: state.team } : {}),
      }
    }
    if (event.type === 'command/done' && event.data.commandId === state.pending?.commandId) {
      const on = event.data.kind === 'success' ? state.pending.on : state.on
      return { ...state, on, entered: state.entered || on, pending: null }
    }
    return state
  },
  wire: {
    viewSchema: z.object({ on: z.boolean() }),
    view: state => ({ on: state.on }),
  },
} satisfies ProjectionDefinition<'tuiSwarm', SwarmState>

/**
 * Register the projection, then the prompt section and the command that read it.
 * @param ctx - Host root context.
 */
export async function apply(ctx: Context): Promise<void> {
  const projection = await ctx.sessionProjections.register(swarmProjectionDefinition)

  ctx.systemPrompt.section({
    name: 'tui-swarm:coordinator',
    retirement: 'Swarm mode is no longer available. Its instructions no longer apply.',
    order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY') + 1,
    interpolate: false,
    text: ({ agent }) => {
      if (agent === undefined) return ''
      const state = projection.stateOf(agent.session)
      if (!state.entered) return ''
      if (delegationDepthOf(agent) > 0) return SUBAGENT_NOTICE
      return state.on ? COORDINATOR_POLICY : OFF_NOTICE
    },
  })

  // A notice starts a turn only after this command returns, so a second request must not repeat it.
  const notified = new WeakMap<Agent, number>()
  const recover = async (agent: Agent, signal: AbortSignal): Promise<SwarmRecovery> => {
    if (!projection.stateOf(agent.session).on) return { interrupted: [] }
    const stopped = await stoppedSubagents(ctx, agent, signal)
    const known = Math.max(projection.stateOf(agent.session).turnStartedAt, notified.get(agent) ?? 0)
    const interrupted = stopped.filter(entry => entry.at > known).map(entry => entry.name)
    if (interrupted.length > 0) {
      notified.set(agent, Date.now())
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: recoveryText(interrupted) }],
        source: { kind: 'tui-swarm', form: 'notice', summary: `Interrupted subagents: ${interrupted.join(', ')}` },
      }))
    }
    return { interrupted }
  }

  ctx.effect(() => ctx.commands.register({
    definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-tui-swarm'),
    name: SWARM_COMMAND,
    description: 'Turn swarm mode of this session on or off, read its board, or recover interrupted subagents (used by dsh tui)',
    handler: async ({ agent, rawInput, signal }): Promise<CommandResult> => {
      const request = parseSwarmCommandRequest(rawInput)
      if (request === undefined) return { kind: 'error', text: 'invalid tui-swarm request' }
      if (delegationDepthOf(agent) > 0) return { kind: 'error', text: 'Swarm mode belongs to the main session, not to a subagent.' }
      if (request === 'recover') return { kind: 'success', text: JSON.stringify(await recover(agent, signal)) }
      const state = projection.stateOf(agent.session)
      const teams = ctx.get('agentTeams')
      if (request === 'on') await teams?.setEnabled(agent, true, signal)
      if (request === 'off' && state.on && !state.teamBefore) await teams?.setEnabled(agent, false, signal)
      const on = request === 'board' ? state.on : request === 'on'
      return { kind: 'success', text: JSON.stringify(await readBoard(ctx, agent, on, signal)) }
    },
  }), `${SWARM_COMMAND} command`)
}

/**
 * Tell whether a Host stop cut off the last turn of a Session that is not running.
 * @param events - the Session's own events, in order.
 * @param processStartedAt - when the current Host process started, in epoch milliseconds.
 * @returns when the turn was cut off, or undefined when it ended another way or there is none.
 */
export function hostStopTime(events: readonly SessionEvent[], processStartedAt: number): number | undefined {
  const last = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
  if (last === undefined) return undefined
  if (last.type === 'turn/end') {
    const { reason } = last.data
    if (reason.kind === 'aborted' && reason.reason.kind === 'disposed') return last.time
    if (reason.kind !== 'interrupted') return undefined
  }
  // A crash logs no end, and a repaired end carries the time of the last logged event. The crash
  // itself came later, at an unknown time before this process started.
  return processStartedAt
}

/** Subagents that are not running and whose last own turn a Host stop cut off. */
async function stoppedSubagents(
  ctx: Context, agent: Agent, signal: AbortSignal,
): Promise<readonly { readonly name: string; readonly at: number }[]> {
  const stopped: { name: string; at: number }[] = []
  for (const entry of await ctx.subagents.listDescendants(agent.id, signal)) {
    if (entry.kind === 'diagnostic' || ctx.agents.get(entry.id)?.status === 'running') continue
    signal.throwIfAborted()
    let at: number | undefined
    try {
      const log = await ctx.sessionQuery.readSession(entry.id)
      at = hostStopTime(log.events.slice(log.inheritedEventCount), PROCESS_STARTED_AT)
    } catch (error) {
      ctx.logger.warn(`tui-swarm: cannot read subagent ${entry.id}: ${String(error)}`)
    }
    if (at !== undefined) stopped.push({ name: entry.path ?? entry.id, at })
  }
  return stopped
}

/** How long a subagent worked and how its last turn ended, as far as its Session says. */
async function memberTiming(
  ctx: Context, id: SessionId, running: boolean, signal: AbortSignal,
): Promise<Pick<SwarmMember, 'workedMs' | 'completed'>> {
  try {
    using observed = await ctx.sessionQuery.observeSession(id, { signal })
    const timing = observed.projections?.values.subagentTiming
    if (timing === undefined) return {}
    if (running) return timing.active === undefined ? {} : { workedMs: Math.max(0, Date.now() - timing.active.since) }
    return { workedMs: timing.settledMs, completed: timing.lastTurnCompleted }
  } catch (error) {
    signal.throwIfAborted()
    ctx.logger.warn(`tui-swarm: cannot read the timing of subagent ${id}: ${String(error)}`)
    return {}
  }
}

async function readBoard(ctx: Context, agent: Agent, on: boolean, signal: AbortSignal): Promise<SwarmBoard> {
  const members: SwarmMember[] = []
  for (const entry of await ctx.subagents.listDescendants(agent.id, signal)) {
    const member = entry.path ?? entry.id
    if (entry.kind === 'diagnostic') members.push({ name: member, status: 'unreadable' })
    else {
      const running = ctx.agents.get(entry.id)?.status === 'running'
      members.push({
        name: member,
        status: running ? 'running' : 'idle',
        description: entry.label,
        ...await memberTiming(ctx, entry.id, running, signal),
      })
    }
  }
  const teams = ctx.get('agentTeams')
  // The task board is readable only while Agent Teams is selected.
  const listed = teams?.isEnabled(agent) === true ? teams.listTasks(agent) : undefined
  const unfinished = new Set(listed?.filter(task => task.status === 'pending' || task.status === 'in_progress').map(task => task.id))
  const tasks = listed?.flatMap((task): SwarmTask[] => task.status === 'deleted'
    ? []
    : [{
      id: task.id,
      subject: task.subject,
      status: task.status,
      owner: task.ownerName ?? task.ownerId,
      blocked: task.status === 'pending' && !task.ready,
      waitsFor: task.blockedBy.filter(id => unfinished.has(id)),
    }])
  return { on, ...ctx.subagents.capacityOf(agent), members, tasks }
}
