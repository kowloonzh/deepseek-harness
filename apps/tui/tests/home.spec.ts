/** The harness home and `~` in paths. */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dshHome, expandHome } from '../src/home.ts'
import { resolveDshHome } from '../../../packages/util/home-paths/src/index.ts'

describe('dshHome', () => {
  it('reads DSH_HOME as the Host does', () => {
    for (const value of [undefined, '', '  ', '~', '~/data', 'relative/home', '/data/dsh/']) {
      const env = value === undefined ? {} : { DSH_HOME: value }
      expect(dshHome(env), String(value)).toBe(resolveDshHome(undefined, env))
    }
    expect(dshHome({ DSH_HOME: 'relative' })).toBe(resolve('relative'))
  })

  it('expands only a leading ~ that stands alone', () => {
    expect(expandHome('~/x')).toBe(join(homedir(), 'x'))
    expect(expandHome('~user/x')).toBe('~user/x')
    expect(expandHome('/a/~/x')).toBe('/a/~/x')
  })
})
