/** Gitea remote URL, pull request URL, and instance handling, including Gitea served under a path prefix. */

import type { ChangeRequestRef, ForgeRepository } from '@deepseek-ai/dsh-experimental-forge'

/** Characters Gitea permits in owner and repository names. */
const SEGMENT = /^[A-Za-z0-9_.-]+$/
/** A full SHA-1 or SHA-256 object name. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

/** A configured Gitea instance: its DSH host identity, web/API base, and optional SSH port. */
export interface GiteaInstance {
  /** Lowercase identity this provider advertises; may contain a path, such as `example.com/gitea`. */
  readonly host: string
  /** Web/API base with scheme and any path prefix, without a trailing slash. */
  readonly url: string
  /** Network host (with port for HTTP) the instance answers on. */
  readonly remoteHost: string
  /** Path segments of the instance base, such as `['gitea']`. */
  readonly prefix: readonly string[]
  /** SSH port that identifies this instance's remotes, when configured. */
  readonly sshPort: number | undefined
  /** URL scheme, `http` or `https`. */
  readonly scheme: string
}

/** Host, owner, and repository name addressed by a URL. */
export interface GiteaLocation {
  /** Lowercase DSH host identity. */
  readonly host: string
  /** Owner as the URL spells it. */
  readonly owner: string
  /** Repository name without a `.git` suffix. */
  readonly name: string
}

/**
 * Build a Gitea instance from its configuration.
 * @param spec - host identity, web/API base, and optional SSH port.
 * @returns the normalized instance.
 */
export function makeInstance(spec: { readonly host: string; readonly url: string; readonly sshPort?: number }): GiteaInstance {
  const url = spec.url.trim().replace(/\/+$/, '')
  const match = /^(https?):\/\/([^/]+)(\/.*)?$/i.exec(url)
  if (match === null) throw new Error(`forge-gitea: instance URL must be http(s): ${spec.url}`)
  const scheme = (match[1] ?? 'http').toLowerCase()
  const remoteHost = (match[2] ?? '').toLowerCase()
  const path = (match[3] ?? '').replace(/^\/+|\/+$/g, '')
  const prefix = path.length === 0 ? [] : path.split('/')
  const host = (spec.host.trim() || remoteHost).toLowerCase()
  return { host, url: `${scheme}://${remoteHost}${prefix.length === 0 ? '' : `/${prefix.join('/')}`}`, remoteHost, prefix, sshPort: spec.sshPort, scheme }
}

/** Find the instance for a DSH host identity. */
export function instanceFor(instances: readonly GiteaInstance[], host: string): GiteaInstance | undefined {
  const wanted = host.toLowerCase()
  return instances.find(instance => instance.host === wanted)
}

/** Check one owner or repository name segment. */
export function isSegment(value: string): boolean {
  return SEGMENT.test(value) && value !== '.' && value !== '..'
}

/** Validate a pull request before its parts are inlined into an API path. */
export function checkedRepository(ref: ChangeRequestRef): ForgeRepository {
  const { owner, name } = ref.repository
  if (!isSegment(owner) || !isSegment(name)) throw new Error(`forge-gitea: invalid repository ${JSON.stringify(`${owner}/${name}`)}`)
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) throw new Error(`forge-gitea: invalid pull request number ${ref.number}`)
  return ref.repository
}

/** Whether a value is a full commit object name. */
export function isCommit(value: string): boolean {
  return COMMIT.test(value)
}

/** True when `segments` starts with `prefix`. */
function startsWith(segments: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= segments.length && prefix.every((segment, index) => segments[index] === segment)
}

/**
 * Parse a Git remote URL into a repository the provider serves.
 * HTTP(S) remotes of a path-prefixed instance carry the prefix; SSH remotes do not.
 */
export function parseRemoteUrl(url: string, instances: readonly GiteaInstance[]): GiteaLocation | undefined {
  const trimmed = url.trim()
  const httpMatch = /^(https?):\/\/(?:[^@/]+@)?([^/:]+(?::\d+)?)(\/.*)$/i.exec(trimmed)
  const sshMatch = httpMatch === null ? /^(?:ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?(\/.*)$/i.exec(trimmed) : null
  const scpMatch = httpMatch === null && sshMatch === null ? /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(trimmed) : null

  let host = ''
  let port: number | undefined
  let path = ''
  let network = false
  if (httpMatch !== null) {
    host = (httpMatch[2] ?? '').toLowerCase()
    path = httpMatch[3] ?? ''
    network = true
  } else if (sshMatch !== null) {
    host = (sshMatch[1] ?? '').toLowerCase()
    port = sshMatch[2] === undefined ? undefined : Number(sshMatch[2])
    path = sshMatch[3] ?? ''
  } else if (scpMatch !== null) {
    host = (scpMatch[1] ?? '').toLowerCase()
    path = scpMatch[2] ?? ''
  } else {
    return undefined
  }

  let segments = path.replace(/\/+$/, '').replace(/\.git$/i, '').split('/').filter(Boolean)

  for (const instance of instances) {
    if (instance.remoteHost !== host) continue
    let candidate = segments
    if (network && instance.prefix.length > 0) {
      if (!startsWith(segments, instance.prefix)) continue
      candidate = segments.slice(instance.prefix.length)
    } else if (!network && instance.sshPort !== undefined && port !== instance.sshPort) {
      continue
    }
    if (candidate.length !== 2) continue
    const [owner = '', name = ''] = candidate
    if (!isSegment(owner) || !isSegment(name)) continue
    return { host: instance.host, owner, name }
  }
  return undefined
}

/**
 * Parse a Gitea pull request web URL such as `http://host/gitea/owner/name/pulls/12`.
 */
export function parseChangeRequestUrl(
  url: string, instances: readonly GiteaInstance[],
): (GiteaLocation & { readonly number: number }) | undefined {
  const trimmed = url.trim()
  for (const instance of instances) {
    const base = `${instance.url.toLowerCase()}/`
    if (!trimmed.toLowerCase().startsWith(base)) continue
    const rest = trimmed.slice(instance.url.length + 1)
    const match = /^([^/]+)\/([^/]+)\/(?:pulls?|pull)\/(\d+)(?:[/?#].*)?$/i.exec(rest)
    if (match === null) continue
    const [, owner = '', name = '', digits = ''] = match
    const number = Number(digits)
    if (!isSegment(owner) || !isSegment(name) || !Number.isSafeInteger(number) || number <= 0) return undefined
    return { host: instance.host, owner, name, number }
  }
  return undefined
}

/** Build the canonical web URL of a pull request. */
export function pullRequestUrl(instance: GiteaInstance, owner: string, name: string, number: number): string {
  return `${instance.url}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`
}
