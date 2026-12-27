# Upstream sync automation

Maslow OS is a fork of Omarchy (`omacom/omarchy`, branch `quattro`). This page covers how upstream changes reach `main`: a short manual catch-up in reviewed batches, then a scheduled GitHub Action that keeps pace and auto-merges only routine, low-risk batches. Everything else waits for the owner.

Files:

- `.github/workflows/upstream-sync.yml` is the scheduled workflow.
- `.github/scripts/upstream_sync.py` is the logic (Python standard library only). It runs the same way locally.
- `.github/scripts/test_upstream_sync.py` holds the unit tests, run by `maslow.yml` as the `upstream-sync-tool` check.
- The `maslow-paths` block in [DOWNSTREAM.md](../DOWNSTREAM.md#upstream-paths-map) is the paths map the classifier reads.

## Branch flow

`upstream/quattro` → `origin/quattro` (a fast-forward-only mirror) → sync branch `sync/upstream-<date>` (built on `maslow`, or on `main` while `maslow` is behind `main`) → pull request into `main` (merged with a merge commit).

The automation never pushes `main` or `maslow`. It never force-pushes, and it writes only `quattro` and `sync/upstream-*`; the script refuses any other branch name. It only fetches from `omacom/omarchy` and never opens anything there. Every `gh` call passes `--repo letsgomaslow/maslow-os`.

## What runs when

| Trigger | Job | Effect |
| --- | --- | --- |
| Daily 06:17 UTC | `mirror` | Fetches `omacom/omarchy` `quattro` and fast-forwards `origin/quattro`. If the mirror cannot be fast-forwarded, the job fails loudly and moves nothing. |
| Daily, when the newest upstream `v*` tag is not yet in `main` | `sync` | The same as the weekly run, so a release does not wait until Monday. |
| Weekly, Monday 07:23 UTC | `sync` | Creates or updates the sync branch and PR, labels it, posts the summary comment, then decides. |
| `Maslow OS downstream checks` finishes on a `sync/upstream-*` branch | `evaluate` | Re-checks CI and the gates, then enables auto-merge or requests review. |
| Manual (`workflow_dispatch`) | any | `action` is `sync`, `mirror` or `evaluate`. `dry_run` is on by default and only prints. |

All jobs share the concurrency group `upstream-sync` and never cancel each other. Each job is granted only the permissions it needs. The workflow default is `permissions: {}`.

### The sync job

1. It picks a batch: the newest upstream first-parent commit that keeps the batch within `MASLOW_SYNC_MAX_COMMITS` (default 400). A long backlog is therefore cut into reviewable pieces and never lands as one huge merge.
2. It merges without a checkout (`git merge-tree --write-tree`, then `git commit-tree`). The merge commit carries an `Upstream-Sync: <sha>` trailer.
3. On conflicts, it pushes the upstream commit itself as the branch, so GitHub shows the conflicts and a person resolves them in the PR.
4. If a sync PR is already open, it merges newer upstream into that branch. The push is never forced. If the newer commits conflict with the branch, it leaves the branch alone and says so.
5. It classifies every file the batch changes:

   | Class | Meaning | Source |
   | --- | --- | --- |
   | `risky` | boot, kernel, initramfs, limine, mkinitcpio, plymouth, sddm, TPM/LUKS, pacman/libalpm, update pipeline, migrations, `.github` | `risky` lines in the map |
   | `owned` | Maslow product areas (Voice, Free AI, branding, Maslow themes, Hub launchers, trackpad, docs) | `owned` lines, plus every file Maslow added since the last sync |
   | `shared` | upstream files carrying a deliberate Maslow change | `shared` lines, plus every upstream file Maslow has modified or deleted |
   | `upstream` | everything else, carried unchanged | — |

   Precedence is `risky` > `owned` > `shared` > `upstream`.
6. It labels the risk:
   - `risk:high` for conflicts, any risky or owned path, or a batch over the commit limit.
   - `risk:medium` when any shared path is touched.
   - `risk:low` when only upstream paths are touched.

   It also adds `upstream-sync`, and `sync:conflicts` when there are conflicts.
7. It runs the optional AI risk check (see below). The final label is the higher of the two risks. The AI can raise the risk but never lower it.
8. It posts or edits one summary comment: commit count, a file count per class, collapsible lists of conflicting, risky, owned and shared files, the AI summary and the decision. The same text goes to the job summary.

### Decision gates

Auto-merge (`gh pr merge --auto --merge --match-head-commit <sha>`) is enabled only when **every** gate below passes:

- `MASLOW_UPSTREAM_SYNC` is `auto`.
- There are no conflicts, both in the bot's merge and in GitHub's own mergeability check.
- The risk is `low`: no risky, owned or shared paths, and the batch is within the commit limit.
- The AI check, if configured, says `low`. If it fails, declines or gives an unparseable answer, the PR goes to review.
- The required CI checks are all green. If they are still pending, the decision is `wait`, and `evaluate` re-runs when CI finishes. If no required checks are reported once CI has run, the PR goes to review.
- The branch tip is exactly the bot's clean merge of a commit that is on the `quattro` mirror. Hand edits, extra commits, conflict resolutions, or a `sync/upstream-*` branch someone pushed by hand all go to review. PRs from forks are ignored, whatever their branch is called.

In every other case the bot requests review from `MASLOW_SYNC_REVIEWERS` and leaves the PR open.

In practice most weekly batches will touch a migration, an update script or a shared file. Those wait for the owner, as intended. Only routine, purely upstream-owned batches merge themselves.

### AI risk check (optional)

The check runs only when the `ANTHROPIC_API_KEY` secret exists, and it is skipped silently otherwise. It sends one Messages API request (model `MASLOW_SYNC_AI_MODEL`, default `claude-opus-5-5`, at low effort, with server-side refusal fallback). The request contains only git metadata: commit subjects, file paths by class, conflicting paths and a diffstat. It never contains environment variables, tokens or file contents. The prompt treats upstream text as untrusted data. Because the AI can only raise the risk, a commit message written to talk the model into saying "low" still cannot get past the deterministic gates.

## What the owner must enable

None of this is switched on by the branch that adds it. The steps, in order:

1. **Merge this workflow to `main`.** Scheduled and `workflow_run` triggers only run from the default branch.
2. **Create a token for the bot**, stored as the repository secret `MASLOW_SYNC_TOKEN`. Use a fine-grained PAT or a GitHub App installation token, limited to `letsgomaslow/maslow-os`, with Contents read/write, Pull requests read/write, Issues read/write, Workflows read/write and Actions read/write. It is needed for three reasons:
   - Upstream changes files under `.github/workflows/`. The built-in `GITHUB_TOKEN` can never push such commits, so the mirror and sync pushes fail without this token.
   - Pushes and PRs made with `GITHUB_TOKEN` do not start other workflows. Without the token, the workflow falls back to dispatching `maslow.yml` on the sync branch, but merges done by auto-merge then also do not trigger the `push: main` checks.
   - GitHub does not let a PR's author review it. Use a bot or machine account, not the owner's own account, so the owner can be asked to review.
3. **Protect `main`** (Settings → Branches, or a ruleset):
   - Require a pull request before merging.
   - Require the status checks `brand`, `source` and `upstream-sync-tool` from `maslow.yml` to pass.
   - Block force pushes and deletion.
   - Do not let the bot account bypass the rules.

   Without required checks, the bot never auto-merges. It reports "no required status checks" and asks for review.
4. **Allow auto-merge** (Settings → General → Pull Requests → Allow auto-merge) and keep **Allow merge commits** on. Sync PRs must be merged with a merge commit, never squashed or rebased, or the next sync replays history.
5. **Replace `.github/CODEOWNERS`.** It still names the upstream maintainers (`@dhh @ryanrhughes`), so a "require code owner review" rule would wait on people outside Maslow. Point it at the Maslow owner or team.
6. **Set the repository variables** (Settings → Secrets and variables → Actions → Variables):

   | Variable | Values | Default |
   | --- | --- | --- |
   | `MASLOW_UPSTREAM_SYNC` | `off`, `mirror`, `pr`, `auto` | `off` |
   | `MASLOW_SYNC_REVIEWERS` | comma-separated GitHub users or `org/team` to request review from | none |
   | `MASLOW_SYNC_MAX_COMMITS` | the largest batch the bot proposes | `400` |
   | `MASLOW_SYNC_AI_MODEL` | Claude model id for the risk check | `claude-opus-5-5` |

7. **Optional: add the `ANTHROPIC_API_KEY` secret** to turn on the AI risk check.
8. **Expect upstream workflows to arrive.** Upstream's own workflows (`test.yml`, `i18n-sync.yml`, `ci-qemu-image.yml`, `visual-evidence.yml`) trigger on pushes to `quattro` and on pull requests. Once the mirror moves, they will run in this repository too. Each catch-up batch that brings them in is `risky` because it touches `.github/**`, so decide in that PR whether to keep, adapt or delete each one.

Suggested roll-out:

- Keep `off` until the catch-up below is finished.
- Then switch to `mirror` and watch a few daily runs.
- Then switch to `pr` for a few weeks to see what the bot proposes.
- Then switch to `auto`.

## Catching up (one-time)

When this was written, `main` was 3,475 commits behind `upstream/quattro`; the last sync was 2026-09-01 at `7eca64e`. The plan is about 10 to 15 reviewed batch PRs, `quattro` → `maslow` → `main`, before the bot runs on its own. A dry run of the first batch shows what to expect:

- `MASLOW_SYNC_MAX_COMMITS=300` gives about 12 batches.
- The first batch has about 27 conflicting files, mostly README, menu and agent scripts, update scripts, the icon font and tests.
- That first batch also touches about 50 risky paths.

Per batch:

```bash
# from a worktree of letsgomaslow/maslow-os, after git fetch origin && git fetch upstream
python3 .github/scripts/upstream_sync.py --dry-run sync --no-gh --no-ai \
  --upstream upstream/quattro --max-commits 300      # shows the next batch target and its summary
python3 .github/scripts/upstream_sync.py classify --base origin/main --target <batch-sha>
```

Merge `<batch-sha>` into a branch from `main` (`git merge --no-ff <batch-sha>`), resolve the conflicts, check the risky and shared files listed, run `test/all`, open the PR with `--repo letsgomaslow/maslow-os`, and merge it with a merge commit. The bot accepts this history as is: later syncs start from wherever `main` already contains upstream.

Keep the paths map honest as batches land:

```bash
python3 .github/scripts/upstream_sync.py check-map --upstream upstream/quattro
```

This prints map lines that match no file, and `owned` lines that also match upstream files. Upstream now ships its own `bin/omarchy-voice` and `default/voice/`, which sit next to Maslow Voice, so decide which one owns that area.

## Pausing

- **Stop everything:** set `MASLOW_UPSTREAM_SYNC` to `off`, or run `gh workflow disable upstream-sync.yml --repo letsgomaslow/maslow-os`.
- **Keep PRs but stop auto-merge:** set it to `pr`.
- **Stop one PR from merging:** run `gh pr merge <n> --disable-auto --repo letsgomaslow/maslow-os`, or push any commit to the branch. A hand commit fails the provenance gate.
- **Hold a batch:** mark the PR as draft, or close it. A closed PR's branch is not reused; the next run starts a fresh `sync/upstream-<date>` branch.

## Rolling back

- **A sync merge that reached `main`:** open a PR that reverts it, using `git revert -m 1 <merge-sha>`. Do not reset or force-push `main`. Reverting a merge means a later sync will not bring those upstream changes back by itself. When you are ready for them again, revert the revert.
- **The installed systems:** the revert reaches them through the normal package and `omarchy update` path. Migrations that already ran are not undone by a revert; write a follow-up migration if needed.
- **The mirror:** `origin/quattro` only ever equals an upstream commit, so it needs no rollback. If upstream rewrites `quattro`, the mirror job fails rather than following, and a person decides.
- **Bot branches:** delete stale `sync/upstream-*` branches freely. Nothing else depends on them.
- **The automation itself:** revert the commit that added `.github/workflows/upstream-sync.yml` and `.github/scripts/`, or just set the variable to `off`.
