/** `/swarm` argument parsing and the board text. */

import type { SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { hostStopTime } from '../src/host/swarm.ts'
import { describeSwarmBoard, parseSwarmArguments, parseSwarmCommandRequest } from '../src/swarm.ts'

describe('/swarm arguments', () => {
  it('reads the mode requests and takes anything else as a task', () => {
    expect(parseSwarmArguments('')).toEqual({ kind: 'request', request: 'on' })
    expect(parseSwarmArguments(' off ')).toEqual({ kind: 'request', request: 'off' })
    expect(parseSwarmArguments(' board')).toEqual({ kind: 'request', request: 'board' })
    expect(parseSwarmArguments(' off by one errors: fix them')).toEqual({ kind: 'task', task: 'off by one errors: fix them' })
    expect(parseSwarmCommandRequest('fix it')).toBeUndefined()
    // The TUI sends `recover` by itself; typed after /swarm it is a task.
    expect(parseSwarmCommandRequest('recover')).toBe('recover')
    expect(parseSwarmArguments('recover')).toEqual({ kind: 'task', task: 'recover' })
  })
})

describe('swarm board', () => {
  it('numbers tasks and subagents, names what a task waits for, and puts open work first', () => {
    expect(describeSwarmBoard({
      on: true,
      running: 1,
      limit: 8,
      members: [
        { name: 'docs', status: 'idle', completed: true, workedMs: 42_000 },
        { name: 'parser-fix', status: 'running', description: 'Fix the parser', workedMs: 130_000 },
        { name: 'probe', status: 'idle', completed: false },
      ],
      tasks: [
        { id: 'task-1', subject: 'Write docs', status: 'completed', owner: 'docs', blocked: false },
        { id: 'task-2', subject: 'Deploy', status: 'pending', blocked: true, waitsFor: ['task-3', 'task-10'] },
        { id: 'task-3', subject: 'Fix parser', status: 'in_progress', owner: 'parser-fix', blocked: false },
        { id: 'task-10', subject: 'Build image', status: 'pending', blocked: false },
      ],
    })).toBe([
      'Swarm on · 1/8 subagents running · 1/4 tasks completed',
      '',
      'Tasks',
      '   #3 [>] Fix parser · parser-fix',
      '  #10 [ ] Build image · ready to start',
      '   #2 [ ] Deploy · waits for #3, #10',
      '   #1 [x] Write docs · docs',
      '',
      'Subagents',
      '  2. parser-fix · running 2m10s · #3 · Fix the parser',
      '  1. docs · finished 42.0s',
      '  3. probe · stopped before finishing',
    ].join('\n'))
  })

  it('counts completed tasks beyond the last five', () => {
    const text = describeSwarmBoard({
      on: true,
      running: 0,
      limit: 8,
      members: [],
      tasks: Array.from({ length: 7 }, (_, index) =>
        ({ id: `task-${String(index + 1)}`, subject: `Step ${String(index + 1)}`, status: 'completed' as const, blocked: false })),
    })
    expect(text).not.toContain('#2 ')
    expect(text).toContain('#3 [x] Step 3')
    expect(text).toContain('2 earlier completed tasks not shown')
  })

  it('reads the board of a Host without a task board or with an older plugin', () => {
    expect(describeSwarmBoard({ on: false, running: 0, limit: 8, members: [] }))
      .toBe('Swarm off · 0/8 subagents running\n\nSubagents: none yet')
    expect(describeSwarmBoard({ on: true, running: 0, limit: 8, members: [], tasks: [] })).toContain('Tasks: none yet')
    expect(describeSwarmBoard({
      on: true, running: 0, limit: 8, members: [{ name: 'docs', status: 'idle' }],
      tasks: [{ subject: 'Verify', status: 'pending', blocked: true }],
    })).toContain('  - [ ] Verify · blocked\n\nSubagents\n  1. docs · idle')
  })
})

describe('turns cut off by a Host stop', () => {
  const start: SessionEvent = { type: 'turn/start', seq: SessionSeq(1), time: 100, data: { turn: 1 } }
  const ended = (reason: TurnEndReason): SessionEvent[] =>
    [start, { type: 'turn/end', seq: SessionSeq(2), time: 200, data: { turn: 1, reason } }]

  it('tells a stop and a crash from a turn that ended another way', () => {
    expect(hostStopTime(ended({ kind: 'aborted', reason: { kind: 'disposed' } }), 900)).toBe(200)
    // After a crash the log holds no end, or a repaired one; the crash came before this process.
    expect(hostStopTime([start], 900)).toBe(900)
    expect(hostStopTime(ended({ kind: 'interrupted' }), 900)).toBe(900)
    expect(hostStopTime(ended({ kind: 'completed' }), 900)).toBeUndefined()
    expect(hostStopTime(ended({ kind: 'aborted', reason: { kind: 'user' } }), 900)).toBeUndefined()
    expect(hostStopTime([], 900)).toBeUndefined()
  })
})
