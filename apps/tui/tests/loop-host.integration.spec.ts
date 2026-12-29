/** The `loop_wakeup` Host plugin loaded through a Web profile overlay, booking and ending self-paced runs. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import { describe, expect, it } from 'vitest'
import { launchWebScaffold } from '../../web/tests/scaffold.ts'
import { LOOP_ENTRY, entryBlock } from '../src/suggest.ts'
import type { CommandExecution } from '@deepseek-ai/dsh-commands'
import {
  LOOP_COMMAND, LOOP_LIFETIME_MS, LOOP_STOPPED_STEER, fixedLoopRequest, loopEndsAt, loopTitle, promptOfRunText, selfPacedRunText,
} from '../src/loop.ts'
import type { LoopCommandRequest } from '../src/loop.ts'

describe('loop_wakeup Host plugin', () => {
  it('replaces the pending run of the calling Session, keeps its end time and pause, and cancels it on stop', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-loop-'))
    const overlay = join(directory, 'loop.overlay.yml')
    await writeFile(overlay, entryBlock(resolve(import.meta.dirname, '../src/host/loop.ts'), LOOP_ENTRY))
    const host = await launchWebScaffold({ compareReplaySession: false, extraOverlayPath: overlay })
    try {
      const { ctx } = host
      const sessionId = brandString<SessionId>('tui-loop-wakeup')
      const { agent } = await ctx.agents.create({ sessionId })
      expect(ctx.tools.get('loop_wakeup', agent)).toBeDefined()
      let sequence = 0
      const call = async (args: Record<string, unknown>) => {
        const batch = await ctx.tools.execute({
          agent,
          signal: new AbortController().signal,
          calls: [{ type: 'tool-call', id: brandString<ToolCallId>(`wakeup-${String(++sequence)}`), name: 'loop_wakeup', arguments: JSON.stringify(args) }],
        })
        return batch.results[0]?.result
      }
      const pending = async () => (await ctx.schedule.catalog())
        .filter(entry => entry.status === 'active' && entry.target.kind === 'session' && entry.target.sessionId === sessionId)

      const first = await call({ prompt: 'watch the deploy', delay_seconds: 5, reason: 'deploy in progress' })
      expect(first.isError).toBe(false)
      expect(first.value).toMatchObject({ scheduled: true, delaySeconds: 60 })
      const booked = await pending()
      expect(booked.map(entry => [entry.title, promptOfRunText(entry.prompt)])).toEqual([
        ['/loop · self-paced · watch the deploy', 'watch the deploy'],
      ])
      const endsAt = booked[0] === undefined ? undefined : loopEndsAt(booked[0])
      expect(endsAt).toBeGreaterThan(Date.now() + LOOP_LIFETIME_MS - 60_000)

      const second = await call({ prompt: 'watch the deploy', delay_seconds: 1800, reason: 'nothing soon' })
      expect(second.value).toMatchObject({ scheduled: true, delaySeconds: 1800 })
      const rebooked = await pending()
      expect(rebooked).toHaveLength(1)
      expect(rebooked[0]?.id).not.toBe(booked[0]?.id)
      expect(rebooked[0]?.prompt).toBe(selfPacedRunText('watch the deploy', endsAt ?? 0))

      // A run booked while the link it replaces is paused (the TUI left the Session) stays paused.
      if (rebooked[0] === undefined) throw new Error('rebooked link missing')
      await ctx.schedule.edit({ id: rebooked[0].id, action: 'update', patch: { active: false } }, sessionId)
      await call({ prompt: 'watch the deploy', delay_seconds: 600, reason: 'still waiting' })
      const session = async () => (await ctx.schedule.catalog())
        .filter(entry => entry.target.kind === 'session' && entry.target.sessionId === sessionId)
      expect((await session()).map(entry => entry.status)).toEqual(['paused'])
      await ctx.schedule.edit({ id: (await session())[0]?.id ?? rebooked[0].id, action: 'update', patch: { active: true } }, sessionId)

      // Past the loop's end time nothing more is booked.
      const [link] = await session()
      if (link === undefined) throw new Error('link missing')
      await ctx.schedule.edit({ id: link.id, action: 'update', patch: { prompt: selfPacedRunText('watch the deploy', Date.now() - 1000) } }, sessionId)
      expect((await call({ prompt: 'watch the deploy', delay_seconds: 600, reason: 'still waiting' })).value)
        .toMatchObject({ code: 'loop_ended' })
      expect(await session()).toEqual([])
      await call({ prompt: 'watch the deploy', delay_seconds: 60, reason: 'restart' })

      expect((await call({ prompt: '  ', delay_seconds: 60, reason: 'x' })).value).toMatchObject({ code: 'invalid_prompt' })
      expect(await pending()).toHaveLength(1)

      expect((await call({ prompt: '', stop: true, reason: 'deploy finished' })).value).toEqual({ stopped: true })
      expect(await pending()).toEqual([])

      // A run of a fixed loop cannot book self-paced runs beside it.
      await ctx.schedule.create(fixedLoopRequest('check the build', 300, sessionId, Date.now()), sessionId)
      expect((await call({ prompt: 'check the build', delay_seconds: 300, reason: 'next scan' })).value)
        .toMatchObject({ code: 'fixed_loop' })
      expect((await pending()).map(entry => entry.title)).toEqual(['/loop · every 5m · check the build'])
    } finally {
      await host.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)

  it('pauses, resumes, creates, and deletes loop tasks as the Session, which gets no change notice', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-loop-'))
    const overlay = join(directory, 'loop.overlay.yml')
    await writeFile(overlay, entryBlock(resolve(import.meta.dirname, '../src/host/loop.ts'), LOOP_ENTRY))
    const host = await launchWebScaffold({ compareReplaySession: false, extraOverlayPath: overlay })
    try {
      const { ctx } = host
      const sessionId = brandString<SessionId>('tui-loop-command')
      const { agent } = await ctx.agents.create({ sessionId })
      const notices: string[] = []
      const inject = agent.inject.bind(agent)
      agent.inject = (message) => {
        notices.push(JSON.stringify(message.content))
        inject(message)
      }
      const run = async (request: LoopCommandRequest): Promise<CommandExecution | undefined> =>
        ctx.commands.execute(agent, `/${LOOP_COMMAND} ${JSON.stringify(request)}`, [], new AbortController().signal)
      const tasks = async () => (await ctx.schedule.catalog())
        .filter(entry => entry.target.kind === 'session' && entry.target.sessionId === sessionId)

      const created = await run({ op: 'create', request: fixedLoopRequest('check the build', 300, sessionId, Date.now()) })
      expect(created?.result.kind).toBe('success')
      expect((await run({ op: 'pause', owned: [] }))?.result.kind).toBe('success')
      expect((await tasks()).map(entry => entry.status)).toEqual(['paused'])
      expect((await run({ op: 'resume', owned: [] }))?.result).toMatchObject({ kind: 'success', text: '{"running":1,"failed":0,"paused":0}' })
      expect((await tasks()).map(entry => entry.status)).toEqual(['active'])

      // A loop the user pauses stays paused through leaving and opening the Session, until it is resumed.
      const held = (await tasks()).map(entry => entry.id)
      expect((await run({ op: 'hold', ids: held, all: true }))?.result).toMatchObject({ text: '{"paused":1,"kept":true}' })
      await run({ op: 'pause', owned: [] })
      expect((await run({ op: 'resume', owned: [] }))?.result).toMatchObject({ text: '{"running":0,"failed":0,"paused":1}' })
      expect((await tasks()).map(entry => entry.status)).toEqual(['paused'])
      expect((await run({ op: 'release', ids: held }))?.result).toMatchObject({ text: '{"running":1,"failed":0,"ended":0}' })
      expect((await tasks()).map(entry => entry.status)).toEqual(['active'])
      expect((await run({ op: 'delete', ids: (await tasks()).map(entry => entry.id) }))?.result.kind).toBe('success')
      expect(await tasks()).toEqual([])
      expect(notices.filter(text => text.includes('[SCHEDULE CHANGE]'))).toEqual([])

      // Schedule refuses to resume a one-shot task whose time passed while it was paused.
      const overdue = await ctx.schedule.create({
        title: loopTitle('self-paced', 'watch'),
        prompt: selfPacedRunText('watch', Date.now() + LOOP_LIFETIME_MS),
        timing: { kind: 'after', after_seconds: 1 },
        target: { kind: 'session', sessionId },
      }, sessionId)
      await run({ op: 'pause', owned: [] })
      await expect.poll(() => Date.now(), { timeout: 5000 }).toBeGreaterThan(Date.parse(overdue.scheduledAt))
      expect((await run({ op: 'resume', owned: [] }))?.result).toMatchObject({ text: '{"running":1,"failed":0,"paused":0}' })
      expect((await tasks()).map(entry => entry.status)).toEqual(['active'])
      await run({ op: 'delete', ids: (await tasks()).map(entry => entry.id) })

      // A delivered self-paced run has no task: leaving books a paused one, deleting reports the run,
      // and a stop steered into its turn keeps it from booking the next one.
      const endsAt = Date.now() + LOOP_LIFETIME_MS / 2
      const say = (text: string) => agent.session.append('user/message',
        createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const wakeup = async (id: string) => (await ctx.tools.execute({
        agent,
        signal: new AbortController().signal,
        calls: [{
          type: 'tool-call', id: brandString<ToolCallId>(id), name: 'loop_wakeup',
          arguments: JSON.stringify({ prompt: 'reworded', delay_seconds: 600, reason: 'waiting' }),
        }],
      })).results[0]?.result
      agent.session.append('turn/start', { turn: 1 })
      say(selfPacedRunText('watch the deploy', endsAt))
      await run({ op: 'pause', owned: [] })
      expect((await tasks()).map(entry => [entry.status, loopEndsAt(entry)])).toEqual([['paused', endsAt]])
      await wakeup('in-flight')
      expect((await tasks()).map(entry => [entry.status, entry.prompt])).toEqual([['paused', selfPacedRunText('watch the deploy', endsAt)]])
      // The run it booked took over the record, so opening the Session resumes it.
      expect((await run({ op: 'resume', owned: [] }))?.result).toMatchObject({ text: '{"running":1,"failed":0,"paused":0}' })
      await run({ op: 'delete', ids: (await tasks()).map(entry => entry.id) })

      // Pausing every loop holds a run at work too: what it books stays paused when the Session is opened.
      say(selfPacedRunText('watch the deploy', endsAt))
      expect((await run({ op: 'hold', ids: [], all: true }))?.result).toMatchObject({ text: '{"paused":1,"kept":true}' })
      await wakeup('held')
      expect((await run({ op: 'resume', owned: [] }))?.result).toMatchObject({ text: '{"running":0,"failed":0,"paused":1}' })
      say(selfPacedRunText('watch the deploy', endsAt))
      const ids = (await tasks()).map(entry => entry.id)
      expect((await run({ op: 'delete', ids }))?.result).toMatchObject({ text: '{"inFlight":true}' })
      say(LOOP_STOPPED_STEER)
      expect((await wakeup('stopped'))?.value).toEqual({ stopped: true })
      expect(await tasks()).toEqual([])
      agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      expect((await run({ op: 'delete', ids: [] }))?.result).toMatchObject({ text: '{"inFlight":false}' })

      // A task of another Session is out of reach, and malformed input is refused.
      expect((await run({ op: 'create', request: fixedLoopRequest('x', 300, brandString<SessionId>('other'), Date.now()) }))?.result.kind).toBe('error')
      expect((await ctx.commands.execute(agent, `/${LOOP_COMMAND} {"op":"pause"}`, [], new AbortController().signal))?.result.kind).toBe('error')

      // The same write made without the Session as actor, as the Remote makes it, notifies it.
      const task = await ctx.schedule.create(fixedLoopRequest('check CI', 300, sessionId, Date.now()))
      await ctx.schedule.edit({ id: task.id, action: 'update', patch: { active: false } })
      await expect.poll(() => notices.filter(text => text.includes('[SCHEDULE CHANGE]')).length).toBeGreaterThan(0)
    } finally {
      await host.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)

  it('keeps the model\'s schedule tools away from the tasks of other Sessions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-loop-'))
    const overlay = join(directory, 'loop.overlay.yml')
    await writeFile(overlay, entryBlock(resolve(import.meta.dirname, '../src/host/loop.ts'), LOOP_ENTRY))
    const host = await launchWebScaffold({ compareReplaySession: false, extraOverlayPath: overlay })
    try {
      const { ctx } = host
      const mine = brandString<SessionId>('tui-loop-mine')
      const theirs = brandString<SessionId>('tui-loop-theirs')
      // The preset registers the schedule tools, below the Host root where this plugin listens.
      const preset = (await ctx.agentPresets.resolve()).id
      const create = async (sessionId: SessionId) => await ctx.agents.create({
        sessionId,
        meta: { cwd: host.workspaceCwd, agentPreset: preset },
        setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, preset) },
      })
      const { agent } = await create(mine)
      const { agent: other } = await create(theirs)
      let sequence = 0
      const call = async (name: string, args: Record<string, unknown>, caller = agent) => {
        const batch = await ctx.tools.execute({
          agent: caller,
          signal: new AbortController().signal,
          calls: [{ type: 'tool-call', id: brandString<ToolCallId>(`limit-${String(++sequence)}`), name, arguments: JSON.stringify(args) }],
        })
        return batch.results[0]?.result
      }
      const own = await ctx.schedule.create(fixedLoopRequest('check the build', 300, mine, Date.now()), mine)
      const foreign = await ctx.schedule.create(fixedLoopRequest('report progress', 300, theirs, Date.now()), theirs)
      // An edit made from this Session earlier does not hand the loop over.
      await ctx.schedule.edit({ id: foreign.id, action: 'update', patch: { active: false } }, mine)

      const listed = await call('schedule_list', {})
      expect(listed?.isError).toBe(false)
      expect(listed?.value).toMatchObject({ shown: 1, total: 1, offset: 0, items: [{ id: own.id, status: 'active' }] })
      expect(JSON.stringify(listed?.content)).not.toContain('report progress')
      expect((await call('schedule_list', { active: false }))?.value).toMatchObject({ total: 0, items: [] })
      expect((await call('schedule_list', {}, other))?.value).toMatchObject({ total: 1, items: [{ id: foreign.id }] })

      for (const [name, args] of [
        ['schedule_view', { id: foreign.id }],
        ['schedule_edit', { id: foreign.id, action: 'update', active: true }],
        ['schedule_edit', { id: foreign.id, action: 'delete' }],
      ] as const) {
        const refused = await call(name, args)
        expect(refused?.isError).toBe(true)
        expect(JSON.stringify(refused?.content)).toContain('belongs to another session')
      }
      expect(await ctx.schedule.view({ id: foreign.id })).toMatchObject({ status: 'paused' })
      expect((await call('schedule_edit', { id: own.id, action: 'update', active: false }))?.value).toMatchObject({ status: 'paused' })
      expect((await call('schedule_edit', { id: foreign.id, action: 'update', active: true }, other))?.value).toMatchObject({ status: 'active' })
      expect((await call('schedule_view', { id: 'missing' }))?.value).toMatchObject({ code: 'schedule_not_found' })

      expect(JSON.stringify(await ctx.systemPrompt.assemble({ agent }))).toContain('schedule_list leaves them out')

      // A task that opens its own Session is no other Session's, so every Session can manage it.
      const report = await ctx.schedule.create({ ...fixedLoopRequest('daily report', 300, theirs, Date.now()), target: { kind: 'new', create: {} } }, theirs)
      expect((await call('schedule_view', { id: report.id }))?.value).toMatchObject({ id: report.id })
    } finally {
      await host.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)
})
