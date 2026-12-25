"""Tests for compress-book-covers.py. They work in temporary folders only.

uv run --group covers python -m unittest discover -s tools -p "test_*.py"
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image, JpegImagePlugin

SCRIPT = Path(__file__).with_name("compress-book-covers.py")
spec = importlib.util.spec_from_file_location("compress_book_covers", SCRIPT)
covers_tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(covers_tool)

ORIENTATION_TAG = 0x0112


def make_jpeg(path: Path, width: int, height: int, mode: str = "RGB", orientation: int = 0) -> None:
    """Noise compresses badly, so the file is big enough to shrink."""
    channels = len(Image.new(mode, (1, 1)).getbands())
    img = Image.frombytes(mode, (width, height), os.urandom(width * height * channels))
    exif = Image.Exif()
    if orientation:
        exif[ORIENTATION_TAG] = orientation
    img.save(path, "JPEG", quality=95, exif=exif)


def size_of(path: Path) -> tuple[int, int]:
    with Image.open(path) as img:
        return img.size


def run(*argv: str) -> tuple[int, str]:
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = covers_tool.main(list(argv))
    return code, out.getvalue()


class CompressCoversTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        root = Path(self._tmp.name)
        self.covers = root / "covers"
        self.originals = root / "originals"
        self.covers.mkdir()
        self.big = self.covers / "big.jpg"
        self.small = self.covers / "small.jpg"
        make_jpeg(self.big, 1600, 2400)
        make_jpeg(self.small, 400, 600)

    def test_dry_run_changes_nothing(self):
        big_before, small_before = self.big.read_bytes(), self.small.read_bytes()
        code, output = run(str(self.covers))
        self.assertEqual(code, 0)
        self.assertIn("Dry run", output)
        self.assertIn("shrunk 1", output)
        self.assertEqual(self.big.read_bytes(), big_before)
        self.assertEqual(self.small.read_bytes(), small_before)
        self.assertFalse(self.originals.exists())
        self.assertEqual(sorted(p.name for p in self.covers.iterdir()), ["big.jpg", "small.jpg"])

    def test_apply_shrinks_big_file_and_keeps_original(self):
        unrelated = self.covers / "big.jpg.tmp-cover"
        unrelated.write_bytes(b"keep")
        original = self.big.read_bytes()
        small_before = self.small.read_bytes()
        code, _ = run(str(self.covers), "--apply", "--originals", str(self.originals))
        self.assertEqual(code, 0)
        self.assertEqual((self.originals / "big.jpg").read_bytes(), original)
        self.assertLess(self.big.stat().st_size, len(original))
        self.assertEqual(size_of(self.big), (800, 1200))
        self.assertEqual(self.small.read_bytes(), small_before)
        self.assertFalse((self.originals / "small.jpg").exists())
        self.assertEqual(unrelated.read_bytes(), b"keep")
        self.assertEqual(
            sorted(p.name for p in self.covers.iterdir()),
            ["big.jpg", "big.jpg.tmp-cover", "small.jpg"],
        )

    def test_second_run_is_a_no_op_and_keeps_first_original(self):
        original = self.big.read_bytes()
        run(str(self.covers), "--apply", "--originals", str(self.originals))
        shrunk = self.big.read_bytes()
        code, output = run(str(self.covers), "--apply", "--originals", str(self.originals))
        self.assertEqual(code, 0)
        self.assertIn("shrunk 0", output)
        self.assertEqual(self.big.read_bytes(), shrunk)
        self.assertEqual((self.originals / "big.jpg").read_bytes(), original)

    def test_exif_rotation_is_applied_to_the_pixels(self):
        rotated = self.covers / "rotated.jpg"
        make_jpeg(rotated, 2400, 1600, orientation=6)  # displayed as 1600 x 2400
        run(str(self.covers), "--apply", "--originals", str(self.originals))
        self.assertEqual(size_of(rotated), (800, 1200))
        with Image.open(rotated) as img:
            self.assertNotIn(ORIENTATION_TAG, img.getexif())

    def test_cmyk_file_is_reported_and_left_alone(self):
        cmyk = self.covers / "cmyk.jpg"
        make_jpeg(cmyk, 1600, 2400, mode="CMYK")
        before = cmyk.read_bytes()
        code, output = run(str(self.covers), "--apply", "--originals", str(self.originals))
        self.assertEqual(code, 1)
        self.assertIn("cmyk.jpg: colour mode CMYK, skipped", output)
        self.assertEqual(cmyk.read_bytes(), before)

    def test_broken_file_is_reported(self):
        (self.covers / "broken.jpg").write_bytes(b"not an image")
        code, output = run(str(self.covers))
        self.assertEqual(code, 1)
        self.assertIn("broken.jpg: cannot read image", output)

    def test_recompress_preserves_color_sampling_and_stops_at_target_quality(self):
        detailed = self.covers / "detailed.jpg"
        img = Image.frombytes("RGB", (300, 450), os.urandom(300 * 450 * 3))
        img = img.resize((600, 900), Image.Resampling.NEAREST)
        img.save(detailed, "JPEG", quality=100, subsampling=0)
        before = detailed.read_bytes()
        code, _ = run(
            str(self.covers),
            "--recompress",
            "--quality",
            "95",
            "--min-saving-percent",
            "20",
            "--apply",
            "--originals",
            str(self.originals),
        )
        self.assertEqual(code, 0)
        self.assertLess(detailed.stat().st_size, len(before) * 0.8)
        self.assertEqual((self.originals / detailed.name).read_bytes(), before)
        with Image.open(detailed) as image:
            self.assertEqual(image.size, (600, 900))
            self.assertEqual(JpegImagePlugin.get_sampling(image), 0)
        compressed = detailed.read_bytes()
        run(
            str(self.covers),
            "--recompress",
            "--quality",
            "95",
            "--min-saving-percent",
            "20",
            "--apply",
            "--originals",
            str(self.originals),
        )
        self.assertEqual(detailed.read_bytes(), compressed)
        self.assertEqual((self.originals / detailed.name).read_bytes(), before)

    def test_recompress_leaves_coarser_fitting_jpeg_untouched(self):
        Image.new("RGB", (400, 600), "red").save(self.small, "JPEG", quality=85)
        before = self.small.read_bytes()
        code, _ = run(
            str(self.covers),
            "--recompress",
            "--quality",
            "95",
            "--apply",
            "--originals",
            str(self.originals),
        )
        self.assertEqual(code, 0)
        self.assertEqual(self.small.read_bytes(), before)
        self.assertFalse((self.originals / self.small.name).exists())

    def test_shared_table_is_checked_against_chroma_limits(self):
        # At quality 95, coefficient 53 allows 12 for luminance but only 10 for chroma.
        table = [1] * 64
        table[53] = 12
        image = Image.frombytes("RGB", (400, 600), os.urandom(400 * 600 * 3))
        image.save(self.small, "JPEG", qtables=[table])
        before = self.small.read_bytes()
        code, _ = run(
            str(self.covers),
            "--recompress",
            "--quality",
            "95",
            "--apply",
            "--originals",
            str(self.originals),
        )
        self.assertEqual(code, 0)
        self.assertEqual(self.small.read_bytes(), before)
        self.assertFalse((self.originals / self.small.name).exists())

    def test_unknown_sampling_never_falls_back_to_encoder_default(self):
        before = self.small.read_bytes()
        with patch.object(JpegImagePlugin, "get_sampling", return_value=-1):
            code, output = run(
                str(self.covers), "--recompress", "--apply", "--originals", str(self.originals)
            )
        self.assertEqual(code, 1)
        self.assertIn("small.jpg: could not re-encode", output)
        self.assertEqual(self.small.read_bytes(), before)
        self.assertFalse(self.originals.exists())

    def test_recompress_requires_both_savings_thresholds(self):
        make_jpeg(self.small, 60, 60)
        before = self.small.read_bytes()
        args = [str(self.covers), "--recompress", "--apply", "--originals", str(self.originals)]
        code, _ = run(*args, "--min-saving-percent", "99")
        self.assertEqual(code, 0)
        self.assertFalse(self.originals.exists())
        code, _ = run(*args)
        self.assertEqual(code, 0)
        self.assertEqual(self.small.read_bytes(), before)
        self.assertFalse((self.originals / self.small.name).exists())

    def test_non_jpeg_with_jpg_extension_is_not_converted(self):
        disguised = self.covers / "webp.jpg"
        Image.new("RGB", (1000, 1500), "blue").save(disguised, "WEBP")
        before = disguised.read_bytes()
        code, output = run(str(self.covers), "--apply", "--originals", str(self.originals))
        self.assertEqual(code, 0)
        self.assertIn("Non-JPEG files skipped: 1", output)
        self.assertEqual(disguised.read_bytes(), before)
        self.assertFalse((self.originals / disguised.name).exists())

    def test_apply_requires_originals(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
            run(str(self.covers), "--apply")
        self.assertEqual(raised.exception.code, 2)

    def test_originals_inside_covers_folder_is_refused(self):
        inside = self.covers / "originals"
        with contextlib.redirect_stderr(io.StringIO()):
            code, _ = run(str(self.covers), "--apply", "--originals", str(inside))
        self.assertEqual(code, 2)
        self.assertFalse(inside.exists())


if __name__ == "__main__":
    unittest.main()
