"""Small, bounded-memory parser for self-contained ZVD-4/ZVD-5/ZVD-6 containers."""
from __future__ import annotations

import hashlib
import operator
import os
import struct
from pathlib import Path

MAGICS = {b"ZVD4": 4, b"ZVD5": 5}
CHUNK_TYPES = {0, 1, 2, 3, 4, 5, 6, 7, 8}
INLINE_PNG = 5
BLOCK_WITH_PALETTE = 6
DELTA_RC = 7   # дельта на range-кодере (плеер 1.2.4+)
KEY_RC = 8     # полный ключ на range-кодере с заголовком палитры (плеер 1.2.4+)


class ZvdFormatError(ValueError):
    pass


def inspect_zvd(path: str | os.PathLike, *, calculate_sha256: bool = True) -> dict:
    """Validate a ZVD file using fixed-size reads and return its metadata.

    Legacy type-0/4 chunks are accepted for migration, but new uploads should
    use type-6 segmented RLE keys (no images on the watch), so one .zvd file is
    portable by itself.
    ZVD5 adds per-GOP palettes: types 5/6 start with [u16 paletteCount]
    [paletteCount * u16 RGB565] before the PNG/block payload.
    """
    file_path = Path(path)
    size = file_path.stat().st_size
    if size < 24:
        raise ZvdFormatError("File is shorter than the ZVD header")

    with file_path.open("rb") as stream:
        header = stream.read(24)
        if header[:4] == b"ZVD6":
            metadata = _inspect_zvd6(stream, size)
            metadata["sha256"] = _sha256(file_path) if calculate_sha256 else None
            return metadata
        if len(header) != 24 or header[:4] not in MAGICS:
            raise ZvdFormatError("Expected ZVD4/ZVD5 magic")
        version = MAGICS[header[:4]]
        if header[4] != version:
            raise ZvdFormatError("Unsupported ZVD version")
        fps = header[6]
        width, height = struct.unpack_from("<HH", header, 8)
        frame_count = struct.unpack_from("<I", header, 12)[0]
        max_rects, palette_count = struct.unpack_from("<HH", header, 16)
        declared_max_chunk = struct.unpack_from("<I", header, 20)[0]

        if not width or not height or not frame_count or not fps:
            raise ZvdFormatError("Invalid dimensions, frame count, or FPS")
        if palette_count < 1 or palette_count > 256:
            raise ZvdFormatError("Invalid palette size")
        # ZVD5 заголовок фиксированный (152 байта): палитра первого GOP
        # + нулевой хвост до 64 цветов, чанки начинаются за хвостом.
        header_size = 24 + 64 * 2 if version == 5 else 24 + palette_count * 2
        if header_size > size:
            raise ZvdFormatError("Truncated palette")
        stream.seek(header_size)

        chunk_count = 0
        max_chunk = 0
        inline_png_count = 0
        while stream.tell() < size:
            chunk_header = stream.read(4)
            if len(chunk_header) != 4:
                raise ZvdFormatError("Truncated chunk header")
            chunk_type = chunk_header[0]
            payload_size = int.from_bytes(chunk_header[1:4], "little")
            if chunk_type not in CHUNK_TYPES:
                raise ZvdFormatError("Unknown chunk type %d" % chunk_type)
            if payload_size > size - stream.tell():
                raise ZvdFormatError("Chunk extends past end of file")
            if payload_size > declared_max_chunk:
                raise ZvdFormatError("Chunk exceeds maxChunk in header")
            max_chunk = max(max_chunk, payload_size)

            if chunk_type == INLINE_PNG:
                prefix = 0
                if version == 5:
                    raw_count = stream.read(2)
                    if len(raw_count) != 2:
                        raise ZvdFormatError("Truncated inline palette header")
                    pal_count = struct.unpack("<H", raw_count)[0]
                    if pal_count > 64:
                        raise ZvdFormatError("Inline palette is too large")
                    prefix = 2 + pal_count * 2
                    stream.seek(prefix - 2, os.SEEK_CUR)
                if payload_size < prefix + 12:
                    raise ZvdFormatError("Inline PNG chunk is missing its length or signature")
                raw_length_bytes = stream.read(4)
                if len(raw_length_bytes) != 4:
                    raise ZvdFormatError("Truncated inline PNG length")
                png_length = struct.unpack("<I", raw_length_bytes)[0]
                if png_length != payload_size - prefix - 4 or png_length < 8:
                    raise ZvdFormatError("Inline PNG length does not match chunk size")
                if stream.read(8) != b"\x89PNG\r\n\x1a\n":
                    raise ZvdFormatError("Inline key is not a PNG image")
                stream.seek(png_length - 8, os.SEEK_CUR)
                inline_png_count += 1
            elif chunk_type == BLOCK_WITH_PALETTE:
                if version != 5:
                    raise ZvdFormatError("Block-with-palette chunk requires ZVD5")
                raw_count = stream.read(2)
                if len(raw_count) != 2:
                    raise ZvdFormatError("Truncated block palette header")
                pal_count = struct.unpack("<H", raw_count)[0]
                if pal_count > 64:
                    raise ZvdFormatError("Block palette is too large")
                rest = payload_size - 2 - pal_count * 2
                if rest < 2:
                    raise ZvdFormatError("Truncated block chunk")
                body_start = stream.tell() + pal_count * 2
                stream.seek(body_start)
                head = stream.read(min(4, rest))
                if head[0] == 0:
                    # сегментированный полный ключ: [0][ub][u16 split] — часы строят сетку по нему
                    if len(head) < 4:
                        raise ZvdFormatError("Truncated segmented key")
                    ub = head[1]
                    split = head[2] | (head[3] << 8)
                    if ub not in (1, 2, 4, 8) or width % ub or split % ub or split > height:
                        raise ZvdFormatError("Invalid segmented key grid")
                stream.seek(body_start + rest)
            elif chunk_type == KEY_RC:
                if version != 5:
                    raise ZvdFormatError("Range-coded key requires ZVD5")
                raw_count = stream.read(2)
                if len(raw_count) != 2:
                    raise ZvdFormatError("Truncated key palette header")
                pal_count = struct.unpack("<H", raw_count)[0]
                if pal_count > 64:
                    raise ZvdFormatError("Key palette is too large")
                rest = payload_size - 2 - pal_count * 2
                if rest < 4:
                    raise ZvdFormatError("Truncated range-coded key")
                body_start = stream.tell() + pal_count * 2
                stream.seek(body_start)
                head = stream.read(3)
                ub = head[0]
                split = head[1] | (head[2] << 8)
                if ub not in (1, 2, 4, 8) or width % ub or split % ub or split > height:
                    raise ZvdFormatError("Invalid range-coded key grid")
                stream.seek(body_start + rest)
            else:
                if chunk_type == DELTA_RC:
                    if version != 5:
                        raise ZvdFormatError("Range-coded delta requires ZVD5")
                    if payload_size < 1:
                        raise ZvdFormatError("Empty range-coded delta")
                if chunk_type == 0 and payload_size != 2:
                    raise ZvdFormatError("Legacy PNG reference must be two bytes")
                if chunk_type == 1 and payload_size < 1:
                    raise ZvdFormatError("Empty delta chunk")
                if chunk_type == 2 and payload_size < 2:
                    raise ZvdFormatError("Truncated block chunk")
                if chunk_type == 3 and payload_size != 0:
                    raise ZvdFormatError("Empty-frame chunk must not have a payload")
                if chunk_type == 4 and payload_size < 11:
                    raise ZvdFormatError("Truncated panorama chunk")
                # PNG references and RLE chunks are checked further by the
                # watch decoder when their pixels are used.
                stream.seek(payload_size, os.SEEK_CUR)
            chunk_count += 1

        if stream.tell() != size:
            raise ZvdFormatError("Container length mismatch")
        if chunk_count != frame_count:
            raise ZvdFormatError("Header says %d frames, found %d chunks" % (frame_count, chunk_count))

    digest = None
    if calculate_sha256:
        hasher = hashlib.sha256()
        with file_path.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                hasher.update(block)
        digest = hasher.hexdigest()

    return {
        "width": width,
        "height": height,
        "fps": fps,
        "frames": frame_count,
        "durationSeconds": round(frame_count / fps, 2),
        "maxRects": max_rects,
        "maxChunk": max_chunk,
        "paletteCount": palette_count,
        "version": version,
        "inlinePngChunks": inline_png_count,
        "sizeBytes": size,
        "sha256": digest,
    }


# ---------------------------------------------------------------------------
# ZVD-6: budgeted canvas operations (player 1.3.0+), see encoder/zvd6_encoder.py
# ---------------------------------------------------------------------------

ZVD6_HEADER = 152
ZVD6_EMPTY, ZVD6_OPS, ZVD6_SNAP, ZVD6_INDEX = 3, 9, 10, 11


def _sha256(file_path: Path) -> str:
    hasher = hashlib.sha256()
    with file_path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


def _check_ops(payload: bytes, off: int, width: int, height: int, colors: int, wide: bool = False) -> int:
    """Validate an op stream ([y][h][n] groups of [x][w][c]) and return the op count.

    The watch trusts this check: an out-of-range rectangle or colour would be
    drawn with undefined coordinates.
    """
    end = len(payload)
    step = 4 if wide else 3
    count = 0
    while off < end:
        if off + 3 > end:
            raise ZvdFormatError("Truncated op group")
        y, rows, n = payload[off], payload[off + 1], payload[off + 2]
        off += 3
        stop = off + n * step
        if not rows or not n or y + rows > height or stop > end:
            raise ZvdFormatError("Invalid op group")
        widths = payload[off + 1:stop:step]
        if min(widths) == 0 or max(map(operator.add, payload[off:stop:step], widths)) > width:
            raise ZvdFormatError("Op rectangle is outside the frame")
        if wide:
            top = max(lo | (hi << 8) for lo, hi in zip(payload[off + 2:stop:step], payload[off + 3:stop:step]))
        else:
            top = max(payload[off + 2:stop:step])
        if top >= colors:
            raise ZvdFormatError("Op colour is outside the palette")
        off = stop
        count += n
    return count


def _inspect_zvd6(stream, size: int) -> dict:
    stream.seek(0)
    header = stream.read(ZVD6_HEADER)
    if len(header) != ZVD6_HEADER or header[4] != 6:
        raise ZvdFormatError("Truncated or unsupported ZVD6 header")
    fps = header[6]
    width, height = struct.unpack_from("<HH", header, 8)
    frame_count = struct.unpack_from("<I", header, 12)[0]
    declared_max_chunk = struct.unpack_from("<I", header, 20)[0]
    index_pos, snap_count, ops_budget = struct.unpack_from("<IIH", header, 24)
    if not width or not height or not frame_count or not fps:
        raise ZvdFormatError("Invalid dimensions, frame count, or FPS")
    if width > 252 or height > 252:
        raise ZvdFormatError("ZVD6 frame is larger than 252x252")

    frames = 0
    max_chunk = 0
    max_ops = 0
    max_snap_ops = 0
    defined = 0          # palette slots written so far
    after_snap = False   # the frame right after a snapshot must carry the palette
    snaps = []
    index = None
    while stream.tell() < size:
        chunk_pos = stream.tell()
        chunk_header = stream.read(4)
        if len(chunk_header) != 4:
            raise ZvdFormatError("Truncated chunk header")
        chunk_type = chunk_header[0]
        payload_size = int.from_bytes(chunk_header[1:4], "little")
        if payload_size > size - stream.tell():
            raise ZvdFormatError("Chunk extends past end of file")
        if payload_size > declared_max_chunk:
            raise ZvdFormatError("Chunk exceeds maxChunk in header")
        if index is not None:
            raise ZvdFormatError("Data after the seek index")
        payload = stream.read(payload_size)
        max_chunk = max(max_chunk, payload_size)
        if chunk_type == ZVD6_SNAP:
            if after_snap or payload_size < 2:
                raise ZvdFormatError("Invalid seek snapshot")
            colours = payload[0] | (payload[1] << 8)
            body = 2 + colours * 2
            if not colours or body > payload_size:
                raise ZvdFormatError("Truncated snapshot palette")
            max_snap_ops = max(max_snap_ops, _check_ops(payload, body, width, height, colours, colours > 256))
            snaps.append((frames, chunk_pos))
            after_snap = True
        elif chunk_type == ZVD6_OPS:
            if not snaps:
                raise ZvdFormatError("ZVD6 must start with a seek snapshot")
            if payload_size < 1:
                raise ZvdFormatError("Empty frame chunk")
            entries = payload[0]
            body = 1 + entries * 3
            if body > payload_size or (after_snap and not entries):
                raise ZvdFormatError("Frame after a snapshot must carry the palette")
            if entries:
                defined = max(defined, max(payload[1:body:3]) + 1)
            max_ops = max(max_ops, _check_ops(payload, body, width, height, defined))
            frames += 1
            after_snap = False
        elif chunk_type == ZVD6_EMPTY:
            if payload_size or after_snap or not snaps:
                raise ZvdFormatError("Invalid empty-frame chunk")
            frames += 1
        elif chunk_type == ZVD6_INDEX:
            if payload_size % 8 or chunk_pos != index_pos:
                raise ZvdFormatError("Invalid seek index")
            index = [struct.unpack_from("<II", payload, i) for i in range(0, payload_size, 8)]
        else:
            raise ZvdFormatError("Unknown chunk type %d" % chunk_type)

    if frames != frame_count:
        raise ZvdFormatError("Header says %d frames, found %d" % (frame_count, frames))
    if index is None or index != snaps or snap_count != len(snaps):
        raise ZvdFormatError("Seek index does not match the snapshots")
    if snaps[0] != (0, ZVD6_HEADER):
        raise ZvdFormatError("First chunk must be the snapshot of frame 0")
    return {
        "width": width,
        "height": height,
        "fps": fps,
        "frames": frame_count,
        "durationSeconds": round(frame_count / fps, 2),
        "maxRects": max_ops,
        "maxChunk": max_chunk,
        "paletteCount": defined,
        "version": 6,
        "inlinePngChunks": 0,
        "sizeBytes": size,
        "sha256": None,
        "opsBudget": ops_budget,
        "seekPoints": len(snaps),
        "maxSnapshotOps": max_snap_ops,
    }
