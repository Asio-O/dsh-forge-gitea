/** Runs the Gitea CLI (`gt`) on the host with a scrubbed, non-interactive environment. */

import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { execa } from 'execa'

/** Complete output of one `gt` invocation that ran to an exit code. */
export interface GtOutput {
  /** Process exit code. */
  readonly exitCode: number
  /** Standard output without its final newline. */
  readonly stdout: string
  /** Standard error without its final newline. */
  readonly stderr: string
}

/** Runs `gt` with literal arguments; rejects when the process cannot run to an exit code. */
export type GtRunner = (args: readonly string[], signal: AbortSignal, input?: string) => Promise<GtOutput>

/** Resolved executable and limits for `gt`. */
export interface GtConfig {
  /** Executable name or absolute host path. */
  readonly gtCommand: string
  /** Deadline in milliseconds for one invocation. */
  readonly timeoutMs: number
  /** Maximum captured bytes per output stream. */
  readonly maxOutputBytes: number
}

/** Thrown when the `gt` executable cannot start. */
export class GtUnavailableError extends Error {
  override name = 'GtUnavailableError'
}

/** Thrown when no `gt` executable is found at the configured command. */
export class GtMissingError extends GtUnavailableError {
  override name = 'GtMissingError'
}

/** Thrown when one invocation outlives `timeoutMs`; the process is killed. */
export class GtTimeoutError extends Error {
  override name = 'GtTimeoutError'
}

/** Thrown when an output stream exceeds `maxOutputBytes`; the process is killed. */
export class GtOutputLimitError extends Error {
  override name = 'GtOutputLimitError'
}

/**
 * Build a runner for `gt` on the host. The child inherits the scrubbed parent
 * environment, so variables whose names contain KEY, PASSWORD, SECRET, or
 * TOKEN never reach it and `gt` authenticates from its own credential store.
 * Prompts, update notices, pagers, and colors are disabled.
 * @param config - executable and limits.
 * @returns the runner.
 */
export function gtRunner(config: GtConfig): GtRunner {
  return async (args, signal, input) => {
    const result = await execa(config.gtCommand, args, {
      env: {
        ...scrubbedParentEnv(),
        GITEA_CLI_PROMPT: '0',
        GITEA_CLI_EDITOR: 'true',
        NO_COLOR: '1',
        CLICOLOR: '0',
      },
      extendEnv: false,
      ...input === undefined ? { stdin: 'ignore' as const } : { input },
      reject: false,
      timeout: config.timeoutMs,
      cancelSignal: signal,
      maxBuffer: config.maxOutputBytes,
    })
    const command = ['gt', ...args.slice(0, 2)].join(' ')
    if (result.isCanceled) throw signal.reason
    if (result.timedOut) throw new GtTimeoutError(`${command} timed out after ${config.timeoutMs}ms`)
    if (result.isMaxBuffer) throw new GtOutputLimitError(`${command} output exceeds maxOutputBytes`)
    if (result.exitCode === undefined) {
      if (result.code === 'ENOENT') throw new GtMissingError(`gt was not found: ${config.gtCommand}`)
      throw new GtUnavailableError(`gt could not start: ${String(result.originalMessage)}`)
    }
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
  }
}
