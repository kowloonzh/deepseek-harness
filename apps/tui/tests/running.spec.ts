/** `dsh tui --running`: which Sessions a Host stop would interrupt. */

import { PassThrough } from 'node:stream'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId, SessionSummary } from '@deepseek-ai/dsh-api-remotes/client'
import { describe, expect, it } from 'vitest'
import { launchWebScaffold } from '../../web/tests/scaffold.ts'
import { runTui } from '../src/index.ts'
import { describeRunning } from '../src/running.ts'

const session = (id: string, fields: Partial<SessionSummary> = {}): SessionSummary => ({
  agentAvailable: true, sessionId: brandString<SessionId>(id), updatedAt: 0, running: false, blank: false, ...fields,
})
const child = (id: string, parent: string, running: boolean): SessionSummary =>
  session(id, { origin: 'subagent', parentSessionId: brandString<SessionId>(parent), running })

describe('running work', () => {
  it('counts running subagents at any depth under the Session that started them', () => {
    expect(describeRunning([
      session('idle'),
      session('lead'),
      child('worker', 'lead', true),
      child('helper', 'worker', true),
      child('done', 'lead', false),
      session('busy', { running: true }),
      child('only', 'busy', true),
      child('orphan', 'gone', true),
    ])).toEqual([
      'lead · Untitled session · 2 subagents running',
      'busy · Untitled session · turn running, 1 subagent running',
      'orphan · Untitled session · turn running',
    ])
  })

  it('answers without a terminal, and fails when the Host cannot be asked', async () => {
    const run = async (env: NodeJS.ProcessEnv): Promise<{ code: number; out: string; err: string }> => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const code = await runTui({
        args: ['--running'], env, stdout: stdout as NodeJS.WriteStream, stderr: stderr as NodeJS.WriteStream,
      })
      return { code, out: String(stdout.read() ?? ''), err: String(stderr.read() ?? '') }
    }
    const host = await launchWebScaffold({ compareReplaySession: false })
    try {
      expect(await run({ DSH_URL: host.authenticatedUrl })).toEqual({ code: 0, out: '', err: '' })
    } finally {
      await host.close()
    }
    expect((await run({ DSH_URL: host.authenticatedUrl })).code).toBe(1)
    expect(await run({})).toEqual({ code: 2, out: '', err: 'dsh tui: --running needs DSH_URL\n' })
  }, 60_000)
})
