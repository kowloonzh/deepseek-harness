/** `/loop` parsing, the Host tasks it creates, its listing, and how its runs read in the transcript. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule/client'
import { describe, expect, it } from 'vitest'
import {
  LOOP_LIFETIME_MS,
  describeLoops,
  loopEndsAt,
  loopTasks,
  isLoopTask,
  fixedLoopRequest,
  holdTasks,
  isRepeatingTask,
  loopTitle,
  parseLoopCommand,
  pauseSessionLoops,
  promptOfRunText,
  releaseTasks,
  resumeSessionLoops,
  scheduledPrompts,
  selfPacedRunOf,
  selfPacedRunText,
  schedulePace,
  sessionLoops,
  sessionSchedules,
} from '../src/loop.ts'
import type { AutoPauseRecord, LoopScheduleApi } from '../src/loop.ts'
import { clampDelay } from '../src/host/loop.ts'

const SESSION = brandString<SessionId>('session-a')
const OTHER = brandString<SessionId>('session-b')

function entry(title: string, scheduledAt: string, overrides: Partial<ScheduleCatalogEntry> = {}): ScheduleCatalogEntry {
  return {
    id: `task-${title}-${scheduledAt}`,
    title,
    prompt: 'p',
    status: 'active',
    scheduledAt,
    target: { kind: 'session', sessionId: SESSION },
    ...overrides,
  } as ScheduleCatalogEntry
}

function fixedLoopRequestTiming(): Partial<ScheduleCatalogEntry> {
  const request = fixedLoopRequest('p', 300, SESSION, Date.parse('2026-12-07T03:00:00Z'))
  return request.timing.kind === 'rrule' ? { kind: 'rrule', rrule: request.timing.rrule } : {}
}

describe('parseLoopCommand', () => {
  it('pauses and resumes with the same arguments as stop, and reads longer text as a prompt', () => {
    expect(parseLoopCommand(' pause ')).toEqual({ kind: 'pause', which: 'all' })
    expect(parseLoopCommand('Pause ALL')).toEqual({ kind: 'pause', which: 'all' })
    expect(parseLoopCommand('resume 2')).toEqual({ kind: 'resume', which: 2 })
    expect(parseLoopCommand('pause the music')).toEqual({ kind: 'start', prompt: 'pause the music' })
  })

  it('lists with no arguments and stops with stop, stop all, or stop n', () => {
    expect(parseLoopCommand('  ')).toEqual({ kind: 'list' })
    expect(parseLoopCommand('stop')).toEqual({ kind: 'stop', which: 'all' })
    expect(parseLoopCommand(' STOP all ')).toEqual({ kind: 'stop', which: 'all' })
    expect(parseLoopCommand('stop 2')).toEqual({ kind: 'stop', which: 2 })
  })

  it('reads a leading interval token', () => {
    expect(parseLoopCommand('5m check the build')).toEqual({ kind: 'start', prompt: 'check the build', intervalSeconds: 300 })
    expect(parseLoopCommand('2h  summarize')).toEqual({ kind: 'start', prompt: 'summarize', intervalSeconds: 7200 })
    expect(parseLoopCommand('30s ping')).toEqual({ kind: 'start', prompt: 'ping', intervalSeconds: 30 })
  })

  it('keeps the line breaks and spacing of the prompt after a leading interval', () => {
    expect(parseLoopCommand('5m check:\n  - a\n  - b')).toEqual({ kind: 'start', prompt: 'check:\n  - a\n  - b', intervalSeconds: 300 })
  })

  it('reads a trailing every clause', () => {
    expect(parseLoopCommand('check CI every 10 minutes')).toEqual({ kind: 'start', prompt: 'check CI', intervalSeconds: 600 })
    expect(parseLoopCommand('check CI every hour')).toEqual({ kind: 'start', prompt: 'check CI', intervalSeconds: 3600 })
  })

  it('starts a self-paced loop without an interval', () => {
    expect(parseLoopCommand('watch the deploy')).toEqual({ kind: 'start', prompt: 'watch the deploy' })
  })

  it('rejects an empty prompt, a slash command, and a zero interval', () => {
    expect(parseLoopCommand('5m').kind).toBe('invalid')
    expect(parseLoopCommand('5m /compact').kind).toBe('invalid')
    expect(parseLoopCommand('0m ping').kind).toBe('invalid')
  })
})

describe('fixed loop request', () => {
  it('creates a minutely rrule that ends 7 days after now, rounding the interval up to whole minutes', () => {
    const now = Date.parse('2026-12-07T03:04:05.678Z')
    const request = fixedLoopRequest('check the build', 90, SESSION, now)
    expect(request).toEqual({
      title: '/loop · every 2m · check the build',
      prompt: 'check the build',
      timing: { kind: 'rrule', rrule: 'DTSTART:20261207T030405Z\nRRULE:FREQ=MINUTELY;INTERVAL=2;UNTIL=20261214T030405Z' },
      target: { kind: 'session', sessionId: SESSION },
    })
  })

  it('bounds the title and labels hour intervals', () => {
    const title = loopTitle('every 1h', 'x'.repeat(300))
    expect(Array.from(title)).toHaveLength(120)
    expect(title.endsWith('…')).toBe(true)
    expect(fixedLoopRequest('p', 3600, SESSION, 0).title).toBe('/loop · every 1h · p')
    const emoji = loopTitle('every 1h', '🚀'.repeat(100))
    expect(emoji.length).toBeLessThanOrEqual(120)
    expect(emoji).toMatch(/🚀…$/u)
    expect(emoji).not.toMatch(/\p{Cs}/u)
  })
})

describe('self-paced runs', () => {
  it('carries the prompt and the loop_wakeup instruction, and strips it for display', () => {
    const text = selfPacedRunText('watch the deploy', Date.parse('2026-12-14T03:00:00Z'))
    expect(text.startsWith('watch the deploy\n\n(This prompt runs in a /loop')).toBe(true)
    expect(text).toContain('loop_wakeup')
    expect(text).toContain('A prompt that names no end keeps repeating')
    expect(text).toContain('The loop ends at 2026-12-14T03:00:00.000Z.)')
    expect(promptOfRunText(text)).toBe('watch the deploy')
    expect(promptOfRunText('plain')).toBe('plain')
  })

  it('reads when a loop ends from its rrule or its run text', () => {
    expect(loopEndsAt(entry('t', '2026-12-07T03:00:00Z', fixedLoopRequestTiming()))).toBe(Date.parse('2026-12-14T03:00:00Z'))
    expect(loopEndsAt(entry('t', '2026-12-07T03:00:00Z', { kind: 'after', prompt: selfPacedRunText('w', Date.parse('2026-12-14T03:00:00Z')) }))).toBe(Date.parse('2026-12-14T03:00:00Z'))
    expect(loopEndsAt(entry('t', '2026-12-07T03:00:00Z', { kind: 'after', prompt: 'plain' }))).toBeUndefined()
    expect(loopEndsAt(entry('t', '2026-12-07T03:00:00Z', { kind: 'rrule', rrule: 'RRULE:FREQ=MINUTELY' }))).toBeUndefined()
  })

  it('collects the loop tasks of a Session in every status, and tasks this terminal owns', () => {
    const owned = entry('CI watch', '2026-12-07T03:00:00Z', { id: 'task-owned' } as Partial<ScheduleCatalogEntry>)
    const catalog = [
      entry('/loop · every 5m · a', '2026-12-07T03:00:00Z', { status: 'paused' }),
      entry('/loop · self-paced · b', '2026-12-07T03:00:00Z', { status: 'ended' }),
      entry('reminder', '2026-12-07T03:00:00Z'),
      owned,
    ]
    expect(loopTasks(catalog, SESSION).map(item => item.title)).toEqual(['/loop · every 5m · a', '/loop · self-paced · b'])
    expect(loopTasks(catalog, SESSION, new Set([owned.id])).map(item => item.title)).toContain('CI watch')
  })

  it('clamps the booked delay to 60-3600 seconds', () => {
    expect(clampDelay(undefined)).toBe(60)
    expect(clampDelay(5)).toBe(60)
    expect(clampDelay(270.4)).toBe(270)
    expect(clampDelay(99_999)).toBe(3600)
  })
})

describe('session loops', () => {
  it('lists every active or paused task of the Session in start order, which running does not change', () => {
    const endsAt = Date.parse('2026-12-07T03:05:00Z') + LOOP_LIFETIME_MS
    const catalog = [
      // Created last but next to run: still listed last.
      entry('/loop · every 5m · b', '2026-12-07T03:01:00Z', { createdAt: '2026-12-07T03:20:00Z' }),
      // A self-paced link booked just now for a loop started at 03:05.
      entry('/loop · self-paced · a', '2026-12-07T04:00:00Z', { createdAt: '2026-12-07T03:50:00Z', prompt: selfPacedRunText('a', endsAt) }),
      entry('reminder', '2026-12-07T05:00:00Z', { createdAt: '2026-12-07T03:00:00Z', status: 'paused' }),
      entry('/loop · every 5m · done', '2026-12-07T03:00:00Z', { status: 'ended' }),
      entry('/loop · every 5m · other', '2026-12-07T03:00:00Z', { target: { kind: 'session', sessionId: OTHER } }),
    ]
    expect(sessionSchedules(catalog, SESSION).map(item => item.title)).toEqual(['reminder', '/loop · self-paced · a', '/loop · every 5m · b'])
    expect(sessionLoops(catalog, SESSION).map(item => item.title)).toEqual(['/loop · self-paced · a', '/loop · every 5m · b'])
    expect(isLoopTask(entry('reminder', '2026-12-07T05:00:00Z'))).toBe(false)
  })

  it('recognizes a retitled loop by its 7-day end or its run text', () => {
    const at = '2026-12-07T05:00:00Z'
    expect(isLoopTask(entry('CI watch', at, fixedLoopRequestTiming()))).toBe(true)
    expect(isLoopTask(entry('CI watch', at, { kind: 'after', prompt: selfPacedRunText('w', Date.parse(at)) }))).toBe(true)
    expect(isLoopTask(entry('Scan', at, { kind: 'rrule', rrule: 'DTSTART:20261207T030000Z\nRRULE:FREQ=MINUTELY;UNTIL=20261208T030000Z' }))).toBe(false)
  })

  it('tells a repeating task from a one-shot one', () => {
    const at = '2026-12-07T05:00:00Z'
    expect(isRepeatingTask(entry('t', at, fixedLoopRequestTiming()))).toBe(true)
    expect(isRepeatingTask(entry('t', at, { kind: 'after' }))).toBe(false)
    expect(isRepeatingTask(entry('t', at, { kind: 'rrule', rrule: 'RRULE:FREQ=DAILY;COUNT=1' }))).toBe(false)
    expect(isRepeatingTask(entry('t', at, { kind: 'rrule', rrule: 'RRULE:FREQ=DAILY;COUNT=10' }))).toBe(true)
  })

  it('reads the pace from the timing, not the title', () => {
    const rrule = (rule: string) => entry('t', '2026-12-07T03:00:00Z', { kind: 'rrule', rrule: `DTSTART:20261207T030000Z\nRRULE:${rule}` })
    expect(schedulePace(rrule('FREQ=MINUTELY;INTERVAL=15;UNTIL=20261214T030000Z'))).toBe('every 15m')
    expect(schedulePace(rrule('FREQ=HOURLY;INTERVAL=2'))).toBe('every 2h')
    expect(schedulePace(rrule('FREQ=MINUTELY'))).toBe('every 1m')
    expect(schedulePace(rrule('FREQ=WEEKLY;BYDAY=MO'))).toBe('rrule')
    expect(schedulePace(entry('/loop · self-paced · a', '2026-12-07T03:00:00Z', { kind: 'after' }))).toBe('self-paced')
    expect(schedulePace(entry('t', '2026-12-07T03:00:00Z', { kind: 'at' }))).toBe('once')
    expect(schedulePace(entry('t', '2026-12-07T03:00:00Z', { kind: 'every', everySeconds: 90 }))).toBe('every 90s')
    expect(schedulePace(entry('t', '2026-12-07T03:00:00Z', { kind: 'daily', time: '09:00' }))).toBe('daily 09:00')
    expect(schedulePace(entry('t', '2026-12-07T03:00:00Z', { kind: 'weekly', time: '09:00' }))).toBe('weekly 09:00')
    expect(schedulePace(entry('t', '2026-12-07T03:00:00Z', { kind: 'cron', expression: '0 9 * * *' }))).toBe('cron 0 9 * * *')
  })

  it('numbers the listing for /loop stop', () => {
    const now = Date.parse('2026-12-07T03:00:00Z')
    expect(describeLoops([], now)).toContain('No loops')
    const text = describeLoops([
      entry('/loop · self-paced · a', '2026-12-07T03:10:00Z', { kind: 'after' }),
      entry('/loop · every 30m · b', '2026-12-07T05:30:00Z', { kind: 'rrule', rrule: 'DTSTART:20261207T030000Z\nRRULE:FREQ=MINUTELY;INTERVAL=15' }),
      entry('Scan mentions', '2026-12-07T03:01:00Z', { kind: 'rrule', rrule: 'DTSTART:20261207T030000Z\nRRULE:FREQ=MINUTELY;INTERVAL=5' }),
    ], now)
    expect(text).toContain('1. [loop] self-paced · a  (next run in 10m)')
    expect(text).toContain('2. [loop] every 15m · b  (next run in 2h30m)')
    expect(text).toContain('3. [schedule] every 5m · Scan mentions  (next run in 1m)')
    expect(text).toContain('/loop stop <n>')
    expect(describeLoops([entry('/loop · every 5m · c', '2026-12-07T03:05:00Z', { status: 'paused' })], now)).toContain('· c  (paused)')
  })
})

describe('pausing and resuming', () => {
  /** Schedule writes over an in-memory catalog that refuses to resume the ids in `refused`. */
  function schedule(
    entries: ScheduleCatalogEntry[], refused: readonly string[] = [],
  ): LoopScheduleApi & { entries: ScheduleCatalogEntry[] } {
    const api = {
      entries,
      catalog: async () => [...api.entries],
      create: async (request: Parameters<LoopScheduleApi['create']>[0]) => {
        const after = request.timing.kind === 'after' ? request.timing.after_seconds : 0
        const task = entry(request.title, new Date(Date.now() + after * 1000).toISOString(), { kind: 'after', prompt: request.prompt })
        api.entries.push(task)
        return task
      },
      setActive: async (id: string, active: boolean) => {
        if (active && refused.includes(id)) throw new Error('refused')
        api.entries = api.entries.map(item => item.id === id ? { ...item, status: active ? 'active' : 'paused' } : item)
      },
      remove: async (id: string) => { api.entries = api.entries.filter(item => item.id !== id) },
    }
    return api
  }
  const later = (ms: number): string => new Date(Date.now() + ms).toISOString()
  const link = (prompt: string, scheduledAt: string, overrides: Partial<ScheduleCatalogEntry> = {}): ScheduleCatalogEntry =>
    entry(loopTitle('self-paced', prompt), scheduledAt, {
      kind: 'after', prompt: selfPacedRunText(prompt, Date.now() + LOOP_LIFETIME_MS), ...overrides,
    })
  const fixed = (prompt: string, overrides: Partial<ScheduleCatalogEntry> = {}): ScheduleCatalogEntry => {
    const request = fixedLoopRequest(prompt, 300, SESSION, Date.now())
    if (request.timing.kind !== 'rrule') throw new Error('fixed loop without an rrule')
    return entry(request.title, later(300_000), { kind: 'rrule', rrule: request.timing.rrule, prompt, ...overrides })
  }

  it('books an overdue self-paced run again, although Schedule refuses to resume it', async () => {
    const overdue = link('watch', later(-60_000), { status: 'paused' })
    const api = schedule([overdue], [overdue.id])
    expect(await resumeSessionLoops(api, SESSION, new Set())).toEqual({ running: 1, failed: 0, paused: 0 })
    expect(api.entries.map(item => [item.status, item.prompt])).toEqual([['active', overdue.prompt]])
    expect(Date.parse(api.entries[0]?.scheduledAt ?? '')).toBeGreaterThan(Date.now())
  })

  it('resumes the other loops when one is refused', async () => {
    const refused = fixed('a', { status: 'paused' })
    const api = schedule([refused, fixed('b', { status: 'paused' })], [refused.id])
    expect(await resumeSessionLoops(api, SESSION, new Set())).toEqual({ running: 1, failed: 1, paused: 0 })
    expect(api.entries.map(item => item.status)).toEqual(['paused', 'active'])
  })

  it('holds an in-flight self-paced loop with one paused run, which resuming drops while the run still works', async () => {
    const run = { prompt: 'watch', endsAt: Date.now() + LOOP_LIFETIME_MS }
    const api = schedule([link('watch', later(-60_000), { status: 'ended' })])
    await pauseSessionLoops(api, SESSION, new Set(), run)
    expect(api.entries.map(item => item.status)).toEqual(['ended', 'paused'])
    expect(await resumeSessionLoops(api, SESSION, new Set(), run)).toEqual({ running: 1, failed: 0, paused: 0 })
    expect(api.entries).toEqual([])
  })

  /** A record kept in memory. */
  function memoryRecord(): AutoPauseRecord {
    let ids: readonly string[] = []
    return { ids: () => ids, replace: async (next) => { ids = next } }
  }

  it('resumes on opening only what leaving paused, and keeps a refused loop for the next opening', async () => {
    const held = fixed('held')
    const refused = fixed('refused')
    const api = schedule([held, refused, fixed('other')], [refused.id])
    const record = memoryRecord()
    expect(await holdTasks(api, SESSION, [held.id])).toBe(1)
    expect(await holdTasks(api, SESSION, [held.id])).toBe(0)
    await pauseSessionLoops(api, SESSION, new Set(), undefined, record)
    expect(api.entries.map(item => item.status)).toEqual(['paused', 'paused', 'paused'])
    expect(await resumeSessionLoops(api, SESSION, new Set(), undefined, record)).toEqual({ running: 1, failed: 1, paused: 1 })
    expect(api.entries.map(item => item.status)).toEqual(['paused', 'paused', 'active'])
    expect(record.ids()).toEqual([refused.id])
    expect(await releaseTasks(api, SESSION, [held.id, refused.id])).toEqual({ running: 1, failed: 1, ended: 0 })
    expect(api.entries.map(item => item.status)).toEqual(['active', 'paused', 'active'])
  })

  it('deletes a held loop past its 7-day end, but never another scheduled task', async () => {
    const over = link('old', later(60_000), { status: 'paused', prompt: selfPacedRunText('old', Date.now() - 1000) })
    const task = entry('Scan', later(60_000), {
      kind: 'rrule', rrule: 'DTSTART:20200101T000000Z\nRRULE:FREQ=MINUTELY;INTERVAL=5;UNTIL=20200102T000000Z', status: 'paused',
    })
    const api = schedule([over, task], [task.id])
    expect(await releaseTasks(api, SESSION, [over.id, task.id])).toEqual({ running: 0, failed: 1, ended: 1 })
    expect(api.entries.map(item => item.title)).toEqual(['Scan'])
  })

  it('does not revive a stopped self-paced loop', async () => {
    const api = schedule([link('watch', later(-60_000), { status: 'ended' })])
    await pauseSessionLoops(api, SESSION, new Set())
    expect(api.entries.map(item => item.status)).toEqual(['ended'])
  })
})

describe('scheduledPrompts', () => {
  it('finds the self-paced run a message starts', () => {
    const endsAt = Date.parse('2026-12-14T03:00:00Z')
    const text = selfPacedRunText('watch', endsAt)
    expect(selfPacedRunOf(text)).toEqual({ prompt: 'watch', endsAt })
    expect(selfPacedRunOf(`[SCHEDULE REMINDER]\nreminder_prompt_json: ${JSON.stringify(text)}`)).toEqual({ prompt: 'watch', endsAt })
    expect(selfPacedRunOf('hello')).toBeUndefined()
  })

  it('reads one reminder and strips the self-paced instruction', () => {
    const text = `[SCHEDULE REMINDER]\nreminder_prompt_json: ${JSON.stringify(selfPacedRunText('watch', Date.parse('2026-12-14T03:00:00Z')))}`
    expect(scheduledPrompts(text)).toEqual(['watch'])
  })

  it('reads a batch and ignores other text', () => {
    const text = `[SCHEDULE REMINDER BATCH]\nreminders_json: ${JSON.stringify([{ reminder_prompt: 'a' }, { reminder_prompt: 'b' }, {}])}`
    expect(scheduledPrompts(text)).toEqual(['a', 'b'])
    expect(scheduledPrompts('hello')).toBeUndefined()
    expect(scheduledPrompts('[SCHEDULE REMINDER]\nreminder_prompt_json: {')).toBeUndefined()
  })
})
