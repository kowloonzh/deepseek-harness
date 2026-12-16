/** The `tui-swarm` Host plugin loaded through a Web profile overlay: mode, prompt, Agent Teams, and board. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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
import type { SwarmBoard } from '../src/swarm.ts'
import { swarmProjectionDefinition } from '../src/host/swarm.ts'

const POLICY = 'You are the swarm coordinator.'
const SUBAGENT_NOTICE = 'You are a subagent. The swarm coordinator instructions'
const OFF_NOTICE = 'Swarm mode is off: the user turned it off.'

interface SeenRequest {
  readonly text: string
  readonly tools: readonly string[]
}

/** Answers every request with `ok` and keeps what it was sent. */
class RecordingModel extends LlmAdapter {
  readonly requests: SeenRequest[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push({ text: JSON.stringify(options.messages), tools: (options.tools ?? []).map(tool => tool.name) })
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
      expect(during.tools).toContain('team_task_create')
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
        { name: 'job-0', status: 'idle', description: 'Job 0' },
        { name: 'job-1', status: 'idle', description: 'Job 1' },
      ])
      const fresh = model.holding('child-task-0')
      const forked = model.holding('child-task-1')
      expect(fresh?.text).not.toContain(POLICY)
      expect(fresh?.text).not.toContain(SUBAGENT_NOTICE)
      expect(forked?.text.indexOf(SUBAGENT_NOTICE)).toBeGreaterThan(forked?.text.indexOf(POLICY) ?? Infinity)

      await ctx.agentTeams.createTask(agent, { subject: 'Verify', description: 'Check it' })
      expect((await board('board')).tasks).toEqual([{ subject: 'Verify', status: 'pending', blocked: false }])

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
})
