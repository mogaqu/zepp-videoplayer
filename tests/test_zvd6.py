"""ZVD-6: энкодер, эталонный декодер, бюджет операций, снимки перемотки, сервер."""
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))
sys.path.insert(0, str(ROOT / "encoder"))

import gen_zvd6_fixture as gen  # noqa: E402
import zvd6_encoder as z6  # noqa: E402
from server.app.zvd import ZvdFormatError, inspect_zvd  # noqa: E402


class Zvd6Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.path = Path(cls.tmp.name) / "sample.zvd"
        cls.frames = gen.synthetic_frames()
        cls.stats = gen.encode(cls.frames, cls.path)
        cls.data = cls.path.read_bytes()

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_snapshots_equal_sequential_playback(self):
        # перемотка на любой снимок даёт ровно ту же картинку, что показ подряд
        count = sum(1 for _ in z6.iter_frames(self.data, verify_snaps=True))
        self.assertEqual(count, len(self.frames))
        self.assertEqual(z6.read_header(self.data)["snaps"], 6)

    def test_budget_is_respected(self):
        ops = [n for _, _, n in z6.iter_frames(self.data)]
        budget = self.stats["opsBudget"]
        self.assertEqual(ops[0], 0)  # кадр 0 живёт в снимке
        self.assertLessEqual(max(ops), int(budget * 4.0))      # всплеск на смене сцены
        calm = sorted(ops)[: len(ops) - 4]
        self.assertLessEqual(max(calm), budget * 2)            # бюджет + перенос

    def test_static_scene_converges_and_goes_quiet(self):
        still = [self.frames[5]] * 16
        path = Path(self.tmp.name) / "still.zvd"
        gen.encode(still, path, gop=16)  # одна группа палитры на весь ролик
        ops = [n for _, _, n in z6.iter_frames(path.read_bytes())]
        self.assertEqual(sum(ops), 0)  # неподвижная картинка не стоит ни одной заливки

    def test_closed_loop_tracks_source(self):
        # экран часов не уплывает от исходника: ошибка ограничена на всех кадрах
        for (_, canvas, _), src in zip(z6.iter_frames(self.data), self.frames):
            shown = z6.LUT565[canvas].astype(np.float32)
            ref = np.asarray(src, dtype=np.float32)
            psnr = 10 * np.log10(65025.0 / max(float(((shown - ref) ** 2).mean()), 1e-6))
            self.assertGreater(psnr, 17.0)

    def test_server_accepts_and_reports(self):
        meta = inspect_zvd(self.path)
        self.assertEqual(meta["version"], 6)
        self.assertEqual(meta["frames"], len(self.frames))
        self.assertEqual(meta["seekPoints"], 6)
        self.assertEqual(meta["opsBudget"], 40)
        self.assertEqual(len(meta["sha256"]), 64)

    def _first_ops_chunk(self):
        for ctype, off, size, _ in z6.iter_chunks(self.data):
            if ctype == z6.CHUNK_OPS and size > 1 + self.data[off] * 3 + 6:
                return off + 1 + self.data[off] * 3
        self.fail("no frame with operations")

    def test_server_rejects_out_of_frame_rectangle(self):
        body = self._first_ops_chunk()
        bad = bytearray(self.data)
        bad[body + 3] = 250  # x первой заливки — за правым краем кадра
        path = Path(self.tmp.name) / "bad.zvd"
        path.write_bytes(bytes(bad))
        with self.assertRaises(ZvdFormatError):
            inspect_zvd(path)
        with self.assertRaises(ValueError):
            list(z6.iter_frames(bytes(bad)))

    def test_server_rejects_truncated_and_reordered(self):
        path = Path(self.tmp.name) / "cut.zvd"
        path.write_bytes(self.data[: len(self.data) - 5])
        with self.assertRaises(ZvdFormatError):
            inspect_zvd(path)
        bad = bytearray(self.data)
        bad[28] ^= 1  # snapCount в заголовке
        path.write_bytes(bytes(bad))
        with self.assertRaises(ZvdFormatError):
            inspect_zvd(path)

    def test_op_stream_roundtrip(self):
        rng = np.random.default_rng(1)
        img = rng.integers(0, 5, size=(40, 60))
        x, y, w, h, c, _ = z6.extract_rects(img, np.ones(img.shape, dtype=bool))
        for wide in (False, True):
            buf = z6.pack_ops(x, y, w, h, c, wide=wide)
            canvas = np.full(img.shape, 99, dtype=np.uint16)
            self.assertEqual(z6.apply_ops(buf, 0, len(buf), canvas, np.arange(5, dtype=np.uint16), wide), len(x))
            self.assertTrue(np.array_equal(canvas, img))


if __name__ == "__main__":
    unittest.main()
