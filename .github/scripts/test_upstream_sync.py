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
                  "install/user/all.sh", "manual/01-welcome.md"]:
            self.assertEqual(u.classify_path(p, self.rules), "shared", p)
        # Maslow patched these hardware installers, but install/hardware/** is risky, which wins.
        for p in ["install/hardware/all.sh", "install/hardware/fix-bcm43xx.sh"]:
            self.assertEqual(u.classify_path(p, self.rules), "risky", p)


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
    # R1 from the third review: found by searching upstream-classed file contents.
    "bin/omarchy-drive-password", "bin/omarchy-drive-unlock", "bin/omarchy-system-login",
    "bin/omarchy-system-login-recover", "bin/omarchy-apply-lock", "install/config/increase-lockout-limit.sh",
    "bin/omarchy-sudo-passwordless", "etc/tmpfiles.d/omarchy-nopasswd-sudo.conf",
    "bin/omarchy-provision-hardware", "install/provisioning/omarchy-provision-hardware.service",
    "bin/omarchy-apply-gpu-memory", "bin/omarchy-apply-hardware", "install/helpers/image-target.sh",
    "bin/omarchy-upgrade-to-quattro", "bin/omarchy-version-channel", "bin/omarchy-channel-current",
    "bin/omarchy-version-pkgs", "shell/plugins/services/system-update/Service.qml",
    "shell/plugins/services/system-update/BarWidget.qml", "shell/plugins/lock/Service.qml",
    "shell/plugins/lock/LockView.qml", "install/hardware/nvidia.sh", "install/hardware/n1x.sh",
    "install/hardware/lenovo/ideapad-slim-5x.sh", "install/hardware/lenovo/yoga-slim7x.sh",
    "install/hardware/microsoft/surface-pro-11.sh", "install/hardware/microsoft/surface-pro-12th-edition.sh",
    "install/hardware/asus/vivobook-s14.sh", "install/hardware/samsung/galaxy-book4-edge-14.sh",
    "install/hardware/apple/fix-t2.sh", "install/hardware/apple/fix-spi-keyboard.sh",
    "install/hardware/radxa/orion.sh", "install/hardware/some-new-vendor/new-laptop.sh",
    "bin/omarchy-dev-link", "bin/omarchy-dns", "bin/omarchy-locale-generate",
    "bin/omarchy-install-chromium-claude", "bin/omarchy-theme-set-browser-policy",
    "bin/omarchy-lifecycle-dispatch", "bin/omarchy-reinstall-configs", "default/settings-runtime-profile",
    "bin/omarchy-hw-platform", "bin/omarchy-system-tiny", "bin/omarchy-system-sleep-brcmfmac",
    ".circleci/config.yml",
    # M1 from the fourth review: session start, first-boot setup, modules, services.
    "etc/systemd/user/omarchy-hyprland.service", "etc/systemd/user/omarchy-session.target",
    "etc/systemd/user/omarchy-sleep-lock.service.d/10-omarchy-session.conf",
    "install/provisioning/omarchy-provision-owner.service", "install/provisioning/kmscon.sh",
    "install/provisioning/oem.sh", "etc/tmpfiles.d/linux-modules-cleanup.conf",
    "etc/udev/rules.d/60-omarchy-nvme-tuning.rules", "install/helpers/flush-packages.sh",
    "bin/omarchy-device-gpu-hybrid", "bin/omarchy-n1x-gpu-modules",
    "default/systemd/zram-generator.conf.d/90-omarchy.conf", "default/systemd/user/omarchy-crash-watch.service",
    "install/config/firewall.sh", "install/config/cloud.sh", "bin/omarchy-apply-app-setup",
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
        reviewed = [("bin/omarchy-kernel", u.glob_to_regex("bin/omarchy-kernel"))]
        self.assertEqual(u.boot_like_upstream(["bin/omarchy-kernel"], rules, reviewed), [])

    def test_maslow_owned_hardware_fix_is_still_never_auto_merged(self):
        # install/hardware/** is risky; precedence keeps risky over owned, which
        # gates the same way (never auto-merged, listed in the promotion PR).
        p = "install/hardware/apple/fix-macbookpro10-1-pstate.sh"
        self.assertEqual(u.classify_path(p, self.rules), "risky")


class MapAllowTests(unittest.TestCase):
    TEXT = MAP + """
```maslow-map-allow
stale     etc/kernel/**   # guard
reviewed  manual/**
```
"""

    def test_parse_allow_block(self):
        allow = u.parse_map_allow(self.TEXT)
        self.assertEqual(allow["stale"], {"etc/kernel/**"})
        self.assertEqual([g for g, _ in allow["reviewed"]], ["manual/**"])
        self.assertEqual(u.parse_map_allow(MAP), {"stale": set(), "reviewed": []})
        with self.assertRaises(u.SyncError):
            u.parse_map_allow("```maslow-map-allow\nowned x\n```\n")

    def test_stale_patterns_respect_the_allow_list(self):
        rules = u.parse_paths_map("```maslow-paths\nrisky etc/kernel/**\nrisky migrations/**\n```\n")
        problems, notes = u.stale_patterns(rules, {"README.md"}, {"etc/kernel/**"})
        self.assertEqual(problems, ["matches nothing: risky migrations/**"])
        problems, notes = u.stale_patterns(rules, {"etc/kernel/cmdline", "migrations/1.sh"}, {"etc/kernel/**", "gone/**"})
        self.assertEqual(problems, [])
        self.assertEqual(len(notes), 2)  # an allow entry no longer needed, and one not in the map

    def test_content_flagged_skips_classified_and_reviewed_files(self):
        rules = u.parse_paths_map(MAP)
        reviewed = u.parse_map_allow(self.TEXT)["reviewed"]
        hits = {"bin/omarchy-drive-password": "luks", "manual/en/x.md": "limine",
                "migrations/1.sh": "mkinitcpio", "bin/maslow": "sudoers"}
        self.assertEqual(u.content_flagged(hits, rules, reviewed), {"bin/omarchy-drive-password": "luks"})

    def test_content_hits_reads_git(self):
        with tempfile.TemporaryDirectory() as d:
            def g(*a):
                subprocess.run(["git", "-C", d, *a], check=True, capture_output=True)
            g("init", "-q", "-b", "quattro")
            os.makedirs(os.path.join(d, "bin"))
            for name, text in (("bin/a", "cryptsetup luksOpen\n"), ("bin/b", "echo hi\n"), ("bin/c:d", "see /ETC/PACMAN.conf\n")):
                with open(os.path.join(d, name), "w") as f:
                    f.write(text)
            g("add", "-A")
            g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x")
            old = os.getcwd()
            os.chdir(d)
            try:
                hits = u.content_hits("quattro")
            finally:
                os.chdir(old)
        self.assertEqual(hits, {"bin/a": "cryptsetup", "bin/c:d": "/etc/pacman"})

    def test_real_map_passes_its_own_content_report_on_upstream(self):
        if subprocess.run(["git", "-C", ROOT, "rev-parse", "-q", "--verify", "upstream/quattro^{commit}"],
                          capture_output=True).returncode:
            self.skipTest("no upstream/quattro ref here (CI fetches it and runs check-map --strict)")
        with open(os.path.join(ROOT, "DOWNSTREAM.md"), encoding="utf-8") as f:
            text = f.read()
        rules, allow = u.parse_paths_map(text), u.parse_map_allow(text)
        old = os.getcwd()
        os.chdir(ROOT)
        try:
            hits = u.content_hits("upstream/quattro")
        finally:
            os.chdir(old)
        self.assertEqual(u.content_flagged(hits, rules, allow["reviewed"]), {})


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

    def test_content_terms_in_upstream_files_raise_risk(self):
        # L2 from the fourth review: the map misses a file, its content does not.
        self.sh("git", "checkout", "-q", "quattro")
        self.write("bin/omarchy-new-thing", "#!/bin/bash\nsudo cryptsetup luksAddKey /dev/x\n")
        self.write("docs/unlock.md", "How cryptsetup works\n")
        self.write("app.txt", "2\n")
        self.commit("upstream adds an unmapped disk script")
        a = u.analyse("main", "quattro", self.rules(), 400)
        self.assertEqual(a["classes"]["upstream"], ["app.txt", "bin/omarchy-new-thing", "docs/unlock.md"])
        self.assertEqual(a["content_flagged"], {"bin/omarchy-new-thing": "cryptsetup",
                                                "docs/unlock.md": "cryptsetup"})
        self.assertEqual(a["risk"], "high")
        self.assertTrue(any("cryptsetup" in r for r in a["risk_reasons"]))
        action, _ = u.decide("auto", a["risk"], a["conflicts"], "success")
        self.assertEqual(action, "review")
        # A reviewed glob accepts prose, but not the script.
        reviewed = [("docs/**", u.glob_to_regex("docs/**"))]
        a = u.analyse("main", "quattro", self.rules(), 400, reviewed=reviewed)
        self.assertEqual(a["content_flagged"], {"bin/omarchy-new-thing": "cryptsetup"})
        self.assertEqual(a["risk"], "high")
        reviewed.append(("bin/omarchy-new-thing", u.glob_to_regex("bin/omarchy-new-thing")))
        a = u.analyse("main", "quattro", self.rules(), 400, reviewed=reviewed)
        self.assertEqual(a["content_flagged"], {})
        self.assertEqual(a["risk"], "low")

    def test_content_terms_ignore_risky_and_unchanged_files(self):
        self.sh("git", "checkout", "-q", "quattro")
        self.write("old.sh", "systemctl enable foo\n")
        self.commit("unchanged later")
        self.sh("git", "checkout", "-q", "main")
        self.sh("git", "merge", "-q", "--no-edit", "quattro")
        self.sh("git", "checkout", "-q", "quattro")
        self.write("migrations/2.sh", "mkinitcpio -P\n")
        self.write("app.txt", "3\n")
        self.commit("upstream migration")
        a = u.analyse("main", "quattro", self.rules(), 400)
        self.assertEqual(a["content_flagged"], {})
        self.assertEqual(a["classes"]["risky"], ["migrations/2.sh"])
        self.assertEqual(u.content_hits("quattro", []), {})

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


FIXTURES = os.path.join(HERE, "fixtures", "upstream-workflows")


def real_upstream_workflows():
    """{.github/workflows/<name>: text} of upstream's real workflow files (fixtures)."""
    out = {}
    for name in sorted(os.listdir(FIXTURES)):
        if name.endswith((".yml", ".yaml")):
            with open(os.path.join(FIXTURES, name), encoding="utf-8") as f:
                out[f".github/workflows/{name}"] = f.read()
    return out


class ApiGH(FakeGH):
    """Answers the Actions API calls check-actions makes."""

    def __init__(self, permissions, workflows=None, fail=False):
        super().__init__()
        self.permissions, self.workflows, self.fail = permissions, workflows, fail

    def api(self, path, method="GET", fields=None, write=False, check=True):
        self.calls.append(("api", method, path))
        if self.fail:
            raise u.SyncError("HTTP 403")
        if path.endswith("/actions/permissions"):
            return json.dumps(self.permissions)
        if "/actions/workflows" in path:
            return json.dumps({"total_count": len(self.workflows or []), "workflows": self.workflows or []})
        raise AssertionError(path)


class ActionsPreconditionTests(unittest.TestCase):
    ENABLED = {"enabled": True, "allowed_actions": "all", "sha_pinning_required": False}
    STRICT_ALLOWLIST = {"enabled": True, "allowed_actions": "selected"}

    @classmethod
    def setUpClass(cls):
        cls.upstream = real_upstream_workflows()

    def quiet(self, fn, *a):
        import contextlib
        import io
        with contextlib.redirect_stdout(io.StringIO()) as out:
            fn(*a)
        return out.getvalue()

    def test_fixtures_are_the_real_upstream_files(self):
        self.assertIn(".github/workflows/visual-evidence.yml", self.upstream)
        self.assertIn(".github/workflows/test.yml", self.upstream)
        # visual-evidence.yml is the file no allowlist can block: its one job has
        # only `run:` steps and no `uses:`.
        self.assertNotIn("uses:", self.upstream[".github/workflows/visual-evidence.yml"])

    def test_actions_disabled_for_the_repository_passes(self):
        gh = ApiGH({"enabled": False})
        out = self.quiet(u.check_actions, gh, self.upstream)
        self.assertIn("disabled", out)
        # The workflows list is not even needed.
        self.assertEqual([c[2] for c in gh.calls], ["repos/letsgomaslow/maslow-os/actions/permissions"])

    def test_enabled_with_unregistered_upstream_workflows_fails_with_owner_steps(self):
        gh = ApiGH(self.ENABLED, workflows=[{"path": ".github/workflows/maslow.yml", "state": "active"}])
        with self.assertRaises(u.SyncError):
            out = self.quiet(u.check_actions, gh, self.upstream)
        problems = u.actions_precondition(self.upstream, {}, self.ENABLED)
        self.assertEqual(len(problems), len(self.upstream))
        self.assertTrue(any("visual-evidence.yml" in p for p in problems))
        self.assertIn('"Disable actions"', u.owner_steps("letsgomaslow/maslow-os"))
        self.assertIn("-F enabled=false", u.owner_steps("letsgomaslow/maslow-os"))

    def test_an_allowlist_alone_never_passes(self):
        # Option A from the earlier design is gone: a selected-actions policy does
        # not stop a job that uses no action.
        self.assertTrue(u.actions_precondition(self.upstream, {}, self.STRICT_ALLOWLIST))

    def test_every_upstream_workflow_disabled_passes(self):
        states = [{"path": p, "state": "disabled_manually"} for p in self.upstream]
        gh = ApiGH(self.ENABLED, workflows=states + [{"path": ".github/workflows/maslow.yml", "state": "active"}])
        self.assertIn("are disabled", self.quiet(u.check_actions, gh, self.upstream))

    def test_one_active_upstream_workflow_fails(self):
        states = [{"path": p, "state": "disabled_manually"} for p in self.upstream]
        states[-1]["state"] = "active"
        gh = ApiGH(self.ENABLED, workflows=states)
        with self.assertRaises(u.SyncError):
            self.quiet(u.check_actions, gh, self.upstream)

    def test_unreadable_settings_fail_closed(self):
        with self.assertRaises(u.SyncError) as e:
            u.check_actions(ApiGH(self.ENABLED, fail=True), self.upstream)
        self.assertIn("Administration: read", str(e.exception))
        with self.assertRaises(u.SyncError):
            u.check_actions(ApiGH({"message": "Not Found"}), self.upstream)

    def test_load_workflows_skips_maslow_files_and_missing_refs(self):
        with tempfile.TemporaryDirectory() as d:
            def g(*a):
                subprocess.run(["git", "-C", d, *a], check=True, capture_output=True)
            g("init", "-q", "-b", "quattro")
            os.makedirs(os.path.join(d, ".github", "workflows"))
            for name in ("maslow.yml", "visual-evidence.yml", "actions.lock"):
                with open(os.path.join(d, ".github", "workflows", name), "w") as f:
                    f.write("on: push\n")
            g("add", "-A")
            g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x")
            old = os.getcwd()
            os.chdir(d)
            try:
                got = u.load_workflows(["quattro", "no-such-ref", ""])
            finally:
                os.chdir(old)
        self.assertEqual(sorted(got), [".github/workflows/visual-evidence.yml"])


class BotTokenTests(unittest.TestCase):
    def test_pat_becomes_gh_and_push_token_and_raw_secret_is_dropped(self):
        env = {"MASLOW_SYNC_TOKEN": "pat", "OTHER": "x"}
        self.assertEqual(u.adopt_bot_token("o/r", env), "MASLOW_SYNC_TOKEN")
        self.assertEqual(env, {"GH_TOKEN": "pat", "MASLOW_PUSH_TOKEN": "pat", "OTHER": "x"})

    def test_app_is_preferred_and_key_is_dropped(self):
        env = {"MASLOW_SYNC_TOKEN": "pat", "MASLOW_SYNC_APP_ID": "1", "MASLOW_SYNC_APP_KEY": "k"}
        seen = []
        src = u.adopt_bot_token("o/r", env, mint=lambda *a: seen.append(a) or "inst")
        self.assertEqual(src, "GitHub App")
        self.assertEqual(seen, [("1", "k", "o/r")])
        self.assertEqual(env["GH_TOKEN"], "inst")
        self.assertNotIn("MASLOW_SYNC_APP_KEY", env)
        self.assertNotIn("MASLOW_SYNC_TOKEN", env)

    def test_nothing_set(self):
        env = {}
        self.assertEqual(u.adopt_bot_token("o/r", env), "none")
        self.assertEqual(env, {})

    def test_mint_app_token_flow_limits_the_token_to_the_repo(self):
        calls = []

        def request(method, path, bearer, body=None):
            calls.append((method, path, body))
            return {"id": 42} if method == "GET" else {"token": "ghs_x"}
        orig = u.app_jwt
        u.app_jwt = lambda *a: "jwt"
        try:
            self.assertEqual(u.mint_app_token("1", "key", "letsgomaslow/maslow-os", request), "ghs_x")
        finally:
            u.app_jwt = orig
        self.assertEqual(calls, [("GET", "repos/letsgomaslow/maslow-os/installation", None),
                                 ("POST", "app/installations/42/access_tokens", {"repositories": ["maslow-os"]})])

    @unittest.skipIf(subprocess.run(["sh", "-c", "command -v openssl"], capture_output=True).returncode,
                     "openssl not installed")
    def test_app_jwt_is_a_valid_rs256_signature(self):
        import base64
        with tempfile.TemporaryDirectory() as d:
            key, pub, sig, data = (os.path.join(d, n) for n in ("k.pem", "p.pem", "s", "d"))
            subprocess.run(["openssl", "genrsa", "-out", key, "2048"], check=True, capture_output=True)
            subprocess.run(["openssl", "rsa", "-in", key, "-pubout", "-out", pub], check=True, capture_output=True)
            with open(key) as f:
                pem = f.read()
            for given in (pem, base64.b64encode(pem.encode()).decode()):
                jwt = u.app_jwt("123", given, now=1000)
                header, claims, signature = jwt.split(".")
                pad = lambda x: x + "=" * (-len(x) % 4)  # noqa: E731
                self.assertEqual(json.loads(base64.urlsafe_b64decode(pad(claims))),
                                 {"iat": 940, "exp": 1540, "iss": "123"})
                with open(sig, "wb") as f:
                    f.write(base64.urlsafe_b64decode(pad(signature)))
                with open(data, "wb") as f:
                    f.write(f"{header}.{claims}".encode())
                ok = subprocess.run(["openssl", "dgst", "-sha256", "-verify", pub, "-signature", sig, data],
                                    capture_output=True)
                self.assertEqual(ok.returncode, 0, ok.stderr)
        with self.assertRaises(u.SyncError):
            u.app_jwt("1", "-----BEGIN nonsense-----", now=1)


class CircleConfigTests(unittest.TestCase):
    """Cheap structural checks of .circleci/config.yml without a YAML library."""

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(ROOT, ".circleci", "config.yml"), encoding="utf-8") as f:
            cls.text = f.read()

    def test_only_the_sync_job_uses_the_context(self):
        self.assertEqual(self.text.count("context:"), 1)
        self.assertIn("context: maslow-upstream-sync", self.text)

    def test_sync_workflow_runs_only_on_main_with_a_task(self):
        block = self.text.split("  upstream-sync:\n    when:", 1)[1]
        self.assertIn("equal: [main, << pipeline.git.branch >>]", block)
        self.assertIn("equal: [none, << pipeline.parameters.upstream_task >>]", block)

    def test_token_is_never_echoed_or_put_in_git_config(self):
        for bad in ("echo $MASLOW_SYNC_TOKEN", "echo \"$MASLOW_SYNC_TOKEN", "set -x",
                    "x-access-token:$", "${MASLOW_SYNC_TOKEN}@"):
            self.assertNotIn(bad, self.text)
        # Only the sync job sees the token. The source job sets safe.directory
        # globally inside its throwaway container, which holds no secrets.
        jobs, sync_job = self.text.split("\nworkflows:\n", 1)[0].split("\n  upstream-sync:\n", 1)
        self.assertNotIn("git config --global", sync_job)
        self.assertNotIn("MASLOW_SYNC_TOKEN", jobs)


class EvaluateTimingTests(unittest.TestCase):
    def test_ci_settled_by_commit_age(self):
        with tempfile.TemporaryDirectory() as d:
            env = dict(os.environ, GIT_COMMITTER_DATE="@1000000 +0000", GIT_AUTHOR_DATE="@1000000 +0000")
            subprocess.run(["git", "-C", d, "init", "-q"], check=True)
            subprocess.run(["git", "-C", d, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q",
                            "--allow-empty", "-m", "x"], check=True, env=env)
            old = os.getcwd()
            os.chdir(d)
            try:
                self.assertFalse(u.ci_settled("HEAD", 120, now=1000000 + 119 * 60))
                self.assertTrue(u.ci_settled("HEAD", 120, now=1000000 + 120 * 60))
            finally:
                os.chdir(old)

    def test_mirror_does_nothing_unless_its_mode_allows(self):
        import contextlib
        import io
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(u.main(["mirror", "--mode", "off"]), 0)
        self.assertIn("nothing to do", out.getvalue())


class MiscTests(unittest.TestCase):
    def test_md_code_escapes(self):
        self.assertEqual(u.md_code("a`b\nc"), "`a'b c`")

    def test_push_env_keeps_token_off_argv_and_scoped_to_the_remote(self):
        old = os.environ.get("MASLOW_PUSH_TOKEN")
        os.environ["MASLOW_PUSH_TOKEN"] = "tok"
        orig = u.git
        try:
            u.git = lambda *a, **k: "https://github.com/letsgomaslow/maslow-os.git"
            env = u.push_env("origin")
            u.git = lambda *a, **k: "git@github.com:letsgomaslow/maslow-os.git"
            with self.assertRaises(u.SyncError):
                u.push_env("origin")
        finally:
            u.git = orig
            if old is None:
                os.environ.pop("MASLOW_PUSH_TOKEN")
            else:
                os.environ["MASLOW_PUSH_TOKEN"] = old
        self.assertEqual(env["GIT_CONFIG_KEY_0"], "http.https://github.com/letsgomaslow/maslow-os.git.extraheader")
        self.assertIn("AUTHORIZATION: basic ", env["GIT_CONFIG_VALUE_0"])
        self.assertNotIn("tok", env["GIT_CONFIG_VALUE_0"])
        self.assertIsNone(u.push_env("origin") if "MASLOW_PUSH_TOKEN" not in os.environ else None)


if __name__ == "__main__":
    unittest.main()
