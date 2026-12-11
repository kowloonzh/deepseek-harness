/** The `tui-memory` Host plugin loaded through a Web profile overlay: extraction, consolidation, injection, notes. */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { launchWebScaffold } from '../../web/tests/scaffold.ts'
import { MEMORY_COMMAND } from '../src/memory.ts'
import type { MemoryCommandRequest, MemoryStatus } from '../src/memory.ts'
import { MEMORY_ENTRY, entryBlock } from '../src/suggest.ts'

function text(value: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: value },
    { type: 'block-end', index: 0, block: { type: 'text', text: value } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function requestText(options: GenerateOptions): string {
  return options.messages.map(message => typeof message.content === 'string'
    ? message.content
    : extractTextContent(message.content, { separator: '\n' })).join('\n')
}

/** Answers extraction calls with a memory, consolidation turns by writing the summary, and others with a plain reply. */
class MemoryModel extends LlmAdapter {
  readonly conversation: string[] = []
  extractions = 0
  /** Tool names the last consolidation request offered. */
  consolidationTools: string[] = []

  constructor(private readonly root: string) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const input = requestText(options)
    if (options.purpose === 'tui-memory-extraction') {
      this.extractions += 1
      yield * text(JSON.stringify({
        rollout_summary: 'The user set up pnpm.',
        raw_memory: '---\ndescription: pnpm setup\n---\n- the user prefers pnpm token=abcdef123456',
        rollout_slug: 'pnpm-setup',
      }))
      return
    }
    if (input.includes('consolidation step of an agent memory system')) {
      this.consolidationTools = (options.tools ?? []).map(tool => tool.name)
      if (options.model === 'broken') throw new Error('consolidation model down')
      if (options.model === 'idle') {
        yield * text('nothing to do')
        return
      }
      await writeFile(join(this.root, 'memory_summary.md'), 'v1\n## User preferences\n- prefers pnpm\n')
      await writeFile(join(this.root, 'MEMORY.md'), '# Task Group: tooling\n- prefers pnpm\n')
      yield * text('consolidated')
      return
    }
    this.conversation.push(input)
    yield * text('ok')
  }
}

async function converse(agent: Agent, prompt: string): Promise<void> {
  const idle = new Promise<void>((done) => {
    const poll = setInterval(() => {
      if (agent.status === 'running') {
        clearInterval(poll)
        void agent.whenIdle().then(done)
      }
    }, 5)
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
  await idle
}

type Scaffold = Awaited<ReturnType<typeof launchWebScaffold>>

interface MemoryHost {
  readonly ctx: Scaffold['ctx']
  readonly root: string
  readonly model: MemoryModel
  readonly first: Agent
  readonly agentOptions: { readonly provider: string; readonly model: string }
  readonly command: (request: MemoryCommandRequest) => Promise<MemoryStatus>
}

/** Boot the Web profile with the plugin on a temporary folder, a mock model, and one Agent to run commands as. */
async function withMemoryHost(consolidateModel: string, sessionId: string, body: (host: MemoryHost) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-memory-'))
  const root = join(directory, 'memory')
  const overlay = join(directory, 'memory.overlay.yml')
  const block = entryBlock(resolve(import.meta.dirname, '../src/host/memory.ts'), MEMORY_ENTRY).split('\n')
  const config = [
    '      config:',
    `        root: ${JSON.stringify(root)}`,
    '        background: false',
    '        codexRoot: ""',
    '        minIdleHours: 0',
    '        extractProvider: memory-mock',
    '        extractModel: extract',
    '        consolidateProvider: memory-mock',
    `        consolidateModel: ${consolidateModel}`,
  ]
  await writeFile(overlay, [...block.slice(0, 4), ...config, ...block.slice(4)].join('\n'))
  const scaffold = await launchWebScaffold({ compareReplaySession: false, extraOverlayPath: overlay })
  try {
    const { ctx } = scaffold
    const model = new MemoryModel(root)
    const registration = ctx.llm.registerAdapter(['memory-mock'], model)
    const agentOptions = { provider: 'memory-mock', model: 'chat' }
    const first = (await ctx.agents.create({ sessionId: brandString<SessionId>(sessionId), agentOptions })).agent
    const command = async (request: MemoryCommandRequest): Promise<MemoryStatus> => {
      const execution = await ctx.commands.execute(first, `/${MEMORY_COMMAND} ${JSON.stringify(request)}`, [], new AbortController().signal)
      if (execution?.result.kind !== 'success') throw new Error(`command failed: ${JSON.stringify(execution?.result)}`)
      return JSON.parse(execution.result.text ?? '') as MemoryStatus
    }
    try {
      await body({ ctx, root, model, first, agentOptions, command })
    } finally {
      registration()
    }
  } finally {
    await scaffold.close()
    await rm(directory, { recursive: true, force: true })
  }
}

describe('tui-memory Host plugin', () => {
  it('extracts an idle Session, consolidates it, and gives the summary to the next Session', async () => {
    await withMemoryHost('consolidate', 'session-memory-first', async ({ ctx, root, model, first, agentOptions, command }) => {
      await converse(first, 'set up pnpm for this repository')
      expect(model.conversation.at(-1)).not.toContain('MEMORY_SUMMARY BEGINS')
      expect(await command({ op: 'status' })).toMatchObject({ root, hasSummary: false, extracted: 0 })

      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.detail, { timeout: 30_000 })
        .toMatch(/^consolidated 1 Sessions \(init\)$/u)
      const status = await command({ op: 'status' })
      expect(status).toMatchObject({ hasSummary: true, extracted: 1, selected: 1, failing: 0, running: false })
      expect(status.extraction?.detail).toContain('1 extracted')
      expect(model.extractions).toBe(1)
      const summaries = await readdir(join(root, 'rollout_summaries'))
      expect(summaries).toHaveLength(1)
      expect(await readFile(join(root, 'raw_memories.md'), 'utf8')).toContain('token=[REDACTED_SECRET]')
      expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).trim().split('\n'))
        .toEqual(['Consolidate 1 Sessions (init)', 'Start memory'])
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })).toBe('')

      // Nothing changed since: the next pass neither extracts again nor starts a consolidation agent.
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.detail, { timeout: 30_000 })
        .toMatch(/^nothing new/u)
      expect(model.extractions).toBe(1)

      const second = (await ctx.agents.create({ sessionId: brandString<SessionId>('session-memory-second'), agentOptions })).agent
      await converse(second, 'which package manager?')
      const injected = model.conversation.at(-1) ?? ''
      expect(injected).toContain('========= MEMORY_SUMMARY BEGINS =========')
      expect(injected).toContain('- prefers pnpm')
      expect(injected).toContain(root)
      await converse(second, 'thanks')
      expect(model.conversation.at(-1)?.split('MEMORY_SUMMARY BEGINS')).toHaveLength(2)

      expect((await command({ op: 'note', text: 'always run tests with vitest' })).pendingNotes).toBe(1)
      expect((await ctx.commands.execute(first, `/${MEMORY_COMMAND} {"op":"drop"}`, [], new AbortController().signal))?.result.kind)
        .toBe('error')
    })
  }, 90_000)

  it('keeps the baseline and reports a failure when the consolidation turn ends in an error', async () => {
    await withMemoryHost('broken', 'session-memory-broken', async ({ root, first, command }) => {
      await converse(first, 'set up pnpm for this repository')
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.outcome, { timeout: 30_000 }).toBe('failed')
      expect((await command({ op: 'status' })).consolidation?.detail).toContain('did not finish its turn (error')
      expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).trim()).toBe('Start memory')
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })).toContain('raw_memories.md')
    })
  }, 90_000)

  it('keeps the baseline when the consolidation agent finishes without changing the memory', async () => {
    await withMemoryHost('idle', 'session-memory-idle', async ({ root, first, command }) => {
      // A summary from before the first pass, as an import leaves one, becomes part of the baseline.
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'memory_summary.md'), 'v1\n- imported\n')
      await converse(first, 'set up pnpm for this repository')
      await command({ op: 'run' })
      await expect.poll(async () => (await command({ op: 'status' })).consolidation?.outcome, { timeout: 30_000 }).toBe('failed')
      expect((await command({ op: 'status' })).consolidation?.detail).toContain('changed neither MEMORY.md nor memory_summary.md')
      expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).trim()).toBe('Start memory')
      expect(await readFile(join(root, 'memory_summary.md'), 'utf8')).toBe('v1\n- imported\n')
    })
  }, 90_000)
})
