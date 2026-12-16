/** `/swarm` argument parsing and the board text. */

import { describe, expect, it } from 'vitest'
import { describeSwarmBoard, parseSwarmArguments, parseSwarmCommandRequest } from '../src/swarm.ts'

describe('/swarm arguments', () => {
  it('reads the mode requests and takes anything else as a task', () => {
    expect(parseSwarmArguments('')).toEqual({ kind: 'request', request: 'on' })
    expect(parseSwarmArguments(' off ')).toEqual({ kind: 'request', request: 'off' })
    expect(parseSwarmArguments(' board')).toEqual({ kind: 'request', request: 'board' })
    expect(parseSwarmArguments(' off by one errors: fix them')).toEqual({ kind: 'task', task: 'off by one errors: fix them' })
    expect(parseSwarmCommandRequest('fix it')).toBeUndefined()
  })
})

describe('swarm board', () => {
  it('lists members with their state and tasks with progress', () => {
    expect(describeSwarmBoard({
      on: true,
      running: 1,
      limit: 8,
      members: [
        { name: 'parser-fix', status: 'running', description: 'Fix the parser' },
        { name: 'docs', status: 'idle' },
      ],
      tasks: [
        { subject: 'Fix parser', status: 'in_progress', owner: 'parser-fix', blocked: false },
        { subject: 'Write docs', status: 'completed', owner: 'docs', blocked: false },
        { subject: 'Verify', status: 'pending', blocked: true },
      ],
    })).toBe([
      'Swarm: on · 1/8 subagents running',
      'Members:',
      '  parser-fix · running · Fix the parser',
      '  docs · idle',
      'Tasks: 1/3 completed',
      '  [>] Fix parser · parser-fix',
      '  [x] Write docs · docs',
      '  [ ] Verify · blocked',
    ].join('\n'))
  })

  it('leaves the task part out on a Host without a task board', () => {
    expect(describeSwarmBoard({ on: false, running: 0, limit: 8, members: [] }))
      .toBe('Swarm: off · 0/8 subagents running\nMembers: none yet')
    expect(describeSwarmBoard({ on: true, running: 0, limit: 8, members: [], tasks: [] })).toContain('Tasks: none yet')
  })
})
