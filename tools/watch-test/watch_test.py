#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""WristVault watch-test: кодирование видео в .zvd + превью «как на часах».

Что делает:
  1) Кодирует входное видео в .zvd тем же энкодером и профилем T2, что
     использует сервер (240x160, 6 fps, 64 цвета/GOP, GOP=36, без дизеринга,
     с повышенной детализацией нижних 20% кадра).
  2) Декодирует получившийся .zvd обратно симулятором плеера с часов
     (палитры по GOP, BLOCK-ключи, дельты, PNG-ключи) и пишет превью-MP4:
     размер видео соответствует плееру T-Rex 3, fps берётся из .zvd.
     Звука нет — на часах его тоже нет, .zvd хранит только картинку.

Быстрый тест одного минутного куска (не кодировать всю серию):
    python watch_test.py video.mp4 --start 120 --duration 60

Только превью из уже готового .zvd (без кодирования):
    python watch_test.py --preview-from video-watch.zvd

Можно просто перетащить файл видео на encode_and_preview.bat (Windows)
или передать .zvd — тогда сразу сделается только превью.

Зависимости: numpy, Pillow, opencv-python  (см. install_deps.bat).
"""
from __future__ import annotations

import argparse
import io
import math
import os
import struct
import subprocess
import sys
from pathlib import Path

# Профиль T2 по умолчанию (должен совпадать с серверным энкодером).
DEF_FPS = 6
DEF_W = 240
DEF_H = 160
DEF_COLORS = 64
DEF_GOP = 36
DEF_MAX_RECTS = 520
DEF_DIFF_THRESH = 32.0
DEF_RESIDUE_PCT = 4.5
DEF_BLOCK_ERR = 20.0
DEF_SUBTITLE_BAND_PCT = 20
DEF_DITHER = "off"
KEY_RELATIVE_DELTAS = 1


def _reconfigure_stdout() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except Exception:
        pass


def ensure_deps():
    missing = []
    for mod, pip_name in (("numpy", "numpy"), ("PIL", "Pillow"), ("cv2", "opencv-python")):
        try:
            __import__(mod)
        except Exception:
            missing.append(pip_name)
    if missing:
        print("Не хватает библиотек: %s" % ", ".join(missing))
        print("Установите их одной командой:")
        print("    python -m pip install numpy Pillow opencv-python")
        print("(или запустите install_deps.bat рядом с этим скриптом)")
        sys.exit(2)


# --------------------------------------------------------------------------
# Заголовок ZVD4/ZVD5
# --------------------------------------------------------------------------

def palette565_to_888(values) -> "object":
    import numpy as np

    pal = np.zeros((len(values), 3), dtype=np.uint8)
    for i, v in enumerate(values):
        r5 = (v >> 11) & 31
        g6 = (v >> 5) & 63
        b5 = v & 31
        pal[i] = ((r5 << 3) | (r5 >> 2), (g6 << 2) | (g6 >> 4), (b5 << 3) | (b5 >> 2))
    return pal


def parse_header(data: bytes) -> dict:
    if len(data) < 24 or data[:3] != b"ZVD":
        raise ValueError("это не ZVD-файл (нет сигнатуры ZVD4/ZVD5)")
    if data[3:4] == b"6" and data[4] == 6:
        version = 6  # операции по канвасу, декодирует encoder/zvd6_encoder.py
    elif data[3:4] == b"5" and data[4] == 5:
        version = 5
    elif data[3:4] == b"4" and data[4] == 4:
        version = 4
    else:
        raise ValueError("неизвестная версия ZVD: %r" % data[3:5])
    fps = data[6]
    w, h = struct.unpack_from("<HH", data, 8)
    frames, = struct.unpack_from("<I", data, 12)
    max_rects, pal_count = struct.unpack_from("<HH", data, 16)
    max_chunk, = struct.unpack_from("<I", data, 20)
    header_size = 152 if version >= 5 else 24 + pal_count * 2
    pal565 = struct.unpack_from("<%dH" % pal_count, data, 24) if pal_count else ()
    return {
        "version": version,
        "key_relative_deltas": version == 6 or (version == 5 and bool(data[7] & KEY_RELATIVE_DELTAS)),
        "fps": fps,
        "w": w,
        "h": h,
        "frames": frames,
        "max_rects": max_rects,
        "pal_count": pal_count,
        "max_chunk": max_chunk,
        "header_size": header_size,
        "palette565": pal565,
    }


def header_of(path: Path) -> dict:
    with open(path, "rb") as f:
        return parse_header(f.read(256))


# --------------------------------------------------------------------------
# Декодер-превью: повторяет логику плеера на часах (utils/zvd.js + player.js)
# --------------------------------------------------------------------------

class ZvdPreviewDecoder:
    CHUNK_PNG = 0
    CHUNK_DELTA = 1
    CHUNK_BLOCK = 2
    CHUNK_EMPTY = 3
    CHUNK_PAN = 4
    CHUNK_INLINE_PNG = 5
    CHUNK_BLOCK_PAL = 6
    CHUNK_DELTA_RC = 7   # 1.2.4: дельта на range-кодере
    CHUNK_KEY_RC = 8     # 1.2.4: полный ключ на range-кодере

    def __init__(self, path):
        import numpy as np

        self.path = Path(path)
        self.data = self.path.read_bytes()
        hdr = parse_header(self.data)
        self.version = hdr["version"]
        self.key_relative_deltas = hdr["key_relative_deltas"]
        self.fps = hdr["fps"] or 6
        self.w = hdr["w"]
        self.h = hdr["h"]
        self.frames = hdr["frames"]
        self.max_rects = hdr["max_rects"]
        self.max_chunk = hdr["max_chunk"]
        self.header_size = hdr["header_size"]
        self.palette = palette565_to_888(hdr["palette565"])
        self.base = np.zeros((self.h, self.w), dtype=np.uint8)
        self.png_base = None
        # префикс для внешних PNG-ключей старых ZVD4 (имя_без_расширения)
        self.sidecar_prefix = str(self.path.with_suffix(""))

    # -- вспомогательные ----------------------------------------------------
    def _palette_header(self, p: bytes, off: int = 0):
        """[u16 count][count * u16 RGB565]; count=0 — палитра не меняется."""
        if off + 2 > len(p):
            raise ValueError("битый заголовок палитры в ключевом чанке")
        count, = struct.unpack_from("<H", p, off)
        body_off = off + 2 + count * 2
        if count > 0:
            values = struct.unpack_from("<%dH" % count, p, off + 2)
            self.palette = palette565_to_888(values)
        return body_off

    def _rgb_to_indices(self, rgb):
        import numpy as np
        from PIL import Image

        if rgb.shape[0] != self.h or rgb.shape[1] != self.w:
            # мягкий ключ в половинном разрешении: часы растягивают его на
            # весь кадр; в превью — nearest, чтобы честно показать пиксели
            rgb = np.asarray(Image.fromarray(rgb).resize((self.w, self.h), Image.NEAREST))
        flat = rgb.reshape(-1, 3)
        uniq, inverse = np.unique(flat, axis=0, return_inverse=True)
        inverse = np.asarray(inverse).reshape(-1)
        pal = self.palette
        lut = {}
        for i, c in enumerate(pal.tolist()):
            lut.setdefault(tuple(c), i)
        out = np.zeros(len(uniq), dtype=np.uint8)
        missing = []
        for i, c in enumerate(uniq.tolist()):
            j = lut.get(tuple(c))
            if j is None:
                missing.append(i)
            else:
                out[i] = j
        if missing:
            m = np.array([uniq[i] for i in missing], dtype=np.int32)
            d = ((m[:, None, :] - pal[None, :, :].astype(np.int32)) ** 2).sum(axis=2)
            out[np.array(missing)] = np.argmin(d, axis=1).astype(np.uint8)
        return out[inverse].reshape(self.h, self.w)

    def _load_sidecar(self, idx: int):
        import numpy as np
        from PIL import Image

        for cand in (
            "%s_kf%03d.png" % (self.sidecar_prefix, idx),
            "%s_kf%02d.png" % (self.sidecar_prefix, idx),
            "%s_kf%d.png" % (self.sidecar_prefix, idx),
        ):
            if os.path.exists(cand):
                return np.asarray(Image.open(cand).convert("RGB"))
        raise FileNotFoundError(
            "нет внешнего PNG-ключа %s (нужен рядом с .zvd)" % cand
        )

    def _rc(self):
        """zvd_rc.py лежит рядом с энкодером (ищем так же, как сам энкодер)."""
        mod = getattr(self, "_rc_mod", None)
        if mod is None:
            sys.path.insert(0, str(find_encoder().parent))
            import zvd_rc  # type: ignore

            mod = self._rc_mod = zvd_rc
        return mod

    def _apply_delta_rc(self, p: bytes) -> None:
        for x, y, w, h, c in self._rc().decode_delta_rc(p, self.w, self.h):
            self.base[y: y + h, x: x + w] = c

    def _apply_key_rc(self, p: bytes, off: int) -> None:
        img, _runs = self._rc().decode_key_rc(p[off:], self.w, self.h)
        if self.key_relative_deltas:
            self.png_base = self.palette[img].copy()
            self.base.fill(255)
        else:
            self.base[:, :] = img

    def _apply_delta(self, p: bytes, off: int = 0) -> None:
        import numpy as np  # noqa: F401  (нужен для типов ниже)

        if off >= len(p):
            return
        q = off + 1  # p[off] — число регионов
        n_regions = p[off]
        for _ in range(n_regions):
            if q + 8 > len(p):
                break
            bx, by, bw, bh = struct.unpack_from("<HHHH", p, q)
            q += 8
            pos = 0
            total = bw * bh
            while q + 1 < len(p):
                skip = p[q]
                cnt = p[q + 1]
                q += 2
                if skip == 255:
                    break
                pos += skip
                if cnt == 0:
                    continue
                if pos >= total:
                    break
                c = p[q]
                q += 1
                px = pos
                remaining = cnt
                while remaining > 0:
                    col = px % bw
                    line = min(bw - col, remaining)
                    row = by + (px - col) // bw
                    self.base[row, bx + col: bx + col + line] = c
                    px += line
                    remaining -= line
                pos = px

    def _apply_block(self, p: bytes, off: int = 0) -> None:
        if off + 2 > len(p):
            return
        cw = p[off]
        ch = p[off + 1]
        if cw < 1 or ch < 1:
            return
        cols = self.w // cw
        rows = self.h // ch
        if cols < 1 or rows < 1:
            return
        total = cols * rows
        q = off + 2
        pos = 0
        while pos < total and q + 1 < len(p):
            cnt = p[q]
            c = p[q + 1]
            q += 2
            if cnt == 0:
                continue
            px = pos
            remaining = cnt
            while remaining > 0:
                col = px % cols
                line = min(cols - col, remaining)
                row = (px - col) // cols
                y0 = row * ch
                x0 = col * cw
                self.base[y0: y0 + ch, x0: x0 + line * cw] = c
                px += line
                remaining -= line
            pos = px

    def _apply_segmented_key(self, p: bytes, off: int = 0) -> None:
        """Ключ как на часах: в overlay-режиме это картинка базового слоя, дельты
        ложатся поверх прозрачного слоя (255); ключ сбрасывает наложения."""
        if not self.key_relative_deltas:
            self._apply_segmented(p, off)
            return
        self.base.fill(0)
        self._apply_segmented(p, off)
        self.png_base = self.palette[self.base].copy()
        self.base.fill(255)

    def _apply_segmented(self, p: bytes, off: int = 0) -> None:
        """Полный ключ ZVD-5 без картинок: [0][ub][u16 split] + ops верха
        (сетка ub x ub) + ops полосы субтитров (по пикселю). Как на часах."""
        ub = p[off + 1]
        split = p[off + 2] | (p[off + 3] << 8)
        w, h = self.w, self.h
        if ub < 1 or w % ub or split % ub or split > h:
            return
        q = off + 4
        cols = w // ub
        up_total = cols * (split // ub)
        pos = 0
        while pos < up_total and q + 1 < len(p):
            cnt, c = p[q], p[q + 1]
            q += 2
            left = cnt
            while left > 0 and pos < up_total:
                col = pos % cols
                row = pos // cols
                line = min(cols - col, left)
                self.base[row * ub:(row + 1) * ub, col * ub:(col + line) * ub] = c
                pos += line
                left -= line
        band_total = w * (h - split)
        pos = 0
        while pos < band_total and q + 1 < len(p):
            cnt, c = p[q], p[q + 1]
            q += 2
            left = cnt
            while left > 0 and pos < band_total:
                col = pos % w
                row = pos // w
                line = min(w - col, left)
                self.base[split + row, col:col + line] = c
                pos += line
                left -= line

    # -- главный цикл ---------------------------------------------------------
    def frames_rgb(self):
        """Генератор RGB-кадров (h, w, 3) uint8 — индексы, развёрнутые палитрой."""
        import numpy as np
        from PIL import Image

        if self.version == 6:
            # ZVD-6: тот же эталонный декодер, которым энкодер проверяет себя
            sys.path.insert(0, str(find_encoder().parent))
            import zvd6_encoder as z6
            for _, canvas, _ in z6.iter_frames(self.data):
                yield z6.LUT565[canvas]
            return

        data = self.data
        pos = self.header_size
        n = len(data)
        while pos + 4 <= n:
            ctype = data[pos]
            size = data[pos + 1] | (data[pos + 2] << 8) | (data[pos + 3] << 16)
            p = data[pos + 4: pos + 4 + size]
            pos += 4 + size

            if ctype == self.CHUNK_PNG:
                idx, = struct.unpack_from("<H", p, 0)
                self.base = self._rgb_to_indices(self._load_sidecar(idx))
            elif ctype == self.CHUNK_INLINE_PNG:
                off = 0
                if self.version >= 5:
                    off = self._palette_header(p, 0)
                png_len, = struct.unpack_from("<I", p, off)
                png = p[off + 4: off + 4 + png_len]
                rgb = np.asarray(Image.open(io.BytesIO(png)).convert("RGB"))
                if self.key_relative_deltas:
                    if rgb.shape[:2] != (self.h, self.w):
                        rgb = np.asarray(Image.fromarray(rgb).resize((self.w, self.h), Image.NEAREST))
                    self.png_base = rgb
                    self.base.fill(255)
                else:
                    self.base = self._rgb_to_indices(rgb)
            elif ctype == self.CHUNK_PAN:
                png_idx, png_w, png_h, vx, vy = struct.unpack_from("<HHHHH", p, 0)
                vx = vx - 0x10000 if vx >= 0x8000 else vx
                vy = vy - 0x10000 if vy >= 0x8000 else vy
                wide = self._load_sidecar(png_idx)
                crop = wide[vy: vy + self.h, vx: vx + self.w]
                self.base = self._rgb_to_indices(crop)
                if len(p) > 10:
                    self._apply_delta(p, 10)
            elif ctype == self.CHUNK_BLOCK_PAL:
                off = self._palette_header(p, 0)
                if off < len(p) and p[off] == 0:
                    self._apply_segmented_key(p, off)  # полный ключ без картинок (ZVD-5)
                else:
                    self._apply_block(p, off)
            elif ctype == self.CHUNK_KEY_RC:
                off = self._palette_header(p, 0)
                self._apply_key_rc(p, off)
            elif ctype == self.CHUNK_DELTA_RC:
                if self.key_relative_deltas:
                    self.base.fill(255)
                self._apply_delta_rc(p)
            elif ctype == self.CHUNK_BLOCK:
                self._apply_block(p, 0)
            elif ctype == self.CHUNK_DELTA:
                if self.key_relative_deltas:
                    self.base.fill(255)
                self._apply_delta(p, 0)
            elif ctype == self.CHUNK_EMPTY:
                pass
            else:
                raise ValueError("неизвестный тип чанка ZVD: %d" % ctype)

            if self.key_relative_deltas:
                if self.png_base is None:
                    raise ValueError("кадр ZVD без PNG-ключа")
                rgb = self.png_base.copy()
                overlay = self.base != 255
                rgb[overlay] = self.palette[self.base[overlay]]
                yield rgb
            else:
                yield self.palette[self.base]


def preview_dimensions(width: int, height: int, scale: int | None, round_fit: bool) -> tuple[int, int]:
    if scale is None:
        factor = min(2, 476 / math.hypot(width, height)) if round_fit else 2
    else:
        factor = scale
    # MP4 encoders require even dimensions. Use the same scale as the watch.
    return tuple(max(2, 2 * int(value * factor / 2 + 0.5)) for value in (width, height))


def write_preview(zvd_path: Path, out_mp4: Path, scale: int | None = None, fps_override: int = 0,
                  poster_path: Path | None = None) -> int:
    """Декодирует .zvd в MP4-превью с размером видео как на часах."""
    import cv2

    dec = ZvdPreviewDecoder(zvd_path)
    fps = fps_override or dec.fps or 6
    out_w, out_h = preview_dimensions(dec.w, dec.h, scale, dec.key_relative_deltas)
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(str(out_mp4), fourcc, float(fps), (out_w, out_h))
    if not writer.isOpened():
        raise RuntimeError(
            "не удалось создать превью-MP4 ( кодек mp4v недоступен в вашем OpenCV). "
            "Попробуйте пакет opencv-python (не headless)."
        )
    poster_at = dec.frames // 2 if dec.frames else -1
    count = 0
    try:
        for rgb in dec.frames_rgb():
            big = cv2.resize(rgb, (out_w, out_h), interpolation=cv2.INTER_NEAREST_EXACT)
            bgr = cv2.cvtColor(big, cv2.COLOR_RGB2BGR)
            writer.write(bgr)
            if poster_path is not None and count == poster_at:
                cv2.imwrite(str(poster_path), bgr)
            count += 1
            if count % 300 == 0:
                print("     превью: %d/%d кадров" % (count, dec.frames))
    finally:
        writer.release()
    return count


# --------------------------------------------------------------------------
# Кодирование (подпроцессом — тот же энкодер, что на сервере)
# --------------------------------------------------------------------------

def find_encoder() -> Path:
    here = Path(__file__).resolve().parent
    candidates = [
        here / "encoder" / "zvd6_encoder.py",                # автономный набор watch-test/
        here.parent / "encoder" / "zvd6_encoder.py",         # tools/watch-test в репозитории
        here.parent.parent / "encoder" / "zvd6_encoder.py",  # .../tools/watch-test от корня репо
        Path.cwd() / "encoder" / "zvd6_encoder.py",
    ]
    for cand in candidates:
        if cand.exists():
            return cand
    raise FileNotFoundError(
        "не найден энкодер zvd6_encoder.py. Искал:\n  "
        + "\n  ".join(str(c) for c in candidates)
    )


def run_encode(input_path: Path, out_prefix: Path, args) -> None:
    encoder = find_encoder()
    cmd = [
        sys.executable, str(encoder), str(input_path),
        "-o", str(out_prefix),
        "--fps", str(args.fps),
        "--w", str(args.width),
        "--h", str(args.height),
        "--colors", str(args.colors),
        "--gop", str(args.gop),
        "--dither", args.dither,
        "--max-rects", str(args.max_rects),
        "--diff-thresh", str(args.diff_thresh),
        "--residue-pct", str(args.residue_pct),
        "--block-err", str(args.block_err),
        "--subtitle-band-pct", str(args.subtitle_band_pct),
    ]
    cmd += ["--ops", str(args.ops), "--burst", str(args.burst)]
    if args.exact_keys:
        cmd.append("--exact-keys")
    if args.limit:
        cmd += ["--limit", str(args.limit)]
    actual = str(Path(out_prefix).with_suffix("")) + ".zvd"
    print("Кодирую: %s" % input_path)
    print("  -> %s" % actual)
    subprocess.run(cmd, check=True)


def make_segment(src: Path, dst: Path, start: float, duration: float) -> None:
    """Вырезает кусок [start, start+duration) во временный MP4 для энкодера."""
    import cv2

    cap = cv2.VideoCapture(str(src))
    if not cap.isOpened():
        raise RuntimeError("не могу открыть видео: %s" % src)
    fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(str(dst), fourcc, float(fps), (w, h))
    if not writer.isOpened():
        cap.release()
        raise RuntimeError("не удалось создать временный сегмент (кодек mp4v)")
    cap.set(cv2.CAP_PROP_POS_FRAMES, int(start * fps))
    need = int(duration * fps) if duration > 0 else None
    written = 0
    try:
        while need is None or written < need:
            ok, frame = cap.read()
            if not ok:
                break
            writer.write(frame)
            written += 1
    finally:
        writer.release()
        cap.release()
    if written == 0:
        raise RuntimeError(
            "сегмент пуст: --start %.1f c за концом файла? длительность видео "
            "меньше, чем вы указали" % start
        )
    print("  сегмент: %.1f c + %.1f c (%d исходных кадров)" % (start, duration, written))


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description="WristVault: закодировать видео в .zvd и показать превью «как на часах»"
    )
    ap.add_argument("input", nargs="?", help="видео (.mp4/.mkv/.avi/.gif) или готовый .zvd")
    ap.add_argument("--preview-from", metavar="ZVD",
                    help="только превью из готового .zvd, без кодирования")
    ap.add_argument("--start", type=float, default=0.0, help="начало куска, секунды (для быстрого теста)")
    ap.add_argument("--duration", type=float, default=0.0, help="длительность куска, секунды; 0 = до конца")
    ap.add_argument("--out-dir", help="куда складывать .zvd и превью (по умолчанию — папка видео)")
    ap.add_argument("--out-prefix", help="префикс выходных файлов (по умолчанию <имя>-watch рядом с видео)")
    ap.add_argument("--no-preview", action="store_true", help="не делать превью-MP4")
    ap.add_argument("--scale", type=int, choices=[1, 2, 3, 4],
                    help="увеличение превью (по умолчанию размер видео на часах)")
    ap.add_argument("--preview-fps", type=int, default=0,
                    help="fps превью-MP4; 0 = fps из .zvd (обычно 6)")
    ap.add_argument("--keep-segment", action="store_true", help="не удалять временный сегмент")
    # параметры профиля энкодера (по умолчанию — серверный T2)
    ap.add_argument("--fps", type=int, default=DEF_FPS)
    ap.add_argument("--width", type=int, default=DEF_W)
    ap.add_argument("--height", type=int, default=DEF_H)
    ap.add_argument("--colors", type=int, default=DEF_COLORS, choices=[2, 4, 8, 16, 32, 48, 64])
    ap.add_argument("--gop", type=int, default=DEF_GOP)
    ap.add_argument("--max-rects", type=int, default=DEF_MAX_RECTS)
    ap.add_argument("--diff-thresh", type=float, default=DEF_DIFF_THRESH)
    ap.add_argument("--residue-pct", type=float, default=DEF_RESIDUE_PCT)
    ap.add_argument("--block-err", type=float, default=DEF_BLOCK_ERR)
    ap.add_argument("--subtitle-band-pct", type=int, default=DEF_SUBTITLE_BAND_PCT,
                    help="высота полосы субтитров в процентах кадра (0 — выключить)")
    ap.add_argument("--dither", choices=["off", "fs", "bayer"], default=DEF_DITHER)
    ap.add_argument("--exact-keys", action="store_true", help="точные RGB-ключи (качественнее, больше файл)")
    ap.add_argument("--limit", type=int, default=0, help="закодировать только первые N кадров")
    ap.add_argument("--ops", type=int, default=450,
                   help="ZVD-6: заливок канваса на кадр — нагрузка на часы (по умолчанию 450)")
    ap.add_argument("--burst", type=float, default=4.0,
                   help="ZVD-6: разовый всплеск бюджета на смену сцены, в кадрах (по умолчанию 4)")
    return ap


def preview_only(zvd_path: Path, args) -> Path:
    if args.out_prefix:
        out_mp4 = Path(args.out_prefix).with_suffix("") .parent / (Path(args.out_prefix).stem + ".preview.mp4")
        out_mp4 = Path(str(args.out_prefix) + ".preview.mp4")
    elif args.out_dir:
        out_mp4 = Path(args.out_dir) / (zvd_path.stem + ".preview.mp4")
    else:
        out_mp4 = zvd_path.with_name(zvd_path.stem + ".preview.mp4")
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    poster = out_mp4.with_suffix(".poster.png")
    print("Делаю превью из %s" % zvd_path)
    n = write_preview(zvd_path, out_mp4, scale=args.scale,
                      fps_override=args.preview_fps, poster_path=poster)
    print("Готово: %d кадров -> %s" % (n, out_mp4))
    print("Постер среднего кадра: %s" % poster)
    return out_mp4


def main() -> int:
    _reconfigure_stdout()
    args = build_parser().parse_args()
    ensure_deps()

    # Режим «только превью» из готового .zvd
    if args.preview_from:
        zvd = Path(args.preview_from)
        if not zvd.exists():
            print("Файл не найден: %s" % zvd)
            return 2
        preview_only(zvd, args)
        return 0

    if not args.input:
        build_parser().print_help()
        print("\nПример быстрого теста на 1 минуту с 2-й минуты:")
        print("    python watch_test.py video.mp4 --start 120 --duration 60")
        return 2

    src = Path(args.input)
    if not src.exists():
        print("Файл не найден: %s" % src)
        return 2

    # Перетащили .zvd — сразу превью
    if src.suffix.lower() == ".zvd":
        preview_only(src, args)
        return 0

    if args.out_prefix:
        out_prefix = Path(args.out_prefix).with_suffix("")
        out_dir = out_prefix.parent
    else:
        out_dir = Path(args.out_dir) if args.out_dir else src.parent
        out_prefix = out_dir / (src.stem + "-watch")
    out_dir.mkdir(parents=True, exist_ok=True)
    zvd_path = Path(str(out_prefix) + ".zvd")
    preview_path = Path(str(out_prefix) + ".preview.mp4")
    poster_path = Path(str(out_prefix) + ".poster.png")

    segment_path = None
    encode_src = src
    try:
        if args.start > 0 or args.duration > 0:
            if src.suffix.lower() == ".gif":
                print("Предупреждение: --start/--duration для GIF игнорируются")
            else:
                segment_path = out_dir / (src.stem + ".segment.mp4")
                make_segment(src, segment_path, args.start, args.duration)
                encode_src = segment_path

        run_encode(encode_src, out_prefix, args)

        hdr = header_of(zvd_path)
        size_mib = zvd_path.stat().st_size / 1048576.0
        dur_min = (hdr["frames"] / hdr["fps"] / 60.0) if hdr["fps"] else 0.0
        per_min = size_mib / dur_min if dur_min > 0 else 0.0
        print("\n=== Итог кодирования ===")
        print("  файл:      %s" % zvd_path)
        print("  размер:    %.2f MiB (%.2f MiB/мин видео)" % (size_mib, per_min))
        print("  кадры:     %d, %.1f fps, %.1f мин" % (hdr["frames"], hdr["fps"], dur_min))
        print("  maxRects:  %d, maxChunk: %d байт" % (hdr["max_rects"], hdr["max_chunk"]))

        if not args.no_preview:
            size = preview_dimensions(hdr["w"], hdr["h"], args.scale, hdr["key_relative_deltas"])
            print("\nДелаю превью (%dx%d)... " % size)
            n = write_preview(zvd_path, preview_path, scale=args.scale,
                              fps_override=args.preview_fps, poster_path=poster_path)
            print("  превью: %s (%d кадров)" % (preview_path, n))
            print("  постер среднего кадра: %s" % poster_path)

        print("\nГотово. %s можно загружать на сервер/часы, превью покажет качество." % zvd_path.name)
        return 0
    finally:
        if segment_path is not None and not args.keep_segment:
            try:
                segment_path.unlink(missing_ok=True)
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
