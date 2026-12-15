/**
 * Registers the Gitea provider of `ctx.forge`, which reads pull requests through the Gitea CLI (`gt`) on the host.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-experimental-forge'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import z from '@deepseek-ai/schemastery'
import { gtRunner } from './gt.ts'
import { GiteaProvider } from './provider.ts'
import { makeInstance } from './urls.ts'

export const name = 'forge-gitea'
export const inject = ['forge']

/** One Gitea instance this provider serves. */
export interface InstanceConfig {
  /** DSH host identity, such as `example.com/gitea`; must differ from every other forge provider's hosts. */
  host: string
  /** Gitea web/API base including scheme and any path prefix, such as `https://example.com/gitea`. */
  url: string
  /** SSH port that identifies this instance's remotes; 0 or omitted when SSH remotes need no port match. */
  sshPort?: number
}

/** Gitea CLI executable, served instances, and invocation limits. */
export interface Config {
  /** Gitea CLI executable name or absolute host path. */
  gtCommand?: string
  /** Instances this provider serves, at least one. */
  instances: InstanceConfig[]
  /** Deadline in milliseconds for one `gt` invocation. */
  timeoutMs?: number
  /** Maximum captured bytes per `gt` output stream. */
  maxOutputBytes?: number
  /** Most commits one commit listing returns. */
  maxCommits?: number
  /** Most activity entries one activity read returns. */
  maxActivity?: number
}

export const Config = z.object({
  gtCommand: z.string().default('gt'),
  instances: z.array(z.object({
    host: z.string(),
    url: z.string(),
    sshPort: z.number().default(0),
  })).min(1),
  timeoutMs: z.number().default(30_000),
  maxOutputBytes: z.number().default(8_388_608),
  maxCommits: z.number().default(250),
  maxActivity: z.number().default(200),
})

export function apply(ctx: Context, config: Config): void {
  const resolved = config as Required<Config>
  if (resolved.gtCommand.trim().length === 0) throw new Error('forge-gitea: gtCommand must not be empty')
  if (!Number.isSafeInteger(resolved.timeoutMs) || resolved.timeoutMs <= 0 || resolved.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`forge-gitea: timeoutMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  for (const key of ['maxOutputBytes', 'maxCommits', 'maxActivity'] as const) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] <= 0) throw new Error(`forge-gitea: ${key} must be a positive safe integer`)
  }
  const instances = resolved.instances.map(spec => makeInstance({
    host: spec.host,
    url: spec.url,
    sshPort: typeof spec.sshPort === 'number' && spec.sshPort > 0 ? spec.sshPort : undefined,
  }))
  const gt = gtRunner({ gtCommand: resolved.gtCommand, timeoutMs: resolved.timeoutMs, maxOutputBytes: resolved.maxOutputBytes })
  ctx.forge.register(new GiteaProvider(gt, instances, { maxCommits: resolved.maxCommits, maxActivity: resolved.maxActivity }))
}
