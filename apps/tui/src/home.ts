/** Where DeepSeek Harness keeps the user's data, read from the environment as the Host reads it. */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Replace a leading `~` with the user's home directory.
 * @param path - a path as a user wrote it.
 * @returns the path, still relative when it was.
 */
export function expandHome(path: string): string {
  return /^~(?:$|[/\\])/u.test(path) ? join(homedir(), path.slice(1)) : path
}

/**
 * The harness home: `DSH_HOME`, or `~/.dsh` when it is unset or blank.
 * @param env - environment holding an optional `DSH_HOME`.
 * @returns the absolute directory.
 */
export function dshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME ?? ''
  return configured.trim() === '' ? join(homedir(), '.dsh') : resolve(expandHome(configured))
}
