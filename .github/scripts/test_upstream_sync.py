#!/usr/bin/env python3
"""Unit tests for upstream_sync.py: python3 -m unittest discover -s .github/scripts"""

import json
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
                  "DOWNSTREAM.md", "docs/handoffs/x.md", "shell/plugins/maslow-ai-setup/Panel.qml",
                  # the plan's stricter classes win over the old shared ones
                  "README.md", "AGENTS.md", "CLAUDE.md", "install/user/first-run/welcome.sh",
                  "install/user/first-run/setup-agent.sh", "bin/omarchy-setup-finish",
                  "install/helpers/agent.sh", "bin/omarchy-provision-owner", "docs/upstream-catchup-plan.md"]:
            self.assertEqual(u.classify_path(p, self.rules), "owned", p)

    def test_upstream_lookalikes_stay_upstream(self):
        for p in ["bin/omarchy-agent-account-add", "bin/omarchy-voice", "themes/tokyo-night/colors.toml",
                  "bin/omarchy-theme-list", "default/hypr/apps/foo.lua", "shell/plugins/agents/Panel.qml"]:
            self.assertEqual(u.classify_path(p, self.rules), "upstream", p)

    def test_package_lists_and_updater_are_risky(self):
        for p in ["install/omarchy-base.packages", "install/omarchy-other.packages",
                  "default/omarchy/curated.packages", "bin/omarchy-update-runtime-guard",
                  "bin/omarchy-channel-set", "bin/omarchy-pkg-available"]:
            self.assertEqual(u.classify_path(p, self.rules), "risky", p)

    def test_shared(self):
        for p in ["LICENSE", "shell/plugins/menu/Menu.qml", "default/omarchy/omarchy-menu.jsonc",
                  "install/hardware/all.sh", "manual/01-welcome.md"]:
            self.assertEqual(u.classify_path(p, self.rules), "shared", p)


# Every one of these is a boot, login or disk-unlock path that upstream actually
# ships or changes (the H2 list from the review). None may ever classify as
# anything but risky, or a batch touching it could be merged by the bot.
KNOWN_BOOT_PATHS = [
    "bin/omarchy-boot-cmdline", "bin/omarchy-boot-rebuild", "bin/omarchy-boot-sync",
    "bin/omarchy-boot-switch", "bin/omarchy-boot-partitions", "bin/omarchy-boot-backend",
    "bin/omarchy-boot-notify", "bin/omarchy-boot-sync-initcpio", "bin/omarchy-provision-next-boot",
    "bin/omarchy-update-boot", "bin/omarchy-update-boot-splash", "bin/omarchy-kernel",
    "bin/omarchy-refresh-limine", "bin/omarchy-plymouth-set", "bin/omarchy-luks-tpm2",
    "bin/omarchy-hw-tpm2", "bin/omarchy-hibernation-setup", "bin/omarchy-system-factory-reset",
    "bin/omarchy-security-secure-boot", "bin/omarchy-security-tpm", "bin/omarchy-security-fido2",
    "bin/omarchy-security-passwordless-login", "bin/omarchy-setup-security-secure-boot-resume",
    "bin/omarchy-setup-security-fingerprint-enroll", "bin/omarchy-apply-fingerprint-pam",
    "bin/omarchy-theme-set-splash", "bin/omarchy-update-qualcomm-device-trees",
    "default/systemd/system/omarchy-boot-confirm.service", "default/systemd/system/omarchy-boot-sync.service",
    "default/systemd/system/systemd-tpm2-setup-early.service.d/omarchy.conf",
    "default/boot/cmdline-defaults.conf", "default/boot/loader.conf", "default/boot/pacman/95-omarchy-boot-trial.hook",
    "default/boot/snapper/20-omarchy-boot", "default/limine/limine.conf",
    "default/initcpio/hooks/omarchy-restore", "default/initcpio/install/omarchy-snapshot-overlay",
    "default/libalpm/hooks/90-omarchy-boot-splash.hook", "default/libalpm/hooks/91-omarchy-initcpio-rebuild.hook",
    "default/splash/answer", "default/splash/omarchy/logo.png", "default/plymouth/omarchy.script",
    "default/sddm/omarchy/Main.qml", "default/snapper/root", "default/hypr/cloud.pam",
    "default/polkit/org.omarchy.security-tpm.policy",
    "etc/initcpio/hooks/omarchy-splash", "etc/initcpio/install/omarchy-splash",
    "etc/mkinitcpio.conf.d/omarchy_vconsole.conf", "etc/mkinitcpio.conf.d/omarchy_compression.conf",
    "etc/limine-entry-tool.d/omarchy-defaults.conf", "etc/kernel/cmdline",
    "etc/pam.d/greetd-greeter", "etc/pam.d/sddm-autologin",
    "etc/systemd/system/greetd.service.d/omarchy.conf", "etc/systemd/system/greetd.service.d/override.conf",
    "etc/systemd/system/snapper-cleanup.service.d/omarchy.conf",
    "etc/systemd/system/systemd-tpm2-setup-early.service.d/omarchy.conf",
    "etc/systemd/system/plymouth-reboot.service", "etc/systemd/system/systemd-hibernate.service.d/x.conf",
    "etc/security/faillock.conf", "etc/sudoers.d/omarchy-tzupdate", "etc/plymouth/plymouthd.conf",
    "install/login/greetd.sh", "install/login/plymouth.sh", "install/login/limine-snapper.sh",
    "install/hardware/qualcomm/initramfs.sh", "install/hardware/qualcomm/dtb-uki.sh",
    "install/hardware/acer/fix-acer-aspire-16-ai-boot.sh", "install/hardware/anduril/fix-anduril-bluechip-boot.sh",
    "install/hardware/asus/fix-asus-vivobook-s15-boot.sh", "install/hardware/asus/fix-asus-vivobook-s16-boot.sh",
    "install/hardware/asus/fix-asus-zenbook-14-ux3480qa-boot.sh", "install/hardware/asus/fix-asus-zenbook-a14-boot.sh",
    "install/hardware/asus/fix-asus-zenbook-a14-ux3407na-boot.sh", "install/hardware/asus/fix-asus-zenbook-a16-boot.sh",
    "install/hardware/hp/fix-hp-omnibook-3-16-ct0-boot.sh", "install/hardware/hp/fix-hp-omnibook-x14-boot.sh",
    "install/hardware/lenovo/fix-lenovo-ideacentre-mini-boot.sh",
    "install/hardware/lenovo/fix-lenovo-yoga-slim-7-14q8y11-boot.sh",
    "install/hardware/microsoft/fix-surface-pro-11-boot.sh", "install/hardware/nvidia/dgx-spark-boot.sh",
    "install/hardware/fix-new-vendor-boot.sh", "install/config/snapper.sh",
    "migrations/1789325478.sh", "migrations/1795834060.sh", ".github/workflows/i18n-sync.yml",
    "install/omarchy-base.packages", "default/pacman/pacman-stable.conf", "bin/omarchy-update",
    "bin/omarchy-system-factory-reset-finish", "install/provisioning/omarchy-system-factory-reset-finish.service",
    "install/config/lockscreen-pam.sh", "default/systemd/system-sleep/fprintd-resume",
    "default/polkit/org.omarchy.pkg-add-curated.policy", "shell/plugins/polkit/PolkitAgent.qml",
    "install/hardware/intel/sof-firmware.sh",
]


class BootPathTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(os.path.join(ROOT, "DOWNSTREAM.md"), encoding="utf-8") as f:
            cls.rules = u.parse_paths_map(f.read())

    def test_known_boot_paths_are_risky(self):
        wrong = [p for p in KNOWN_BOOT_PATHS if u.classify_path(p, self.rules) != "risky"]
        self.assertEqual(wrong, [], "boot paths that are not risky")

    def test_risky_wins_even_when_maslow_added_or_modified_the_path(self):
        for p in KNOWN_BOOT_PATHS:
            self.assertEqual(u.classify_path(p, self.rules, frozenset([p]), frozenset([p])), "risky", p)

    def test_directory_keywords_match_directories_not_just_file_names(self):
        rules = u.parse_paths_map("```maslow-paths\nrisky **/*greetd*\nrisky **/*greetd*/**\n```\n")
        self.assertEqual(u.classify_path("etc/systemd/system/greetd.service.d/a.conf", rules), "risky")
        self.assertEqual(u.classify_path("greetd/x", rules), "risky")
        self.assertEqual(u.classify_path("etc/greetd.toml", rules), "risky")

    def test_boot_report_flags_unmapped_boot_like_files(self):
        rules = u.parse_paths_map("```maslow-paths\nrisky default/boot/**\n```\n")
        got = u.boot_like_upstream(["default/boot/a", "bin/omarchy-kernel", "bin/omarchy-theme-set"], rules)
        self.assertEqual(got, ["bin/omarchy-kernel"])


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
        self.assertIn("branch protection on maslow", reasons[0])

    def test_merge_target_is_maslow(self):
        self.assertIn("maslow", u.decide("auto", "low", [], "success")[1][0])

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
        base, note = u.choose_base("main", "maslow")
        self.assertIn("diverged", note)
        self.assertTrue(u.is_ancestor("main", base) and u.is_ancestor("maslow", base))
        self.assertIsNone(u.check_base_provenance(base, ["maslow", "main"]))
        # A conflicting divergence is left to a person.
        self.write("x", "maslow side\n")
        self.commit("conflict on maslow")
        with self.assertRaises(u.SyncError):
            u.choose_base("main", "maslow")

    def test_provenance_accepts_bot_merge_on_integration_base(self):
        self.sh("git", "branch", "maslow", "main")
        self.sh("git", "checkout", "-q", "main")
        self.write("feature", "1\n")
        self.commit("feature on main")
        self.sh("git", "checkout", "-q", "maslow")
        self.write("synced", "1\n")
        self.commit("earlier sync on maslow")
        base, _ = u.choose_base("main", "maslow")
        self.sh("git", "checkout", "-q", "quattro")
        self.write("app.txt", "2\n")
        target = self.commit("upstream change")
        tree, conflicts = u.merge_tree(base, target)
        self.assertEqual(conflicts, [])
        merge = u.commit_merge(tree, base, target, 1)
        self.assertIsNone(u.check_provenance(merge, "quattro", ["maslow", "main"]))
        # A hand-made "integration" commit is not trusted.
        self.sh("git", "checkout", "-q", "--detach", "maslow")
        self.write("evil", "1\n")
        evil = self.commit("hand commit")
        tree, _ = u.merge_tree(evil, target)
        forged = u.commit_merge(tree, evil, target, 1)
        self.assertIsNotNone(u.check_provenance(forged, "quattro", ["maslow", "main"]))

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


class FakeGH:
    """Records gh calls; answers `pr view` from a dict."""

    def __init__(self, view=None, dry_run=False, fail_merge=False):
        self.repo = "letsgomaslow/maslow-os"
        self.dry_run = dry_run
        self.view = view or {}
        self.calls = []
        self.fail_merge = fail_merge

    def __call__(self, *args, check=True, write=False, input=None):
        self.calls.append(args)
        if args[:2] == ("pr", "view"):
            return json.dumps(self.view)
        if args[:2] == ("pr", "merge") and self.fail_merge and check:
            raise u.SyncError("merge refused")
        if args[:2] == ("pr", "list"):
            return "[]"
        return ""

    def api(self, path, method="GET", fields=None, write=False, check=True):
        self.calls.append(("api", method, path))
        return "[]"

    def merges(self):
        return [c for c in self.calls if c[:2] == ("pr", "merge")]


class MergeGateTests(unittest.TestCase):
    HEAD = "a" * 40
    GOOD = {"baseRefName": "maslow", "headRefName": "sync/upstream-20270104", "headRefOid": "a" * 40,
            "isCrossRepository": False, "autoMergeRequest": None}

    def test_direct_merge_with_match_head_commit_and_no_auto(self):
        gh = FakeGH(dict(self.GOOD))
        u.merge_sync_pr(gh, 7, self.HEAD)
        (merge,) = gh.merges()
        self.assertIn("--match-head-commit", merge)
        self.assertIn(self.HEAD, merge)
        self.assertIn("--merge", merge)
        self.assertNotIn("--auto", merge)

    def test_never_merges_into_main_or_foreign_branches(self):
        for bad in ({"baseRefName": "main"}, {"baseRefName": "stable"}, {"headRefName": "maslow"},
                    {"headRefName": "feature/x"}, {"isCrossRepository": True}, {"headRefOid": "b" * 40}):
            gh = FakeGH(dict(self.GOOD, **bad))
            with self.assertRaises(u.SyncError, msg=str(bad)):
                u.merge_sync_pr(gh, 7, self.HEAD)
            self.assertEqual(gh.merges(), [], bad)

    def test_merge_failure_fails_the_step(self):
        with self.assertRaises(u.SyncError):
            u.merge_sync_pr(FakeGH(dict(self.GOOD), fail_merge=True), 7, self.HEAD)

    def test_disable_auto_merge_only_when_on(self):
        gh = FakeGH(dict(self.GOOD))
        u.disable_auto_merge(gh, 7)
        self.assertEqual(gh.merges(), [])
        gh = FakeGH(dict(self.GOOD, autoMergeRequest={"enabledBy": {"login": "x"}}))
        u.disable_auto_merge(gh, 7)
        self.assertEqual(gh.merges(), [("pr", "merge", "7", "--repo", gh.repo, "--disable-auto")])

    def test_disable_auto_merge_errors_propagate(self):
        gh = FakeGH(dict(self.GOOD, autoMergeRequest={"x": 1}), fail_merge=True)
        with self.assertRaises(u.SyncError):
            u.disable_auto_merge(gh, 7)

    def test_push_to_existing_pr_disables_auto_merge_first(self):
        class Args:
            dry_run = True
            origin_remote = "origin"
            dispatch_ci = ""
        gh = FakeGH(dict(self.GOOD, autoMergeRequest={"x": 1}))
        gh.dry_run = False
        u.push_branch(Args, "deadbeef", "sync/upstream-20270104", gh, pr_number=7)
        self.assertIn(("pr", "merge", "7", "--repo", gh.repo, "--disable-auto"), gh.calls)

    def _act(self, decision, view):
        gh = FakeGH(view)
        orig = (u.decide, u.check_provenance, u.ci_state, u.pr_conflicting, u.step_summary)
        u.decide = lambda *a, **k: (decision, ["x"])
        u.check_provenance = lambda *a, **k: None
        u.ci_state = lambda *a, **k: "success"
        u.pr_conflicting = lambda *a, **k: False
        u.step_summary = lambda *a, **k: None
        try:
            class Args:
                mode = "auto"
                upstream = "origin/quattro"
                main = "origin/main"
                maslow = "origin/maslow"
            analysis = {"target": "b" * 40, "commits": 1, "final_risk": "low", "risk_reasons": ["r"],
                        "conflicts": [], "classes": {c: [] for c in u.CLASSES}}
            u.act(gh, 7, self.HEAD, analysis, Args, None, ["rakeshdavid"], None, "https://x")
        finally:
            u.decide, u.check_provenance, u.ci_state, u.pr_conflicting, u.step_summary = orig
        return gh

    def test_every_non_merge_decision_revokes_auto_merge(self):
        for decision in ("review", "wait"):
            gh = self._act(decision, dict(self.GOOD, autoMergeRequest={"x": 1}))
            self.assertEqual(gh.merges(), [("pr", "merge", "7", "--repo", gh.repo, "--disable-auto")], decision)

    def test_merge_decision_merges_directly(self):
        gh = self._act("auto-merge", dict(self.GOOD))
        self.assertEqual(len(gh.merges()), 1)
        self.assertNotIn("--auto", gh.merges()[0])


class ActionsPreconditionTests(unittest.TestCase):
    UPSTREAM_WF = """name: Tests
on:
  push:
    branches: [quattro]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7.0.1
      - run: test/all
  lock:
    runs-on: ubuntu-latest
    steps:
      - name: verify
        uses: github/gh-actions-lock@verify/v0.5.1
"""
    RUN_ONLY_WF = """on: push
jobs:
  sneaky:
    runs-on: ubuntu-latest
    steps:
      - run: gh pr merge --admin
"""
    MASLOW_WF = """on: push
jobs:
  a:
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
"""
    STRICT = {"enabled": True, "allowed_actions": "selected", "github_owned_allowed": False,
              "verified_allowed": False, "patterns_allowed": ["actions/checkout@v4", "actions/setup-node@v4"]}

    def test_workflow_jobs_parses_jobs_and_uses(self):
        jobs = u.workflow_jobs(self.UPSTREAM_WF)
        self.assertEqual(sorted(jobs), ["lock", "test"])
        self.assertEqual(jobs["test"], ["actions/checkout@v7.0.1"])
        self.assertEqual(u.workflow_jobs("no jobs here"), {})

    def test_allow_all_blocks_nothing(self):
        allow = {"enabled": True, "allowed_actions": "all"}
        problems = u.actions_precondition({".github/workflows/test.yml": self.UPSTREAM_WF}, {}, {}, allow, "letsgomaslow")
        self.assertEqual(len(problems), 1)
        self.assertIn("not registered", problems[0])

    def test_strict_allowlist_blocks_upstream_but_not_maslow(self):
        problems = u.actions_precondition({".github/workflows/test.yml": self.UPSTREAM_WF},
                                          {".github/workflows/maslow.yml": self.MASLOW_WF}, {}, self.STRICT, "letsgomaslow")
        self.assertEqual(problems, [])

    def test_github_owned_allowed_lets_upstream_run(self):
        allow = dict(self.STRICT, github_owned_allowed=True)
        self.assertTrue(u.actions_precondition({".github/workflows/test.yml": self.UPSTREAM_WF}, {}, {}, allow, "letsgomaslow"))

    def test_a_job_with_only_run_steps_is_never_blocked_by_an_allowlist(self):
        problems = u.actions_precondition({".github/workflows/x.yml": self.RUN_ONLY_WF}, {}, {}, self.STRICT, "letsgomaslow")
        self.assertEqual(len(problems), 1)

    def test_disabled_workflow_passes(self):
        allow = {"enabled": True, "allowed_actions": "all"}
        states = {".github/workflows/x.yml": "disabled_manually"}
        self.assertEqual(u.actions_precondition({".github/workflows/x.yml": self.RUN_ONLY_WF}, {}, states, allow, "o"), [])
        states = {".github/workflows/x.yml": "active"}
        self.assertIn("active", u.actions_precondition({".github/workflows/x.yml": self.RUN_ONLY_WF}, {}, states, allow, "o")[0])

    def test_allowlist_that_blocks_maslow_is_reported(self):
        allow = dict(self.STRICT, patterns_allowed=[])
        problems = u.actions_precondition({}, {".github/workflows/maslow.yml": self.MASLOW_WF}, {}, allow, "letsgomaslow")
        self.assertEqual(len(problems), 2)

    def test_patterns(self):
        allow = dict(self.STRICT, patterns_allowed=["octo/*"])
        self.assertTrue(u.action_allowed("octo/thing@v1", allow, "o"))
        self.assertTrue(u.action_allowed("./local", allow, "o"))
        self.assertTrue(u.action_allowed("letsgomaslow/x@v1", allow, "letsgomaslow"))
        self.assertFalse(u.action_allowed("actions/checkout@v7.0.1", self.STRICT, "o"))
        self.assertFalse(u.action_allowed("x/y@v1", {"enabled": True, "allowed_actions": "local_only"}, "o"))

    def test_real_maslow_workflows_pass_the_recommended_allowlist(self):
        wf = os.path.join(ROOT, ".github", "workflows")
        maslow = {}
        for name in u.MASLOW_WORKFLOWS:
            with open(os.path.join(wf, name), encoding="utf-8") as f:
                maslow[f".github/workflows/{name}"] = f.read()
        allow = dict(self.STRICT, patterns_allowed=u.maslow_action_patterns(maslow))
        self.assertEqual(u.actions_precondition({".github/workflows/test.yml": self.UPSTREAM_WF},
                                                maslow, {}, allow, "letsgomaslow"), [])


class MiscTests(unittest.TestCase):
    def test_md_code_escapes(self):
        self.assertEqual(u.md_code("a`b\nc"), "`a'b c`")

    def test_push_env_keeps_token_off_argv(self):
        old = os.environ.get("MASLOW_PUSH_TOKEN")
        os.environ["MASLOW_PUSH_TOKEN"] = "tok"
        try:
            env = u.push_env()
        finally:
            if old is None:
                os.environ.pop("MASLOW_PUSH_TOKEN")
            else:
                os.environ["MASLOW_PUSH_TOKEN"] = old
        self.assertEqual(env["GIT_CONFIG_KEY_0"], "http.https://github.com/.extraheader")
        self.assertIn("AUTHORIZATION: basic ", env["GIT_CONFIG_VALUE_0"])
        self.assertNotIn("tok", env["GIT_CONFIG_VALUE_0"])


if __name__ == "__main__":
    unittest.main()
