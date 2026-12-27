# Upstream sync automation

Maslow OS is a fork of Omarchy (`omacom/omarchy`, branch `quattro`). This page covers how upstream changes reach Maslow. The owner's policy:

1. Catch up in reviewed batches ([docs/upstream-catchup-plan.md](upstream-catchup-plan.md)).
2. Then a weekly GitHub Action keeps pace. It merges **only safe batches, and only into `maslow`**.
3. Everything else waits for the owner. `maslow` -> `main` is **always** a pull request the bot opens for the owner; the bot never merges it and never leaves auto-merge on it.

Files:

- `.github/workflows/upstream-sync.yml` is the scheduled workflow.
- `.github/scripts/upstream_sync.py` is the logic (Python standard library only). It runs the same way locally.
- `.github/scripts/test_upstream_sync.py` holds the unit tests, run by `maslow.yml` as the `upstream-sync-tool` check.
- The `maslow-paths` block in [DOWNSTREAM.md](../DOWNSTREAM.md#upstream-paths-map) is the single paths map. The catch-up plan uses the same block.
- `.github/CODEOWNERS` names the Maslow owner (`@rakeshdavid`), so code-owner review never waits on upstream maintainers.

## Branch flow

```
upstream/quattro -> origin/quattro      fast-forward-only mirror (bot pushes)
origin/quattro   -> sync/upstream-<d>   bot's merge commit, built on maslow (bot pushes)
sync/upstream-<d> -> maslow             PR; the bot merges it only when every gate passes
maslow           -> main                PR opened by the bot; only the owner merges it
```

The bot writes only `quattro` and `sync/upstream-*`; the script refuses any other branch name. It merges only pull requests whose base is `maslow` and whose head is a same-repository `sync/upstream-*` branch at the exact commit it checked (`--match-head-commit`); anything else fails the job. It never pushes or merges `main`, never pushes `maslow` directly, never force-pushes, only fetches from `omacom/omarchy`, and passes `--repo letsgomaslow/maslow-os` to every `gh` call.

When `main` has commits `maslow` lacks (feature PRs merged into `main`), the sync branch is built on them as well: on `main` itself while `maslow` is simply behind, or on a clean bot merge of `main` into `maslow` (trailer `Maslow-Sync-Base`) when the two have diverged. A conflicting divergence stops the job and asks for a hand merge. The classifier therefore always compares upstream with Maslow's real state.

## What runs when

| Trigger | Job | Effect |
| --- | --- | --- |
| Daily 06:17 UTC | `mirror` | Checks the upstream-workflow precondition, then fast-forwards `origin/quattro` to `omacom/omarchy` `quattro`. If it cannot be a fast-forward, the job fails loudly and moves nothing. |
| Daily, when the newest upstream `v*` tag is in neither `maslow` nor `main` | `sync` | The same as the weekly run, so a release does not wait until Monday. |
| Weekly, Monday 07:23 UTC | `sync` | Creates or updates the sync branch and PR into `maslow`, labels it, posts the summary comment, decides, then opens or refreshes the `maslow` -> `main` PR. |
| `Maslow OS downstream checks` finishes on a `sync/upstream-*` branch | `evaluate` | Re-checks CI and the gates, then merges into `maslow`, waits, or requests review. Refreshes the `maslow` -> `main` PR. |
| Manual (`workflow_dispatch`) | any | `action` is `sync`, `mirror` or `evaluate`. `dry_run` is on by default and only prints (the precondition then only reports). |

All jobs share the concurrency group `upstream-sync` and never cancel a running job. GitHub keeps at most one queued run per group, so a queued `evaluate` can be dropped when another run is waiting; the next CI completion, the next weekly run or a manual `evaluate` picks the PR up again.

### Upstream workflows (precondition)

Upstream ships its own workflows (`test.yml`, `i18n-check.yml`, `i18n-sync.yml`, `ci-qemu-image.yml`, `visual-evidence.yml` and any it adds later). Once upstream commits are in this repository they would run here: on pushes to `quattro`, on sync PRs (same-repository PRs get secrets), and on a schedule from `main`. `i18n-sync.yml` has `contents: write`, pushes a branch and merges a PR into `quattro`, which would also break the fast-forward-only mirror.

So every job first runs `upstream_sync.py check-actions`. It reads, through the API, the repository's Actions permissions and the state of every registered workflow, and checks every workflow file in `HEAD`, `upstream/quattro`, `origin/quattro`, `origin/maslow` and `origin/main` that is not Maslow's (`maslow.yml`, `upstream-sync.yml`). It passes only when each such file is either

- **disabled** (registered, state `disabled_*`), or
- **blocked by the allowlist**: Actions are restricted to selected actions, and every job of the workflow uses at least one action the allowlist refuses. A job made only of `run:` steps is never counted as blocked.

It also fails if the allowlist would block one of Maslow's own actions. Otherwise the job stops with the list of offending files and the exact owner steps (below). The bot token needs **Administration: read** for this check.

### The sync job

1. It picks a batch: the newest upstream first-parent commit that keeps the batch within `MASLOW_SYNC_MAX_COMMITS` (default 400).
2. It merges without a checkout (`git merge-tree --write-tree`, then `git commit-tree`). The merge commit carries an `Upstream-Sync: <sha>` trailer.
3. On conflicts, it pushes the upstream commit itself as the branch, so GitHub shows the conflicts and a person resolves them in the PR.
4. If a sync PR is already open, it first **turns off auto-merge on it** (if anyone turned it on), then merges newer upstream into that branch. The push is never forced. If the newer commits conflict with the branch, it leaves the branch alone and says so.
5. It classifies every file the batch changes with the paths map:

   | Class | Meaning | Source |
   | --- | --- | --- |
   | `risky` | boot chain, kernel, initramfs, bootloader, splash, login manager and PAM, encryption, TPM, Secure Boot, snapshots, system services, polkit, pacman and package lists, updater, migrations, `.github` | `risky` lines (keywords match file and directory names) |
   | `owned` | Maslow product areas (identity, README/AGENTS/CLAUDE, Hub, Voice, onboarding, first run, Maslow docs and tests) | `owned` lines, plus every file Maslow added since the last sync |
   | `shared` | upstream files carrying a deliberate Maslow change | `shared` lines, plus every upstream file Maslow has modified or deleted |
   | `upstream` | everything else, carried unchanged | — |

   Precedence is `risky` > `owned` > `shared` > `upstream`.
6. It labels the risk: `risk:high` for conflicts, any risky or owned path, or a batch over the commit limit; `risk:medium` for any shared path; `risk:low` only for upstream paths. It also adds `upstream-sync`, and `sync:conflicts` when there are conflicts.
7. It runs the optional AI risk check (below). The final label is the higher of the two risks.
8. It posts or edits one summary comment (file names are escaped so upstream names cannot inject markdown), then decides.
9. It opens or refreshes the `maslow` -> `main` PR (label `maslow-promotion`) whenever `maslow` has commits `main` lacks: a summary of the merges and the risky and owned files, auto-merge turned off, review requested. The bot never merges it.

### Decision gates

The bot merges a sync PR into `maslow` (a direct `gh pr merge --merge --match-head-commit <sha>`, not `--auto`) only when **every** gate passes:

- `MASLOW_UPSTREAM_SYNC` is `auto`.
- There are no conflicts, in the bot's merge and in GitHub's own mergeability check.
- The risk is `low`: no risky, owned or shared paths, and the batch is within the commit limit.
- The AI check, if configured, says `low`. If it fails, declines or gives an unparseable answer, the PR goes to review.
- The required CI checks on the PR are all green. While they are pending the decision is `wait`, and `evaluate` re-runs when CI finishes. If no required checks are reported once CI has run, the PR goes to review.
- The branch tip is exactly the bot's clean merge of a commit on the `quattro` mirror, on top of `maslow`, `main` or the bot's own clean integration merge. Hand edits, extra commits, conflict resolutions, or a `sync/upstream-*` branch someone pushed by hand all go to review. PRs from forks are ignored.

If the merge call fails (branch protection, a moved head, anything), the job fails; it never reports success without merging. On **every** other decision (`wait` or `review`) the bot turns auto-merge off on the PR and, for `review`, requests review from `MASLOW_SYNC_REVIEWERS`.

In practice almost every weekly batch touches a migration, an update script, a boot path or a shared file, so it waits for the owner, as intended (see the catch-up plan's weekly numbers).

### AI risk check (optional)

The check runs only when the `ANTHROPIC_API_KEY` secret exists. It sends one Messages API request (model `MASLOW_SYNC_AI_MODEL`, default `claude-opus-5-5`, `output_config.effort: low`, server-side refusal fallback with `fallbacks: "default"` and the `server-side-fallback-2026-07-01` beta). The request contains only git metadata: commit subjects, file paths by class, conflicting paths and a diffstat; never environment variables, tokens or file contents. The prompt treats upstream text as untrusted data. The AI can only raise the risk. The job log records the HTTP status of every call (and the API's error type on failure), so a rejected request, which sends every PR to review, is visible.

## What the owner must enable

None of this is switched on by the branch that adds it. In order:

1. **Merge this workflow to `main`** (through a reviewed PR). Scheduled and `workflow_run` triggers only run from the default branch.
2. **Block upstream workflows** (the precondition). Either:
   - **A. Allowlist (recommended, works before GitHub has seen the files):** Settings -> Actions -> General -> Actions permissions -> "Allow letsgomaslow, and select non-letsgomaslow, actions and reusable workflows". Untick "Allow actions created by GitHub" and "Allow actions by Marketplace verified creators". Allow exactly the actions Maslow's workflows use: `actions/checkout@v4, actions/setup-node@v4, actions/create-github-app-token@v2`. Every upstream job uses `actions/checkout@v7.x` or other actions, so none can start. Or by API:

     ```bash
     gh api -X PUT repos/letsgomaslow/maslow-os/actions/permissions -F enabled=true -f allowed_actions=selected
     gh api -X PUT repos/letsgomaslow/maslow-os/actions/permissions/selected-actions \
       -F github_owned_allowed=false -F verified_allowed=false \
       -f 'patterns_allowed[]=actions/checkout@v4' -f 'patterns_allowed[]=actions/setup-node@v4' \
       -f 'patterns_allowed[]=actions/create-github-app-token@v2'
     ```

   - **B. Disable each upstream workflow** with `gh workflow disable <file> --repo letsgomaslow/maslow-os`. This only works once GitHub has registered the file, so use A first and B afterwards if you want both.

   Run `python3 .github/scripts/upstream_sync.py check-actions` locally (with a token that can read the repository settings) to confirm. Then delete or neutralise those workflows in the catch-up batch that brings them, and record it in the patch inventory.
3. **Give the bot an identity**, a bot account or (preferred) a GitHub App, so the owner can review the PRs it opens:
   - **GitHub App (preferred):** install it on `letsgomaslow/maslow-os` only, with Contents read/write, Pull requests read/write, Issues read/write, Workflows read/write, Actions read/write and Administration read. Set the variable `MASLOW_SYNC_APP_ID` and the secret `MASLOW_SYNC_APP_KEY` (private key). Each job mints a one-hour token.
   - **Fine-grained PAT (fallback):** a bot account's token with the same permissions, limited to this repository, stored as `MASLOW_SYNC_TOKEN`.

   The built-in `GITHUB_TOKEN` cannot push commits that touch `.github/workflows/` (upstream does), and its pushes start no workflows, so the mirror needs one of these. Checkouts keep no credentials (`persist-credentials: false`); the token is handed only to the steps that call the API or push, and pushes receive it through `GIT_CONFIG_*` environment variables, never `.git/config` or a command line. Put the secrets in a `upstream-sync` environment if you want to restrict them further.
4. **Limit what the bot can push** with a ruleset (Settings -> Rules -> Rulesets), targeting every branch except `quattro`, `sync/upstream-*` and `maslow`: restrict creations, updates and deletions, with bypass for the owner (repository admins) only, never for the bot. `maslow` is left out only because the bot merges PRs into it; step 5's "require a pull request" rule keeps the bot from pushing it directly. Then the bot can push only `quattro` and `sync/upstream-*` and merge only reviewed-by-gates PRs into `maslow`, whatever the script does.
5. **Protect `quattro`:** only the bot may update it; block force pushes and deletion. **Protect `maslow`:** require a PR, require the checks `brand`, `source` and `upstream-sync-tool`, block force pushes and deletion, no bypass for the bot. Do not require an approving review on `maslow`, or the bot can never merge a safe batch; the gates above stand in for it. **Protect `main`:** require a PR **with an approving review from a code owner**, the same required checks, dismiss stale approvals on new commits, block force pushes and deletion, no bypass for the bot. That makes the "bot never merges into `main`" rule hold even if the script were wrong.
6. **Keep "Allow merge commits" on.** Sync and promotion PRs are merged with a merge commit, never squashed or rebased, or the next sync replays history. "Allow auto-merge" is not needed; the bot turns it off on its PRs anyway.
7. **Bring `maslow` up to `main` once** (`git push origin origin/main:maslow` as a fast-forward, by the owner), so the first promotion PR is small.
8. **Set the repository variables** (Settings -> Secrets and variables -> Actions -> Variables):

   | Variable | Values | Default |
   | --- | --- | --- |
   | `MASLOW_UPSTREAM_SYNC` | `off`, `mirror`, `pr`, `auto` | `off` |
   | `MASLOW_SYNC_REVIEWERS` | comma-separated GitHub users or `org/team` | none (set `rakeshdavid`) |
   | `MASLOW_SYNC_MAX_COMMITS` | the largest batch the bot proposes | `400` |
   | `MASLOW_SYNC_AI_MODEL` | Claude model id for the risk check | `claude-opus-5-5` |
   | `MASLOW_SYNC_APP_ID` | the GitHub App id (step 3) | none |

9. **Optional: add the `ANTHROPIC_API_KEY` secret** to turn on the AI risk check.

Suggested roll-out: keep `off` until the catch-up is finished, then `mirror` for a few daily runs, then `pr` for a few weeks, then `auto`.

## Catching up (one-time)

The batches, their risk labels and their tests are in [docs/upstream-catchup-plan.md](upstream-catchup-plan.md). Each batch PR goes into `maslow`, and `maslow` reaches `main` at the plan's checkpoints through the owner-reviewed promotion PR. To preview a batch with the same classifier:

```bash
# from a worktree of letsgomaslow/maslow-os, after git fetch origin && git fetch upstream
python3 .github/scripts/upstream_sync.py --dry-run sync --no-gh --no-ai \
  --upstream upstream/quattro --max-commits 300      # the next batch target and its summary
python3 .github/scripts/upstream_sync.py classify --base origin/main --target <batch-sha>
```

The bot accepts hand-made batch merges as they are: later syncs start from wherever `maslow` (or `main`) already contains upstream.

Keep the paths map honest as batches land:

```bash
python3 .github/scripts/upstream_sync.py check-map --upstream upstream/quattro --boot-report
```

This prints map lines that match no file (some risky directory patterns are deliberate guards for paths upstream may add), notes `owned` lines that also match upstream files, and lists every upstream file whose name looks like boot, login or disk-unlock code but that the map leaves `upstream`. At `f0e89dbf1` the only ones left are icons, docs and tests. Upstream also ships its own `bin/omarchy-voice` and `default/voice/` next to Maslow Voice; they are `upstream` for now, which the owner should confirm.

Known limits, accepted for now: CI runs `check-map` without `--upstream`, so it only proves the map parses; while `MASLOW_UPSTREAM_SYNC` is `off`, manual dry runs also do nothing; `new-tag` only sees tags merged into `quattro`, not tags on upstream release branches; and a PR whose branch is still a bare upstream commit after conflicts waits for review until a person resolves it.

## Pausing

- **Stop everything:** set `MASLOW_UPSTREAM_SYNC` to `off`, or run `gh workflow disable upstream-sync.yml --repo letsgomaslow/maslow-os`.
- **Keep PRs but stop the bot merging into `maslow`:** set it to `pr`.
- **Stop one PR from merging:** push any commit to its branch (a hand commit fails the provenance gate), mark it draft, or close it. The bot also turns off any auto-merge request on every run.
- **Hold a batch:** close the PR. A closed PR's branch is not reused; the next run starts a fresh `sync/upstream-<date>` branch.

## Rolling back

- **A sync merge in `maslow`:** open a PR into `maslow` that reverts it (`git revert -m 1 <merge-sha>`). If it already reached `main`, revert it there too, through a PR. Never reset or force-push either branch. A reverted merge is not brought back by later syncs; revert the revert when you want it.
- **The installed systems:** the revert reaches them through the normal package and `omarchy update` path. Migrations that already ran are not undone by a revert; write a follow-up migration if needed.
- **The mirror:** `origin/quattro` only ever equals an upstream commit, so it needs no rollback. If upstream rewrites `quattro`, the mirror job fails rather than following, and a person decides.
- **Bot branches:** delete stale `sync/upstream-*` branches freely. Nothing else depends on them.
- **The automation itself:** revert the commit that added `.github/workflows/upstream-sync.yml` and `.github/scripts/`, or just set the variable to `off`.
