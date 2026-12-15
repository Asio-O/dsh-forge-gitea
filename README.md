# dsh-forge-gitea

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) bundle that adds a **Gitea** forge provider. It reads Gitea pull requests through the logged-in [Gitea CLI `gt`](https://gitea.com/gitea/cli), so pull requests, diffs, review threads, comments and merges work inside DSH's code-review surfaces.

> 一个 DSH 插件：通过已登录的 Gitea 命令行工具 `gt` 读取 Pull Request，让 DSH 的代码评审面板支持 Gitea。

## Features

- Remote URL parsing for HTTP(S) and SSH/SCP remotes, including Gitea deployed under a path prefix (for example `https://example.com/gitea`).
- Canonical pull-request URLs: `…/{owner}/{repo}/pulls/{n}`.
- Status snapshot: title, state, draft, author, head/base branch and SHAs, additions/deletions, mergeability, review decision, reviewers, checks rollup and unresolved thread count.
- Diff, commit list, per-file text, and base…head compare.
- Description and labels, plus an activity timeline (comments, reviews, state changes).
- Conversation comments, review submission (comment / approve / request changes, with inline comments), replies and thread resolution.
- State actions: mark ready, convert to draft, close, reopen.
- Merge with `merge` / `squash` / `rebase`, guarded by `--match-head-commit`.

## Requirements

- DSH `0.3.0-rc.2` or a compatible release (see `engines.dsh`).
- The Gitea CLI `gt` installed on the host and signed in to the same instance, for example:
  ```sh
  gt auth login --host https://gitea.example.com
  ```
- The experimental forge registry in DSH (`@deepseek-ai/dsh-experimental-forge`), which ships with the desktop and web presets.

## Install

### From the plugin market

In DSH open **Plugins → Discover → Index sources** and add:

```
https://raw.githubusercontent.com/Asio-O/dsh-forge-gitea/main/index.json
```

### From GitHub directly

```sh
dsh plugin add github:Asio-O/dsh-forge-gitea
```

Then enable the bundle `dsh-forge-gitea` in **Plugins** if it is not enabled automatically.

## Configure

The bundle inserts one Loader row, `forge-gitea`. Set your instances in the profile's patch layer (`~/.dsh/profiles/<profile>/cordis.patch.yml`):

```yaml
- id: forge-gitea
  name: 'dsh-forge-gitea'
  config:
    gtCommand: 'gt'            # or an absolute path such as /usr/local/bin/gt
    instances:
      - host: gitea.example.com # DSH-internal host identity, must be unique across forge providers
        url: 'https://gitea.example.com'
        # sshPort: 2222         # optional: SSH port that identifies this instance's remotes
```

For a Gitea under a sub-path, use both the full URL and a unique host identity:

```yaml
- id: forge-gitea
  name: 'dsh-forge-gitea'
  config:
    instances:
      - host: example.com/gitea
        url: 'https://example.com/gitea'
```

For several instances, add one entry per instance; each `host` must be unique.

## How it works

- `src/urls.ts` parses remotes and pull-request URLs, strips the configured path prefix, and keeps a DSH host identity per instance.
- `src/gt.ts` runs `gt` with a scrubbed, non-interactive environment.
- `src/provider.ts` implements the DSH `ForgeProvider` contract using `gt api` (the Gitea REST API) and the `gt pr …` commands.
- `src/index.ts` registers the `gitea` provider from the `instances` configuration.

## Build from source

```sh
pnpm install
pnpm exec esbuild src/index.ts --bundle --format=esm --platform=node --target=node24 --packages=external --outfile=lib/index.js
```

The built `lib/index.js` is committed so installing from Git needs no build step.

## Limitations

- Only the instances listed in the row configuration are served.
- Cross-repository "review requested" queues (viewer lists) are not implemented; session-scoped pull requests (by current branch) work.
- Gitea's compare API does not return file patches, so `compare` is limited to a pull request's base…head range; other commit ranges report `unsupported`.
- Gitea has no review-thread grouping model, so each inline review comment is shown as its own thread.
- When two different forges share one machine (for example GitLab and Gitea), SSH remotes may be claimed by the provider registered first; prefer HTTP remotes that include the Gitea path prefix.

## License

MIT. See [LICENSE](LICENSE).
