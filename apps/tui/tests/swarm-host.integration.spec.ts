/** The `tui-swarm` Host plugin loaded through a Web profile overlay: mode, prompt, Agent Teams, and board. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import { describe, expect, it } from 'vitest'
import { launchWebScaffold } from '../../web/tests/scaffold.ts'
import { SWARM_ENTRY, entryBlock } from '../src/suggest.ts'
import { SWARM_COMMAND } from '../src/swarm.ts'
import type { SwarmBoard, SwarmRecovery } from '../src/swarm.ts'
import { swarmProjectionDefinition } from '../src/host/swarm.ts'

const POLICY = 'You are the swarm coordinator.'
const SUBAGENT_NOTICE = 'You are a subagent. The swarm coordinator instructions'
const OFF_NOTICE = 'Swarm mode is off: the user turned it off.'

const HANG = 'work-without-end'
const CUT_OFF = 'The Host that runs this session stopped while these subagents were working'

interface SeenRequest {
  readonly text: string
  readonly tools: readonly string[]
}

/** Answers every request with `ok` and keeps what it was sent; a request holding `HANG` ends only when cancelled. */
class RecordingModel extends LlmAdapter {
  readonly requests: SeenRequest[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push({ text: JSON.stringify(options.messages), tools: (options.tools ?? []).map(tool => tool.name) })
    if (JSON.stringify(options.messages).includes(HANG)) {
      await new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => { reject(new Error('cancelled')) }, { once: true })
      })
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  /** The request whose messages hold a text. */
  holding(text: string): SeenRequest | undefined {
    return this.requests.find(request => request.text.includes(text))
  }
}

describe('tui-swarm Host plugin', () => {
  it('coordinates from /swarm on until off, for the root agent only, with Agent Teams alongside', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-swarm-'))
    const overlay = join(directory, 'swarm.overlay.yml')
    await writeFile(overlay, entryBlock(resolve(import.meta.dirname, '../src/host/swarm.ts'), SWARM_ENTRY))
    const host = await launchWebScaffold({ compareReplaySession: false, extraOverlayPath: overlay })
    const { ctx } = host
    const model = new RecordingModel()
    const registration = ctx.llm.registerAdapter(['swarm-mock'], model)
    try {
      const preset = (await ctx.agentPresets.resolve()).id
      const { agent } = await ctx.agents.create({
        meta: { cwd: host.workspaceCwd, agentPreset: preset },
        setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, preset) },
        sessionId: brandString<SessionId>('tui-swarm-root'),
        agentOptions: { provider: 'swarm-mock', model: 'chat' },
      })
      const signal = new AbortController().signal
      const run = async (target: Agent, request: string) =>
        (await ctx.commands.execute(target, `/${SWARM_COMMAND} ${request}`, [], signal))?.result
      const board = async (request: string): Promise<SwarmBoard> => {
        const result = await run(agent, request)
        if (result?.kind !== 'success') throw new Error(`command failed: ${JSON.stringify(result)}`)
        return JSON.parse(result.text ?? '') as SwarmBoard
      }
      const ask = async (prompt: string): Promise<SeenRequest> => {
        agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
        await expect.poll(() => model.holding(prompt)).toBeDefined()
        await agent.whenIdle()
        const seen = model.holding(prompt)
        if (seen === undefined) throw new Error('request missing')
        return seen
      }

      expect((await ask('before-swarm')).text).not.toContain(POLICY)

      expect(await board('on')).toMatchObject({ on: true, members: [], tasks: [] })
      const during = await ask('during-swarm')
      expect(during.text).toContain(POLICY)
      expect(during.text).toContain('start subagents at `high`, not `max`')
      expect(during.text).toContain('means that one reply reached the output token limit')
      expect(during.text).toContain('You MUST NOT do the work, not even one step of it')
      expect(during.text).toContain('You MUST NOT wait inside a turn')
      expect(during.text).toContain('Hold back what depends on unfinished work')
      // The role is an instruction: the coordinator keeps its tools for lookups.
      expect(during.tools).toEqual(expect.arrayContaining(['bash', 'read', 'team_task_create']))
      // It stays on for later turns, not only the first one.
      const policies = (request: SeenRequest): number => request.text.split(POLICY).length - 1
      expect(policies(await ask('later-in-swarm'))).toBe(1)

      // A forked child inherits the conversation with the switch in it, yet gets no coordinator instructions.
      const batch = await ctx.tools.execute({
        agent,
        signal,
        calls: ['subagent', 'subagent_fork'].map((name, index) => ({
          type: 'tool-call' as const,
          id: brandString<ToolCallId>(`spawn-${String(index)}`),
          name,
          arguments: JSON.stringify({ description: `Job ${String(index)}`, name: `job-${String(index)}`, prompt: `child-task-${String(index)}` }),
        })),
      })
      expect(batch.results.map(item => item.result.isError), JSON.stringify(batch.results)).toEqual([false, false])
      await expect.poll(async () => (await board('board')).members).toEqual([
        { name: 'job-0', status: 'idle', description: 'Job 0', completed: true, workedMs: expect.any(Number) as number },
        { name: 'job-1', status: 'idle', description: 'Job 1', completed: true, workedMs: expect.any(Number) as number },
      ])
      const fresh = model.holding('child-task-0')
      const forked = model.holding('child-task-1')
      expect(fresh?.text).not.toContain(POLICY)
      expect(fresh?.text).not.toContain(SUBAGENT_NOTICE)
      expect(forked?.text.indexOf(SUBAGENT_NOTICE)).toBeGreaterThan(forked?.text.indexOf(POLICY) ?? Infinity)

      const build = await ctx.agentTeams.createTask(agent, { subject: 'Build', description: 'Build it' })
      await ctx.agentTeams.createTask(agent, { subject: 'Deploy', description: 'Ship it', blockedBy: [build.id] })
      expect((await board('board')).tasks).toEqual([
        { id: 'task-1', subject: 'Build', status: 'pending', blocked: false, waitsFor: [] },
        { id: 'task-2', subject: 'Deploy', status: 'pending', blocked: true, waitsFor: ['task-1'] },
      ])

      expect((await run(agent, 'sideways'))?.kind).toBe('error')
      expect(await board('off')).toMatchObject({ on: false })
      expect(ctx.agentTeams.isEnabled(agent)).toBe(false)
      const after = await ask('after-swarm')
      expect(after.text.indexOf(OFF_NOTICE)).toBeGreaterThan(after.text.indexOf(POLICY))
      expect(after.tools).not.toContain('team_task_create')

      // Agent Teams that was on before the swarm stays on after it, also when `on` was repeated.
      await ctx.agentTeams.setEnabled(agent, true)
      await board('on')
      await board('on')
      await board('off')
      expect(ctx.agentTeams.isEnabled(agent)).toBe(true)

      // Replaying the log, as resume does, gives the same mode.
      await board('on')
      const replayed = agent.session.ownEvents().reduce(swarmProjectionDefinition.apply, swarmProjectionDefinition.init())
      expect(replayed).toMatchObject({ on: true, teamBefore: true, pending: null })
    } finally {
      registration()
      await host.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)

  it('tells the coordinator once which subagents a Host stop cut off', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-swarm-'))
    const overlay = join(directory, 'swarm.overlay.yml')
    await writeFile(overlay, entryBlock(resolve(import.meta.dirname, '../src/host/swarm.ts'), SWARM_ENTRY))
    const host = await launchWebScaffold({ compareReplaySession: false, extraOverlayPath: overlay })
    const { ctx } = host
    const model = new RecordingModel()
    const registration = ctx.llm.registerAdapter(['swarm-mock'], model)
    try {
      const preset = (await ctx.agentPresets.resolve()).id
      const sessionId = brandString<SessionId>('tui-swarm-recover')
      const agentOptions = { provider: 'swarm-mock', model: 'chat' }
      const setup = async (agentCtx: Context): Promise<void> => { await ctx.agentPresets.mount(agentCtx, preset) }
      const first = await ctx.agents.create({
        meta: { cwd: host.workspaceCwd, agentPreset: preset }, setup, sessionId, agentOptions,
      })
      const signal = new AbortController().signal
      const run = async (target: Agent, request: string): Promise<string> => {
        const result = (await ctx.commands.execute(target, `/${SWARM_COMMAND} ${request}`, [], signal))?.result
        if (result?.kind !== 'success') throw new Error(`command failed: ${JSON.stringify(result)}`)
        return result.text ?? ''
      }
      const recover = async (target: Agent): Promise<readonly string[]> =>
        (JSON.parse(await run(target, 'recover')) as SwarmRecovery).interrupted
      const notices = (): number => model.requests.filter(request => request.text.includes(CUT_OFF)).length

      await run(first.agent, 'on')
      await ctx.tools.execute({
        agent: first.agent,
        signal,
        calls: [['finished', 'short-task'], ['cut-off', HANG]].map(([name, prompt]) => ({
          type: 'tool-call' as const,
          id: brandString<ToolCallId>(`spawn-${name}`),
          name: 'subagent',
          arguments: JSON.stringify({ description: name, name, prompt }),
        })),
      })
      await expect.poll(async () => (JSON.parse(await run(first.agent, 'board')) as SwarmBoard).members.map(member => member.status))
        .toEqual(['idle', 'running'])
      await first.agent.whenIdle()
      expect(await recover(first.agent)).toEqual([])

      // A Host stop disposes every agent; here the root goes first, so it hears nothing of the other.
      const worker = ctx.agents.list().find(item => item !== first.agent && item.status === 'running')
      if (worker === undefined) throw new Error('running subagent missing')
      // The coordinator's limits do not reach its subagents.
      const shell = { description: 'Print a word', command: 'echo did-the-work' }
      const { results } = await ctx.tools.execute({
        agent: worker,
        signal,
        calls: [{ type: 'tool-call', id: brandString<ToolCallId>('worker-shell'), name: 'bash', arguments: JSON.stringify(shell) }],
      })
      expect(JSON.stringify(results)).toContain('did-the-work')
      await first.dispose()
      worker.cancel({ kind: 'disposed' })
      await worker.whenIdle()
      const { agent } = await ctx.agents.resume({ resumeSessionId: sessionId, setup, agentOptions })
      expect(await Promise.all([recover(agent), recover(agent)]).then(lists => lists.flat())).toEqual(['cut-off'])
      await expect.poll(notices).toBe(1)
      await agent.whenIdle()
      expect(model.holding(CUT_OFF)?.text).toContain('working, which cut off their turns: cut-off.')
      // The coordinator has had a turn since, so reopening the Session says nothing again.
      expect(await recover(agent)).toEqual([])
      await run(agent, 'off')
      expect(await recover(agent)).toEqual([])
      expect(model.requests.flatMap(request => request.text.split(CUT_OFF).slice(1)).length).toBe(notices())
    } finally {
      registration()
      await host.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)
})
