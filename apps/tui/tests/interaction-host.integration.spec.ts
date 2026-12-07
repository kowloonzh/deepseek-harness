/** Host-raised questions reaching the TUI's Remote answerer through the real Gateway. */

import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { brandString } from '@deepseek-ai/dsh-brand'
// Loads the `ctx.userQuestions` service type the Host test drives.
import type {} from '@deepseek-ai/dsh-user-questions'
import { describe, expect, it } from 'vitest'
import { launchWebScaffold } from '../../web/tests/scaffold.ts'
import { normalizeEntryUrl } from '../src/host.ts'
import { TuiRemoteClient } from '../src/remote.ts'
import type { QuestionUiRequest } from '../src/ui.ts'

describe('TUI question answerer', () => {
  it('answers questions for the Session it shows and leaves other Sessions to the Host', async () => {
    const host = await launchWebScaffold({ compareReplaySession: false })
    const shown = brandString<SessionId>('tui-question-shown')
    const hidden = brandString<SessionId>('tui-question-hidden')
    const asked: QuestionUiRequest[] = []
    const remote = await TuiRemoteClient.connect({
      ...normalizeEntryUrl(host.authenticatedUrl), close: async () => {},
    }, {
      approval: async () => 'rejected',
      question: async (request) => {
        asked.push(request)
        return { answers: [{ id: 'pick', selected: ['Blue'] }] }
      },
      answers: sessionId => sessionId === shown,
    })
    try {
      const { ctx } = host
      const questions = [{ id: 'pick', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }]
      const { agent } = await ctx.agents.create({ sessionId: shown })
      expect(await ctx.userQuestions.ask({ agent, questions })).toEqual({ answers: [{ id: 'pick', selected: ['Blue'] }] })
      expect(asked.map(request => request.questions[0]?.question)).toEqual(['Which color?'])

      const other = await ctx.agents.create({ sessionId: hidden })
      await expect(ctx.userQuestions.ask({ agent: other.agent, questions })).rejects.toMatchObject({ code: 'NO_PROVIDER' })
      expect(asked).toHaveLength(1)
    } finally {
      await remote.close()
      await host.close()
    }
  }, 60_000)
})
