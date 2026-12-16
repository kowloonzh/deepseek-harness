/**
 * The memory folder of the TUI memory plugin: its layout, the per-Session extraction records, the
 * leases that let several Hosts share one folder, read counts, the consolidation inputs, the git
 * baseline, and the one-time import of codex memories.
 *
 * Everything here is plain file work, so it runs and is tested without a Host. Several Hosts may
 * run against the same folder at once; they coordinate only through the files below:
 * - `.state/claims/<session>.json` and `.state/phase2.lock` are leases: a holder renews its lease
 *   while it works, and an expired lease may be taken over;
 * - every other shared file is written whole to a temporary file and renamed into place;
 * - read counts are appended to one file per Host and folded in by the consolidation holder.
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Paths inside one memory folder. */
export interface MemoryPaths {
  readonly root: string
  /** Navigation summary added to new Sessions; its first line is `v1`. */
  readonly summary: string
  /** Searchable handbook. */
  readonly handbook: string
  /** Consolidation input: the selected raw memories. */
  readonly rawMemories: string
  readonly rolloutSummaries: string
  readonly skills: string
  /** Notes written with `/memory note`. */
  readonly notes: string
  /** Consolidation input: the change since the last consolidation. */
  readonly diff: string
  readonly state: string
  readonly stage1: string
  readonly failures: string
  readonly claims: string
  readonly usage: string
  readonly phase2Lock: string
  /** The latest consolidation report, by any Host. */
  readonly phase2Report: string
  /** When the latest MEMORY.md trim started, by any Host. */
  readonly trimReport: string
}

/** File name of the consolidation diff inside the memory folder. */
export const DIFF_FILE = 'phase2_workspace_diff.md'

/**
 * The layout of one memory folder.
 * @param root - absolute memory folder.
 * @returns its paths.
 */
export function memoryPaths(root: string): MemoryPaths {
  const state = join(root, '.state')
  return {
    root,
    summary: join(root, 'memory_summary.md'),
    handbook: join(root, 'MEMORY.md'),
    rawMemories: join(root, 'raw_memories.md'),
    rolloutSummaries: join(root, 'rollout_summaries'),
    skills: join(root, 'skills'),
    notes: join(root, 'notes'),
    diff: join(root, DIFF_FILE),
    state,
    stage1: join(state, 'stage1'),
    failures: join(state, 'failures'),
    claims: join(state, 'claims'),
    usage: join(state, 'usage'),
    phase2Lock: join(state, 'phase2.lock'),
    phase2Report: join(state, 'phase2.json'),
    trimReport: join(state, 'trim.json'),
  }
}

/** The extraction result of one Session. */
export interface Stage1Record {
  readonly version: 1
  readonly sessionId: string
  readonly cwd?: string | undefined
  /** The Session's last activity the extraction read, in epoch milliseconds. */
  readonly sourceUpdatedAt: number
  readonly generatedAt: number
  /** Task-grouped memory for consolidation; '' when the Session held nothing worth keeping. */
  readonly rawMemory: string
  /** Readable account of the Session, kept under `rollout_summaries/`. */
  readonly summary: string
  readonly slug: string
  /** Times a Session read this record's summary file. */
  readonly usageCount: number
  readonly lastUsage: number | null
}

/** A failed extraction, retried after `retryAt` until the attempt limit; new Session activity starts the count again. */
export interface FailureRecord {
  readonly sessionId: string
  /** Failed attempts on the Session as of `sourceUpdatedAt`. */
  readonly attempts: number
  readonly retryAt: number
  readonly error: string
  /** Last Session activity the failed attempts read. Absent in records written before it was kept. */
  readonly sourceUpdatedAt?: number
  /** How the model ended its reply, when the reply was not usable. */
  readonly finishReason?: string
  /** Characters in the reply saved next to this record as `<file>.reply.txt`. */
  readonly replyChars?: number
}

/** What one failed extraction leaves behind. */
export interface ExtractionFailureInput {
  readonly sessionId: string
  readonly error: string
  /** Last Session activity the attempt read. */
  readonly sourceUpdatedAt: number
  /** The model's reply, when it came back but could not be used; stored with secrets redacted by the caller. */
  readonly reply?: string | undefined
  readonly finishReason?: string | undefined
}

/** Retry delays after the first, second, and later failed extractions of a Session. */
export const RETRY_DELAYS_MS = [3_600_000, 4 * 3_600_000, 24 * 3_600_000] as const

/**
 * Make a file name out of a Session id.
 * @param sessionId - the Session id.
 * @returns a name with only safe characters.
 */
export function sessionFileName(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/gu, '_')
}

/**
 * Write a file whole: through a temporary file and a rename, so a reader never sees half of it.
 * @param path - destination.
 * @param text - content.
 */
export async function writeWhole(path: string, text: string): Promise<void> {
  const temporary = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temporary, text)
  await rename(temporary, path)
}

/**
 * Read a JSON file of the memory folder.
 * @param path - the file.
 * @returns its value, or undefined when it is missing or not JSON.
 */
export async function readJson<T>(path: string): Promise<T | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    return JSON.parse(text) as T
  } catch (error) {
    // A file another process left unreadable counts as missing; its next write replaces it.
    void error
    return undefined
  }
}

async function listFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/**
 * Read one Session's extraction record.
 * @param paths - the memory folder.
 * @param sessionId - the Session.
 * @returns the record, or undefined when there is none.
 */
export function readStage1(paths: MemoryPaths, sessionId: string): Promise<Stage1Record | undefined> {
  return readJson<Stage1Record>(join(paths.stage1, `${sessionFileName(sessionId)}.json`))
}

/**
 * Read every extraction record.
 * @param paths - the memory folder.
 * @returns the records, by file name.
 */
export async function readAllStage1(paths: MemoryPaths): Promise<Stage1Record[]> {
  const records: Stage1Record[] = []
  for (const file of await listFiles(paths.stage1)) {
    if (!file.endsWith('.json')) continue
    const record = await readJson<Stage1Record>(join(paths.stage1, file))
    if (record?.version === 1) records.push(record)
  }
  return records
}

/**
 * Store one Session's extraction record.
 * @param paths - the memory folder.
 * @param record - the record.
 */
export async function writeStage1(paths: MemoryPaths, record: Stage1Record): Promise<void> {
  await writeWhole(join(paths.stage1, `${sessionFileName(record.sessionId)}.json`), `${JSON.stringify(record, null, 2)}\n`)
}

/**
 * Read one Session's failure record.
 * @param paths - the memory folder.
 * @param sessionId - the Session.
 * @returns the record, or undefined after success or before any failure.
 */
export function readFailure(paths: MemoryPaths, sessionId: string): Promise<FailureRecord | undefined> {
  return readJson<FailureRecord>(join(paths.failures, `${sessionFileName(sessionId)}.json`))
}

/**
 * Read every failure record.
 * @param paths - the memory folder.
 * @returns the records, in no particular order.
 */
export async function readAllFailures(paths: MemoryPaths): Promise<FailureRecord[]> {
  const records: FailureRecord[] = []
  for (const file of await listFiles(paths.failures)) {
    if (!file.endsWith('.json')) continue
    const record = await readJson<FailureRecord>(join(paths.failures, file))
    if (record !== undefined) records.push(record)
  }
  return records
}

/**
 * Whether a failed Session is not tried again until it has new activity.
 * @param failure - the failure record.
 * @param maxAttempts - failed attempts after which extraction stops.
 * @returns true once the attempts reach the limit.
 */
export function failureGaveUp(failure: FailureRecord, maxAttempts: number): boolean {
  return failure.attempts >= maxAttempts
}

/**
 * Whether a failed Session may be extracted now.
 * @param failure - the failure record.
 * @param updatedAt - the Session's last activity.
 * @param now - the current time.
 * @param maxAttempts - failed attempts after which extraction stops.
 * @returns true when the Session has activity the failures did not read, or its retry is due and under the limit.
 */
export function failureAllowsRetry(failure: FailureRecord, updatedAt: number, now: number, maxAttempts: number): boolean {
  if (failure.sourceUpdatedAt !== undefined && updatedAt > failure.sourceUpdatedAt) return true
  return !failureGaveUp(failure, maxAttempts) && failure.retryAt <= now
}

/**
 * Record a failed extraction and when to retry it, and keep the unusable reply for diagnosis.
 * Attempts count again from 1 when the Session has activity the earlier failures did not read.
 * @param paths - the memory folder.
 * @param input - the failure.
 * @param now - the current time.
 * @returns the stored record.
 */
export async function recordFailure(paths: MemoryPaths, input: ExtractionFailureInput, now: number): Promise<FailureRecord> {
  const previous = await readFailure(paths, input.sessionId)
  const sameSource = previous !== undefined && (previous.sourceUpdatedAt === undefined || previous.sourceUpdatedAt >= input.sourceUpdatedAt)
  const attempts = (sameSource ? previous.attempts : 0) + 1
  const delay = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1] ?? RETRY_DELAYS_MS[0]
  const base = join(paths.failures, sessionFileName(input.sessionId))
  const record: FailureRecord = {
    sessionId: input.sessionId,
    attempts,
    retryAt: now + delay,
    error: input.error.slice(0, 500),
    sourceUpdatedAt: input.sourceUpdatedAt,
    ...(input.finishReason === undefined ? {} : { finishReason: input.finishReason }),
    ...(input.reply === undefined ? {} : { replyChars: input.reply.length }),
  }
  if (input.reply === undefined) await rm(`${base}.reply.txt`, { force: true })
  else await writeWhole(`${base}.reply.txt`, input.reply)
  await writeWhole(`${base}.json`, `${JSON.stringify(record)}\n`)
  return record
}

/**
 * Forget a Session's failures after it succeeded.
 * @param paths - the memory folder.
 * @param sessionId - the Session.
 */
export async function clearFailure(paths: MemoryPaths, sessionId: string): Promise<void> {
  const base = join(paths.failures, sessionFileName(sessionId))
  await rm(`${base}.json`, { force: true })
  await rm(`${base}.reply.txt`, { force: true })
}

/** An identity for this Host process, unique among the Hosts sharing a folder. */
export function newHostId(): string {
  return `${hostname().replace(/[^A-Za-z0-9-]/gu, '_')}-${String(process.pid)}-${randomBytes(3).toString('hex')}`
}

/** What a lease file holds. */
interface LeaseFile {
  readonly owner: string
  readonly expiresAt: number
}

/** A held lease. */
export interface Lease {
  readonly path: string
  readonly owner: string
  /**
   * Extend the lease.
   * @returns false when another Host took it over; the holder then stops its work.
   */
  renew(): Promise<boolean>
  /** Give the lease up; a lease another Host took over is left alone. */
  release(): Promise<void>
}

/** How long a lease takeover waits for a competing takeover to land before checking who won. */
export const LEASE_SETTLE_MS = 250

/**
 * Take a lease unless a live holder has it. A new lease file is created exclusively; an expired
 * one is replaced, and after {@link LEASE_SETTLE_MS} the file says which of the competing Hosts won.
 * @param path - the lease file.
 * @param owner - this Host's id.
 * @param ttlMs - how long the lease lasts without renewal.
 * @param now - clock.
 * @param settleMs - wait before checking a takeover.
 * @returns the lease, or undefined when another Host holds it.
 */
export async function acquireLease(
  path: string,
  owner: string,
  ttlMs: number,
  now: () => number = Date.now,
  settleMs = LEASE_SETTLE_MS,
): Promise<Lease | undefined> {
  const body = (): string => JSON.stringify({ owner, expiresAt: now() + ttlMs } satisfies LeaseFile)
  try {
    await writeFile(path, body(), { flag: 'wx' })
    return heldLease(path, owner, body)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const current = await readJson<LeaseFile>(path)
  if (current !== undefined && current.owner !== owner && current.expiresAt > now()) return undefined
  await writeWhole(path, body())
  await new Promise(resolve => setTimeout(resolve, settleMs))
  if ((await readJson<LeaseFile>(path))?.owner !== owner) return undefined
  return heldLease(path, owner, body)
}

function heldLease(path: string, owner: string, body: () => string): Lease {
  const ours = async (): Promise<boolean> => (await readJson<LeaseFile>(path))?.owner === owner
  return {
    path,
    owner,
    async renew() {
      if (!await ours()) return false
      await writeWhole(path, body())
      return true
    },
    async release() {
      if (await ours()) await rm(path, { force: true })
    },
  }
}

/**
 * Who holds a lease now.
 * @param path - the lease file.
 * @param now - the current time.
 * @returns the live holder, or undefined when the lease is free or expired.
 */
export async function leaseHolder(path: string, now: number): Promise<string | undefined> {
  const current = await readJson<LeaseFile>(path)
  return current !== undefined && current.expiresAt > now ? current.owner : undefined
}

/**
 * Record that a Session read a memory file.
 * @param paths - the memory folder.
 * @param hostId - this Host.
 * @param file - the file, relative to the memory folder.
 * @param at - when.
 */
export async function appendUsage(paths: MemoryPaths, hostId: string, file: string, at: number): Promise<void> {
  await appendFile(join(paths.usage, `${hostId}.jsonl`), `${JSON.stringify({ at, file })}\n`)
}

/**
 * Take in every Host's read records: move each file aside, read it, then delete it. Lines another
 * Host appends meanwhile go to a new file and are taken in next time.
 * @param paths - the memory folder.
 * @returns per file relative to the memory folder, the read count and latest read time.
 */
export async function drainUsage(paths: MemoryPaths): Promise<Map<string, { count: number; last: number }>> {
  const totals = new Map<string, { count: number; last: number }>()
  for (const file of await listFiles(paths.usage)) {
    const source = join(paths.usage, file)
    const draining = file.endsWith('.draining') ? source : `${source}.${randomBytes(3).toString('hex')}.draining`
    if (draining !== source) {
      try {
        await rename(source, draining)
      } catch (error) {
        // Another consolidation took the file first.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
    const text = await readFile(draining, 'utf8')
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      let entry: { at?: unknown; file?: unknown }
      try {
        entry = JSON.parse(line) as { at?: unknown; file?: unknown }
      } catch (error) {
        // A line cut short by a crash carries nothing usable.
        void error
        continue
      }
      if (typeof entry.file !== 'string' || typeof entry.at !== 'number') continue
      const total = totals.get(entry.file) ?? { count: 0, last: 0 }
      totals.set(entry.file, { count: total.count + 1, last: Math.max(total.last, entry.at) })
    }
    await rm(draining, { force: true })
  }
  return totals
}

/**
 * The memory file a successful tool read names, when it is one whose reads are counted.
 * @param root - the memory folder.
 * @param path - the absolute path the tool read.
 * @returns the path relative to the memory folder, or undefined.
 */
export function countedMemoryFile(root: string, path: string): string | undefined {
  const file = relative(root, path).split(sep).join('/')
  return /^rollout_summaries\/[^/]+\.md$/u.test(file) ? file : undefined
}

/** Summary files this plugin writes end in `.dsh-<8 characters>.md`; imported ones never do. */
const OWNED_SUMMARY = /\.dsh-[A-Za-z0-9]{8}\.md$/u

/**
 * The `rollout_summaries/` file name of one record.
 * @param record - the record.
 * @returns the file name.
 */
export function summaryFileName(record: Stage1Record): string {
  const day = new Date(record.sourceUpdatedAt).toISOString().slice(0, 10)
  const slug = record.slug.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 60) || 'session'
  const tail = record.sessionId.replace(/[^A-Za-z0-9]/gu, '').slice(-8).padStart(8, '0')
  return `${day}-${slug}.dsh-${tail}.md`
}

/** Bounds of the consolidation selection. */
export interface SelectionLimits {
  readonly maxMemories: number
  readonly maxUnusedDays: number
}

/**
 * The records the consolidation uses: those with a memory, used or made within `maxUnusedDays`,
 * most read first, then most recent, at most `maxMemories`.
 * @param records - every record.
 * @param limits - bounds.
 * @param now - the current time.
 * @returns the selected records, most recent Session first.
 */
export function selectForConsolidation(records: readonly Stage1Record[], limits: SelectionLimits, now: number): Stage1Record[] {
  const cutoff = now - limits.maxUnusedDays * 86_400_000
  const recent = (record: Stage1Record): number => record.lastUsage ?? record.generatedAt
  return records
    .filter(record => record.rawMemory.trim() !== '' && recent(record) >= cutoff)
    .sort((left, right) => right.usageCount - left.usageCount
      || recent(right) - recent(left)
      || left.sessionId.localeCompare(right.sessionId))
    .slice(0, limits.maxMemories)
    .sort((left, right) => right.sourceUpdatedAt - left.sourceUpdatedAt || left.sessionId.localeCompare(right.sessionId))
}

/**
 * The `raw_memories.md` text for the selected records.
 * @param records - the selection, in file order.
 * @returns the file text.
 */
export function rawMemoriesText(records: readonly Stage1Record[]): string {
  const blocks = records.map(record => [
    `## Session ${record.sessionId}`,
    `updated_at: ${new Date(record.sourceUpdatedAt).toISOString()}`,
    `cwd: ${record.cwd ?? 'unknown'}`,
    `rollout_summary_file: rollout_summaries/${summaryFileName(record)}`,
    '',
    record.rawMemory.trim(),
  ].join('\n'))
  return `# Raw Memories\n\nMerged extraction results, most recent Session first.\n\n${blocks.join('\n\n')}\n`
}

/**
 * The `rollout_summaries/` file text of one record.
 * @param record - the record.
 * @returns the file text.
 */
export function summaryFileText(record: Stage1Record): string {
  return [
    `session_id: ${record.sessionId}`,
    `updated_at: ${new Date(record.sourceUpdatedAt).toISOString()}`,
    `cwd: ${record.cwd ?? 'unknown'}`,
    '',
    record.summary.trim(),
    '',
  ].join('\n')
}

/**
 * Bring the consolidation inputs in line with the selection: rewrite `raw_memories.md`, write the
 * summary file of each selected record, and delete this plugin's summary files of records no
 * longer selected. Imported summary files are left alone; an empty selection creates no `raw_memories.md`.
 * @param paths - the memory folder.
 * @param selected - the selection.
 */
export async function syncInputs(paths: MemoryPaths, selected: readonly Stage1Record[]): Promise<void> {
  await mkdir(paths.rolloutSummaries, { recursive: true })
  const wanted = new Map(selected.map(record => [summaryFileName(record), summaryFileText(record)]))
  for (const file of await listFiles(paths.rolloutSummaries)) {
    if (OWNED_SUMMARY.test(file) && !wanted.has(file)) await rm(join(paths.rolloutSummaries, file), { force: true })
  }
  for (const [file, text] of wanted) {
    const path = join(paths.rolloutSummaries, file)
    if (await readFile(path, 'utf8').catch(() => undefined) !== text) await writeWhole(path, text)
  }
  const current = await readFile(paths.rawMemories, 'utf8').catch(() => undefined)
  // With nothing selected and no file yet, writing an empty one would only wake a consolidation.
  if (selected.length === 0 && current === undefined) return
  const raw = rawMemoriesText(selected)
  if (current !== raw) await writeWhole(paths.rawMemories, raw)
}

const GITIGNORE = ['.state/', DIFF_FILE, '*.tmp', ''].join('\n')

/** Git settings for every memory-folder command: no hooks, no signing, a local identity. */
const GIT_FLAGS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'commit.gpgsign=false',
  '-c', 'user.name=dsh memory',
  '-c', 'user.email=dsh-memory@localhost',
]

/**
 * Run git in the memory folder.
 * @param root - the memory folder.
 * @param args - git arguments.
 * @returns standard output.
 */
export async function git(root: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run('git', [...GIT_FLAGS, ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** How long one Host may take to create the memory folder before another takes over. */
const INIT_LEASE_MS = 60_000

/**
 * Create the memory folder when it is missing: the state folders, a git repository whose first
 * commit is the baseline, and, when `codexRoot` holds memories, a copy of them. Hosts that start
 * together wait for the one that creates it; an earlier attempt that stopped halfway is finished.
 * @param paths - the memory folder.
 * @param codexRoot - codex's memory folder to import from, or undefined to import nothing.
 * @returns whether codex memories were imported now.
 */
export async function ensureMemoryRoot(paths: MemoryPaths, codexRoot: string | undefined): Promise<boolean> {
  for (const directory of [paths.root, paths.stage1, paths.failures, paths.claims, paths.usage, paths.notes]) {
    await mkdir(directory, { recursive: true })
  }
  const owner = newHostId()
  for (const deadline = Date.now() + 2 * INIT_LEASE_MS; Date.now() < deadline;) {
    if (await hasBaseline(paths.root)) return false
    const lease = await acquireLease(join(paths.state, 'init.lock'), owner, INIT_LEASE_MS)
    if (lease === undefined) {
      await new Promise(resolve => setTimeout(resolve, LEASE_SETTLE_MS))
      continue
    }
    try {
      if (await hasBaseline(paths.root)) return false
      const imported = codexRoot !== undefined && await importCodexMemories(paths, codexRoot)
      await writeWhole(join(paths.root, '.gitignore'), GITIGNORE)
      await git(paths.root, ['init', '--quiet'])
      await git(paths.root, ['add', '-A'])
      await git(paths.root, ['commit', '--quiet', '--allow-empty', '-m', imported ? 'Import codex memories' : 'Start memory'])
      return imported
    } finally {
      await lease.release()
    }
  }
  throw new Error(`another Host did not finish creating ${paths.root}`)
}

async function hasBaseline(root: string): Promise<boolean> {
  if (!await exists(join(root, '.git'))) return false
  try {
    await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    return true
  } catch (error) {
    // git exits with 1 when the repository has no commit; any other failure is a broken one.
    if ((error as { readonly code?: unknown }).code === 1) return false
    throw error
  }
}

/**
 * Copy codex's consolidated memories into the memory folder, adding only files that are missing:
 * `MEMORY.md`, `memory_summary.md`, `skills/`, and `rollout_summaries/`.
 * @param paths - the memory folder.
 * @param codexRoot - codex's memory folder.
 * @returns whether anything was copied.
 */
export async function importCodexMemories(paths: MemoryPaths, codexRoot: string): Promise<boolean> {
  let copied = false
  for (const name of ['MEMORY.md', 'memory_summary.md', 'skills', 'rollout_summaries']) {
    const source = join(codexRoot, name)
    if (!await exists(source)) continue
    await cp(source, join(paths.root, name), { recursive: true, force: false, errorOnExist: false })
    copied = true
  }
  return copied
}

/**
 * Stage every change and say whether any exists against the baseline.
 * @param root - the memory folder.
 * @returns the staged diff against the last commit, or '' when nothing changed.
 */
export async function stagedDiff(root: string): Promise<string> {
  await git(root, ['add', '-A'])
  if ((await git(root, ['diff', '--cached', '--name-only'])).trim() === '') return ''
  return git(root, ['diff', '--cached', '--no-color', '--no-ext-diff'])
}

/**
 * Keep the staged state, so a run can be committed or undone without other changes made meanwhile.
 * @param root - the memory folder.
 * @returns the git tree id.
 */
export async function stagedTree(root: string): Promise<string> {
  return (await git(root, ['write-tree'])).trim()
}

/**
 * Make a staged state plus the present text of some files the new baseline. Anything else that
 * changed since, such as a note written meanwhile, stays a change for the next consolidation.
 * @param root - the memory folder.
 * @param tree - the state from {@link stagedTree}.
 * @param files - folder-relative files and directories the run may have changed.
 * @param message - commit message.
 */
export async function commitBaseline(root: string, tree: string, files: readonly string[], message: string): Promise<void> {
  await git(root, ['read-tree', tree])
  for (const file of files) {
    // git refuses a path that neither the index nor the folder has.
    if (await exists(join(root, file)) || await isStaged(root, file)) await git(root, ['add', '-A', '--', file])
  }
  if ((await git(root, ['diff', '--cached', '--name-only'])).trim() === '') return
  await git(root, ['commit', '--quiet', '-m', message])
}

/**
 * Put files back as a staged state has them, removing files it lacks, and unstage everything;
 * other files keep their changes for the next attempt.
 * @param root - the memory folder.
 * @param tree - the state from {@link stagedTree}.
 * @param files - folder-relative files and directories.
 */
export async function restoreStaged(root: string, tree: string, files: readonly string[]): Promise<void> {
  await git(root, ['read-tree', tree])
  for (const file of files) {
    if (await isStaged(root, file)) await git(root, ['checkout', '--quiet', '--', file])
  }
  await git(root, ['clean', '--quiet', '-fd', '--', ...files])
  await git(root, ['reset', '--quiet'])
}

async function isStaged(root: string, file: string): Promise<boolean> {
  return (await git(root, ['ls-files', '--', file])) !== ''
}

/** One `# Task Group:` block of MEMORY.md, or the text before the first one. */
export interface HandbookBlock {
  /** 1-based line the block starts on. */
  readonly line: number
  /** Size in UTF-8 bytes. */
  readonly bytes: number
  /** The block's first line. */
  readonly heading: string
}

/**
 * Split MEMORY.md into its task-group blocks, in file order.
 * @param text - MEMORY.md.
 * @returns the blocks; text before the first heading is a block of its own.
 */
export function handbookBlocks(text: string): HandbookBlock[] {
  const blocks: { line: number; bytes: number; heading: string }[] = []
  let current: { line: number; bytes: number; heading: string } | undefined
  const lines = text.split('\n')
  for (const [index, line] of lines.entries()) {
    if (current === undefined || line.startsWith('# Task Group:')) {
      current = { line: index + 1, bytes: 0, heading: line }
      blocks.push(current)
    }
    // Every line but the last ends with a newline.
    current.bytes += Buffer.byteLength(line) + (index < lines.length - 1 ? 1 : 0)
  }
  return blocks.filter(block => block.bytes > 0)
}

/**
 * Pick the blocks one trim works on: from the end of MEMORY.md, where the older and less useful memory sits,
 * until they hold the bytes to remove.
 * @param blocks - every block, in file order.
 * @param bytesToRemove - how much the trim must take out.
 * @returns the chosen blocks, in file order.
 */
export function trimBlocks(blocks: readonly HandbookBlock[], bytesToRemove: number): HandbookBlock[] {
  const chosen: HandbookBlock[] = []
  let total = 0
  for (const block of [...blocks].reverse()) {
    if (total >= bytesToRemove) break
    if (!block.heading.startsWith('# Task Group:')) continue
    chosen.unshift(block)
    total += block.bytes
  }
  return chosen
}

/**
 * Write a note for the next consolidation.
 * @param paths - the memory folder.
 * @param text - the note.
 * @param now - the current time.
 * @returns the note's path.
 */
export async function writeNote(paths: MemoryPaths, text: string, now: number): Promise<string> {
  await mkdir(paths.notes, { recursive: true })
  const stamp = new Date(now).toISOString().replace(/[:.]/gu, '-')
  const path = join(paths.notes, `${stamp}-${randomBytes(2).toString('hex')}.md`)
  await writeWhole(path, `${text.trim()}\n`)
  return path
}

/**
 * Notes the last consolidation has not taken in: those newer than the baseline commit.
 * @param paths - the memory folder.
 * @returns how many there are.
 */
export async function countPendingNotes(paths: MemoryPaths): Promise<number> {
  try {
    const output = await git(paths.root, ['status', '--porcelain', '--untracked-files=all', '--', 'notes'])
    return output.split('\n').filter(line => line.trim() !== '').length
  } catch (error) {
    // No repository yet: nothing has been taken in, and nothing was written either.
    void error
    return 0
  }
}

/** Secrets the redaction replaces, each with its replacement; a captured label stays in front. */
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/gu, '[REDACTED_SECRET]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/gu, '[REDACTED_SECRET]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/gu, '[REDACTED_SECRET]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/gu, '[REDACTED_SECRET]'],
  [/\bAKIA[0-9A-Z]{16}\b/gu, '[REDACTED_SECRET]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gu, '[REDACTED_SECRET]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, '[REDACTED_SECRET]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gu, '$1 [REDACTED_SECRET]'],
  [/([?&](?:token|access_token|api_key|apikey|key|password|secret|sig|signature)=)[^&\s"'<>]+/giu, '$1[REDACTED_SECRET]'],
  [/(\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s:@"'<>]+:[^/\s@"'<>]+@/gu, '$1[REDACTED_SECRET]@'],
  [/(\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\b\s*[:=]\s*["']?)(?!\[REDACTED_SECRET\])[^\s"',;&]{6,}/giu, '$1[REDACTED_SECRET]'],
]

/**
 * Replace secrets in text with `[REDACTED_SECRET]`, keeping the label in front of a labelled one.
 * @param text - text that may hold secrets.
 * @returns the text without them.
 */
export function redactSecrets(text: string): string {
  let result = text
  for (const [pattern, replacement] of SECRET_PATTERNS) result = result.replace(pattern, replacement)
  return result
}
