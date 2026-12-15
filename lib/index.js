// dsh-forge-gitea/src/index.ts
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import z from "@deepseek-ai/schemastery";

// dsh-forge-gitea/src/gt.ts
import { scrubbedParentEnv } from "@deepseek-ai/dsh-subprocess";
import { execa } from "execa";
var GtUnavailableError = class extends Error {
  name = "GtUnavailableError";
};
var GtMissingError = class extends GtUnavailableError {
  name = "GtMissingError";
};
var GtTimeoutError = class extends Error {
  name = "GtTimeoutError";
};
var GtOutputLimitError = class extends Error {
  name = "GtOutputLimitError";
};
function gtRunner(config) {
  return async (args, signal, input) => {
    const result = await execa(config.gtCommand, args, {
      env: {
        ...scrubbedParentEnv(),
        GITEA_CLI_PROMPT: "0",
        GITEA_CLI_EDITOR: "true",
        NO_COLOR: "1",
        CLICOLOR: "0"
      },
      extendEnv: false,
      ...input === void 0 ? { stdin: "ignore" } : { input },
      reject: false,
      timeout: config.timeoutMs,
      cancelSignal: signal,
      maxBuffer: config.maxOutputBytes
    });
    const command = ["gt", ...args.slice(0, 2)].join(" ");
    if (result.isCanceled) throw signal.reason;
    if (result.timedOut) throw new GtTimeoutError(`${command} timed out after ${config.timeoutMs}ms`);
    if (result.isMaxBuffer) throw new GtOutputLimitError(`${command} output exceeds maxOutputBytes`);
    if (result.exitCode === void 0) {
      if (result.code === "ENOENT") throw new GtMissingError(`gt was not found: ${config.gtCommand}`);
      throw new GtUnavailableError(`gt could not start: ${String(result.originalMessage)}`);
    }
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  };
}

// dsh-forge-gitea/src/urls.ts
var SEGMENT = /^[A-Za-z0-9_.-]+$/;
var COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
function makeInstance(spec) {
  const url = spec.url.trim().replace(/\/+$/, "");
  const match = /^(https?):\/\/([^/]+)(\/.*)?$/i.exec(url);
  if (match === null) throw new Error(`forge-gitea: instance URL must be http(s): ${spec.url}`);
  const scheme = (match[1] ?? "http").toLowerCase();
  const remoteHost = (match[2] ?? "").toLowerCase();
  const path = (match[3] ?? "").replace(/^\/+|\/+$/g, "");
  const prefix = path.length === 0 ? [] : path.split("/");
  const host = (spec.host.trim() || remoteHost).toLowerCase();
  return { host, url: `${scheme}://${remoteHost}${prefix.length === 0 ? "" : `/${prefix.join("/")}`}`, remoteHost, prefix, sshPort: spec.sshPort, scheme };
}
function instanceFor(instances, host) {
  const wanted = host.toLowerCase();
  return instances.find((instance) => instance.host === wanted);
}
function isSegment(value) {
  return SEGMENT.test(value) && value !== "." && value !== "..";
}
function checkedRepository(ref) {
  const { owner, name: name2 } = ref.repository;
  if (!isSegment(owner) || !isSegment(name2)) throw new Error(`forge-gitea: invalid repository ${JSON.stringify(`${owner}/${name2}`)}`);
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) throw new Error(`forge-gitea: invalid pull request number ${ref.number}`);
  return ref.repository;
}
function isCommit(value) {
  return COMMIT.test(value);
}
function startsWith(segments, prefix) {
  return prefix.length <= segments.length && prefix.every((segment, index) => segments[index] === segment);
}
function parseRemoteUrl(url, instances) {
  const trimmed = url.trim();
  const httpMatch = /^(https?):\/\/(?:[^@/]+@)?([^/:]+(?::\d+)?)(\/.*)$/i.exec(trimmed);
  const sshMatch = httpMatch === null ? /^(?:ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?(\/.*)$/i.exec(trimmed) : null;
  const scpMatch = httpMatch === null && sshMatch === null ? /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(trimmed) : null;
  let host = "";
  let port;
  let path = "";
  let network = false;
  if (httpMatch !== null) {
    host = (httpMatch[2] ?? "").toLowerCase();
    path = httpMatch[3] ?? "";
    network = true;
  } else if (sshMatch !== null) {
    host = (sshMatch[1] ?? "").toLowerCase();
    port = sshMatch[2] === void 0 ? void 0 : Number(sshMatch[2]);
    path = sshMatch[3] ?? "";
  } else if (scpMatch !== null) {
    host = (scpMatch[1] ?? "").toLowerCase();
    path = scpMatch[2] ?? "";
  } else {
    return void 0;
  }
  let segments = path.replace(/\/+$/, "").replace(/\.git$/i, "").split("/").filter(Boolean);
  for (const instance of instances) {
    if (instance.remoteHost !== host) continue;
    let candidate = segments;
    if (network && instance.prefix.length > 0) {
      if (!startsWith(segments, instance.prefix)) continue;
      candidate = segments.slice(instance.prefix.length);
    } else if (!network && instance.sshPort !== void 0 && port !== instance.sshPort) {
      continue;
    }
    if (candidate.length !== 2) continue;
    const [owner = "", name2 = ""] = candidate;
    if (!isSegment(owner) || !isSegment(name2)) continue;
    return { host: instance.host, owner, name: name2 };
  }
  return void 0;
}
function parseChangeRequestUrl(url, instances) {
  const trimmed = url.trim();
  for (const instance of instances) {
    const base = `${instance.url.toLowerCase()}/`;
    if (!trimmed.toLowerCase().startsWith(base)) continue;
    const rest = trimmed.slice(instance.url.length + 1);
    const match = /^([^/]+)\/([^/]+)\/(?:pulls?|pull)\/(\d+)(?:[/?#].*)?$/i.exec(rest);
    if (match === null) continue;
    const [, owner = "", name2 = "", digits = ""] = match;
    const number = Number(digits);
    if (!isSegment(owner) || !isSegment(name2) || !Number.isSafeInteger(number) || number <= 0) return void 0;
    return { host: instance.host, owner, name: name2, number };
  }
  return void 0;
}
function pullRequestUrl(instance, owner, name2, number) {
  return `${instance.url}/${encodeURIComponent(owner)}/${encodeURIComponent(name2)}/pulls/${number}`;
}

// dsh-forge-gitea/src/provider.ts
var GiteaProvider = class {
  constructor(gt, instances, options) {
    this.gt = gt;
    this.instances = instances;
    this.options = options;
    this.hosts = instances.map((instance) => instance.host);
  }
  gt;
  instances;
  options;
  forge = "gitea";
  label = "Gitea";
  changeRequestNoun = "pull-request";
  hosts;
  repositoryFromRemote(url) {
    const location = parseRemoteUrl(url, this.instances);
    if (location === void 0) return void 0;
    return { forge: this.forge, host: location.host, owner: location.owner, name: location.name };
  }
  changeRequestFromUrl(url) {
    const location = parseChangeRequestUrl(url, this.instances);
    if (location === void 0) return void 0;
    return { repository: { forge: this.forge, host: location.host, owner: location.owner, name: location.name }, number: location.number };
  }
  changeRequestUrl(ref) {
    const instance = this.instance(ref.repository.host);
    return pullRequestUrl(instance, ref.repository.owner, ref.repository.name, ref.number);
  }
  instance(host) {
    const instance = instanceFor(this.instances, host);
    if (instance === void 0) throw new Error(`forge-gitea: unsupported host ${host}`);
    return instance;
  }
  hostArgs(instance) {
    return ["--host", instance.url, "--no-input"];
  }
  repo(ref) {
    return `${ref.repository.owner}/${ref.repository.name}`;
  }
  async run(args, signal) {
    return await this.gt(args, signal);
  }
  /** Run `gt` and parse its JSON output, throwing on a non-zero exit. */
  async runJson(args, signal) {
    const out = await this.run(args, signal);
    if (out.exitCode !== 0) throw new Error(out.stderr.trim() || out.stdout.trim() || `gt ${args.slice(0, 3).join(" ")} failed`);
    const text = out.stdout.trim();
    return text.length === 0 ? null : JSON.parse(text);
  }
  /** Call one Gitea REST endpoint under the repository of `ref`. */
  async api(ref, path, signal, options = {}) {
    const instance = this.instance(ref.repository.host);
    const endpoint = `repos/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/${path}`;
    return await this.apiEndpoint(instance, endpoint, signal, options);
  }
  /** Call one Gitea REST endpoint on an instance. */
  async apiEndpoint(instance, endpoint, signal, options = {}) {
    const args = [...this.hostArgs(instance), "api", endpoint];
    if (options.method !== void 0) args.push("-X", options.method);
    for (const [key, value] of Object.entries(options.fields ?? {})) {
      if (typeof value === "number" || typeof value === "boolean") args.push("-F", `${key}=${String(value)}`);
      else if (typeof value === "string" && (value.startsWith("[") || value.startsWith("{"))) args.push("-F", `${key}=${value}`);
      else args.push("-f", `${key}=${String(value)}`);
    }
    const out = await this.run(args, signal);
    if (out.exitCode !== 0) throw new Error(out.stderr.trim() || out.stdout.trim() || `gt api ${endpoint} failed`);
    const text = out.stdout.trim();
    if (options.raw === true) return text;
    return text.length === 0 ? null : JSON.parse(text);
  }
  /** Map a thrown error to a {@link ForgeFailure}. */
  failure(error) {
    if (error instanceof GtMissingError) return { code: "tool-missing", message: error.message };
    const message = error instanceof Error ? error.message : String(error);
    if (/HTTP 401|unauthor|not logged|authentication|bad credentials|token/i.test(message)) return { code: "unauthenticated", message };
    if (/HTTP 404|not found/i.test(message)) return { code: "not-found", message };
    if (/HTTP 429|rate limit/i.test(message)) return { code: "rate-limited", message };
    if (/HTTP 5\d\d|unavailable|connection|timeout/i.test(message)) return { code: "unavailable", message };
    return { code: "unavailable", message };
  }
  /** Map a thrown error to a {@link ForgeActionFailure}. */
  actionFailure(error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/HTTP 401|unauthor|not logged|authentication|bad credentials/i.test(message)) return { code: "unauthenticated", message };
    if (/stale|head|mismatch|changed/i.test(message)) return { code: "stale", message };
    if (/HTTP 5\d\d|timeout|connection|unknown/i.test(message)) return { code: "unknown", message };
    return { code: "failed", message };
  }
  authorOf(user) {
    if (user === null || user === void 0) return null;
    const login = String(user.login ?? user.username ?? "");
    if (login.length === 0) return null;
    return { login, avatarUrl: user.avatar_url ?? null, bot: false };
  }
  stateOf(pr) {
    if (pr.merged === true) return "merged";
    return String(pr.state).toLowerCase() === "closed" ? "closed" : "open";
  }
  draftOf(pr) {
    if (pr.draft === true) return true;
    return /^(?:wip|draft)\b/i.test(String(pr.title ?? ""));
  }
  async checksOf(ref, sha, signal) {
    try {
      const status = await this.api(ref, `commits/${sha}/status`, signal);
      const list = Array.isArray(status?.statuses) ? status.statuses : [];
      if (list.length === 0) return { checks: [], rollup: "none" };
      const checks = list.map((item) => ({
        name: String(item.context ?? item.description ?? item.name ?? "check"),
        state: mapCheckState(item.status ?? item.state),
        url: item.target_url ?? null,
        workflow: null,
        startedAt: item.created_at ?? null,
        completedAt: item.updated_at ?? null,
        rerun: null
      }));
      let rollup = "success";
      if (checks.some((check) => check.state === "pending")) rollup = "pending";
      else if (checks.some((check) => check.state === "failure")) rollup = "failure";
      return { checks, rollup };
    } catch {
      return { checks: [], rollup: "none" };
    }
  }
  async unresolvedCount(ref, pr, signal) {
    if ((pr.review_comments ?? 0) === 0 && (pr.comments ?? 0) === 0) return 0;
    try {
      const comments = await this.runJson([...this.hostArgs(this.instance(ref.repository.host)), "pr", "review", "comments", String(ref.number), "-R", this.repo(ref), "--json", "id,resolver"], signal);
      if (!Array.isArray(comments)) return 0;
      return comments.filter((comment) => comment.resolver === "" || comment.resolver === null || comment.resolver === void 0).length;
    } catch {
      return 0;
    }
  }
  reviewersOf(pr, view) {
    const reviewers = /* @__PURE__ */ new Map();
    for (const user of Array.isArray(pr.requested_reviewers) ? pr.requested_reviewers : []) {
      const login = String(user.login ?? "");
      if (login.length === 0) continue;
      reviewers.set(login, { kind: "user", login, avatarUrl: user.avatar_url ?? null, requested: true, codeOwner: false, verdict: null, reviewedSha: null });
    }
    for (const name2 of Array.isArray(view?.reviewers) ? view.reviewers : []) {
      const login = String(name2 ?? "");
      if (login.length === 0 || reviewers.has(login)) continue;
      reviewers.set(login, { kind: "user", login, avatarUrl: null, requested: true, codeOwner: false, verdict: null, reviewedSha: null });
    }
    for (const review of Array.isArray(view?.reviews) ? view.reviews : []) {
      const login = String(review.author ?? "");
      if (login.length === 0) continue;
      let entry = reviewers.get(login);
      if (entry === void 0) {
        entry = { kind: "user", login, avatarUrl: null, requested: false, codeOwner: false, verdict: null, reviewedSha: null };
        reviewers.set(login, entry);
      }
      if (review.dismissed === true) continue;
      const verdict = mapVerdict(review.state);
      if (verdict !== null) {
        ;
        entry.verdict = verdict;
        entry.reviewedSha = review.commit ?? null;
      }
    }
    const author = pr.user?.login;
    if (typeof author === "string") reviewers.delete(author);
    return [...reviewers.values()];
  }
  async decisionOf(view) {
    const raw = String(view?.review_decision ?? "").toLowerCase();
    if (raw === "approved") return "approved";
    if (raw === "changes_requested" || raw === "changes-requested") return "changes-requested";
    if (raw === "review_required" || raw === "review-required") return "review-required";
    const reviews = Array.isArray(view?.reviews) ? view.reviews : [];
    const live = reviews.filter((review) => review.dismissed !== true);
    if (live.some((review) => String(review.state).toUpperCase() === "REQUEST_CHANGES")) return "changes-requested";
    if (live.some((review) => String(review.state).toUpperCase() === "APPROVED")) return "approved";
    return "none";
  }
  async readiness(host, signal) {
    let instance;
    try {
      instance = this.instance(host);
    } catch (error) {
      return { state: "unavailable", message: error instanceof Error ? error.message : String(error), signIn: null };
    }
    try {
      const out = await this.run([...this.hostArgs(instance), "api", "user"], signal);
      if (out.exitCode !== 0) {
        const message = out.stderr.trim() || out.stdout.trim() || "gt api user failed";
        if (/401|unauthor|not logged|authentication|bad credentials/i.test(message)) {
          return { state: "unauthenticated", message, signIn: { command: `gt auth login --host ${instance.url}` } };
        }
        return { state: "unavailable", message, signIn: null };
      }
      return { state: "ready", message: null, signIn: null };
    } catch (error) {
      if (error instanceof GtMissingError) return { state: "tool-missing", message: error.message, signIn: null };
      return { state: "unavailable", message: error instanceof Error ? error.message : String(error), signIn: null };
    }
  }
  async fetch(ref, signal) {
    try {
      checkedRepository(ref);
      const pr = await this.api(ref, `pulls/${ref.number}`, signal);
      const view = await this.runJson([...this.hostArgs(this.instance(ref.repository.host)), "pr", "view", String(ref.number), "-R", this.repo(ref), "--json", "review_decision,reviewers,reviews,head_sha"], signal).catch(() => null);
      const headSha = String(pr.head?.sha ?? "");
      const [checks, unresolved] = await Promise.all([
        this.checksOf(ref, headSha, signal),
        this.unresolvedCount(ref, pr, signal)
      ]);
      const state = this.stateOf(pr);
      const draft = this.draftOf(pr);
      const reviewDecision = await this.decisionOf(view);
      const snapshot = {
        ref,
        url: pr.html_url ?? this.changeRequestUrl(ref),
        title: String(pr.title ?? ""),
        state,
        draft,
        stateChanges: stateChanges(state, draft),
        author: pr.user?.login ?? null,
        headBranch: String(pr.head?.ref ?? ""),
        headSha,
        baseBranch: String(pr.base?.ref ?? ""),
        baseSha: pr.base?.sha !== void 0 ? String(pr.base.sha) : pr.merge_base ?? void 0,
        additions: Number(pr.additions ?? 0),
        deletions: Number(pr.deletions ?? 0),
        mergeability: pr.mergeable === true ? "mergeable" : pr.mergeable === false ? "conflicting" : "unknown",
        mergeReady: state === "open" && !draft && pr.mergeable === true && reviewDecision !== "changes-requested",
        mergeMethods: ["merge", "squash", "rebase"],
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
        updatedAt: String(pr.updated_at ?? ""),
        closedAt: pr.closed_at ?? pr.merged_at ?? null
      };
      return snapshot;
    } catch (error) {
      return this.failure(error);
    }
  }
  async findByHead(repository, branch, signal) {
    const instance = this.instance(repository.host);
    const items = await this.runJson([
      ...this.hostArgs(instance),
      "pr",
      "list",
      "-R",
      `${repository.owner}/${repository.name}`,
      "--state",
      "open",
      "--limit",
      "50",
      "--json",
      "number,head,state"
    ], signal);
    if (!Array.isArray(items)) return [];
    return items.filter((item) => String(item.head ?? "") === branch).map((item) => ({ repository, number: Number(item.number) })).filter((ref) => Number.isSafeInteger(ref.number) && ref.number > 0);
  }
  async diff(ref, headSha, signal) {
    try {
      checkedRepository(ref);
      const head = await this.api(ref, `pulls/${ref.number}`, signal);
      if (String(head.head?.sha ?? "") !== headSha) return { code: "stale", message: `the head is ${String(head.head?.sha ?? "unknown")}, not ${headSha}` };
      const out = await this.run([...this.hostArgs(this.instance(ref.repository.host)), "pr", "diff", String(ref.number), "-R", this.repo(ref), "--color", "never"], signal);
      if (out.exitCode !== 0) return this.failure(new Error(out.stderr.trim() || out.stdout.trim() || "gt pr diff failed"));
      return out.stdout;
    } catch (error) {
      return this.failure(error);
    }
  }
  async readDescription(ref, signal) {
    try {
      checkedRepository(ref);
      const pr = await this.api(ref, `pulls/${ref.number}`, signal);
      const labels = (Array.isArray(pr.labels) ? pr.labels : []).map((label) => ({
        name: String(label.name ?? ""),
        color: typeof label.color === "string" && label.color.length > 0 ? label.color.replace(/^#/, "") : null
      }));
      return { body: String(pr.body ?? ""), labels, labelsTruncated: false, images: {}, imagesExpireAt: null, createdAt: String(pr.created_at ?? "") };
    } catch (error) {
      return this.failure(error);
    }
  }
  async readActivity(ref, signal) {
    try {
      checkedRepository(ref);
      const events = await this.runJson([...this.hostArgs(this.instance(ref.repository.host)), "pr", "timeline", String(ref.number), "-R", this.repo(ref), "--json", "type,author,body,created_at,url"], signal);
      const list = Array.isArray(events) ? events : [];
      const items = [];
      for (const event of list) {
        const at = String(event.created_at ?? "");
        const actor = event.author === null || event.author === void 0 ? null : { login: String(event.author), avatarUrl: null, bot: false };
        const kind = String(event.type ?? "");
        const body = String(event.body ?? "");
        const url = event.url ?? null;
        if (kind === "comment") items.push({ at, actor, kind: "comment", body, url });
        else if (kind === "review") items.push({ at, actor, kind: "review", verdict: "commented", body, comments: 0, url });
        else if (kind === "close") items.push({ at, actor, kind: "closed" });
        else if (kind === "reopen") items.push({ at, actor, kind: "reopened" });
        else if (kind === "merge") items.push({ at, actor, kind: "merged" });
        else if (kind === "review_request") items.push({ at, actor, kind: "review-requested", reviewer: null });
        else if (kind === "pull_push") items.push({ at, actor, kind: "other", text: "pushed commits" });
        else items.push({ at, actor, kind: "other", text: kind });
      }
      items.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
      const truncated = items.length > this.options.maxActivity;
      return { items: truncated ? items.slice(items.length - this.options.maxActivity) : items, truncated, viewerCanComment: true };
    } catch (error) {
      return this.failure(error);
    }
  }
  async viewerLogin(instance, signal) {
    try {
      const user = await this.apiEndpoint(instance, "user", signal);
      return user?.login ?? null;
    } catch {
      return null;
    }
  }
  async readReview(ref, headSha, signal) {
    try {
      checkedRepository(ref);
      const instance = this.instance(ref.repository.host);
      const head = await this.api(ref, `pulls/${ref.number}`, signal);
      if (String(head.head?.sha ?? "") !== headSha) return { code: "stale", message: `the head is ${String(head.head?.sha ?? "unknown")}, not ${headSha}` };
      const [comments, reviews, viewer] = await Promise.all([
        this.runJson([...this.hostArgs(instance), "pr", "review", "comments", String(ref.number), "-R", this.repo(ref), "--json", "id,path,body,author,line,old_line,created_at,url,review_id,resolver"], signal).catch(() => []),
        this.api(ref, `pulls/${ref.number}/reviews`, signal).catch(() => []),
        this.viewerLogin(instance, signal)
      ]);
      const threads = (Array.isArray(comments) ? comments : []).map((comment) => {
        const line = Number(comment.line ?? 0);
        const oldLine = Number(comment.old_line ?? 0);
        const side = line > 0 || oldLine === 0 ? "R" : "L";
        const number = side === "R" ? line : oldLine;
        const anchor = number > 0 ? { commit: headSha, startLine: number, endLine: number } : null;
        const author = comment.author === null || comment.author === void 0 ? null : { login: String(comment.author), avatarUrl: null, bot: false };
        const reviewComment = {
          id: String(comment.id),
          author,
          body: String(comment.body ?? ""),
          createdAt: String(comment.created_at ?? ""),
          pending: false,
          url: comment.url ?? null,
          viewerCanEdit: false,
          viewerCanDelete: false
        };
        return {
          id: String(comment.id),
          path: String(comment.path ?? ""),
          side,
          subject: "line",
          current: anchor,
          original: anchor,
          diffHunk: null,
          resolved: comment.resolver !== "" && comment.resolver !== null && comment.resolver !== void 0,
          viewerCanReply: true,
          viewerCanResolve: true,
          comments: [reviewComment]
        };
      });
      const pending = (Array.isArray(reviews) ? reviews : []).find((review) => String(review.state).toUpperCase() === "PENDING" && (viewer === null || review.user?.login === viewer));
      return {
        headSha,
        viewer,
        threads,
        truncated: false,
        pendingReview: pending === void 0 ? null : { id: String(pending.id), comments: Number(pending.comments_count ?? 0) },
        viewerCanReview: true,
        reviewEvents: ["comment", "approve", "request-changes"]
      };
    } catch (error) {
      return this.failure(error);
    }
  }
  async addComment(ref, body, signal) {
    try {
      checkedRepository(ref);
      await this.api(ref, `issues/${ref.number}/comments`, signal, { method: "POST", fields: { body } });
      return void 0;
    } catch (error) {
      return this.actionFailure(error);
    }
  }
  async submitReview(ref, request, signal) {
    try {
      checkedRepository(ref);
      const pr = await this.api(ref, `pulls/${ref.number}`, signal);
      if (String(pr.head?.sha ?? "") !== request.headSha) return { ok: false, code: "stale", message: `the head is ${String(pr.head?.sha ?? "unknown")}, not ${request.headSha}` };
      const event = request.kind === "comment" ? "COMMENT" : request.event === "approve" ? "APPROVED" : request.event === "request-changes" ? "REQUEST_CHANGES" : "COMMENT";
      const lines = request.kind === "comment" ? [request.comment] : request.comments;
      const comments = lines.map((line) => ({
        path: line.path,
        body: line.body,
        ...line.side === "R" ? { new_position: line.endLine } : { old_position: line.endLine }
      }));
      const body = request.kind === "review" ? request.body : "";
      const response = await this.api(ref, `pulls/${ref.number}/reviews`, signal, {
        method: "POST",
        fields: { body, event, comments: JSON.stringify(comments) }
      });
      return { ok: true, url: response?.html_url ?? this.changeRequestUrl(ref) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/head|stale|mismatch/i.test(message)) return { ok: false, code: "stale", message };
      return { ok: false, code: "failed", message };
    }
  }
  async writeReview(ref, write, signal) {
    try {
      checkedRepository(ref);
      const base = [...this.hostArgs(this.instance(ref.repository.host)), "pr", "review"];
      let args;
      if (write.kind === "reply") args = [...base, "reply", String(ref.number), write.thread, "-R", this.repo(ref), "--body", write.body];
      else if (write.kind === "resolve") args = [...base, write.resolved ? "resolve" : "unresolve", String(ref.number), write.thread, "-R", this.repo(ref)];
      else return { ok: false, code: "unsupported", message: `forge-gitea: ${write.kind} is not supported` };
      const out = await this.run(args, signal);
      if (out.exitCode !== 0) return { ok: false, code: "failed", message: out.stderr.trim() || out.stdout.trim() || "gt pr review failed" };
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  }
  async commits(ref, signal) {
    try {
      checkedRepository(ref);
      const list = await this.api(ref, `pulls/${ref.number}/commits`, signal);
      const raw = Array.isArray(list) ? list : [];
      const commits = raw.slice(0, this.options.maxCommits).map((item) => {
        const message = String(item.commit?.message ?? item.message ?? "");
        const date = item.commit?.author?.date ?? item.created ?? item.commit?.committer?.date ?? "";
        return {
          sha: String(item.sha ?? ""),
          parent: Array.isArray(item.parents) && item.parents.length > 0 ? String(item.parents[0].sha ?? "") || null : null,
          title: message.split("\n")[0],
          author: item.commit?.author?.name ?? item.author?.name ?? null,
          authoredAt: String(date)
        };
      });
      return { headSha: commits.length > 0 ? commits[commits.length - 1].sha : "", commits, truncated: raw.length > this.options.maxCommits };
    } catch (error) {
      return this.failure(error);
    }
  }
  async compare(ref, base, head, signal) {
    try {
      checkedRepository(ref);
      const pr = await this.api(ref, `pulls/${ref.number}`, signal);
      if (String(pr.base?.sha ?? "") !== base || String(pr.head?.sha ?? "") !== head) {
        return { code: "unsupported", message: "forge-gitea: only the change request base-to-head range is available" };
      }
      return await this.diff(ref, head, signal);
    } catch (error) {
      return this.failure(error);
    }
  }
  async mergeBase(ref, base, head, signal) {
    try {
      checkedRepository(ref);
      const pr = await this.api(ref, `pulls/${ref.number}`, signal);
      if (String(pr.base?.sha ?? "") === base && String(pr.head?.sha ?? "") === head && typeof pr.merge_base === "string") return pr.merge_base;
      return { code: "unsupported", message: "forge-gitea: no merge base for these commits" };
    } catch (error) {
      return this.failure(error);
    }
  }
  async fileText(ref, commit, path, signal) {
    try {
      checkedRepository(ref);
      if (!isCommit(commit)) return { code: "unavailable", message: `forge-gitea: invalid commit ${commit}` };
      const encoded = path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
      const data = await this.api(ref, `contents/${encoded}?ref=${commit}`, signal);
      if (Array.isArray(data)) return { code: "unsupported", message: `forge-gitea: ${path} is a directory` };
      const content = String(data?.content ?? "");
      return data?.encoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
    } catch (error) {
      return this.failure(error);
    }
  }
  fileUrl(ref, commit, path) {
    const instance = this.instance(ref.repository.host);
    const encoded = path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
    return `${instance.url}/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/src/commit/${commit}/${encoded}`;
  }
  async markReady(ref, signal) {
    return await this.pullAction(ref, ["ready"], signal);
  }
  async changeState(ref, change, signal) {
    if (change === "ready") return await this.pullAction(ref, ["ready"], signal);
    if (change === "close") return await this.pullAction(ref, ["close"], signal);
    if (change === "reopen") return await this.pullAction(ref, ["reopen"], signal);
    if (change === "draft") return await this.pullAction(ref, ["edit", "--draft"], signal);
    return { code: "failed", message: `forge-gitea: unsupported state change ${change}` };
  }
  async pullAction(ref, action, signal) {
    try {
      checkedRepository(ref);
      const args = [...this.hostArgs(this.instance(ref.repository.host)), "--yes", "pr", action[0], String(ref.number), "-R", this.repo(ref), ...action.slice(1)];
      const out = await this.run(args, signal);
      if (out.exitCode !== 0) return this.actionFailure(new Error(out.stderr.trim() || out.stdout.trim() || `gt pr ${action[0]} failed`));
      return void 0;
    } catch (error) {
      return this.actionFailure(error);
    }
  }
  async merge(ref, request, signal) {
    try {
      checkedRepository(ref);
      const pr = await this.api(ref, `pulls/${ref.number}`, signal);
      if (String(pr.head?.sha ?? "") !== request.headSha) return { code: "stale", message: `the head is ${String(pr.head?.sha ?? "unknown")}, not ${request.headSha}` };
      const args = [
        ...this.hostArgs(this.instance(ref.repository.host)),
        "--yes",
        "pr",
        "merge",
        String(ref.number),
        "-R",
        this.repo(ref),
        "--method",
        request.method,
        "--match-head-commit",
        request.headSha
      ];
      const out = await this.run(args, signal);
      if (out.exitCode !== 0) return this.actionFailure(new Error(out.stderr.trim() || out.stdout.trim() || "gt pr merge failed"));
      return void 0;
    } catch (error) {
      return this.actionFailure(error);
    }
  }
};
function mapCheckState(value) {
  switch (String(value ?? "").toLowerCase()) {
    case "success":
      return "success";
    case "pending":
    case "running":
    case "queued":
      return "pending";
    case "failure":
    case "error":
      return "failure";
    case "warning":
      return "neutral";
    case "skipped":
      return "skipped";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return "neutral";
  }
}
function mapVerdict(value) {
  switch (String(value ?? "").toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "REQUEST_CHANGES":
      return "changes-requested";
    case "COMMENT":
      return "commented";
    case "DISMISSED":
      return "dismissed";
    default:
      return null;
  }
}
function stateChanges(state, draft) {
  if (state === "merged") return [];
  if (state === "closed") return ["reopen"];
  return draft ? ["ready", "close"] : ["draft", "close"];
}

// dsh-forge-gitea/src/index.ts
var name = "forge-gitea";
var inject = ["forge"];
var Config = z.object({
  gtCommand: z.string().default("gt"),
  instances: z.array(z.object({
    host: z.string(),
    url: z.string(),
    sshPort: z.number().default(0)
  })).min(1),
  timeoutMs: z.number().default(3e4),
  maxOutputBytes: z.number().default(8388608),
  maxCommits: z.number().default(250),
  maxActivity: z.number().default(200)
});
function apply(ctx, config) {
  const resolved = config;
  if (resolved.gtCommand.trim().length === 0) throw new Error("forge-gitea: gtCommand must not be empty");
  if (!Number.isSafeInteger(resolved.timeoutMs) || resolved.timeoutMs <= 0 || resolved.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`forge-gitea: timeoutMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`);
  }
  for (const key of ["maxOutputBytes", "maxCommits", "maxActivity"]) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] <= 0) throw new Error(`forge-gitea: ${key} must be a positive safe integer`);
  }
  const instances = resolved.instances.map((spec) => makeInstance({
    host: spec.host,
    url: spec.url,
    sshPort: typeof spec.sshPort === "number" && spec.sshPort > 0 ? spec.sshPort : void 0
  }));
  const gt = gtRunner({ gtCommand: resolved.gtCommand, timeoutMs: resolved.timeoutMs, maxOutputBytes: resolved.maxOutputBytes });
  ctx.forge.register(new GiteaProvider(gt, instances, { maxCommits: resolved.maxCommits, maxActivity: resolved.maxActivity }));
}
export {
  Config,
  apply,
  inject,
  name
};
