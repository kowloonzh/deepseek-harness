/** The memory folder: leases, read counts, selection, consolidation inputs, git baseline, redaction. */

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  acquireLease,
  appendUsage,
  commitBaseline,
  countPendingNotes,
  countedMemoryFile,
  drainUsage,
  ensureMemoryRoot,
  git,
  leaseHolder,
  memoryPaths,
  readFailure,
  recordFailure,
  clearFailure,
  failureAllowsRetry,
  failureGaveUp,
  redactSecrets,
  restoreStaged,
  selectForConsolidation,
  stagedDiff,
  stagedTree,
  summaryFileName,
  syncInputs,
  writeNote,
} from '../src/host/memory-store.ts'
import type { MemoryPaths, Stage1Record } from '../src/host/memory-store.ts'

const DAY = 86_400_000

function record(sessionId: string, patch: Partial<Stage1Record> = {}): Stage1Record {
  return {
    version: 1,
    sessionId,
    sourceUpdatedAt: Date.UTC(2026, 11, 1),
    generatedAt: Date.UTC(2026, 11, 1),
    rawMemory: `memory of ${sessionId}`,
    summary: `summary of ${sessionId}`,
    slug: 'Fix Build!',
    usageCount: 0,
    lastUsage: undefined,
    ...patch,
  }
}

let directory: string
let paths: MemoryPaths

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-tui-memory-'))
  paths = memoryPaths(join(directory, 'memory'))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe('acquireLease', () => {
  it('lets one owner hold a live lease and another take over an expired one', async () => {
    await ensureMemoryRoot(paths, undefined)
    const path = join(paths.claims, 'session-a.lock')
    let now = 1_000
    const clock = (): number => now
    const first = await acquireLease(path, 'host-1', 100, clock, 0)
    expect(first).toBeDefined()
    expect(await acquireLease(path, 'host-2', 100, clock, 0)).toBeUndefined()
    expect(await leaseHolder(path, now)).toBe('host-1')

    now = 2_000
    expect(await leaseHolder(path, now)).toBeUndefined()
    const second = await acquireLease(path, 'host-2', 100, clock, 0)
    expect(second).toBeDefined()
    expect(await first?.renew()).toBe(false)
    await first?.release()
    expect(await leaseHolder(path, now)).toBe('host-2')
    expect(await second?.renew()).toBe(true)
    await second?.release()
    expect(await acquireLease(path, 'host-1', 100, clock, 0)).toBeDefined()
  })

  it('gives an expired lease to one of two competing owners', async () => {
    await ensureMemoryRoot(paths, undefined)
    const path = join(paths.claims, 'phase2.lock')
    await writeFile(path, JSON.stringify({ owner: 'dead', expiresAt: 0 }))
    const results = await Promise.all([
      acquireLease(path, 'host-1', 60_000, Date.now, 50),
      acquireLease(path, 'host-2', 60_000, Date.now, 50),
    ])
    expect(results.filter(lease => lease !== undefined)).toHaveLength(1)
  })
})

describe('read counts', () => {
  it('counts only rollout summary files under the memory folder', () => {
    expect(countedMemoryFile('/m', '/m/rollout_summaries/a.md')).toBe('rollout_summaries/a.md')
    expect(countedMemoryFile('/m/', '/m/rollout_summaries/a.md')).toBe('rollout_summaries/a.md')
    expect(countedMemoryFile('/m', '/m/MEMORY.md')).toBeUndefined()
    expect(countedMemoryFile('/m', '/m/rollout_summaries/x/a.md')).toBeUndefined()
    expect(countedMemoryFile('/m', '/mx/rollout_summaries/a.md')).toBeUndefined()
    expect(countedMemoryFile(join('/m'), join('/m', 'rollout_summaries', 'a.md'))).toBe('rollout_summaries/a.md')
  })

  it('sums every Host file and empties the folder', async () => {
    await ensureMemoryRoot(paths, undefined)
    await appendUsage(paths, 'host-1', 'rollout_summaries/a.md', 10)
    await appendUsage(paths, 'host-1', 'rollout_summaries/a.md', 30)
    await appendUsage(paths, 'host-2', 'rollout_summaries/a.md', 20)
    await appendUsage(paths, 'host-2', 'rollout_summaries/b.md', 5)
    await writeFile(join(paths.usage, 'host-3.jsonl'), '{"at":1,"file":"rollout_summaries/b.md"}\n{"at":')
    expect(Object.fromEntries(await drainUsage(paths))).toEqual({
      'rollout_summaries/a.md': { count: 3, last: 30 },
      'rollout_summaries/b.md': { count: 2, last: 5 },
    })
    expect(await readdir(paths.usage)).toEqual([])
    expect((await drainUsage(paths)).size).toBe(0)
  })
})

describe('failures', () => {
  it('backs off longer after each failure', async () => {
    await ensureMemoryRoot(paths, undefined)
    const first = await recordFailure(paths, { sessionId: 'session-a', error: 'boom', sourceUpdatedAt: 10 }, 0)
    const second = await recordFailure(paths, { sessionId: 'session-a', error: 'boom', sourceUpdatedAt: 10 }, 0)
    expect(second.retryAt).toBeGreaterThan(first.retryAt)
    expect((await readFailure(paths, 'session-a'))?.attempts).toBe(2)
  })

  it('keeps the unusable reply and its finish reason, and drops them on success', async () => {
    await ensureMemoryRoot(paths, undefined)
    const failure = await recordFailure(paths, { sessionId: 'session-a', error: 'no JSON', sourceUpdatedAt: 10, reply: '{"raw_memory": "cut', finishReason: 'max-tokens' }, 0)
    expect(failure).toMatchObject({ finishReason: 'max-tokens', replyChars: 19 })
    expect(await readFile(join(paths.failures, 'session-a.reply.txt'), 'utf8')).toBe('{"raw_memory": "cut')
    await recordFailure(paths, { sessionId: 'session-a', error: 'timeout', sourceUpdatedAt: 10 }, 0)
    expect(await readdir(paths.failures)).toEqual(['session-a.json'])
    await recordFailure(paths, { sessionId: 'session-a', error: 'no JSON', sourceUpdatedAt: 10, reply: 'x' }, 0)
    await clearFailure(paths, 'session-a')
    expect(await readdir(paths.failures)).toEqual([])
  })

  it('stops retrying at the attempt limit until the Session has new activity', async () => {
    await ensureMemoryRoot(paths, undefined)
    let failure = await recordFailure(paths, { sessionId: 'session-a', error: 'boom', sourceUpdatedAt: 10 }, 0)
    failure = await recordFailure(paths, { sessionId: 'session-a', error: 'boom', sourceUpdatedAt: 10 }, 0)
    expect(failureGaveUp(failure, 2)).toBe(true)
    expect(failureAllowsRetry(failure, 10, Number.MAX_SAFE_INTEGER, 2)).toBe(false)
    expect(failureAllowsRetry(failure, 10, Number.MAX_SAFE_INTEGER, 3)).toBe(true)
    expect(failureAllowsRetry(failure, 11, 0, 2)).toBe(true)
    const fresh = await recordFailure(paths, { sessionId: 'session-a', error: 'boom', sourceUpdatedAt: 11 }, 0)
    expect(fresh.attempts).toBe(1)
  })

  it('keeps counting records written before the Session activity was kept', () => {
    const legacy = { sessionId: 'session-a', attempts: 7, retryAt: 0, error: 'boom' }
    expect(failureAllowsRetry(legacy, 99, 1, 4)).toBe(false)
  })
})

describe('selectForConsolidation', () => {
  it('keeps recent records with a memory, most read first, and orders them newest Session first', () => {
    const now = Date.UTC(2026, 11, 10)
    const records = [
      record('old', { generatedAt: now - 40 * DAY }),
      record('old-but-read', { generatedAt: now - 40 * DAY, lastUsage: now - DAY, usageCount: 1 }),
      record('empty', { rawMemory: ' ' }),
      record('read', { usageCount: 5, sourceUpdatedAt: now - 3 * DAY, generatedAt: now - 3 * DAY }),
      record('fresh', { sourceUpdatedAt: now - DAY, generatedAt: now - DAY }),
    ]
    expect(selectForConsolidation(records, { maxMemories: 10, maxUnusedDays: 30 }, now).map(item => item.sessionId))
      .toEqual(['fresh', 'read', 'old-but-read'])
    expect(selectForConsolidation(records, { maxMemories: 2, maxUnusedDays: 30 }, now).map(item => item.sessionId))
      .toEqual(['read', 'old-but-read'])
  })
})

describe('syncInputs', () => {
  it('writes the selection and deletes only its own summary files', async () => {
    await ensureMemoryRoot(paths, undefined)
    await syncInputs(paths, [])
    expect(await stagedDiff(paths.root)).toBe('')
    await mkdir(paths.rolloutSummaries, { recursive: true })
    await writeFile(join(paths.rolloutSummaries, '2026-01-01-imported.md'), 'from codex')
    const kept = record('session-aaaa1111')
    const dropped = record('session-bbbb2222')
    expect(summaryFileName(kept)).toBe('2026-12-01-fix-build.dsh-aaaa1111.md')

    await syncInputs(paths, [kept, dropped])
    expect((await readdir(paths.rolloutSummaries)).sort()).toEqual([
      '2026-01-01-imported.md', summaryFileName(kept), summaryFileName(dropped),
    ].sort())
    await syncInputs(paths, [kept])
    expect((await readdir(paths.rolloutSummaries)).sort()).toEqual(['2026-01-01-imported.md', summaryFileName(kept)].sort())
    const raw = await readFile(paths.rawMemories, 'utf8')
    expect(raw).toContain('## Session session-aaaa1111')
    expect(raw).not.toContain('session-bbbb2222')
  })
})

describe('memory folder', () => {
  it('imports codex memories once and tracks changes against the baseline', async () => {
    const codex = join(directory, 'codex')
    await mkdir(join(codex, 'skills', 'deploy'), { recursive: true })
    await writeFile(join(codex, 'MEMORY.md'), '# Task Group\n')
    await writeFile(join(codex, 'memory_summary.md'), 'v1\ncodex summary\n')
    await writeFile(join(codex, 'skills', 'deploy', 'SKILL.md'), 'deploy\n')
    await writeFile(join(codex, 'raw_memories.md'), 'not imported\n')

    expect(await ensureMemoryRoot(paths, codex)).toBe(true)
    expect(await readFile(paths.summary, 'utf8')).toBe('v1\ncodex summary\n')
    expect(await readFile(join(paths.skills, 'deploy', 'SKILL.md'), 'utf8')).toBe('deploy\n')
    await expect(readFile(paths.rawMemories, 'utf8')).rejects.toThrow()
    expect(await ensureMemoryRoot(paths, codex)).toBe(false)
    expect(await stagedDiff(paths.root)).toBe('')

    await writeNote(paths, ' prefer pnpm ', Date.UTC(2026, 11, 10))
    await writeFile(join(paths.stage1, 'x.json'), '{}')
    expect(await countPendingNotes(paths)).toBe(1)
    const diff = await stagedDiff(paths.root)
    expect(diff).toContain('+prefer pnpm')
    expect(diff).not.toContain('.state')
    await commitBaseline(paths.root, await stagedTree(paths.root), ['MEMORY.md'], 'Consolidate')
    expect(await countPendingNotes(paths)).toBe(0)
    expect(await stagedDiff(paths.root)).toBe('')
  })

  it('commits the state a run started from plus the files it may write, and leaves later notes pending', async () => {
    await ensureMemoryRoot(paths, undefined)
    await writeNote(paths, 'taken in', Date.UTC(2026, 11, 10))
    await stagedDiff(paths.root)
    const tree = await stagedTree(paths.root)
    await writeFile(paths.handbook, 'written by the run\n')
    await writeNote(paths, 'written meanwhile', Date.UTC(2026, 11, 11))
    await commitBaseline(paths.root, tree, ['MEMORY.md', 'memory_summary.md', 'skills'], 'Consolidate')
    expect(await countPendingNotes(paths)).toBe(1)
    const diff = await stagedDiff(paths.root)
    expect(diff).toContain('+written meanwhile')
    expect(diff).not.toContain('taken in')
    expect(diff).not.toContain('written by the run')
  })

  it('undoes what a run wrote and keeps the edits made before it', async () => {
    await ensureMemoryRoot(paths, undefined)
    await writeFile(paths.handbook, 'edited by hand\n')
    await stagedDiff(paths.root)
    const tree = await stagedTree(paths.root)
    await writeFile(paths.handbook, 'half')
    await writeFile(paths.summary, 'half')
    await mkdir(join(paths.skills, 'stray'), { recursive: true })
    await writeFile(join(paths.skills, 'stray', 'SKILL.md'), 'stray')
    await restoreStaged(paths.root, tree, ['MEMORY.md', 'memory_summary.md', 'skills'])
    expect(await readFile(paths.handbook, 'utf8')).toBe('edited by hand\n')
    expect((await readdir(paths.root)).sort()).toEqual(['.git', '.gitignore', '.state', 'MEMORY.md', 'notes'])
    expect(await stagedDiff(paths.root)).toContain('+edited by hand')
  })

  it('is created once by Hosts that start together, and finished after an attempt that stopped halfway', async () => {
    const codex = join(directory, 'codex')
    await mkdir(codex, { recursive: true })
    await writeFile(join(codex, 'MEMORY.md'), '# Task Group\n')
    await mkdir(paths.root, { recursive: true })
    await git(paths.root, ['init', '--quiet'])
    const results = await Promise.all([1, 2, 3].map(() => ensureMemoryRoot(paths, codex)))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect((await git(paths.root, ['log', '--format=%s'])).trim()).toBe('Import codex memories')
    expect(await stagedDiff(paths.root)).toBe('')
  })

  it('starts empty without codex memories', async () => {
    expect(await ensureMemoryRoot(paths, join(directory, 'missing'))).toBe(false)
    expect(await stagedDiff(paths.root)).toBe('')
  })
})

describe('redactSecrets', () => {
  it('replaces tokens, credentials, and labelled secrets', () => {
    const text = [
      'key sk-abcdefghijklmnopqrstuvwx',
      'gh ghp_abcdefghijklmnopqrstuvwxyz0123',
      'Authorization: Bearer abcdefghijklmnop.qrs',
      'url https://u:p4ss@example.com/x?token=abc123&page=2',
      'password = hunter2hunter2',
    ].join('\n')
    const redacted = redactSecrets(text)
    for (const secret of ['sk-abc', 'ghp_', 'abcdefghijklmnop.qrs', 'p4ss', 'abc123', 'hunter2']) expect(redacted).not.toContain(secret)
    expect(redacted).toContain('Bearer [REDACTED_SECRET]')
    expect(redacted).toContain('page=2')
    expect(redacted).toContain('password = [REDACTED_SECRET]')
  })

  it('leaves ordinary text alone', () => {
    expect(redactSecrets('run pnpm test in apps/tui')).toBe('run pnpm test in apps/tui')
  })
})
