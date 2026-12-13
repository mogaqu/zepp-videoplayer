#!/usr/bin/env python3
"""Фикстура ZVD-6 для JS-тестов плеера: маленький синтетический ролик и
контрольные суммы канваса после каждого кадра (эталонный декодер Python).

    python tests/gen_zvd6_fixture.py
"""
import json
import sys
import zlib
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "encoder"))
import zvd5_stream_encoder as s5  # noqa: E402
import zvd6_encoder as z6  # noqa: E402

FIXTURES = ROOT / "cool-project" / "tests" / "fixtures"


def synthetic_frames(count=48, w=64, h=48):
    """Градиент, движущийся квадрат, смена сцены на кадре 20, «субтитры» внизу."""
    yy, xx = np.mgrid[0:h, 0:w]
    frames = []
    for i in range(count):
        if i < 20:
            rgb = np.stack([xx * 3, yy * 4, np.full_like(xx, 90)], -1)
        else:
            rgb = np.stack([np.full_like(xx, 200), 255 - xx * 3, yy * 5], -1)
        rgb = rgb.clip(0, 255).astype(np.uint8)
        bx = 4 + (i * 3) % (w - 16)
        rgb[10:22, bx:bx + 12] = (240, 240, 60) if i % 2 else (30, 60, 220)
        if (i // 12) % 2 == 0:  # строка «текста» в полосе субтитров
            rgb[h - 6:h - 3, 6 + (i // 12) * 4:w - 6:3] = 255
        frames.append(Image.fromarray(rgb))
    return frames


def encoder_args(**over):
    base = dict(ops=40, burst=4.0, snap_sec=2.0, thresh=9.0, band_weight=10.0,
                subtitle_band_pct=20, keep_subs=True, subs_lift=0)
    base.update(over)
    return SimpleNamespace(**base)


def encode(frames, path, fps=4, colors=16, gop=12, **over):
    args = encoder_args(**over)
    w, h = frames[0].size
    enc = z6.Encoder6(Path(path), w, h, fps, args)
    band = s5.subtitle_start(h, args)
    for group, is_cut in z6.frame_groups(iter(frames), gop):
        _, pal565 = s5.build_local_palette(group, colors, 3, detail_start=band)
        enc.set_palette(pal565)
        for number, img in enumerate(group):
            enc.add_frame(img, cut=is_cut and number == 0)
    return enc.finish()


def main():
    FIXTURES.mkdir(parents=True, exist_ok=True)
    path = FIXTURES / "zvd6-sample.zvd"
    stats = encode(synthetic_frames(), path)
    data = path.read_bytes()
    crc, ops = [], []
    for _, canvas, count in z6.iter_frames(data, verify_snaps=True):
        crc.append(zlib.crc32(canvas.astype("<u2").tobytes()))
        ops.append(count)
    hdr = z6.read_header(data)
    (FIXTURES / "zvd6-sample.json").write_text(json.dumps({
        "w": hdr["w"], "h": hdr["h"], "fps": hdr["fps"], "frames": hdr["frames"],
        "snapEvery": hdr["snapEvery"], "opsBudget": hdr["opsBudget"], "crc": crc, "ops": ops,
    }), encoding="utf-8")
    print("fixture: %d bytes, %d frames, ops mean %.0f max %d" % (len(data), hdr["frames"], stats["opsMean"], stats["opsMax"]))


if __name__ == "__main__":
    main()
