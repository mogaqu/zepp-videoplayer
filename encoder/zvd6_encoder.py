#!/usr/bin/env python3
"""
zvd6_encoder.py — потоковый MP4 -> ZVD-6 («операции по канвасу с бюджетом»).

Зачем новый формат
------------------
ZVD-5 на живом видео почти каждый кадр писал полным ключом: 2000–7000
прямоугольников + range-декодер на JS. Часы тратят время на КАЖДЫЙ вызов
canvas.drawRect / setProperty, поэтому выходило ~0.5 кадра в секунду.

ZVD-6 устроен иначе:

  * Канвас часов — постоянный растр. Каждый кадр — это список заливок
    «прямоугольник (x, y, w, h) цветом c», которые рисуются ПОВЕРХ того, что
    уже на экране. Никаких виджетов-оверлеев, никаких картинок и файлов.
  * Энкодер ведёт точную копию канваса часов (замкнутый контур) и для каждого
    кадра выбирает те заливки, которые сильнее всего уменьшают ошибку
    относительно исходного кадра. Что не влезло в бюджет — дорисуется в
    следующих кадрах само (ошибка никуда не девается, пока её не закрасили).
  * Жёсткий бюджет операций: --ops на кадр (спокойный кадр может оставить
    следующему до одного бюджета), а кадр смены сцены получает разовый
    всплеск --burst бюджетов, чтобы новая сцена появилась сразу цельной.
    Нагрузка на часы предсказуема, и её задаёт ОДНА ручка.
  * Когда изменилось слишком много (смена сцены, панорама), кадр сначала
    кладётся крупной мозаикой 16/8/4 px, а потом доводится до резкости —
    как в прогрессивном JPEG. Выбор «мозаика или точные полосы» делается по
    Лагранжу: максимум выигрыша по ошибке на одну операцию.
  * Поток байтовый: 3 байта на операцию, без битовых кодеров. Декодер на
    часах — один короткий цикл.
  * Перемотка: раз в --snap-sec секунд в файл кладётся снимок канваса (SNAP).
    При обычном показе он пропускается, не читая (0 мс), при перемотке
    рисуется вместо кадра. В конце файла — индекс снимков.

Контейнер (заголовок 152 байта, как у ZVD-5; little-endian)
-----------------------------------------------------------
   0  'ZVD6'            4  u8 = 6           5  u8 = 1
   6  u8 fps            7  u8 flags = 0
   8  u16 w            10  u16 h           12  u32 frames
  16  u16 0 (пул виджетов не нужен)        18  u16 0
  20  u32 maxChunk
  24  u32 indexPos (смещение чанка INDEX)  28  u32 snapCount
  32  u16 opsBudget    34  u16 maxFrameOps 36  u16 snapEveryFrames
  38  u16 maxSnapOps   40..151 нули

Чанк: [u8 type][u24 size][payload]
   3  EMPTY  — кадр без изменений (size 0)
   9  OPS    — кадр: [u8 nPal][nPal * (u8 slot, u16 rgb565)] + поток операций
  10  SNAP   — НЕ кадр: состояние канваса ПОСЛЕ следующего за ним кадра
               (тот кадр всегда несёт полную палитру — её берёт перемотка).
               [u16 nCol][nCol * u16 rgb565] + поток операций
               (при nCol > 256 индекс цвета двухбайтовый)
  11  INDEX  — НЕ кадр: snapCount * (u32 frame, u32 pos чанка SNAP)

Поток операций: группы [u8 y][u8 h][u8 n], затем n раз [u8 x][u8 w][u8 c]
(в SNAP с nCol > 256: [u8 x][u8 w][u16 c]). Порядок = порядок рисования.
"""
from __future__ import annotations

import argparse
import json
import struct
import sys
import time
from pathlib import Path

import numpy as np

try:
    import zvd5_stream_encoder as s5
except ModuleNotFoundError:  # импорт как encoder.zvd6_encoder
    from . import zvd5_stream_encoder as s5

HEADER_SIZE = 152
CHUNK_EMPTY = 3
CHUNK_OPS = 9
CHUNK_SNAP = 10
CHUNK_INDEX = 11

# веса каналов в метрике ошибки (глаз чувствительнее к зелёному)
CH_W = np.array([2.0, 4.0, 3.0], dtype=np.float32)
LEVELS = (2, 4, 8, 16)  # размеры блоков мозаики, от мелких к крупным


def _lut565() -> np.ndarray:
    v = np.arange(65536, dtype=np.int32)
    r5, g6, b5 = (v >> 11) & 31, (v >> 5) & 63, v & 31
    return np.stack(
        [(r5 << 3) | (r5 >> 2), (g6 << 2) | (g6 >> 4), (b5 << 3) | (b5 >> 2)], axis=-1
    ).astype(np.uint8)


LUT565 = _lut565()  # RGB565 -> RGB888 ровно так же, как это делают часы


# --------------------------------------------------------------------------
# поток операций
# --------------------------------------------------------------------------

def extract_rects(color, mask, strong=None, gain=None):
    """Горизонтальные полосы одного цвета по маске -> прямоугольники.

    color: HxW int — цвет, которым надо красить; mask: HxW bool — что красить.
    strong: HxW bool — полоса берётся, только если в ней есть «сильный»
    пиксель (гистерезис: слабые соседи доезжают бесплатно, шум не красим).
    gain: HxW float — выигрыш по ошибке, суммируется в benefit.
    Одинаковые полосы на соседних строках склеиваются по вертикали.
    Возвращает x, y, w, h, c, benefit (массивы).
    """
    h_px, w_px = mask.shape
    key = np.where(mask, color.astype(np.int32), -1).ravel()
    brk = np.empty(key.size, dtype=bool)
    brk[0] = True
    brk[1:] = key[1:] != key[:-1]
    brk[::w_px] = True
    starts = np.flatnonzero(brk)
    lens = np.diff(np.append(starts, key.size))
    cols = key[starts]
    keep = cols >= 0
    if strong is not None:
        keep &= np.add.reduceat(strong.ravel().astype(np.int32), starts) > 0
    ben = (np.add.reduceat(gain.ravel().astype(np.float64), starts)
           if gain is not None else np.zeros(len(starts)))
    starts, lens, cols, ben = starts[keep], lens[keep], cols[keep], ben[keep]
    empty = np.zeros(0, dtype=np.int64)
    if not len(starts):
        return empty, empty, empty, empty, empty, np.zeros(0)
    y, x = starts // w_px, starts % w_px
    order = np.lexsort((y, cols, lens, x))
    xs, ys, ws, cs, bs = x[order], y[order], lens[order], cols[order], ben[order]
    new = np.ones(len(xs), dtype=bool)
    new[1:] = ((xs[1:] != xs[:-1]) | (ws[1:] != ws[:-1]) | (cs[1:] != cs[:-1])
               | (ys[1:] != ys[:-1] + 1))
    g = np.flatnonzero(new)
    hs = np.diff(np.append(g, len(xs)))
    return xs[g], ys[g], ws[g], hs, cs[g], np.add.reduceat(bs, g)


def pack_ops(x, y, w, h, c, wide=False) -> bytes:
    """Прямоугольники -> байтовый поток (группы по (y, h))."""
    n = len(x)
    if not n:
        return b""
    order = np.lexsort((x, h, y))
    x, y, w, h, c = x[order], y[order], w[order], h[order], c[order]
    if wide:
        body = np.stack([x, w, c & 255, c >> 8], axis=1).astype(np.uint8)
    else:
        body = np.stack([x, w, c], axis=1).astype(np.uint8)
    new = np.ones(n, dtype=bool)
    new[1:] = (y[1:] != y[:-1]) | (h[1:] != h[:-1])
    bounds = np.append(np.flatnonzero(new), n)
    out = bytearray()
    for a, b in zip(bounds[:-1], bounds[1:]):
        i = int(a)
        while i < b:
            j = min(int(b), i + 255)
            out += bytes((int(y[i]), int(h[i]), j - i))
            out += body[i:j].tobytes()
            i = j
    return bytes(out)


def apply_ops(buf, off, end, canvas, colors, wide=False) -> int:
    """Эталонный декодер потока операций (то же делает плеер на часах)."""
    step = 4 if wide else 3
    height, width = canvas.shape
    count = 0
    while off < end:
        if off + 3 > end:
            raise ValueError("truncated op group")
        y, h, n = buf[off], buf[off + 1], buf[off + 2]
        off += 3
        if not h or not n or y + h > height or off + n * step > end:
            raise ValueError("bad op group")
        for _ in range(n):
            x, w, c = buf[off], buf[off + 1], buf[off + 2]
            if wide:
                c |= buf[off + 3] << 8
            off += step
            if not w or x + w > width or c >= len(colors):
                raise ValueError("bad op")
            canvas[y:y + h, x:x + w] = colors[c]
        count += n
    return count


# --------------------------------------------------------------------------
# энкодер
# --------------------------------------------------------------------------

def _block_sum(a, s):
    hh, ww = a.shape[0] // s, a.shape[1] // s
    return a.reshape(hh, s, ww, s, *a.shape[2:]).sum(axis=(1, 3))


def _up(a):
    return np.repeat(np.repeat(a, 2, axis=0), 2, axis=1)


class Encoder6:
    def __init__(self, path: Path, w: int, h: int, fps: int, args):
        if w > 252 or h > 252:
            raise ValueError("ZVD-6 supports frames up to 252x252")
        self.w, self.h, self.fps = w, h, fps
        self.f = open(path, "wb")
        self.f.write(b"\x00" * HEADER_SIZE)
        self.budget = max(16, int(args.ops))
        self.burst = max(1.0, float(args.burst))
        self.carry = 0.0  # неизрасходованный бюджет спокойных кадров (до одного кадра)
        self.snap_every = max(1, int(round(args.snap_sec * fps)))
        band = s5.subtitle_start(h, args)
        self.wt = np.ones((h, w), dtype=np.float32)
        self.wt[band:] = float(args.band_weight)  # субтитры рисуются первыми
        tau = 3.0 * float(args.thresh)  # sqrt(сумма весов каналов) * уровни RGB
        self.tau = np.full((h, w), tau, dtype=np.float32)
        self.tau[band:] = tau / 2.0  # в полосе субтитров порог вдвое строже
        self.canvas565 = np.zeros((h, w), dtype=np.uint16)
        self.pal565 = np.zeros(0, dtype=np.uint16)
        self.pal_rgb = np.zeros((0, 3), dtype=np.float32)
        self.pending_pal = b""
        self.pal_bytes = b"\x00"
        self.frames = 0
        self.index = []
        self.max_chunk = 0
        self.ops_per_frame = []
        self.max_snap_ops = 0
        self.bytes_frames = 0
        self.bytes_snaps = 0
        self.psnr = []
        self.psnr_limit = []
        hp, wp = -(-h // 16) * 16, -(-w // 16) * 16
        self.pad = (hp, wp)
        self.wt_p = np.zeros((hp, wp), dtype=np.float32)
        self.wt_p[:h, :w] = self.wt

    # ---- контейнер ----

    def _chunk(self, ctype: int, payload: bytes = b"") -> int:
        pos = self.f.tell()
        size = len(payload)
        if size >= 1 << 24:
            raise ValueError("chunk too large")
        self.f.write(bytes((ctype, size & 255, (size >> 8) & 255, size >> 16)) + payload)
        self.max_chunk = max(self.max_chunk, size)
        return pos

    def set_palette(self, pal565) -> None:
        pal = np.asarray(pal565, dtype=np.uint16)[:255]
        self.pal565 = pal
        self.pal_rgb = LUT565[pal].astype(np.float32)
        out = bytearray([len(pal)])
        for slot, value in enumerate(pal.tolist()):
            out += struct.pack("<BH", slot, value)
        self.pal_bytes = bytes(out)
        self.pending_pal = self.pal_bytes

    # ---- выбор операций ----

    def _dist(self, a, b):
        d = a - b
        return (d * d * CH_W).sum(axis=-1)

    def _quantize(self, rgb):
        px = rgb.reshape(-1, 3)
        pal = self.pal_rgb
        d = ((px * px) @ CH_W)[:, None] - 2.0 * ((px * CH_W) @ pal.T) + ((pal * pal) @ CH_W)[None]
        idx = d.argmin(axis=1)
        best = np.maximum(d[np.arange(len(idx)), idx], 0.0)
        return idx.reshape(self.h, self.w), best.reshape(self.h, self.w)

    def _block_candidates(self, rgb, err_cur):
        """Для сеток 2/4/8/16: лучший цвет палитры на блок и выигрыш заливки.

        err_cur — текущая ошибка канваса в линейной метрике (корень из
        взвешенного квадрата). Линейная метрика важна: по квадрату ошибки
        жадный выбор отдаёт весь бюджет контрастной текстуре (трава), а
        гладкие лица остаются мозаикой.
        """
        hp, wp = self.pad
        h, w = self.h, self.w
        o = np.zeros((hp, wp, 3), dtype=np.float32)
        o[:h, :w] = rgb
        e = np.zeros((hp, wp), dtype=np.float32)
        e[:h, :w] = err_cur * self.wt
        wt = self.wt_p
        n = _block_sum(wt, 2)
        s1 = _block_sum(o * wt[..., None], 2)
        pal = self.pal_rgb
        c2 = (pal * pal) @ CH_W
        out = {}
        for size in LEVELS:
            if size != LEVELS[0]:
                n, s1 = _block_sum(n, 2), _block_sum(s1, 2)
            # цвет блока — минимум квадратичной ошибки (замкнутая формула) ...
            cost = n.reshape(-1, 1) * c2[None] - 2.0 * ((s1.reshape(-1, 3) * CH_W) @ pal.T)
            best = cost.argmin(axis=1).reshape(n.shape)
            # ... а выигрыш считаем в линейной метрике, попиксельно после заливки
            filled = pal[np.repeat(np.repeat(best, size, 0), size, 1)]
            after = np.sqrt(self._dist(filled, o)) * wt
            out[size] = (best, _block_sum(e - after, size))
        return out

    def _select(self, lam, ben, cell, blocks, shape):
        """Лагранж: для каждой клетки дерева — заливка блоком или точные полосы.

        Снизу вверх считаем лучший «выигрыш − lam * операции» для клетки,
        сверху вниз раздаём решения: выбранный крупный блок отменяет всё под ним.
        """
        acc = np.bincount(cell, weights=np.maximum(ben - lam, 0.0),
                          minlength=shape[0] * shape[1]).reshape(shape)
        picks = {}
        for size in LEVELS:
            jb = blocks[size][1] - lam
            picks[size] = (jb > acc) & (jb > 0)
            acc = np.maximum(acc, jb)
            if size != LEVELS[-1]:
                acc = _block_sum(acc, 2)
        fills = {}
        count = 0
        cov = np.zeros_like(picks[LEVELS[-1]])
        for size in reversed(LEVELS):
            fills[size] = picks[size] & ~cov
            count += int(fills[size].sum())
            cov = cov | picks[size]
            if size != LEVELS[0]:
                cov = _up(cov)
        keep = (ben > lam) & ~cov.ravel()[cell]
        return count + int(keep.sum()), fills, keep

    def _plan(self, rgb, first, cut=False):
        """Возвращает (байты потока операций, число операций)."""
        h, w = self.h, self.w
        canvas = LUT565[self.canvas565].astype(np.float32)
        err_cur = np.sqrt(self._dist(canvas, rgb))
        idx, err_best = self._quantize(rgb)
        gain = err_cur - np.sqrt(err_best)
        if first:
            weak = np.ones((h, w), dtype=bool)
            strong = None
        else:
            strong = gain > self.tau
            weak = gain > self.tau * 0.5
        x, y, ww, hh, c, ben = extract_rects(idx, weak, strong, gain * self.wt)
        # обычный кадр: бюджет + остаток прошлых; смена сцены: разовый всплеск
        allow = int(self.budget * self.burst) if cut else int(self.budget + self.carry)
        if first or len(x) <= allow:
            return pack_ops(x, y, ww, hh, c), len(x), err_best

        # не влезаем в бюджет: часть кадра — мозаикой, остальное — лучшие полосы
        blocks = self._block_candidates(rgb, err_cur)
        hp, wp = self.pad
        base = LEVELS[0]
        shape = (hp // base, wp // base)
        cell = (y // base) * shape[1] + x // base
        hi = float(max([ben.max()] + [blocks[size][1].max() for size in LEVELS])) + 1.0
        lo = hi * 1e-7
        chosen = self._select(hi, ben, cell, blocks, shape)
        zero = self._select(0.0, ben, cell, blocks, shape)
        if zero[0] <= allow:
            chosen = zero
        else:
            for _ in range(18):
                mid = (lo * hi) ** 0.5
                trial = self._select(mid, ben, cell, blocks, shape)
                if trial[0] <= allow:
                    hi, chosen = mid, trial
                else:
                    lo = mid
        _, fills, keep = chosen
        fill = np.full((hp, wp), -1, dtype=np.int32)
        for size in reversed(LEVELS):
            m = np.repeat(np.repeat(fills[size], size, 0), size, 1)
            fill[m] = np.repeat(np.repeat(blocks[size][0], size, 0), size, 1)[m]
        fill = fill[:h, :w]
        fx, fy, fw, fh, fc, _ = extract_rects(fill, fill >= 0)
        data = pack_ops(fx, fy, fw, fh, fc) + pack_ops(x[keep], y[keep], ww[keep], hh[keep], c[keep])
        return data, len(fx) + int(keep.sum()), err_best

    # ---- кадр ----

    def _snapshot(self) -> bytes:
        colors, inv = np.unique(self.canvas565, return_inverse=True)
        inv = inv.reshape(self.h, self.w)
        wide = len(colors) > 256
        x, y, w, h, c, _ = extract_rects(inv, np.ones((self.h, self.w), dtype=bool))
        self.max_snap_ops = max(self.max_snap_ops, len(x))
        return (struct.pack("<H", len(colors)) + colors.astype("<u2").tobytes()
                + pack_ops(x, y, w, h, c, wide=wide))

    def add_frame(self, img, cut: bool = False) -> None:
        rgb = np.asarray(img.convert("RGB"), dtype=np.float32)
        first = self.frames == 0
        ops, count, err_best = self._plan(rgb, first, cut)
        if count:
            apply_ops(ops, 0, len(ops), self.canvas565, self.pal565)
        if not first and not cut:
            self.carry = min(float(self.budget), max(0.0, self.budget + self.carry - count))

        if self.frames % self.snap_every == 0:
            # После перемотки плеер берёт палитру из чанка кадра, идущего сразу
            # за снимком, поэтому на кадрах-снимках палитра повторяется целиком.
            self.pending_pal = self.pal_bytes
            snap = self._snapshot()
            self.index.append((self.frames, self._chunk(CHUNK_SNAP, snap)))
            self.bytes_snaps += len(snap) + 4
        # Кадр 0 целиком живёт в SNAP(0): показ всегда стартует со снимка,
        # поэтому сам чанк кадра несёт только палитру.
        body = b"" if first else ops
        if body or self.pending_pal:
            payload = (self.pending_pal or b"\x00") + body
            self._chunk(CHUNK_OPS, payload)
            self.bytes_frames += len(payload) + 4
        else:
            self._chunk(CHUNK_EMPTY)
            self.bytes_frames += 4
        self.pending_pal = b""
        if not first:
            self.ops_per_frame.append(count)

        shown = LUT565[self.canvas565].astype(np.float32)
        mse = float(((shown - rgb) ** 2).mean())
        self.psnr.append(10.0 * np.log10(65025.0 / max(mse, 1e-6)))
        ideal = self.pal_rgb[self._quantize(rgb)[0]]
        mse_q = float(((ideal - rgb) ** 2).mean())
        self.psnr_limit.append(10.0 * np.log10(65025.0 / max(mse_q, 1e-6)))
        self.frames += 1

    def finish(self) -> dict:
        index_pos = self._chunk(
            CHUNK_INDEX, b"".join(struct.pack("<II", fr, pos) for fr, pos in self.index))
        ops = np.asarray(self.ops_per_frame or [0])
        hdr = bytearray(HEADER_SIZE)
        hdr[0:4] = b"ZVD6"
        hdr[4:8] = bytes((6, 1, min(255, self.fps), 0))
        struct.pack_into("<HHI", hdr, 8, self.w, self.h, self.frames)
        struct.pack_into("<HHI", hdr, 16, 0, 0, self.max_chunk)
        struct.pack_into("<IIHHHH", hdr, 24, index_pos, len(self.index), min(65535, self.budget),
                         min(65535, int(ops.max())), min(65535, self.snap_every),
                         min(65535, self.max_snap_ops))
        self.f.seek(0)
        self.f.write(bytes(hdr))
        self.f.close()
        return {
            "frames": self.frames, "fps": self.fps, "w": self.w, "h": self.h,
            "opsBudget": self.budget, "opsMean": float(ops.mean()),
            "opsP95": float(np.percentile(ops, 95)), "opsMax": int(ops.max()),
            "snaps": len(self.index), "maxSnapOps": self.max_snap_ops,
            "bytesFrames": self.bytes_frames, "bytesSnaps": self.bytes_snaps,
            "psnr": float(np.mean(self.psnr)), "psnrPaletteLimit": float(np.mean(self.psnr_limit)),
            "maxChunk": self.max_chunk,
        }


# --------------------------------------------------------------------------
# эталонное чтение (тесты, превью, сервер)
# --------------------------------------------------------------------------

def read_header(data: bytes) -> dict:
    if len(data) < HEADER_SIZE or data[:4] != b"ZVD6" or data[4] != 6:
        raise ValueError("not a ZVD-6 file")
    w, h, frames = struct.unpack_from("<HHI", data, 8)
    max_chunk = struct.unpack_from("<I", data, 20)[0]
    index_pos, snaps, budget, max_ops, snap_every, max_snap_ops = struct.unpack_from("<IIHHHH", data, 24)
    return {"w": w, "h": h, "fps": data[6], "frames": frames, "maxChunk": max_chunk,
            "indexPos": index_pos, "snaps": snaps, "opsBudget": budget, "maxFrameOps": max_ops,
            "snapEvery": snap_every, "maxSnapOps": max_snap_ops}


def iter_chunks(data: bytes):
    pos = HEADER_SIZE
    while pos < len(data):
        ctype = data[pos]
        size = data[pos + 1] | (data[pos + 2] << 8) | (data[pos + 3] << 16)
        yield ctype, pos + 4, size, pos
        pos += 4 + size


def draw_snap(data: bytes, off: int, size: int, canvas) -> int:
    ncol = struct.unpack_from("<H", data, off)[0]
    colors = np.frombuffer(data, dtype="<u2", count=ncol, offset=off + 2)
    return apply_ops(data, off + 2 + ncol * 2, off + size, canvas, colors, wide=ncol > 256)


def iter_frames(data: bytes, verify_snaps: bool = False):
    """Показ с начала. Отдаёт (номер кадра, canvas565, число операций).

    verify_snaps=True — дополнительно проверяет, что каждый SNAP совпадает с
    состоянием обычного показа на этом кадре (значит, перемотка даёт ровно ту
    же картинку, что и просмотр подряд).
    """
    hdr = read_header(data)
    canvas = np.zeros((hdr["h"], hdr["w"]), dtype=np.uint16)
    colors = np.zeros(256, dtype=np.uint16)
    frame = 0
    pending = None
    for ctype, off, size, _ in iter_chunks(data):
        if ctype == CHUNK_SNAP:
            if frame == 0:
                draw_snap(data, off, size, canvas)
            if verify_snaps:
                pending = np.zeros_like(canvas)
                draw_snap(data, off, size, pending)
            continue
        if ctype == CHUNK_INDEX:
            continue
        count = 0
        if ctype == CHUNK_OPS:
            npal = data[off]
            for i in range(npal):
                slot, value = struct.unpack_from("<BH", data, off + 1 + i * 3)
                colors[slot] = value
            count = apply_ops(data, off + 1 + npal * 3, off + size, canvas, colors)
        elif ctype != CHUNK_EMPTY:
            raise ValueError("unexpected chunk type %d in ZVD-6" % ctype)
        if pending is not None:
            if not np.array_equal(pending, canvas):
                raise ValueError("SNAP at frame %d differs from playback state" % frame)
            pending = None
        yield frame, canvas, count
        frame += 1
    if frame != hdr["frames"]:
        raise ValueError("frame count mismatch: header %d, stream %d" % (hdr["frames"], frame))


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def frame_groups(source, gop: int, cut_thresh: float = 26.0):
    """Группы кадров под одну палитру: до gop кадров, граница — на смене сцены.

    Отдаёт (кадры, началась_ли_группа_со_смены_сцены).
    """
    group, prev, group_cut = [], None, False
    for img in source:
        thumb = np.asarray(img.convert("L").resize((48, 32)), dtype=np.float32)
        cut = prev is not None and float(np.abs(thumb - prev).mean()) > cut_thresh
        prev = thumb
        if group and (len(group) >= gop or (cut and len(group) >= 3)):
            yield group, group_cut
            group, group_cut = [], cut
        group.append(img)
    if group:
        yield group, group_cut


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="MP4/GIF -> ZVD-6 (budgeted canvas ops)")
    p.add_argument("input")
    p.add_argument("-o", "--out", required=True, help="output prefix; writes PREFIX.zvd")
    p.add_argument("--fps", type=int, default=4)
    p.add_argument("--w", type=int, default=240)
    p.add_argument("--h", type=int, default=160)
    p.add_argument("--colors", type=int, default=64, choices=[2, 4, 8, 16, 32, 48, 64])
    p.add_argument("--gop", type=int, default=40, help="max frames per palette group")
    p.add_argument("--kmeans", type=int, default=3)
    p.add_argument("--ops", type=int, default=450,
                   help="average canvas operations per frame (THE watch load knob)")
    p.add_argument("--burst", type=float, default=4.0,
                   help="scene-cut frames may spend this many frames of budget at once")
    p.add_argument("--thresh", type=float, default=9.0,
                   help="repaint a pixel when it is off by more than this (RGB levels)")
    p.add_argument("--band-weight", type=float, default=10.0,
                   help="priority multiplier of the subtitle band")
    p.add_argument("--snap-sec", type=float, default=10.0, help="seek point interval, seconds")
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--subtitle-band-pct", type=int, default=s5.DEFAULT_SUBTITLE_BAND_PCT)
    p.add_argument("--subs-lift", type=int, default=0)
    p.add_argument("--subs-trim", type=int, default=0)
    p.add_argument("--no-subs-crop", dest="keep_subs", action="store_false", default=True)
    p.add_argument("--sharp", action="store_true")
    p.add_argument("--stats", default="", help="write encoder statistics to this JSON file")
    p.add_argument("--verify", action="store_true",
                   help="re-decode the file and check every seek snapshot")
    # опции ZVD-5 принимаются и игнорируются, чтобы старые команды не падали
    for flag in ("--dither", "--max-rects", "--regions", "--band-gap", "--diff-thresh",
                 "--residue-pct", "--block-err", "--block", "--key-runs"):
        p.add_argument(flag, default=None, help=argparse.SUPPRESS)
    for flag in ("--exact-keys", "--legacy-ops"):
        p.add_argument(flag, action="store_true", help=argparse.SUPPRESS)
    return p


def main(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.fps < 1 or args.fps > 12:
        parser.error("--fps must be in the range 1..12 for watch playback")
    if not 0 <= args.subtitle_band_pct <= 100:
        parser.error("--subtitle-band-pct must be in the range 0..100")
    if args.ops < 16 or args.ops > 4000:
        parser.error("--ops must be in the range 16..4000")
    tw, th = (args.w // 4) * 4, (args.h // 4) * 4
    if tw < 16 or th < 16 or tw > 252 or th > 252:
        parser.error("target dimensions must be within 16..252")
    args.gop = max(3, args.gop)

    output = str(Path(args.out).with_suffix(""))
    Path(output).parent.mkdir(parents=True, exist_ok=True)
    zvd_path = Path(output + ".zvd")
    print("[1/2] ZVD-6: %dx%d @%dfps, %d colors, budget %d ops/frame (burst x%.1f), seek every %.0fs"
          % (tw, th, args.fps, args.colors, args.ops, args.burst, args.snap_sec))
    started = time.time()
    enc = Encoder6(zvd_path, tw, th, args.fps, args)
    band = s5.subtitle_start(th, args)
    try:
        for group, is_cut in frame_groups(s5.fitted_frames(args.input, args, tw, th), args.gop):
            _, pal565 = s5.build_local_palette(group, args.colors, args.kmeans, detail_start=band)
            enc.set_palette(pal565)
            for number, img in enumerate(group):
                enc.add_frame(img, cut=is_cut and number == 0)
                if enc.frames % 400 == 0:
                    print("     encoded %d frames" % enc.frames)
        if enc.frames == 0:
            raise RuntimeError("No frames were encoded")
        stats = enc.finish()
    finally:
        if not enc.f.closed:
            enc.f.close()

    size = zvd_path.stat().st_size
    stats["bytes"] = size
    stats["encodeSeconds"] = round(time.time() - started, 2)
    print("[2/2] Complete: %d frames, %.2f MiB, ZVD-6" % (stats["frames"], size / 1048576.0))
    print("     ops/frame: mean %.0f, p95 %.0f, max %d (budget %d)"
          % (stats["opsMean"], stats["opsP95"], stats["opsMax"], stats["opsBudget"]))
    print("     bytes: frames %d, seek snapshots %d (%d snapshots, up to %d ops each)"
          % (stats["bytesFrames"], stats["bytesSnaps"], stats["snaps"], stats["maxSnapOps"]))
    print("     PSNR %.2f dB (palette limit %.2f dB), maxChunk=%d bytes"
          % (stats["psnr"], stats["psnrPaletteLimit"], stats["maxChunk"]))
    if args.verify:
        data = zvd_path.read_bytes()
        for _ in iter_frames(data, verify_snaps=True):
            pass
        print("     verify: OK (every seek snapshot equals sequential playback)")
    if args.stats:
        Path(args.stats).write_text(json.dumps(stats, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
