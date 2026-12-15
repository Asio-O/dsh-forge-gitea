/** Gitea provider: reads pull requests through the Gitea CLI `gt` and its REST API. */

import type {
  ChangeRequestActivity, ChangeRequestActivityItem, ChangeRequestCheck, ChangeRequestDescription, ChangeRequestRef,
  ChangeRequestSnapshot, ChangeRequestState, ChangeRequestStateChange, ChangeRequestReviewer, ChangeRequestLabel,
  ChecksRollup, ForgeActionFailure, ForgeCommentAuthor, ForgeCommit, ForgeCommitList, ForgeFailure, ForgeLineComment,
  ForgeProvider, ForgeReadiness, ForgeRepository, ForgeReviewComment, ForgeReviewData, ForgeReviewEvent, ForgeReviewRequest,
  ForgeReviewResult, ForgeReviewThread, ForgeReviewWrite, ForgeReviewWriteResult, MergeMethod, MergeRequest, ReviewDecision,
  ReviewVerdict,
} from '@deepseek-ai/dsh-experimental-forge'
import type { GtOutput, GtRunner } from './gt.ts'
import { GtMissingError } from './gt.ts'
import type { GiteaInstance } from './urls.ts'
import { checkedRepository, instanceFor, isCommit, isSegment, parseChangeRequestUrl, parseRemoteUrl, pullRequestUrl } from './urls.ts'

/** Options that shape one provider's reads and writes. */
export interface GiteaProviderOptions {
  /** Most commits one commit listing returns. */
  readonly maxCommits: number
  /** Most activity entries one activity read returns. */
  readonly maxActivity: number
}

/** One Gitea provider on the configured instances. */
export class GiteaProvider implements ForgeProvider {
  readonly forge = 'gitea'
  readonly label = 'Gitea'
  readonly changeRequestNoun = 'pull-request' as const
  readonly hosts: readonly string[]

  constructor(
    private readonly gt: GtRunner,
    private readonly instances: readonly GiteaInstance[],
    private readonly options: GiteaProviderOptions,
  ) {
    this.hosts = instances.map(instance => instance.host)
  }

  repositoryFromRemote(url: string): ForgeRepository | undefined {
    const location = parseRemoteUrl(url, this.instances)
    if (location === undefined) return undefined
    return { forge: this.forge, host: location.host, owner: location.owner, name: location.name }
  }

  changeRequestFromUrl(url: string): ChangeRequestRef | undefined {
    const location = parseChangeRequestUrl(url, this.instances)
    if (location === undefined) return undefined
    return { repository: { forge: this.forge, host: location.host, owner: location.owner, name: location.name }, number: location.number }
  }

  changeRequestUrl(ref: ChangeRequestRef): string {
    const instance = this.instance(ref.repository.host)
    return pullRequestUrl(instance, ref.repository.owner, ref.repository.name, ref.number)
  }

  private instance(host: string): GiteaInstance {
    const instance = instanceFor(this.instances, host)
    if (instance === undefined) throw new Error(`forge-gitea: unsupported host ${host}`)
    return instance
  }

  private hostArgs(instance: GiteaInstance): string[] {
    return ['--host', instance.url, '--no-input']
  }

  private repo(ref: ChangeRequestRef): string {
    return `${ref.repository.owner}/${ref.repository.name}`
  }

  private async run(args: readonly string[], signal: AbortSignal): Promise<GtOutput> {
    return await this.gt(args, signal)
  }

  /** Run `gt` and parse its JSON output, throwing on a non-zero exit. */
  private async runJson(args: readonly string[], signal: AbortSignal): Promise<any> {
    const out = await this.run(args, signal)
    if (out.exitCode !== 0) throw new Error(out.stderr.trim() || out.stdout.trim() || `gt ${args.slice(0, 3).join(' ')} failed`)
    const text = out.stdout.trim()
    return text.length === 0 ? null : JSON.parse(text)
  }

  /** Call one Gitea REST endpoint under the repository of `ref`. */
  private async api(ref: ChangeRequestRef, path: string, signal: AbortSignal, options: { method?: string; fields?: Record<string, unknown> } = {}): Promise<any> {
    const instance = this.instance(ref.repository.host)
    const endpoint = `repos/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/${path}`
    return await this.apiEndpoint(instance, endpoint, signal, options)
  }

  /** Call one Gitea REST endpoint on an instance. */
  private async apiEndpoint(instance: GiteaInstance, endpoint: string, signal: AbortSignal, options: { method?: string; fields?: Record<string, unknown>; raw?: boolean } = {}): Promise<any> {
    const args = [...this.hostArgs(instance), 'api', endpoint]
    if (options.method !== undefined) args.push('-X', options.method)
    for (const [key, value] of Object.entries(options.fields ?? {})) {
      if (typeof value === 'number' || typeof value === 'boolean') args.push('-F', `${key}=${String(value)}`)
      else if (typeof value === 'string' && (value.startsWith('[') || value.startsWith('{'))) args.push('-F', `${key}=${value}`)
      else args.push('-f', `${key}=${String(value)}`)
    }
    const out = await this.run(args, signal)
    if (out.exitCode !== 0) throw new Error(out.stderr.trim() || out.stdout.trim() || `gt api ${endpoint} failed`)
    const text = out.stdout.trim()
    if (options.raw === true) return text
    return text.length === 0 ? null : JSON.parse(text)
  }

  /** Map a thrown error to a {@link ForgeFailure}. */
  private failure(error: unknown): ForgeFailure {
    if (error instanceof GtMissingError) return { code: 'tool-missing', message: error.message }
    const message = error instanceof Error ? error.message : String(error)
    if (/HTTP 401|unauthor|not logged|authentication|bad credentials|token/i.test(message)) return { code: 'unauthenticated', message }
    if (/HTTP 404|not found/i.test(message)) return { code: 'not-found', message }
    if (/HTTP 429|rate limit/i.test(message)) return { code: 'rate-limited', message }
    if (/HTTP 5\d\d|unavailable|connection|timeout/i.test(message)) return { code: 'unavailable', message }
    return { code: 'unavailable', message }
  }

  /** Map a thrown error to a {@link ForgeActionFailure}. */
  private actionFailure(error: unknown): ForgeActionFailure {
    const message = error instanceof Error ? error.message : String(error)
    if (/HTTP 401|unauthor|not logged|authentication|bad credentials/i.test(message)) return { code: 'unauthenticated', message }
    if (/stale|head|mismatch|changed/i.test(message)) return { code: 'stale', message }
    if (/HTTP 5\d\d|timeout|connection|unknown/i.test(message)) return { code: 'unknown', message }
    return { code: 'failed', message }
  }

  private authorOf(user: any): ForgeCommentAuthor | null {
    if (user === null || user === undefined) return null
    const login = String(user.login ?? user.username ?? '')
    if (login.length === 0) return null
    return { login, avatarUrl: user.avatar_url ?? null, bot: false }
  }

  private stateOf(pr: any): ChangeRequestState {
    if (pr.merged === true) return 'merged'
    return String(pr.state).toLowerCase() === 'closed' ? 'closed' : 'open'
  }

  private draftOf(pr: any): boolean {
    if (pr.draft === true) return true
    return /^(?:wip|draft)\b/i.test(String(pr.title ?? ''))
  }

  private async checksOf(ref: ChangeRequestRef, sha: string, signal: AbortSignal): Promise<{ checks: ChangeRequestCheck[]; rollup: ChecksRollup }> {
    try {
      const status = await this.api(ref, `commits/${sha}/status`, signal)
      const list: any[] = Array.isArray(status?.statuses) ? status.statuses : []
      if (list.length === 0) return { checks: [], rollup: 'none' }
      const checks: ChangeRequestCheck[] = list.map(item => ({
        name: String(item.context ?? item.description ?? item.name ?? 'check'),
        state: mapCheckState(item.status ?? item.state),
        url: item.target_url ?? null,
        workflow: null,
        startedAt: item.created_at ?? null,
        completedAt: item.updated_at ?? null,
        rerun: null,
      }))
      let rollup: ChecksRollup = 'success'
      if (checks.some(check => check.state === 'pending')) rollup = 'pending'
      else if (checks.some(check => check.state === 'failure')) rollup = 'failure'
      return { checks, rollup }
    } catch {
      return { checks: [], rollup: 'none' }
    }
  }

  private async unresolvedCount(ref: ChangeRequestRef, pr: any, signal: AbortSignal): Promise<number> {
    if ((pr.review_comments ?? 0) === 0 && (pr.comments ?? 0) === 0) return 0
    try {
      const comments = await this.runJson([...this.hostArgs(this.instance(ref.repository.host)), 'pr', 'review', 'comments', String(ref.number), '-R', this.repo(ref), '--json', 'id,resolver'], signal)
      if (!Array.isArray(comments)) return 0
      return comments.filter(comment => comment.resolver === '' || comment.resolver === null || comment.resolver === undefined).length
    } catch {
      return 0
    }
  }

  private reviewersOf(pr: any, view: any): ChangeRequestReviewer[] {
    const reviewers = new Map<string, ChangeRequestReviewer>()
    for (const user of Array.isArray(pr.requested_reviewers) ? pr.requested_reviewers : []) {
      const login = String(user.login ?? '')
      if (login.length === 0) continue
      reviewers.set(login, { kind: 'user', login, avatarUrl: user.avatar_url ?? null, requested: true, codeOwner: false, verdict: null, reviewedSha: null })
    }
    for (const name of Array.isArray(view?.reviewers) ? view.reviewers : []) {
      const login = String(name ?? '')
      if (login.length === 0 || reviewers.has(login)) continue
      reviewers.set(login, { kind: 'user', login, avatarUrl: null, requested: true, codeOwner: false, verdict: null, reviewedSha: null })
    }
    for (const review of Array.isArray(view?.reviews) ? view.reviews : []) {
      const login = String(review.author ?? '')
      if (login.length === 0) continue
      let entry = reviewers.get(login)
      if (entry === undefined) {
        entry = { kind: 'user', login, avatarUrl: null, requested: false, codeOwner: false, verdict: null, reviewedSha: null }
        reviewers.set(login, entry)
      }
      if (review.dismissed === true) continue
      const verdict = mapVerdict(review.state)
      if (verdict !== null) {
        ;(entry as { verdict: ReviewVerdict | null }).verdict = verdict
        ;(entry as { reviewedSha: string | null }).reviewedSha = review.commit ?? null
      }
    }
    const author = pr.user?.login
    if (typeof author === 'string') reviewers.delete(author)
    return [...reviewers.values()]
  }

  private async decisionOf(view: any): Promise<ReviewDecision> {
    const raw = String(view?.review_decision ?? '').toLowerCase()
    if (raw === 'approved') return 'approved'
    if (raw === 'changes_requested' || raw === 'changes-requested') return 'changes-requested'
    if (raw === 'review_required' || raw === 'review-required') return 'review-required'
    const reviews: any[] = Array.isArray(view?.reviews) ? view.reviews : []
    const live = reviews.filter(review => review.dismissed !== true)
    if (live.some(review => String(review.state).toUpperCase() === 'REQUEST_CHANGES')) return 'changes-requested'
    if (live.some(review => String(review.state).toUpperCase() === 'APPROVED')) return 'approved'
    return 'none'
  }

  async readiness(host: string, signal: AbortSignal): Promise<ForgeReadiness> {
    let instance: GiteaInstance
    try {
      instance = this.instance(host)
    } catch (error) {
      return { state: 'unavailable', message: error instanceof Error ? error.message : String(error), signIn: null }
    }
    try {
      const out = await this.run([...this.hostArgs(instance), 'api', 'user'], signal)
      if (out.exitCode !== 0) {
        const message = out.stderr.trim() || out.stdout.trim() || 'gt api user failed'
        if (/401|unauthor|not logged|authentication|bad credentials/i.test(message)) {
          return { state: 'unauthenticated', message, signIn: { command: `gt auth login --host ${instance.url}` } }
        }
        return { state: 'unavailable', message, signIn: null }
      }
      return { state: 'ready', message: null, signIn: null }
    } catch (error) {
      if (error instanceof GtMissingError) return { state: 'tool-missing', message: error.message, signIn: null }
      return { state: 'unavailable', message: error instanceof Error ? error.message : String(error), signIn: null }
    }
  }

  async fetch(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestSnapshot | ForgeFailure> {
    try {
      checkedRepository(ref)
      const pr = await this.api(ref, `pulls/${ref.number}`, signal)
      const view = await this.runJson([...this.hostArgs(this.instance(ref.repository.host)), 'pr', 'view', String(ref.number), '-R', this.repo(ref), '--json', 'review_decision,reviewers,reviews,head_sha'], signal).catch(() => null)
      const headSha = String(pr.head?.sha ?? '')
      const [checks, unresolved] = await Promise.all([
        this.checksOf(ref, headSha, signal),
        this.unresolvedCount(ref, pr, signal),
      ])
      const state = this.stateOf(pr)
      const draft = this.draftOf(pr)
      const reviewDecision = await this.decisionOf(view)
      const snapshot: ChangeRequestSnapshot = {
        ref,
        url: pr.html_url ?? this.changeRequestUrl(ref),
        title: String(pr.title ?? ''),
        state,
        draft,
        stateChanges: stateChanges(state, draft),
        author: pr.user?.login ?? null,
        headBranch: String(pr.head?.ref ?? ''),
        headSha,
        baseBranch: String(pr.base?.ref ?? ''),
        baseSha: pr.base?.sha !== undefined ? String(pr.base.sha) : (pr.merge_base ?? undefined),
        additions: Number(pr.additions ?? 0),
        deletions: Number(pr.deletions ?? 0),
        mergeability: pr.mergeable === true ? 'mergeable' : pr.mergeable === false ? 'conflicting' : 'unknown',
        mergeReady: state === 'open' && !draft && pr.mergeable === true && reviewDecision !== 'changes-requested',
        mergeMethods: ['merge', 'squash', 'rebase'],
        branchUpdates: [],
        reviewDecision,
        reviewers: this.reviewersOf(pr, view),
        reviewersTruncated: false,
        canRequestReviews: true,
        checks: checks.checks,
        checksRollup: checks.rollup,
        checksTruncated: false,
        canRerunChecks: false,
        unresolvedThreads: unresolved,
        threadsTruncated: false,
        closingIssues: [],
        closingIssuesTruncated: false,
        updatedAt: String(pr.updated_at ?? ''),
        closedAt: pr.closed_at ?? pr.merged_at ?? null,
      }
      return snapshot
    } catch (error) {
      return this.failure(error)
    }
  }

  async findByHead(repository: ForgeRepository, branch: string, signal: AbortSignal): Promise<readonly ChangeRequestRef[]> {
    const instance = this.instance(repository.host)
    const items = await this.runJson([
      ...this.hostArgs(instance), 'pr', 'list', '-R', `${repository.owner}/${repository.name}`, '--state', 'open', '--limit', '50',
      '--json', 'number,head,state',
    ], signal)
    if (!Array.isArray(items)) return []
    return items
      .filter((item: any) => String(item.head ?? '') === branch)
      .map((item: any) => ({ repository, number: Number(item.number) }))
      .filter((ref: ChangeRequestRef) => Number.isSafeInteger(ref.number) && ref.number > 0)
  }

  async diff(ref: ChangeRequestRef, headSha: string, signal: AbortSignal): Promise<string | ForgeFailure> {
    try {
      checkedRepository(ref)
      const head = await this.api(ref, `pulls/${ref.number}`, signal)
      if (String(head.head?.sha ?? '') !== headSha) return { code: 'stale', message: `the head is ${String(head.head?.sha ?? 'unknown')}, not ${headSha}` }
      const out = await this.run([...this.hostArgs(this.instance(ref.repository.host)), 'pr', 'diff', String(ref.number), '-R', this.repo(ref), '--color', 'never'], signal)
      if (out.exitCode !== 0) return this.failure(new Error(out.stderr.trim() || out.stdout.trim() || 'gt pr diff failed'))
      return out.stdout
    } catch (error) {
      return this.failure(error)
    }
  }

  async readDescription(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestDescription | ForgeFailure> {
    try {
      checkedRepository(ref)
      const pr = await this.api(ref, `pulls/${ref.number}`, signal)
      const labels: ChangeRequestLabel[] = (Array.isArray(pr.labels) ? pr.labels : []).map((label: any) => ({
        name: String(label.name ?? ''),
        color: typeof label.color === 'string' && label.color.length > 0 ? label.color.replace(/^#/, '') : null,
      }))
      return { body: String(pr.body ?? ''), labels, labelsTruncated: false, images: {}, imagesExpireAt: null, createdAt: String(pr.created_at ?? '') }
    } catch (error) {
      return this.failure(error)
    }
  }

  async readActivity(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestActivity | ForgeFailure> {
    try {
      checkedRepository(ref)
      const events = await this.runJson([...this.hostArgs(this.instance(ref.repository.host)), 'pr', 'timeline', String(ref.number), '-R', this.repo(ref), '--json', 'type,author,body,created_at,url'], signal)
      const list: any[] = Array.isArray(events) ? events : []
      const items: ChangeRequestActivityItem[] = []
      for (const event of list) {
        const at = String(event.created_at ?? '')
        const actor = event.author === null || event.author === undefined ? null : { login: String(event.author), avatarUrl: null, bot: false }
        const kind = String(event.type ?? '')
        const body = String(event.body ?? '')
        const url = event.url ?? null
        if (kind === 'comment') items.push({ at, actor, kind: 'comment', body, url })
        else if (kind === 'review') items.push({ at, actor, kind: 'review', verdict: 'commented', body, comments: 0, url })
        else if (kind === 'close') items.push({ at, actor, kind: 'closed' })
        else if (kind === 'reopen') items.push({ at, actor, kind: 'reopened' })
        else if (kind === 'merge') items.push({ at, actor, kind: 'merged' })
        else if (kind === 'review_request') items.push({ at, actor, kind: 'review-requested', reviewer: null })
        else if (kind === 'pull_push') items.push({ at, actor, kind: 'other', text: 'pushed commits' })
        else items.push({ at, actor, kind: 'other', text: kind })
      }
      items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
      const truncated = items.length > this.options.maxActivity
      return { items: truncated ? items.slice(items.length - this.options.maxActivity) : items, truncated, viewerCanComment: true }
    } catch (error) {
      return this.failure(error)
    }
  }

  private async viewerLogin(instance: GiteaInstance, signal: AbortSignal): Promise<string | null> {
    try {
      const user = await this.apiEndpoint(instance, 'user', signal)
      return user?.login ?? null
    } catch {
      return null
    }
  }

  async readReview(ref: ChangeRequestRef, headSha: string, signal: AbortSignal): Promise<ForgeReviewData | ForgeFailure> {
    try {
      checkedRepository(ref)
      const instance = this.instance(ref.repository.host)
      const head = await this.api(ref, `pulls/${ref.number}`, signal)
      if (String(head.head?.sha ?? '') !== headSha) return { code: 'stale', message: `the head is ${String(head.head?.sha ?? 'unknown')}, not ${headSha}` }
      const [comments, reviews, viewer] = await Promise.all([
        this.runJson([...this.hostArgs(instance), 'pr', 'review', 'comments', String(ref.number), '-R', this.repo(ref), '--json', 'id,path,body,author,line,old_line,created_at,url,review_id,resolver'], signal).catch(() => []),
        this.api(ref, `pulls/${ref.number}/reviews`, signal).catch(() => []),
        this.viewerLogin(instance, signal),
      ])
      const threads: ForgeReviewThread[] = (Array.isArray(comments) ? comments : []).map((comment: any) => {
        const line = Number(comment.line ?? 0)
        const oldLine = Number(comment.old_line ?? 0)
        const side: 'L' | 'R' = line > 0 || oldLine === 0 ? 'R' : 'L'
        const number = side === 'R' ? line : oldLine
        const anchor = number > 0 ? { commit: headSha, startLine: number, endLine: number } : null
        const author: ForgeCommentAuthor | null = comment.author === null || comment.author === undefined ? null : { login: String(comment.author), avatarUrl: null, bot: false }
        const reviewComment: ForgeReviewComment = {
          id: String(comment.id),
          author,
          body: String(comment.body ?? ''),
          createdAt: String(comment.created_at ?? ''),
          pending: false,
          url: comment.url ?? null,
          viewerCanEdit: false,
          viewerCanDelete: false,
        }
        return {
          id: String(comment.id),
          path: String(comment.path ?? ''),
          side,
          subject: 'line',
          current: anchor,
          original: anchor,
          diffHunk: null,
          resolved: comment.resolver !== '' && comment.resolver !== null && comment.resolver !== undefined,
          viewerCanReply: true,
          viewerCanResolve: true,
          comments: [reviewComment],
        }
      })
      const pending = (Array.isArray(reviews) ? reviews : []).find((review: any) => String(review.state).toUpperCase() === 'PENDING' && (viewer === null || review.user?.login === viewer))
      return {
        headSha,
        viewer,
        threads,
        truncated: false,
        pendingReview: pending === undefined ? null : { id: String(pending.id), comments: Number(pending.comments_count ?? 0) },
        viewerCanReview: true,
        reviewEvents: ['comment', 'approve', 'request-changes'],
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  async addComment(ref: ChangeRequestRef, body: string, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    try {
      checkedRepository(ref)
      await this.api(ref, `issues/${ref.number}/comments`, signal, { method: 'POST', fields: { body } })
      return undefined
    } catch (error) {
      return this.actionFailure(error)
    }
  }

  async submitReview(ref: ChangeRequestRef, request: ForgeReviewRequest, signal: AbortSignal): Promise<ForgeReviewResult> {
    try {
      checkedRepository(ref)
      const pr = await this.api(ref, `pulls/${ref.number}`, signal)
      if (String(pr.head?.sha ?? '') !== request.headSha) return { ok: false, code: 'stale', message: `the head is ${String(pr.head?.sha ?? 'unknown')}, not ${request.headSha}` }
      const event = request.kind === 'comment' ? 'COMMENT' : request.event === 'approve' ? 'APPROVED' : request.event === 'request-changes' ? 'REQUEST_CHANGES' : 'COMMENT'
      const lines: ForgeLineComment[] = request.kind === 'comment' ? [request.comment] : request.comments
      const comments = lines.map(line => ({
        path: line.path,
        body: line.body,
        ...(line.side === 'R' ? { new_position: line.endLine } : { old_position: line.endLine }),
      }))
      const body = request.kind === 'review' ? request.body : ''
      const response = await this.api(ref, `pulls/${ref.number}/reviews`, signal, {
        method: 'POST',
        fields: { body, event, comments: JSON.stringify(comments) },
      })
      return { ok: true, url: response?.html_url ?? this.changeRequestUrl(ref) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/head|stale|mismatch/i.test(message)) return { ok: false, code: 'stale', message }
      return { ok: false, code: 'failed', message }
    }
  }

  async writeReview(ref: ChangeRequestRef, write: ForgeReviewWrite, signal: AbortSignal): Promise<ForgeReviewWriteResult> {
    try {
      checkedRepository(ref)
      const base = [...this.hostArgs(this.instance(ref.repository.host)), 'pr', 'review']
      let args: string[]
      if (write.kind === 'reply') args = [...base, 'reply', String(ref.number), write.thread, '-R', this.repo(ref), '--body', write.body]
      else if (write.kind === 'resolve') args = [...base, write.resolved ? 'resolve' : 'unresolve', String(ref.number), write.thread, '-R', this.repo(ref)]
      else return { ok: false, code: 'unsupported', message: `forge-gitea: ${write.kind} is not supported` }
      const out = await this.run(args, signal)
      if (out.exitCode !== 0) return { ok: false, code: 'failed', message: out.stderr.trim() || out.stdout.trim() || 'gt pr review failed' }
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'failed', message: error instanceof Error ? error.message : String(error) }
    }
  }

  async commits(ref: ChangeRequestRef, signal: AbortSignal): Promise<ForgeCommitList | ForgeFailure> {
    try {
      checkedRepository(ref)
      const list = await this.api(ref, `pulls/${ref.number}/commits`, signal)
      const raw: any[] = Array.isArray(list) ? list : []
      const commits: ForgeCommit[] = raw.slice(0, this.options.maxCommits).map((item: any) => {
        const message = String(item.commit?.message ?? item.message ?? '')
        const date = item.commit?.author?.date ?? item.created ?? item.commit?.committer?.date ?? ''
        return {
          sha: String(item.sha ?? ''),
          parent: Array.isArray(item.parents) && item.parents.length > 0 ? String(item.parents[0].sha ?? '') || null : null,
          title: message.split('\n')[0],
          author: item.commit?.author?.name ?? item.author?.name ?? null,
          authoredAt: String(date),
        }
      })
      return { headSha: commits.length > 0 ? commits[commits.length - 1].sha : '', commits, truncated: raw.length > this.options.maxCommits }
    } catch (error) {
      return this.failure(error)
    }
  }

  async compare(ref: ChangeRequestRef, base: string, head: string, signal: AbortSignal): Promise<string | ForgeFailure> {
    try {
      checkedRepository(ref)
      const pr = await this.api(ref, `pulls/${ref.number}`, signal)
      if (String(pr.base?.sha ?? '') !== base || String(pr.head?.sha ?? '') !== head) {
        return { code: 'unsupported', message: 'forge-gitea: only the change request base-to-head range is available' }
      }
      return await this.diff(ref, head, signal)
    } catch (error) {
      return this.failure(error)
    }
  }

  async mergeBase(ref: ChangeRequestRef, base: string, head: string, signal: AbortSignal): Promise<string | ForgeFailure> {
    try {
      checkedRepository(ref)
      const pr = await this.api(ref, `pulls/${ref.number}`, signal)
      if (String(pr.base?.sha ?? '') === base && String(pr.head?.sha ?? '') === head && typeof pr.merge_base === 'string') return pr.merge_base
      return { code: 'unsupported', message: 'forge-gitea: no merge base for these commits' }
    } catch (error) {
      return this.failure(error)
    }
  }

  async fileText(ref: ChangeRequestRef, commit: string, path: string, signal: AbortSignal): Promise<string | ForgeFailure> {
    try {
      checkedRepository(ref)
      if (!isCommit(commit)) return { code: 'unavailable', message: `forge-gitea: invalid commit ${commit}` }
      const encoded = path.split('/').map(segment => encodeURIComponent(segment)).join('/')
      const data = await this.api(ref, `contents/${encoded}?ref=${commit}`, signal)
      if (Array.isArray(data)) return { code: 'unsupported', message: `forge-gitea: ${path} is a directory` }
      const content = String(data?.content ?? '')
      return data?.encoding === 'base64' ? Buffer.from(content, 'base64').toString('utf8') : content
    } catch (error) {
      return this.failure(error)
    }
  }

  fileUrl(ref: ChangeRequestRef, commit: string, path: string): string {
    const instance = this.instance(ref.repository.host)
    const encoded = path.split('/').map(segment => encodeURIComponent(segment)).join('/')
    return `${instance.url}/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/src/commit/${commit}/${encoded}`
  }

  async markReady(ref: ChangeRequestRef, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    return await this.pullAction(ref, ['ready'], signal)
  }

  async changeState(ref: ChangeRequestRef, change: ChangeRequestStateChange, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    if (change === 'ready') return await this.pullAction(ref, ['ready'], signal)
    if (change === 'close') return await this.pullAction(ref, ['close'], signal)
    if (change === 'reopen') return await this.pullAction(ref, ['reopen'], signal)
    if (change === 'draft') return await this.pullAction(ref, ['edit', '--draft'], signal)
    return { code: 'failed', message: `forge-gitea: unsupported state change ${change}` }
  }

  private async pullAction(ref: ChangeRequestRef, action: string[], signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    try {
      checkedRepository(ref)
      const args = [...this.hostArgs(this.instance(ref.repository.host)), '--yes', 'pr', action[0] as string, String(ref.number), '-R', this.repo(ref), ...action.slice(1)]
      const out = await this.run(args, signal)
      if (out.exitCode !== 0) return this.actionFailure(new Error(out.stderr.trim() || out.stdout.trim() || `gt pr ${action[0]} failed`))
      return undefined
    } catch (error) {
      return this.actionFailure(error)
    }
  }

  async merge(ref: ChangeRequestRef, request: MergeRequest, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    try {
      checkedRepository(ref)
      const pr = await this.api(ref, `pulls/${ref.number}`, signal)
      if (String(pr.head?.sha ?? '') !== request.headSha) return { code: 'stale', message: `the head is ${String(pr.head?.sha ?? 'unknown')}, not ${request.headSha}` }
      const args = [
        ...this.hostArgs(this.instance(ref.repository.host)), '--yes', 'pr', 'merge', String(ref.number), '-R', this.repo(ref),
        '--method', request.method, '--match-head-commit', request.headSha,
      ]
      const out = await this.run(args, signal)
      if (out.exitCode !== 0) return this.actionFailure(new Error(out.stderr.trim() || out.stdout.trim() || 'gt pr merge failed'))
      return undefined
    } catch (error) {
      return this.actionFailure(error)
    }
  }
}

/** Map a Gitea check/status state to a normalized check state. */
function mapCheckState(value: unknown): ChangeRequestCheck['state'] {
  switch (String(value ?? '').toLowerCase()) {
    case 'success': return 'success'
    case 'pending': case 'running': case 'queued': return 'pending'
    case 'failure': case 'error': return 'failure'
    case 'warning': return 'neutral'
    case 'skipped': return 'skipped'
    case 'cancelled': case 'canceled': return 'cancelled'
    default: return 'neutral'
  }
}

/** Map a Gitea review state to a review verdict. */
function mapVerdict(value: unknown): ReviewVerdict | null {
  switch (String(value ?? '').toUpperCase()) {
    case 'APPROVED': return 'approved'
    case 'REQUEST_CHANGES': return 'changes-requested'
    case 'COMMENT': return 'commented'
    case 'DISMISSED': return 'dismissed'
    default: return null
  }
}

/** The state changes a user can ask for. */
function stateChanges(state: ChangeRequestState, draft: boolean): ChangeRequestStateChange[] {
  if (state === 'merged') return []
  if (state === 'closed') return ['reopen']
  return draft ? ['ready', 'close'] : ['draft', 'close']
}
