#!/usr/bin/env python3
"""PSNR любого .zvd (ZVD-4/5/6) относительно исходника + кадры для сравнения.

    python tools/bench/quality.py source.mp4 file.zvd [--shots 30,90 --out-dir shots]
"""
import argparse
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "encoder"))
sys.path.insert(0, str(ROOT / "tools" / "watch-test"))
import zvd5_stream_encoder as s5  # noqa: E402
import zvd6_encoder as z6  # noqa: E402


def decoded_frames(path: Path):
    data = path.read_bytes()
    if data[:4] == b"ZVD6":
        for _, canvas, _ in z6.iter_frames(data):
            yield z6.LUT565[canvas]
    else:
        import watch_test
        for rgb in watch_test.ZvdPreviewDecoder(path).frames_rgb():
            yield np.asarray(rgb)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("zvd")
    ap.add_argument("--shots", default="")
    ap.add_argument("--out-dir", default="")
    ap.add_argument("--tag", default="")
    a = ap.parse_args()
    data = Path(a.zvd).read_bytes()
    fps, w, h = data[6], data[8] | (data[9] << 8), data[10] | (data[11] << 8)
    args = SimpleNamespace(fps=fps, limit=0, keep_subs=True, subs_lift=0, subs_trim=0, sharp=False,
                           subtitle_band_pct=20)
    shots = {int(v) for v in a.shots.split(",") if v}
    psnr, band = [], []
    y0 = h * 80 // 100
    for i, (src, dec) in enumerate(zip(s5.fitted_frames(a.source, args, w, h), decoded_frames(Path(a.zvd)))):
        ref = np.asarray(src.convert("RGB"), dtype=np.float32)
        out = dec.astype(np.float32)
        psnr.append(10 * np.log10(65025.0 / max(float(((ref - out) ** 2).mean()), 1e-6)))
        band.append(10 * np.log10(65025.0 / max(float(((ref[y0:] - out[y0:]) ** 2).mean()), 1e-6)))
        if i in shots and a.out_dir:
            from PIL import Image
            Path(a.out_dir).mkdir(parents=True, exist_ok=True)
            Image.fromarray(dec.astype(np.uint8)).save(Path(a.out_dir) / ("f%03d-%s.png" % (i, a.tag)))
            Image.fromarray(ref.astype(np.uint8)).save(Path(a.out_dir) / ("f%03d-src.png" % i))
    print("%s: frames %d, PSNR %.2f dB (worst 5%%: %.2f), subtitle band %.2f dB, size %d B"
          % (Path(a.zvd).name, len(psnr), np.mean(psnr), np.percentile(psnr, 5), np.mean(band), len(data)))


if __name__ == "__main__":
    main()
