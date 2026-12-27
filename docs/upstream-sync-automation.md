# Upstream sync automation

Maslow OS is a fork of Omarchy (`omacom/omarchy`, branch `quattro`). This page covers how upstream changes reach Maslow. The owner's policy:

1. Catch up in reviewed batches ([docs/upstream-catchup-plan.md](upstream-catchup-plan.md)).
2. Then a weekly CircleCI scheduled pipeline keeps pace. It merges **only safe batches, and only into `maslow`**.
3. Everything else waits for the owner. `maslow` -> `main` is **always** a pull request the bot opens for the owner; the bot never merges it and never leaves auto-merge on it.

CI runs on **CircleCI**, not GitHub Actions: GitHub-hosted runners are never assigned anywhere in the `letsgomaslow` organisation (every Actions job since September ends in `startup_failure` with no steps), so a GitHub Actions workflow would never run.

Files:

- `.circleci/config.yml` holds both CircleCI workflows: `maslow` (CI on every push and pull request) and `upstream-sync` (the bot, started only by the owner's scheduled triggers on `main`).
- `.github/scripts/upstream_sync.py` is the logic (Python standard library, `git` and `gh`; no CI-specific code). It runs the same way locally.
- `.github/scripts/test_upstream_sync.py` holds the unit tests, run as the `upstream-sync-tool` CI job together with the strict `check-map`. `.github/scripts/fixtures/upstream-workflows/` holds verbatim copies of upstream's workflow files for the `check-actions` tests.
- The `maslow-paths` block in [DOWNSTREAM.md](../DOWNSTREAM.md#upstream-paths-map) is the single paths map, and the `maslow-map-allow` block below it is its reviewed exception list. The catch-up plan uses the same map.
- `.github/CODEOWNERS` names the Maslow owner (`@rakeshdavid`), so code-owner review never waits on upstream maintainers.
- `.github/workflows/maslow.yml` is kept, inert, as the GitHub Actions twin of the CircleCI `maslow` workflow. The GitHub Actions sync workflow (`upstream-sync.yml`) was **removed** rather than kept inert: with Actions disabled it could never run, and two implementations of a bot that holds a push token would double what has to be reviewed. Its design lives on in the CircleCI job; it is in git history if Actions ever becomes usable.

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

The pipeline parameter `upstream_task` picks the workflow. It is `none` for every push and pull request, which runs CI. The owner's scheduled triggers set it to `mirror`, `sync` or `evaluate`, which runs the `upstream-sync` workflow instead, and only when the pipeline's branch is `main`.

| Trigger (owner-configured, branch `main`) | `upstream_task` | Effect |
| --- | --- | --- |
| Every push and pull request | `none` (default) | Workflow `maslow`: jobs `brand`, `source`, `upstream-sync-tool`. No context, no secrets. |
| Daily, e.g. 06:00 UTC | `mirror` | Checks the upstream-workflow precondition, then fast-forwards `origin/quattro` to `omacom/omarchy` `quattro`. If it cannot be a fast-forward, the job fails loudly and moves nothing. If the newest upstream `v*` tag is in neither `maslow` nor `main`, it also runs `sync`, so a release does not wait until Monday. |
| Weekly, Monday 07:00 UTC | `sync` | Mirror, then creates or updates the sync branch and PR into `maslow`, labels it, posts the summary comment, decides, then opens or refreshes the `maslow` -> `main` PR. |
| Every 2 hours | `evaluate` | Re-checks CI and the gates on the open sync PR, then merges into `maslow`, waits, or requests review. Refreshes the `maslow` -> `main` PR. CircleCI has no "after that pipeline finished" trigger, so this polls instead. While a fresh branch has no required checks reported yet the decision is `wait`; after `MASLOW_SYNC_CI_GRACE_MIN` (default 120) minutes with none, it goes to review (branch protection is then missing its required checks). |
| Manual ("Trigger Pipeline" on `main`) | any, with `upstream_dry_run: true` | Prints what would happen without pushing or touching PRs; the precondition then only reports. |

The CircleCI pushes of `sync/upstream-*` branches start the `maslow` workflow on those branches like any other push, which produces the required checks the gates wait for.

Overlapping runs (a slow `sync` while `evaluate` starts) are safe rather than serialised: the mirror only fast-forwards, branch pushes are never forced (a losing push fails its job), and the merge uses `--match-head-commit`, so a run acting on a stale view fails instead of merging something it did not check.

### Upstream workflows (precondition)

Upstream ships its own GitHub Actions workflows (`test.yml`, `i18n-check.yml`, `i18n-sync.yml`, `ci-qemu-image.yml`, `visual-evidence.yml` and any it adds later). If GitHub Actions were enabled and ever got a runner, they would run here once upstream commits are in the repository: on pushes to `quattro`, on sync PRs (same-repository PRs get secrets), and on a schedule from `main`. `i18n-sync.yml` has `contents: write`, pushes a branch and merges a PR into `quattro`, which would also break the fast-forward-only mirror.

An Actions allowlist cannot stop this: `visual-evidence.yml`'s one job is made only of `run:` steps and uses no action at all, and a workflow can only be disabled once GitHub has registered it, which it does only after the bot pushes it. So every sync job first runs `upstream_sync.py check-actions`, which passes only when

- **GitHub Actions is disabled for the repository** (`GET /repos/letsgomaslow/maslow-os/actions/permissions` answers `"enabled": false`). This is the expected state, since CI runs on CircleCI; or
- **every non-Maslow workflow file** in `HEAD`, `upstream/quattro`, `origin/quattro`, `origin/maslow` and `origin/main` is registered with GitHub and disabled (state `disabled_*`). Only `maslow.yml` counts as Maslow's.

Otherwise the job stops with the list of offending files and the owner steps. An unreadable answer also stops it. The bot token needs **Administration: read** and **Actions: read** for this check. The unit tests run it against the real upstream workflow files, including `visual-evidence.yml`, with mocked API answers.

### The sync job

1. It picks a batch: the newest upstream first-parent commit that keeps the batch within `MASLOW_SYNC_MAX_COMMITS` (default 400).
2. It merges without a checkout (`git merge-tree --write-tree`, then `git commit-tree`). The merge commit carries an `Upstream-Sync: <sha>` trailer.
3. On conflicts, it pushes the upstream commit itself as the branch, so GitHub shows the conflicts and a person resolves them in the PR.
4. If a sync PR is already open, it first **turns off auto-merge on it** (if anyone turned it on), then merges newer upstream into that branch. The push is never forced. If the newer commits conflict with the branch, it leaves the branch alone and says so.
5. It classifies every file the batch changes with the paths map:

   | Class | Meaning | Source |
   | --- | --- | --- |
   | `risky` | boot chain, kernel, initramfs, bootloader, splash, login manager, lock screen and PAM, faillock, sudoers drop-ins, disk encryption, TPM, Secure Boot, snapshots, system services and their defaults (`default/systemd/**`), the desktop session units (`etc/systemd/user/omarchy-*`), first-boot provisioning units and scripts, tmpfiles and udev rules, kernel-module helpers, installers that enable system services, polkit, every hardware installer, pacman, channels and package lists, updater, migrations, `.github`, `.circleci` | `risky` lines (keywords match file and directory names) |
   | `owned` | Maslow product areas (identity, README/AGENTS/CLAUDE, Hub, Voice, onboarding, first run, Maslow docs and tests) | `owned` lines, plus every file Maslow added since the last sync |
   | `shared` | upstream files carrying a deliberate Maslow change | `shared` lines, plus every upstream file Maslow has modified or deleted |
   | `upstream` | everything else, carried unchanged | — |

   Precedence is `risky` > `owned` > `shared` > `upstream`.
6. It labels the risk: `risk:high` for conflicts, any risky or owned path, any `upstream`-classed changed file whose content (at the batch target) contains one of the content terms listed under "Catching up" and is not allow-listed as `reviewed`, or a batch over the commit limit; `risk:medium` for any shared path; `risk:low` only for upstream paths. It also adds `upstream-sync`, and `sync:conflicts` when there are conflicts.
7. It runs the optional AI risk check (below). The final label is the higher of the two risks.
8. It posts or edits one summary comment (file names are escaped so upstream names cannot inject markdown), then decides.
9. It opens or refreshes the `maslow` -> `main` PR (label `maslow-promotion`) whenever `maslow` has commits `main` lacks: a summary of the merges and the risky and owned files, auto-merge turned off, review requested. The bot never merges it.

### Decision gates

The bot merges a sync PR into `maslow` (a direct `gh pr merge --merge --match-head-commit <sha>`, not `--auto`) only when **every** gate passes:

- `MASLOW_UPSTREAM_SYNC` is `auto`.
- There are no conflicts, in the bot's merge and in GitHub's own mergeability check.
- The risk is `low`: no risky, owned or shared paths, no changed `upstream`-classed file that mentions a content term, and the batch is within the commit limit. The content check runs inside the bot itself, so it holds even if the `upstream-sync-tool` check were missing from branch protection.
- The AI check, if configured, says `low`. If it fails, declines or gives an unparseable answer, the PR goes to review.
- The required CI checks on the PR are all green. While they are pending the decision is `wait`, and the next scheduled `evaluate` looks again. If no required checks are reported within the grace period, the PR goes to review.
- The branch tip is exactly the bot's clean merge of a commit on the `quattro` mirror, on top of `maslow`, `main` or the bot's own clean integration merge. Hand edits, extra commits, conflict resolutions, or a `sync/upstream-*` branch someone pushed by hand all go to review. PRs from forks are ignored.

If the merge call fails (branch protection, a moved head, anything), the job fails; it never reports success without merging. On **every** other decision (`wait` or `review`) the bot turns auto-merge off on the PR and, for `review`, requests review from `MASLOW_SYNC_REVIEWERS`.

In practice almost every weekly batch touches a migration, an update script, a boot path or a shared file, so it waits for the owner, as intended (see the catch-up plan's weekly numbers).

### AI risk check (optional)

The check runs only when the `ANTHROPIC_API_KEY` variable exists in the `maslow-upstream-sync` context. It sends one Messages API request (model `MASLOW_SYNC_AI_MODEL`, default `claude-opus-5-5`, `output_config.effort: low`, server-side refusal fallback with `fallbacks: "default"` and the `server-side-fallback-2026-07-01` beta). The request contains only git metadata: commit subjects, file paths by class, conflicting paths and a diffstat; never environment variables, tokens or file contents. The prompt treats upstream text as untrusted data. The AI can only raise the risk. The job log records the HTTP status of every call (and the API's error type on failure), so a rejected request, which sends every PR to review, is visible.

## What the owner must enable

None of this is switched on by the branch that adds it. In order:

### 1. Merge to `main`

Merge this work into `main` through a reviewed PR. Scheduled triggers run the config on the branch they name, normally `main`, and the `upstream-sync` workflow refuses any other branch. When `hands-v2` (which has its own `.circleci/config.yml`) is merged as well, resolve the add/add conflict as the comment at the top of `.circleci/config.yml` says: keep this file, take `hands-v2`'s `brand` and `source` jobs if they changed since (as of `hands-v2` `6b28844b3` they are identical, including `gawk` in `source`, which CircleCI's image needs because its `awk` is mawk), and add `hands-v2`'s `hands` job and its `- hands` line under `workflows.maslow.jobs`. Compare the two `source` jobs before committing the merge.

### 2. GitHub: turn off Actions

Settings -> Actions -> General -> Actions permissions -> **Disable actions** -> Save. Or:

```bash
gh api -X PUT repos/letsgomaslow/maslow-os/actions/permissions -F enabled=false
gh api repos/letsgomaslow/maslow-os/actions/permissions   # {"enabled":false}
```

CircleCI does not use GitHub Actions, so nothing else changes. Confirm with `python3 .github/scripts/upstream_sync.py check-actions` (with a token that can read the repository settings).

### 3. GitHub: give the bot an identity

A GitHub App (preferred) or a bot account, so the owner can review the PRs it opens and so branch rules can tell it apart:

- **GitHub App (preferred):** install it on `letsgomaslow/maslow-os` only, with repository permissions Contents read/write, Pull requests read/write, Issues read/write, Workflows read/write (upstream commits touch `.github/workflows/`), Administration read, Actions read, Checks read, Commit statuses read (Metadata read is implied). The job mints a one-hour installation token limited to this repository (JWT signed with `openssl`, no extra packages).
- **Fine-grained PAT (fallback):** a bot account's token with the same permissions, limited to this repository.

### 4. GitHub: limit what the bot can push, and protect the branches

- **Push ruleset** (Settings -> Rules -> Rulesets -> New branch ruleset): target every branch except `quattro`, `sync/upstream-*` and `maslow`; restrict creations, updates and deletions; bypass for the owner (repository admins) only, never for the bot. `maslow` is left out only because the bot merges PRs into it; the "require a pull request" rule below keeps the bot from pushing it directly. Then the bot can push only `quattro` and `sync/upstream-*`, whatever the script does.
- **`quattro`:** only the bot may update it; block force pushes and deletion.
- **`maslow`:** require a pull request; require status checks, using the names CircleCI reports on commits (it posts one commit status per job, prefixed `ci/circleci:`, plus a check run named after the workflow):
  - `ci/circleci: brand`
  - `ci/circleci: source`
  - `ci/circleci: upstream-sync-tool`
  - and `ci/circleci: hands` once `hands-v2` is merged.

  Block force pushes and deletion, no bypass for the bot. Do **not** require an approving review on `maslow`, or the bot can never merge a safe batch; the gates stand in for it.
- **`main`:** require a pull request **with an approving review from a code owner**, the same required checks, dismiss stale approvals on new commits, block force pushes and deletion, no bypass for the bot. That makes "the bot never merges into `main`" hold even if the script were wrong.
- **Pull request settings** (Settings -> General -> Pull Requests): keep **Allow merge commits** on (sync and promotion PRs are merged with a merge commit, never squashed or rebased, or the next sync replays history), and turn **Allow auto-merge off**. The bot never uses auto-merge and turns it off on its PRs on every run; the repository setting is a second guard against anyone switching it on.
- **Bring `maslow` up to `main` once** (`git push origin origin/main:maslow` as a fast-forward, by the owner), so the first promotion PR is small.

### 5. CircleCI: the context that holds the bot token

Organization Settings -> **Contexts** -> **Create Context** -> name it `maslow-upstream-sync`. Open it and **Add Environment Variable** for each of:

| Variable | Value | Needed |
| --- | --- | --- |
| `MASLOW_SYNC_APP_ID` + `MASLOW_SYNC_APP_KEY` | the App id, and its private key (PEM, or the PEM base64-encoded on one line) | either these two... |
| `MASLOW_SYNC_TOKEN` | the bot's fine-grained PAT | ...or this one |
| `MASLOW_UPSTREAM_SYNC` | `off`, `mirror`, `pr` or `auto` (the one switch for all triggers) | yes; unset means `off` |
| `MASLOW_SYNC_REVIEWERS` | comma-separated GitHub users or `org/team`, e.g. `rakeshdavid` | recommended |
| `MASLOW_SYNC_MAX_COMMITS` | the largest batch the bot proposes | optional, default `400` |
| `MASLOW_SYNC_AI_MODEL` | Claude model id for the risk check | optional, default `claude-opus-5-5` |
| `MASLOW_SYNC_CI_GRACE_MIN` | minutes `evaluate` waits for required checks to appear | optional, default `120` |
| `ANTHROPIC_API_KEY` | turns on the AI risk check | optional |

Then restrict it, on the same context page:

- **Project restrictions:** add `maslow-os` only.
- **Expression restrictions:** `pipeline.git.branch == "main" and not job.ssh.enabled`. A job on any other branch, or a "Rerun job with SSH", cannot use the context.
- **Security groups** (organisations connected through the GitHub OAuth app only): limit it to a group holding the owner. Schedules then need the owner as their actor (step 6).

**Check the branch restriction once (owner step).** GitHub App pipelines can take their config from one branch and check out another (the Trigger Pipeline form and the v2 API take `config.branch` and `checkout.branch` separately). If `pipeline.git.branch` names the checkout branch, someone with CircleCI write access could run a config from their own branch with checkout `main` and pass the restriction. Test it before setting `MASLOW_UPSTREAM_SYNC` to anything but `off`:

1. Push a scratch branch, e.g. `ctx-test`, whose `.circleci/config.yml` has one job that uses the `maslow-upstream-sync` context and only runs `[ -n "${MASLOW_UPSTREAM_SYNC+x}" ] && echo CONTEXT-VISIBLE || echo context-hidden` (it prints nothing secret).
2. Trigger Pipeline with config branch `ctx-test` and checkout branch `main`.
3. If the job is blocked or prints `context-hidden`, the restriction holds. If it prints `CONTEXT-VISIBLE`, find out whether context expressions can see the config branch and restrict on that too; until then keep `MASLOW_UPSTREAM_SYNC=off` and keep CircleCI project write access with the owner only.
4. Delete the branch and record the result and the date here.

Result: not yet tested.

Also keep **Project Settings -> Advanced -> Pass secrets to builds from forked pull requests** off (the default); fork PRs then never see any variable, and the CI jobs need none.

Anyone who can trigger pipelines on the project can run Trigger Pipeline on `main` with `upstream_dry_run=false` and start a real sync task. It runs only `main`'s own config and still obeys `MASLOW_UPSTREAM_SYNC`, so it can do no more than a scheduled run would; keep CircleCI project access to people you would trust with that.

Never put the token in **Project Settings -> Environment Variables**: project variables reach every job on every branch, so any branch could read them. The context is used only by the `upstream-sync` job; CI jobs use none.

How the token is handled inside the job: CircleCI exposes a context's variables to every step of the job, so the steps that need no token (`git fetch`, installing `gh`) start by unsetting them, nothing runs `set -x`, and CircleCI masks the values in the log. The script turns the credential into `GH_TOKEN` for `gh` and a push token for `git`, then deletes `MASLOW_SYNC_TOKEN` and `MASLOW_SYNC_APP_KEY` from its own environment, so the `git` and `gh` commands it starts never see the raw secrets. `git` receives the token only through `GIT_CONFIG_*` environment variables scoped to `https://github.com/letsgomaslow/maslow-os.git` (never sent to `omacom/omarchy`), never in `.git/config` or on a command line; the job also resets `origin` to a plain https URL and removes any checkout credential. The script and config that run come from `main`; upstream code is only read as git data and never executed.

### 6. CircleCI: the scheduled triggers

Project `maslow-os` -> **Project Settings** -> **Project Setup** (on projects connected through the OAuth app this page is **Triggers**) -> **Add Trigger** -> **Schedule** (OAuth app: **Add Scheduled Trigger**). Create three, each on the pipeline built from `.circleci/config.yml`, with **branch `main`** (both the config branch and the checkout branch, where the form asks for both):

| Trigger name | Repeats (UTC) | Pipeline parameters |
| --- | --- | --- |
| `upstream-mirror-daily` | every day, 06:00 | `upstream_task` = `mirror` |
| `upstream-sync-weekly` | Mondays, 07:00 | `upstream_task` = `sync` |
| `upstream-evaluate` | every day, every 2 hours | `upstream_task` = `evaluate` |

Leave `upstream_dry_run` unset (it defaults to `false`), or set it to `true` on a first trial. For **Attribution / actor**, choose the owner when the context is restricted to a security group; otherwise "Scheduling System" is fine. A trial run without waiting for the schedule: project page -> **Trigger Pipeline** -> branch `main` -> add parameters `upstream_task` = `sync` and `upstream_dry_run` = `true`.

### 7. Roll out

Keep `MASLOW_UPSTREAM_SYNC` at `off` until the catch-up is finished, then `mirror` for a few daily runs, then `pr` for a few weeks, then `auto`.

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
python3 .github/scripts/upstream_sync.py check-map --upstream upstream/quattro --boot-report --content-report --strict
```

CI runs exactly this on every push (job `upstream-sync-tool`, after fetching `quattro` read-only), and fails on:

- a map line that matches no file, unless it is listed as `stale` in the `maslow-map-allow` block (the deliberate guards for directories upstream may add later, such as `**/*kernel*/**` and `etc/kernel/**`);
- an `upstream`-classed file whose **name** looks like boot, login or disk-unlock code (`--boot-report`);
- an `upstream`-classed file whose **content** mentions `cryptsetup`, `luks`, `mkinitcpio`, `limine`, `/etc/kernel`, `greetd`, `pam.d`, `faillock`, `sudoers`, `/etc/pacman`, `mirrorlist`, `crypttab`, `bootctl`, `efibootmgr`, `sbctl`, `plymouth`, `/usr/lib/modules`, `systemctl enable` or `/etc/systemd/system` (`--content-report`, case-insensitive). The sync job applies the same terms to every `upstream`-classed file a batch changes and raises the risk on a match.

Files a person has read and found only to mention those words (translations, the manual, docs, tests, icons) are listed as `reviewed` in the allow block. It also notes `owned` lines that also match upstream files and allow-list entries that are no longer needed. At `f0e89dbf1` it is clean. The check reads live upstream `quattro`, so when upstream adds a file that matches, every PR (the owner's too) goes red until the map or the allow block is updated; that is deliberate, and the fix is a one-line map change. On a sync PR the same job is a required check, so an upstream batch that adds a new boot or login file the map does not know turns CI red and the PR waits for review. Upstream also ships its own `bin/omarchy-voice` and `default/voice/` next to Maslow Voice; they are `upstream` for now, which the owner should confirm.

`install/hardware/**` is risky as a whole, and `risky` wins over `owned`, so Maslow's own `install/hardware/apple/fix-macbookpro10-1-pstate.sh` is labelled risky. Both classes gate the same way (never auto-merged, listed in the promotion PR), so only the label differs.

Known limits, accepted for now:

- **L2:** runs are not serialised (see "What runs when"); a run that loses a race fails rather than doing anything unchecked, and the next scheduled run picks the PR up again.
- **L4:** a PR whose branch is still a bare upstream commit after conflicts waits for review until a person resolves it.
- **L8:** `new-tag` only sees tags merged into `quattro`, not tags on upstream release branches.
- While `MASLOW_UPSTREAM_SYNC` is `off`, manual dry runs also do nothing.

## Pausing

- **Stop everything:** set `MASLOW_UPSTREAM_SYNC` to `off` in the `maslow-upstream-sync` context, or deactivate the three scheduled triggers (Project Settings -> Project Setup / Triggers).
- **Keep PRs but stop the bot merging into `maslow`:** set it to `pr`.
- **Stop one PR from merging:** push any commit to its branch (a hand commit fails the provenance gate), mark it draft, or close it. The bot also turns off any auto-merge request on every run.
- **Hold a batch:** close the PR. A closed PR's branch is not reused; the next run starts a fresh `sync/upstream-<date>` branch.

## Rolling back

- **A sync merge in `maslow`:** open a PR into `maslow` that reverts it (`git revert -m 1 <merge-sha>`). If it already reached `main`, revert it there too, through a PR. Never reset or force-push either branch. A reverted merge is not brought back by later syncs; revert the revert when you want it.
- **The installed systems:** the revert reaches them through the normal package and `omarchy update` path. Migrations that already ran are not undone by a revert; write a follow-up migration if needed.
- **The mirror:** `origin/quattro` only ever equals an upstream commit, so it needs no rollback. If upstream rewrites `quattro`, the mirror job fails rather than following, and a person decides.
- **Bot branches:** delete stale `sync/upstream-*` branches freely. Nothing else depends on them.
- **The automation itself:** delete the scheduled triggers, or set the variable to `off`; to remove it from the code, revert the commits that added the `upstream-sync` workflow in `.circleci/config.yml` and `.github/scripts/`.
