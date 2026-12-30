import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from maslow_voice import agent_terminal
from maslow_voice.desktop import DesktopActions, command
from maslow_voice.errors import VoiceError


class DesktopTests(unittest.IsolatedAsyncioTestCase):
    async def test_launch_then_refocus_observed_codex(self):
        clients = []
        calls = []
        async def run(*args):
            calls.append(args)
            if args[:3] == ("hyprctl", "-j", "clients"):
                return json.dumps(clients)
            if args[0] == "setsid":
                clients.append({"address": "0x123", "class": "maslow.voice.codex", "mapped": True})
            return "ok"
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        desktop = DesktopActions(run, agent_cwd=Path(temp.name) / "Maslow Voice")
        with patch("maslow_voice.desktop.shutil.which", return_value="/bin/codex"):
            self.assertEqual((await desktop.open("codex"))["status"], "opened")
            self.assertEqual((await desktop.open("codex"))["status"], "focused")
        launches = [call for call in calls if call[0] == "setsid"]
        self.assertEqual(len(launches), 1)
        # Codex runs inside a reattachable tmux session on Voice's own server.
        self.assertEqual(launches[0][-14:], ("--", "tmux", "-L", "maslow-voice", "-f", str(agent_terminal.CONFIG), "new-session", "-A", "-s",
                                             "maslow-codex", "-c", str(Path(temp.name) / "Maslow Voice"), "--", "codex"))
        self.assertEqual(sum(c[:2] == ("hyprctl", "dispatch") and "hl.dsp.focus" in c[2] for c in calls), 2)

    async def test_website_always_uses_launcher_even_when_browser_is_open(self):
        calls = []
        async def run(*args):
            calls.append(args)
            if args[:3] == ("hyprctl", "-j", "clients"):
                return json.dumps([{"address": "0x9", "class": "chromium", "mapped": True}])
            if args[:2] == ("xdg-settings", "get"):
                return "chromium.desktop\n"
            return "ok"
        receipt = await DesktopActions(run).open("browser", "https://github.com")
        self.assertEqual(receipt["status"], "opened")
        self.assertEqual(receipt["url"], "https://github.com")
        self.assertIn(("setsid", "-f", "omarchy-launch-browser", "https://github.com"), calls)

    async def test_browser_behind_omarchy_link_shim_is_observed(self):
        # Under Hyprland xdg-settings names Omarchy's link shim, whose windows
        # never exist; the real browser is what omarchy-launch-browser starts.
        clients = []
        calls = []
        async def run(*args):
            calls.append(args)
            if args[:3] == ("hyprctl", "-j", "clients"):
                return json.dumps(clients)
            if args == ("omarchy-cmd-default-browser",):
                return "google-chrome.desktop\n"
            if args[:2] == ("xdg-settings", "get"):
                return "omarchy-browser.desktop\n"
            if args[0] == "setsid":
                clients.append({"address": "0x9", "class": "google-chrome", "initialClass": "google-chrome", "mapped": True})
            return "ok"
        desktop = DesktopActions(run, timeout=0.5)
        self.assertEqual((await desktop.open("browser"))["status"], "opened")
        self.assertEqual((await desktop.open("browser"))["status"], "focused")
        receipt = await desktop.open("browser", "https://www.expedia.com")
        self.assertEqual((receipt["status"], receipt["url"]), ("opened", "https://www.expedia.com"))
        self.assertEqual(sum(c[0] == "setsid" for c in calls), 2)

    async def test_browser_falls_back_to_xdg_settings_without_omarchy_helper(self):
        async def run(*args):
            if args == ("omarchy-cmd-default-browser",):
                raise VoiceError("APPLICATION_UNAVAILABLE", "missing")
            if args[:2] == ("xdg-settings", "get"):
                return "chromium.desktop\n"
            return "[]"
        self.assertIn("chromium", await DesktopActions(run).browser_classes())

    async def test_unsafe_or_misplaced_website_launches_nothing(self):
        runner = AsyncMock()
        desktop = DesktopActions(runner)
        for url in ("javascript:alert(1)", "file:///etc/passwd", "https://user@host.example", "--incognito", "github.com"):
            with self.assertRaises(VoiceError):
                await desktop.open("browser", url)
        with self.assertRaisesRegex(VoiceError, "Only the browser"):
            await desktop.open("files", "https://github.com")
        runner.assert_not_awaited()

    async def test_close_targets_one_window_and_reports_when_none_is_open(self):
        windows = [{"address": "0xa", "class": "maslow.voice.codex", "mapped": True, "focusHistoryID": 3},
                   {"address": "0xb", "class": "maslow.voice.codex", "mapped": True, "focusHistoryID": 1},
                   {"address": "0xc", "class": "org.gnome.nautilus", "mapped": True, "focusHistoryID": 0}]
        calls = []
        async def run(*args):
            calls.append(args)
            return json.dumps(windows) if args[:3] == ("hyprctl", "-j", "clients") else "ok"
        desktop = DesktopActions(run)
        receipt = await desktop.close("codex")
        self.assertEqual(receipt["status"], "closed")
        self.assertIn("keeps running", receipt["note"])
        closes = [c for c in calls if c[:2] == ("hyprctl", "dispatch")]
        self.assertEqual(closes, [("hyprctl", "dispatch", 'hl.dsp.window.close({ window = "address:0xb" })')])
        windows.clear()
        self.assertEqual((await desktop.close("files"))["status"], "not_open")
        for target in ("hub", "unknown", "codex; rm"):
            with self.assertRaises(VoiceError):
                await desktop.close(target)

    async def test_unobserved_launch_is_not_success(self):
        desktop = DesktopActions(AsyncMock(return_value="[]"), timeout=0)
        with self.assertRaisesRegex(VoiceError, "window did not appear"):
            await desktop.open("terminal")

    async def test_invalid_target_and_missing_codex_launch_nothing(self):
        runner = AsyncMock()
        desktop = DesktopActions(runner)
        for target in ("terminal; id", "codex --yolo", "unknown", None):
            with self.assertRaises(VoiceError):
                await desktop.open(target)
        with patch("maslow_voice.desktop.shutil.which", return_value=None):
            with self.assertRaisesRegex(VoiceError, "Hub setup"):
                await desktop.open("codex")
        runner.assert_not_awaited()

    async def test_hub_ack_is_not_window_claim(self):
        runner = AsyncMock(return_value="ok")
        receipt = await DesktopActions(runner).open("hub")
        self.assertEqual(receipt["verification"], "shell_acknowledged")
        runner.assert_awaited_once_with("omarchy-launch-hub", "setup")

    async def test_artifact_open_rechecks_file_and_containment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            project = root / "project"
            project.mkdir()
            (project / "index.html").write_text("<h1>Result</h1>")
            (root / "secret").write_text("private")
            (project / "escape").symlink_to(root / "secret")
            task = {"project": str(project), "artifacts": [{"path": "index.html"}, {"path": "escape"}]}
            runner = AsyncMock(return_value="")
            desktop = DesktopActions(runner)
            await desktop.open_path(task, "index.html")
            self.assertEqual(runner.call_args.args[-1], (project / "index.html").as_uri())
            for path in ("escape", "../secret", "/etc/passwd", "unknown"):
                with self.assertRaises(VoiceError):
                    await desktop.open_path(task, path)
            (project / "index.html").unlink()
            with self.assertRaises(VoiceError):
                await desktop.open_path(task, "index.html")
            self.assertEqual(runner.await_count, 1)

    async def test_detached_launcher_does_not_capture_child_output(self):
        process = AsyncMock()
        process.communicate.return_value = (None, None)
        process.returncode = 0
        with patch("maslow_voice.desktop.asyncio.create_subprocess_exec", return_value=process) as spawn:
            self.assertEqual(await command("setsid", "-f", "xdg-open", "file:///tmp/result.html"), "")
            self.assertEqual(spawn.call_args.kwargs["stdout"], asyncio.subprocess.DEVNULL)

    async def test_offline_artifacts_never_open_on_host(self):
        runner = AsyncMock()
        with self.assertRaisesRegex(VoiceError, "isolated workspace"):
            await DesktopActions(runner).open_path({"mode": "offline", "project": "/project"})
        runner.assert_not_awaited()

    async def test_focus_supports_legacy_dispatch_fallback(self):
        runner = AsyncMock(side_effect=[VoiceError("DESKTOP_FAILED", "Legacy dispatcher"), "ok"])
        await DesktopActions(runner).focus({"address": "0x123"})
        self.assertIn('hl.dsp.focus', runner.call_args_list[0].args[2])
        self.assertEqual(runner.call_args_list[1].args, ("hyprctl", "dispatch", "focuswindow", "address:0x123"))
