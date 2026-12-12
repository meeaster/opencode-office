import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import windows


class WindowsBlender(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.current = self.install("5.3.9")
        self.link = self.root / "active"
        self.link.symlink_to(self.current)

    def install(self, version):
        exe = self.root / f"blender-{version}-windows-x64" / "blender.exe"
        exe.parent.mkdir()
        exe.touch()
        return exe

    def test_normal_start_holds_the_installed_patch_and_upgrade_selects_only_stable_x64(self):
        newer = self.install("5.3.10")
        listing = b"""
        <a href="blender-5.3.9-windows-x64.zip">
        <a href="blender-5.3.10-windows-x64.zip">
        <a href="blender-5.3.11-beta-windows-x64.zip">
        <a href="blender-5.3.12-windows-arm64.zip">
        <a href="blender-5.4.0-windows-x64.zip">
        """
        with patch.object(windows, "urlopen", return_value=io.BytesIO(listing)) as fetch:
            self.assertEqual(windows.candidate(self.root, "5.3", self.current, False), self.current)
            fetch.assert_not_called()
            self.assertEqual(windows.candidate(self.root, "5.3", self.current, True), newer)

    def test_new_baku_series_requires_a_matching_install_even_without_upgrade(self):
        newer = self.install("5.4.0")
        with patch.object(windows, "urlopen", return_value=io.BytesIO(b'href="blender-5.4.0-windows-x64.zip"')):
            self.assertEqual(windows.candidate(self.root, "5.4", self.current, False), newer)

    def test_bad_download_never_reaches_extraction(self):
        listing = b'href="blender-5.3.10-windows-x64.zip"'
        checksums = b"0" * 64 + b"  blender-5.3.10-windows-x64.zip\n"
        responses = map(io.BytesIO, [listing, checksums, b"truncated"])
        with patch.object(windows, "urlopen", side_effect=responses), patch.object(windows, "command") as run:
            with self.assertRaisesRegex(RuntimeError, "SHA-256 mismatch"):
                windows.candidate(self.root, "5.3", self.current, True)
            run.assert_not_called()
        self.assertEqual(self.link.resolve(), self.current)

    def test_only_switch_after_gpu_probe_succeeds(self):
        newer = self.install("5.3.10")
        with patch.object(windows, "windows", return_value="render.py"), patch.object(windows, "command") as run:
            run.return_value = "Blender quit"
            with self.assertRaisesRegex(RuntimeError, "failed to verify HIP"):
                windows.activate(newer, "AMD", self.link)
            self.assertEqual(self.link.resolve(), self.current)
            run.return_value = "Cycles HIP: ['AMD']"
            windows.activate(newer, "AMD", self.link)
        self.assertEqual(self.link.resolve(), newer)
        self.assertTrue(self.current.is_file())


if __name__ == "__main__":
    unittest.main()
