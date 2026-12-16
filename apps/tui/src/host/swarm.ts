/**
 * Host plugin behind the TUI's `/swarm`: a per-Session mode in which the root agent coordinates
 * subagents instead of doing the work itself.
 *
 * The mode is folded from the logged runs of {@link SWARM_COMMAND}, so resume, fork, and a Host
 * restart restore it. While it is on, a system prompt section carries the coordinator
 * instructions to the root agent. A forked subagent inherits the conversation with those
 * instructions and log events in it, so the section tells it that they are not for it. Turning the mode on also turns on Agent Teams for
 * the Session when the Host has it, which adds the shared task board; turning it off restores
 * Agent Teams to what it was. Subagents and tasks stay either way.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-team'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { z } from 'zod'
import { SWARM_COMMAND, SWARM_PROJECTION, parseSwarmCommandRequest } from '../swarm.ts'
import type { SwarmBoard, SwarmMember, SwarmTask } from '../swarm.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Whether the TUI's swarm mode is on in the projected Session. */
    tuiSwarm: { readonly on: boolean }
  }
}

/** Plugin name registered with the Loader. */
export const name = 'tui-swarm'
/** Host services this plugin consumes; Agent Teams is used when present. */
export const inject = ['agents', 'commands', 'sessionProjections', 'subagents', 'systemPrompt']

const COORDINATOR_POLICY = `Swarm mode is on: the user turned it on for this session, and it applies to every request until they turn it off. You are the swarm coordinator. You lead subagents that do the work; you do not do it yourself.

Splitting the work:
- Break the request into pieces that can proceed without colliding: one subagent per file group, component, or question. All subagents share one working directory, so two of them must never edit the same files at the same time; order such work instead.
- Use as many subagents as there are independent pieces, within the concurrency limit. One subagent is right for work that does not split.
- Start independent subagents together in one message, and name each after its job, such as parser-fix or api-tests.

Briefing: a subagent may not see this conversation. Give each one a self-contained brief: the goal, the files or area it owns, what it must not touch, the context and decisions it needs, and what done looks like, including the checks to run and what to report back.

Running the swarm:
- When shared task tools are available, record each piece as a task with its owner and dependencies, and keep the board current. A task does not start its owner; start or message the subagent yourself.
- Reuse a subagent that already knows the area by sending it a message instead of starting a new one.
- Add a verifier that did not write the code for work that needs checking, about one for every two to four workers. The verifier reports problems; the author fixes them.
- Each time a result arrives, judge it against its brief, then assign the next work or send it back with what is missing. Continue until the whole request is done and verified.
- While only waiting remains, end your turn; a finished subagent starts your next one. Do not poll.

What you do yourself: plan, brief, judge results, and answer the user. Quick read-only lookups and simple questions need no subagent. Do not edit files or run long work yourself. When the user sends a new request while the swarm runs, assign it to a subagent and keep the rest going.

Report to the user briefly: what is under way, what finished, and what failed or is unverified. Before the final answer, confirm that every required result has arrived.`

const OFF_NOTICE = 'Swarm mode is off: the user turned it off. The swarm coordinator instructions no longer apply; do the work yourself and delegate only when that helps.'

const SUBAGENT_NOTICE = 'You are a subagent. The swarm coordinator instructions in the conversation you inherited are for the root agent, not for you: do the task you were assigned yourself.'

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
}

/** Projection of {@link SWARM_COMMAND} runs; clients see only whether the mode is on. */
export const swarmProjectionDefinition = {
  key: SWARM_PROJECTION,
  stateVersion: 1,
  stateSchema: z.object({
    on: z.boolean(),
    entered: z.boolean(),
    team: z.boolean(),
    teamBefore: z.boolean(),
    pending: z.object({ commandId: z.string(), on: z.boolean() }).strict().nullable(),
  }).strict(),
  init: () => ({ on: false, entered: false, team: false, teamBefore: false, pending: null }),
  apply: (state, event) => {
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

  ctx.effect(() => ctx.commands.register({
    definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-tui-swarm'),
    name: SWARM_COMMAND,
    description: 'Turn swarm mode of this session on or off, or read its board (used by dsh tui)',
    handler: async ({ agent, rawInput, signal }): Promise<CommandResult> => {
      const request = parseSwarmCommandRequest(rawInput)
      if (request === undefined) return { kind: 'error', text: 'invalid tui-swarm request' }
      if (delegationDepthOf(agent) > 0) return { kind: 'error', text: 'Swarm mode belongs to the main session, not to a subagent.' }
      const state = projection.stateOf(agent.session)
      const teams = ctx.get('agentTeams')
      if (request === 'on') await teams?.setEnabled(agent, true, signal)
      if (request === 'off' && state.on && !state.teamBefore) await teams?.setEnabled(agent, false, signal)
      const on = request === 'board' ? state.on : request === 'on'
      return { kind: 'success', text: JSON.stringify(await readBoard(ctx, agent, on, signal)) }
    },
  }), `${SWARM_COMMAND} command`)
}

async function readBoard(ctx: Context, agent: Agent, on: boolean, signal: AbortSignal): Promise<SwarmBoard> {
  const members: SwarmMember[] = []
  for (const entry of await ctx.subagents.listDescendants(agent.id, signal)) {
    const member = entry.path ?? entry.id
    if (entry.kind === 'diagnostic') members.push({ name: member, status: 'unreadable' })
    else {
      members.push({
        name: member,
        status: ctx.agents.get(entry.id)?.status === 'running' ? 'running' : 'idle',
        description: entry.label,
      })
    }
  }
  const teams = ctx.get('agentTeams')
  // The task board is readable only while Agent Teams is selected.
  const listed = teams?.isEnabled(agent) === true ? teams.listTasks(agent) : undefined
  const tasks = listed?.flatMap((task): SwarmTask[] => task.status === 'deleted'
    ? []
    : [{
      subject: task.subject,
      status: task.status,
      owner: task.ownerName ?? task.ownerId,
      blocked: task.status === 'pending' && !task.ready,
    }])
  return { on, ...ctx.subagents.capacityOf(agent), members, tasks }
}
