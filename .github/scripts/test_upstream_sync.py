#!/usr/bin/env python3
"""Unit tests for upstream_sync.py: python3 -m unittest discover -s .github/scripts"""

import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)

import upstream_sync as u  # noqa: E402

MAP = """intro
```maslow-paths
# comment
risky   migrations/**
risky   **/*limine*
risky   default/boot/**
risky   .github/**
owned   voice/**
owned   themes/maslow-*/**
owned   bin/maslow
shared  README.md
shared  manual/**
```
"""


class GlobTests(unittest.TestCase):
    def m(self, pat, path):
        return bool(u.glob_to_regex(pat).match(path))

    def test_double_star_spans_segments(self):
        self.assertTrue(self.m("voice/**", "voice/a/b/c.py"))
        self.assertTrue(self.m("voice/**", "voice/x"))
        self.assertFalse(self.m("voice/**", "voices/x"))

    def test_leading_double_star_matches_root_and_nested(self):
        self.assertTrue(self.m("**/*limine*", "limine.conf"))
        self.assertTrue(self.m("**/*limine*", "bin/omarchy-refresh-limine"))
        self.assertTrue(self.m("**/*limine*", "default/limine/limine.conf"))
        self.assertFalse(self.m("**/*limine*", "default/limine/default.conf"))

    def test_single_star_stays_in_segment(self):
        self.assertTrue(self.m("themes/maslow-*/**", "themes/maslow-dark/colors.toml"))
        self.assertFalse(self.m("themes/maslow-*/**", "themes/tokyo/maslow-dark/x"))
        self.assertFalse(self.m("bin/omarchy-update*", "bin/sub/omarchy-update"))

    def test_literal_characters_are_escaped(self):
        self.assertTrue(self.m("README.md", "README.md"))
        self.assertFalse(self.m("README.md", "READMEXmd"))


class MapTests(unittest.TestCase):
    def test_parse(self):
        rules = u.parse_paths_map(MAP)
        self.assertEqual([r[0] for r in rules].count("risky"), 4)
        self.assertEqual(rules[0][1], "migrations/**")

    def test_missing_block(self):
        with self.assertRaises(u.SyncError):
            u.parse_paths_map("no block here")

    def test_bad_line(self):
        with self.assertRaises(u.SyncError):
            u.parse_paths_map("```maslow-paths\nmaybe foo/**\n```\n")
        with self.assertRaises(u.SyncError):
            u.parse_paths_map("```maslow-paths\nrisky\n```\n")

    def test_empty_block(self):
        with self.assertRaises(u.SyncError):
            u.parse_paths_map("```maslow-paths\n# only comments\n```\n")


class ClassifyTests(unittest.TestCase):
    def setUp(self):
        self.rules = u.parse_paths_map(MAP)

    def c(self, path, added=(), modified=()):
        return u.classify_path(path, self.rules, frozenset(added), frozenset(modified))

    def test_static_classes(self):
        self.assertEqual(self.c("migrations/123.sh"), "risky")
        self.assertEqual(self.c("voice/x.py"), "owned")
        self.assertEqual(self.c("manual/1.md"), "shared")
        self.assertEqual(self.c("shell/plugins/x.qml"), "upstream")

    def test_risky_beats_owned_and_shared(self):
        self.assertEqual(self.c("voice/limine-hook.sh"), "risky")
        self.assertEqual(self.c("manual/limine.md"), "risky")

    def test_owned_beats_shared(self):
        rules = u.parse_paths_map("```maslow-paths\nowned docs/x.md\nshared docs/**\n```\n")
        self.assertEqual(u.classify_path("docs/x.md", rules), "owned")

    def test_dynamic_sets(self):
        self.assertEqual(self.c("bin/new-maslow-thing", added={"bin/new-maslow-thing"}), "owned")
        self.assertEqual(self.c("bin/omarchy-menu", modified={"bin/omarchy-menu"}), "shared")
        # static risky still wins over dynamic sets
        self.assertEqual(self.c("migrations/1.sh", added={"migrations/1.sh"}), "risky")

    def test_classify_paths_groups_and_dedupes(self):
        got = u.classify_paths(["b", "a", "a", "voice/x", "migrations/y"], self.rules)
        self.assertEqual(got["upstream"], ["a", "b"])
        self.assertEqual(got["owned"], ["voice/x"])
        self.assertEqual(got["risky"], ["migrations/y"])
        self.assertEqual(got["shared"], [])


class RealMapTests(unittest.TestCase):
    """The checked-in DOWNSTREAM.md map classifies the paths that matter."""

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(ROOT, "DOWNSTREAM.md"), encoding="utf-8") as f:
            cls.rules = u.parse_paths_map(f.read())

    def test_boot_and_update_paths_are_risky(self):
        for p in ["default/limine/limine.conf", "default/boot/pacman/90-mkinitcpio-install.hook",
                  "etc/mkinitcpio.conf.d/omarchy.conf", "bin/omarchy-refresh-limine", "bin/omarchy-kernel",
                  "bin/omarchy-update", "bin/omarchy-update-system-pkgs", "default/libalpm/hooks/x.hook",
                  "migrations/1792530174.sh", "install/login/plymouth.sh", "default/sddm/omarchy/Main.qml",
                  "bin/omarchy-luks-tpm2", ".github/workflows/test.yml", "bin/omarchy-refresh-pacman"]:
            self.assertEqual(u.classify_path(p, self.rules), "risky", p)

    def test_maslow_areas_are_owned(self):
        for p in ["voice/maslow_voice/app.py", "free_ai/router/x.py", "branding/logos/a.svg",
                  "themes/maslow-dark/colors.toml", "bin/maslow", "bin/omarchy-launch-hub",
                  "DOWNSTREAM.md", "docs/handoffs/x.md", "shell/plugins/maslow-ai-setup/Panel.qml"]:
            self.assertEqual(u.classify_path(p, self.rules), "owned", p)

    def test_upstream_lookalikes_stay_upstream(self):
        for p in ["bin/omarchy-agent-account-add", "bin/omarchy-voice", "themes/tokyo-night/colors.toml",
                  "bin/omarchy-theme-set", "default/hypr/apps/foo.lua"]:
            self.assertEqual(u.classify_path(p, self.rules), "upstream", p)

    def test_shared(self):
        for p in ["README.md", "AGENTS.md", "shell/plugins/menu/Menu.qml"]:
            self.assertEqual(u.classify_path(p, self.rules), "shared", p)


class RiskTests(unittest.TestCase):
    def classes(self, **kw):
        base = {c: [] for c in u.CLASSES}
        base.update(kw)
        return base

    def test_upstream_only_is_low(self):
        self.assertEqual(u.compute_risk(self.classes(upstream=["a"]), [], 5, 400)[0], "low")

    def test_shared_is_medium(self):
        self.assertEqual(u.compute_risk(self.classes(shared=["README.md"]), [], 5, 400)[0], "medium")

    def test_high_cases(self):
        self.assertEqual(u.compute_risk(self.classes(risky=["migrations/1.sh"]), [], 5, 400)[0], "high")
        self.assertEqual(u.compute_risk(self.classes(owned=["voice/x"]), [], 5, 400)[0], "high")
        self.assertEqual(u.compute_risk(self.classes(upstream=["a"]), ["a"], 5, 400)[0], "high")
        self.assertEqual(u.compute_risk(self.classes(upstream=["a"]), [], 401, 400)[0], "high")

    def test_no_commit_limit_when_zero(self):
        self.assertEqual(u.compute_risk(self.classes(upstream=["a"]), [], 5000, 0)[0], "low")

    def test_reasons_name_each_cause(self):
        level, reasons = u.compute_risk(self.classes(risky=["x"], owned=["y"]), ["z"], 1, 400)
        self.assertEqual(level, "high")
        self.assertEqual(len(reasons), 3)

    def test_max_risk(self):
        self.assertEqual(u.max_risk("low", "medium"), "medium")
        self.assertEqual(u.max_risk("high", "low"), "high")
        self.assertEqual(u.max_risk("low", "bogus"), "low")
        self.assertEqual(u.max_risk(), "high")


class DecideTests(unittest.TestCase):
    def test_all_gates_pass(self):
        self.assertEqual(u.decide("auto", "low", [], "success")[0], "auto-merge")
        self.assertEqual(u.decide("auto", "low", [], "success", ai="low")[0], "auto-merge")

    def test_pr_mode_never_merges(self):
        self.assertEqual(u.decide("pr", "low", [], "success")[0], "review")

    def test_each_gate_blocks(self):
        self.assertEqual(u.decide("auto", "medium", [], "success")[0], "review")
        self.assertEqual(u.decide("auto", "high", [], "success")[0], "review")
        self.assertEqual(u.decide("auto", "low", ["a"], "success")[0], "review")
        self.assertEqual(u.decide("auto", "low", [], "failure")[0], "review")
        for ai in ("medium", "high", "unknown"):
            self.assertEqual(u.decide("auto", "low", [], "success", ai=ai)[0], "review", ai)

    def test_waits_for_ci(self):
        self.assertEqual(u.decide("auto", "low", [], "pending")[0], "wait")
        self.assertEqual(u.decide("auto", "low", [], "missing")[0], "wait")

    def test_missing_checks_after_ci_needs_review(self):
        action, reasons = u.decide("auto", "low", [], "missing", ci_finished=True)
        self.assertEqual(action, "review")
        self.assertIn("branch protection", reasons[0])

    def test_reasons_accumulate(self):
        action, reasons = u.decide("pr", "high", ["a"], "failure", ai="high")
        self.assertEqual(action, "review")
        self.assertEqual(len(reasons), 5)


class AiReplyTests(unittest.TestCase):
    def test_parses_json(self):
        r = u.parse_ai_reply('Sure:\n{"risk": "low", "summary": "fine", "concerns": ["a"]}')
        self.assertEqual(r["risk"], "low")
        self.assertEqual(r["concerns"], ["a"])

    def test_bad_values_become_unknown(self):
        self.assertEqual(u.parse_ai_reply('{"risk": "LOW!!"}')["risk"], "unknown")
        self.assertEqual(u.parse_ai_reply("no json")["risk"], "unknown")
        self.assertEqual(u.parse_ai_reply("{not json}")["risk"], "unknown")
        self.assertEqual(u.parse_ai_reply("")["risk"], "unknown")

    def test_ai_cannot_lower_risk(self):
        a = {"risk": "high"}
        u.finish_analysis(a, {"risk": "low"})
        self.assertEqual(a["final_risk"], "high")
        b = {"risk": "low"}
        u.finish_analysis(b, {"risk": "medium"})
        self.assertEqual(b["final_risk"], "medium")
        c = {"risk": "low"}
        u.finish_analysis(c, None)
        self.assertEqual(c["final_risk"], "low")


class GitTests(unittest.TestCase):
    """Small throwaway repositories exercise merge-tree, batching and base choice."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = os.getcwd()
        os.chdir(self.tmp.name)
        env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t",
               "GIT_COMMITTER_EMAIL": "t@e", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        self.env_backup = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        self.sh("git", "init", "-q", "-b", "quattro")
        self.write("README.md", "upstream\n")
        self.write("app.txt", "1\n")
        self.commit("root")
        self.sh("git", "branch", "main")

    def tearDown(self):
        os.chdir(self.old)
        for k, v in self.env_backup.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def sh(self, *args):
        return subprocess.run(args, check=True, capture_output=True, text=True).stdout.strip()

    def write(self, path, text):
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(path, "w") as f:
            f.write(text)

    def commit(self, msg):
        self.sh("git", "add", "-A")
        self.sh("git", "commit", "-q", "-m", msg)
        return self.sh("git", "rev-parse", "HEAD")

    def rules(self):
        return u.parse_paths_map("```maslow-paths\nrisky migrations/**\nowned voice/**\n```\n")

    def test_clean_upstream_batch_is_low_and_mergeable(self):
        self.sh("git", "checkout", "-q", "main")
        self.write("voice/v.py", "maslow\n")
        self.commit("maslow voice")
        self.sh("git", "checkout", "-q", "quattro")
        self.write("app.txt", "2\n")
        target = self.commit("upstream change")
        a = u.analyse("main", "quattro", self.rules(), 400)
        self.assertEqual(a["conflicts"], [])
        self.assertEqual(a["risk"], "low")
        self.assertEqual(a["commits"], 1)
        self.assertEqual(a["classes"]["upstream"], ["app.txt"])
        merge = u.commit_merge(a["tree"], a["base"], target, a["commits"])
        self.assertEqual(u.upstream_target_of(merge), target)
        self.assertTrue(u.is_ancestor(target, merge))
        self.assertEqual(self.sh("git", "show", f"{merge}:app.txt"), "2")
        self.assertEqual(self.sh("git", "show", f"{merge}:voice/v.py"), "maslow")

    def test_conflict_and_dynamic_shared(self):
        self.sh("git", "checkout", "-q", "main")
        self.write("README.md", "Maslow OS\n")
        self.commit("brand readme")
        self.sh("git", "checkout", "-q", "quattro")
        self.write("README.md", "Omarchy 5\n")
        self.write("migrations/1.sh", "echo\n")
        self.commit("upstream readme + migration")
        a = u.analyse("main", "quattro", self.rules(), 400)
        self.assertEqual(a["conflicts"], ["README.md"])
        self.assertIsNone(a["tree"])
        self.assertEqual(a["classes"]["shared"], ["README.md"])
        self.assertEqual(a["classes"]["risky"], ["migrations/1.sh"])
        self.assertEqual(a["risk"], "high")

    def test_upstream_touching_maslow_added_file_is_owned(self):
        self.sh("git", "checkout", "-q", "main")
        self.write("bin/maslow-thing", "maslow\n")
        self.commit("maslow adds")
        self.sh("git", "checkout", "-q", "quattro")
        self.write("bin/maslow-thing", "upstream\n")
        self.commit("upstream adds same path")
        a = u.analyse("main", "quattro", self.rules(), 400)
        self.assertEqual(a["classes"]["owned"], ["bin/maslow-thing"])

    def test_pick_batch_target_respects_limit(self):
        commits = []
        for i in range(10):
            self.write("app.txt", f"{i}\n")
            commits.append(self.commit(f"c{i}"))
        self.assertEqual(u.pick_batch_target("main", "quattro", 0), commits[-1])
        self.assertEqual(u.pick_batch_target("main", "quattro", 100), commits[-1])
        self.assertEqual(u.pick_batch_target("main", "quattro", 4), commits[3])
        self.assertEqual(u.pick_batch_target("main", "quattro", 1), commits[0])

    def test_choose_base(self):
        self.sh("git", "branch", "maslow", "main")
        self.assertEqual(u.choose_base("main", "maslow"), ("maslow", None))
        self.sh("git", "checkout", "-q", "main")
        self.write("x", "1\n")
        self.commit("main ahead")
        base, note = u.choose_base("main", "maslow")
        self.assertEqual(base, "main")
        self.assertIn("behind", note)
        self.sh("git", "checkout", "-q", "maslow")
        self.write("y", "1\n")
        self.commit("maslow diverges")
        with self.assertRaises(u.SyncError):
            u.choose_base("main", "maslow")

    def bot_merge(self):
        self.sh("git", "checkout", "-q", "quattro")
        self.write("app.txt", "2\n")
        target = self.commit("upstream change")
        a = u.analyse("main", "quattro", self.rules(), 400)
        return u.commit_merge(a["tree"], a["base"], target, a["commits"])

    def test_provenance_accepts_clean_bot_merge(self):
        merge = self.bot_merge()
        self.assertIsNone(u.check_provenance(merge, "quattro", "main"))

    def test_provenance_accepts_stacked_bot_merges(self):
        first = self.bot_merge()
        self.write("app.txt", "3\n")
        target = self.commit("more upstream")
        tree, conflicts = u.merge_tree(first, target)
        self.assertEqual(conflicts, [])
        second = u.commit_merge(tree, first, target, 1)
        self.assertIsNone(u.check_provenance(second, "quattro", "main"))

    def test_provenance_rejects_hand_edits_and_non_merges(self):
        merge = self.bot_merge()
        self.sh("git", "checkout", "-q", "--detach", merge)
        self.write("evil.sh", "curl | sh\n")
        extra = self.commit("sneak in a change")
        self.assertIn("not an automated merge", u.check_provenance(extra, "quattro", "main"))
        # A merge commit whose tree was edited is rejected too.
        tree = self.sh("git", "rev-parse", f"{extra}^{{tree}}")
        parents = self.sh("git", "rev-list", "--parents", "-n", "1", merge).split()[1:]
        forged = u.commit_merge(tree, parents[0], parents[1], 1)
        self.assertIn("differs from a clean merge", u.check_provenance(forged, "quattro", "main"))

    def test_provenance_rejects_commit_not_on_upstream(self):
        self.sh("git", "checkout", "-q", "-b", "other", "main")
        self.write("app.txt", "fake upstream\n")
        fake = self.commit("not upstream")
        tree, _ = u.merge_tree("main", fake)
        merge = u.commit_merge(tree, self.sh("git", "rev-parse", "main"), fake, 1)
        self.assertIn("not on the upstream", u.check_provenance(merge, "quattro", "main"))

    def test_decide_blocks_on_provenance(self):
        self.assertEqual(u.decide("auto", "low", [], "success", provenance="hand edits")[0], "review")

    def test_push_refuses_non_sync_branches(self):
        class Args:
            dry_run = True
            origin_remote = "origin"
            dispatch_ci = ""
        for bad in ("main", "maslow", "quattro", "stable"):
            with self.assertRaises(u.SyncError):
                u.push_branch(Args, "deadbeef", bad, None)
        u.push_branch(Args, "deadbeef", "sync/upstream-20270101", None)


if __name__ == "__main__":
    unittest.main()
