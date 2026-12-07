/** Model picker: choosing a route and its reasoning depth together. */

import { describe, expect, it } from 'vitest'
import { defaultEffortIndex, modelChoices, resolveLaunchModel } from '../src/ui.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'

const catalog = {
  default: { provider: 'deepseek', model: 'deepseek-v4' },
  routableProviders: ['deepseek', 'plain'],
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-v4',
          name: 'DeepSeek V4',
          reasoning: {
            efforts: [
              { id: 'off', name: 'Off' },
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High', description: 'Deep reasoning' },
              { id: 'max', name: 'Max' },
            ],
            defaultEffort: 'high',
          },
        },
      ],
    },
    {
      id: 'plain',
      name: 'Plain',
      models: [{ id: 'plain-chat', name: 'Plain Chat' }, { id: 'fab/shared', name: 'Shared' }],
    },
    {
      id: 'other',
      name: 'Other',
      models: [{ id: 'fab/shared', name: 'Shared' }],
    },
  ],
  failures: [],
} as unknown as ModelCatalog

describe('model choices carry reasoning depths', () => {
  it('keeps each route effort list and host default', () => {
    const [deepseek, plain] = modelChoices(catalog)
    expect(deepseek?.efforts.map(effort => effort.id)).toEqual(['off', 'low', 'high', 'max'])
    expect(deepseek?.defaultEffort).toBe('high')
    // A route without reasoning metadata offers nothing to pick.
    expect(plain?.efforts).toEqual([])
    expect(plain?.defaultEffort).toBeUndefined()
  })

  it('preserves effort descriptions when the host supplies them', () => {
    const high = modelChoices(catalog)[0]?.efforts.find(effort => effort.id === 'high')
    expect(high?.description).toBe('Deep reasoning')
  })

  it('indexes the current depth, else the host default, else the first', () => {
    const choice = modelChoices(catalog)[0]
    expect(defaultEffortIndex(choice, 'max')).toBe(3)
    expect(defaultEffortIndex(choice)).toBe(2)
    // An unknown depth falls back to the first entry rather than an out-of-range index.
    expect(defaultEffortIndex(choice, 'nonexistent')).toBe(0)
  })

  it('indexes the first depth for a route without a default', () => {
    const choice = { ...modelChoices(catalog)[0], defaultEffort: undefined }
    expect(defaultEffortIndex(choice)).toBe(0)
  })
})

describe('--model and --effort', () => {
  const pick = (model?: string, effort?: string) => {
    const resolved = resolveLaunchModel(catalog, { model, effort })
    return 'error' in resolved ? resolved.error : `${resolved.choice.provider}/${resolved.choice.model} ${resolved.effort ?? '-'}`
  }

  it('takes provider/model, or a model id one provider offers', () => {
    expect(pick('deepseek/deepseek-v4', 'max')).toBe('deepseek/deepseek-v4 max')
    expect(pick('deepseek-v4')).toBe('deepseek/deepseek-v4 -')
    // Model ids may hold a slash themselves; the provider prefix settles which route.
    expect(pick('other/fab/shared')).toBe('other/fab/shared -')
    expect(pick('fab/shared')).toMatch(/several providers; name one of plain\/fab\/shared, other\/fab\/shared/u)
    expect(pick('nope')).toMatch(/unknown model nope/u)
  })

  it('matches a depth by id or name, and applies a lone --effort to the default model', () => {
    expect(pick('deepseek-v4', 'High')).toBe('deepseek/deepseek-v4 high')
    expect(pick(undefined, 'low')).toBe('deepseek/deepseek-v4 low')
    expect(pick('deepseek-v4', 'ultra')).toMatch(/no reasoning depth ultra; choose off, low, high, max/u)
    expect(pick('plain/plain-chat', 'high')).toMatch(/no reasoning depth high$/u)
  })
})
