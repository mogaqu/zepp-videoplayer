from __future__ import annotations

import asyncio
import hmac
import logging
import math
import os
import re
import subprocess
import sys
import tempfile
import threading
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, unquote

import requests
from gridfs import GridFSBucket
from gridfs.errors import NoFile
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from pymongo import MongoClient, ReturnDocument
from pymongo.errors import DuplicateKeyError

from .zvd import ZvdFormatError, inspect_zvd

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
log = logging.getLogger("wristvault")

app = FastAPI(title="WristVault API", version="1.0.0")
ROOT = Path(__file__).resolve().parents[2]
ENCODER = ROOT / "encoder" / "zvd6_encoder.py"            # ZVD-6: операции по канвасу (плеер 1.3.0+)
ENCODER_V5 = ROOT / "encoder" / "zvd5_stream_encoder.py"   # прежний формат: ZVD_FORMAT=5

_cache_lock = threading.RLock()
_mongo_client = None
_gridfs_bucket = None
_indexes_ready = False
_worker_thread = None
_worker_wake = threading.Event()


def _env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


def _positive_int(name: str, default: int) -> int:
    try:
        value = int(_env(name, str(default)))
        return value if value > 0 else default
    except ValueError:
        return default


def _nonnegative_float(name: str, default: float) -> float:
    try:
        value = float(_env(name, str(default)))
        return value if math.isfinite(value) and value >= 0 else default
    except ValueError:
        return default


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _db():
    global _mongo_client
    uri = _env("MONGODB_URI")
    if not uri:
        raise HTTPException(status_code=503, detail="Database is not configured")
    if _mongo_client is None:
        with _cache_lock:
            if _mongo_client is None:
                _mongo_client = MongoClient(
                    uri,
                    serverSelectionTimeoutMS=5000,
                    connectTimeoutMS=5000,
                    socketTimeoutMS=15000,
                    maxPoolSize=4,
                    appname="wristvault-api",
                )
    return _mongo_client[_env("MONGODB_DB", "wristvault")]


def _ensure_indexes() -> None:
    global _indexes_ready
    if _indexes_ready:
        return
    with _cache_lock:
        if _indexes_ready:
            return
        db = _db()
        db.videos.create_index("videoId", unique=True)
        db.videos.create_index([("status", 1), ("createdAt", -1)])
        db.jobs.create_index("updateId", unique=True, sparse=True)
        db.jobs.create_index("jobId", unique=True, sparse=True)
        db.jobs.create_index([("status", 1), ("createdAt", 1)])
        _indexes_ready = True


def _gridfs() -> GridFSBucket:
    global _gridfs_bucket
    if _gridfs_bucket is None:
        with _cache_lock:
            if _gridfs_bucket is None:
                _gridfs_bucket = GridFSBucket(
                    _db(),
                    bucket_name=_env("GRIDFS_BUCKET_NAME", "wristvault_files"),
                )
    return _gridfs_bucket


def _upload_path_to_gridfs(path: str | Path, filename: str, metadata: dict):
    grid_file = _gridfs().open_upload_stream(
        filename=filename,
        chunk_size_bytes=_positive_int("GRIDFS_CHUNK_BYTES", 1024 * 1024),
        metadata=metadata,
    )
    file_id = grid_file._id
    try:
        with Path(path).open("rb") as source:
            while True:
                chunk = source.read(1024 * 1024)
                if not chunk:
                    break
                grid_file.write(chunk)
        grid_file.close()
        return file_id
    except Exception:
        try:
            grid_file.abort()
        except Exception:
            log.warning("could not abort incomplete GridFS upload")
        raise


def _require_api_key(request: Request, env_name: str) -> None:
    expected = _env(env_name)
    if not expected:
        raise HTTPException(status_code=503, detail=f"{env_name} is not configured")
    supplied = request.headers.get("x-api-key", "").strip()
    if not supplied:
        authorization = request.headers.get("authorization", "")
        if authorization.lower().startswith("bearer "):
            supplied = authorization[7:].strip()
    if not supplied or not hmac.compare_digest(supplied, expected):
        raise HTTPException(status_code=401, detail="Invalid API key")


def _safe_title(raw: str) -> str:
    value = " ".join((raw or "").replace("\x00", "").split())
    value = value[:100].strip(" .")
    return value or "Video"


def _public_video(doc: dict) -> dict:
    created = doc.get("createdAt")
    if hasattr(created, "isoformat"):
        created = created.isoformat()
    return {
        "id": doc["videoId"],
        "title": doc.get("title", "Video"),
        "sizeBytes": int(doc.get("sizeBytes", 0)),
        "durationSeconds": float(doc.get("durationSeconds", 0)),
        "fps": int(doc.get("fps", 0)),
        "frames": int(doc.get("frames", 0)),
        "width": int(doc.get("width", 0)),
        "height": int(doc.get("height", 0)),
        "createdAt": created,
    }


def _store_zvd(path: str | Path, title: str, source: str) -> dict:
    path = Path(path)
    size = path.stat().st_size
    if size > _positive_int("MAX_ZVD_BYTES", 128 * 1024 * 1024):
        raise ValueError("Encoded .zvd exceeds MAX_ZVD_BYTES")
    metadata = inspect_zvd(path)
    video_id = uuid.uuid4().hex
    safe_title = _safe_title(title)
    file_id = _upload_path_to_gridfs(
        path,
        filename=video_id + ".zvd",
        metadata={
            "kind": "zvd",
            "videoId": video_id,
            "title": safe_title,
            "sha256": metadata["sha256"],
        },
    )
    record = {
        "videoId": video_id,
        "title": safe_title,
        "fileId": file_id,
        "sizeBytes": metadata["sizeBytes"],
        "durationSeconds": metadata["durationSeconds"],
        "fps": metadata["fps"],
        "frames": metadata["frames"],
        "width": metadata["width"],
        "height": metadata["height"],
        "maxRects": metadata["maxRects"],
        "maxChunk": metadata["maxChunk"],
        "inlinePngChunks": metadata["inlinePngChunks"],
        "sha256": metadata["sha256"],
        "source": source,
        "status": "ready",
        "createdAt": _now(),
    }
    try:
        _ensure_indexes()
        _db().videos.insert_one(record)
    except Exception:
        try:
            _gridfs().delete(file_id)
        except Exception:
            log.warning("could not remove unreferenced GridFS video")
        raise
    return _public_video(record)


def _parse_range(value: str, total: int):
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", value.strip())
    if not match or total <= 0:
        return None
    left, right = match.groups()
    if not left and not right:
        return None
    if not left:
        suffix = int(right)
        if suffix <= 0:
            return None
        start = max(0, total - suffix)
        end = total - 1
    else:
        start = int(left)
        end = int(right) if right else total - 1
    if start >= total or end < start:
        return None
    return start, min(end, total - 1)


def _stream_object(body, chunk_size: int = 64 * 1024, length: int | None = None):
    remaining = length
    try:
        while remaining is None or remaining > 0:
            read_size = chunk_size if remaining is None else min(chunk_size, remaining)
            chunk = body.read(read_size)
            if not chunk:
                break
            if remaining is not None:
                remaining -= len(chunk)
            yield chunk
    finally:
        try:
            body.close()
        except Exception:
            pass


def _upload_source_object(path: str | Path, object_key: str):
    return _upload_path_to_gridfs(
        path,
        filename=object_key,
        metadata={"kind": "source", "contentType": "video/mp4"},
    )


def _download_source_object(file_id, destination: Path, max_bytes: int) -> int:
    body = _gridfs().open_download_stream(file_id)
    declared = int(body.length)
    if declared > max_bytes:
        body.close()
        raise RuntimeError("Uploaded video is larger than the configured source limit")
    total = 0
    try:
        with destination.open("wb") as output:
            while True:
                chunk = body.read(512 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise RuntimeError("Uploaded video is larger than the configured source limit")
                output.write(chunk)
    finally:
        try:
            body.close()
        except Exception:
            pass
    if total == 0:
        raise RuntimeError("Uploaded video is empty")
    return total


def _delete_source_object(file_id) -> None:
    _gridfs().delete(file_id)


def _insert_admin_job(job: dict) -> None:
    _ensure_indexes()
    _db().jobs.insert_one(job)


@app.get("/admin", response_class=HTMLResponse)
def admin_upload_page():
    page = Path(__file__).with_name("admin.html")
    try:
        return HTMLResponse(
            page.read_text(encoding="utf-8"),
            headers={
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
                "X-Frame-Options": "DENY",
            },
        )
    except OSError:
        log.exception("admin upload page is missing")
        raise HTTPException(status_code=500, detail="Upload page is unavailable") from None


@app.get("/health")
def health():
    return {"ok": True, "service": "wristvault-api"}


@app.post("/api/admin/uploads", status_code=202)
async def upload_mp4(request: Request):
    """Stream an MP4 to MongoDB GridFS and enqueue it for ZVD encoding.

    The raw request body is written to a temporary file in bounded chunks. The
    source is then saved in GridFS before the queue record is created, so
    Render's ephemeral scratch filesystem is never the only copy.
    """
    _require_api_key(request, "ADMIN_API_KEY")
    max_bytes = _positive_int("MAX_SOURCE_BYTES", 50 * 1024 * 1024)
    declared = request.headers.get("content-length")
    if declared:
        try:
            declared_size = int(declared)
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid Content-Length") from None
        if declared_size < 0:
            raise HTTPException(status_code=400, detail="Invalid Content-Length")
        if declared_size > max_bytes:
            raise HTTPException(status_code=413, detail="MP4 exceeds the 50 MiB upload limit")

    content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if content_type and content_type not in {"video/mp4", "application/octet-stream", "application/x-mp4"}:
        raise HTTPException(status_code=415, detail="Upload an MP4 file")

    encoded_title = request.headers.get("x-video-title-encoded", "")
    if len(encoded_title) > 1500:
        raise HTTPException(status_code=400, detail="Video title is too long")
    raw_title = unquote(encoded_title, encoding="utf-8", errors="replace") if encoded_title else request.headers.get("x-video-title", "Video")
    title = _safe_title(raw_title)

    tmp_path = None
    total = 0
    try:
        with tempfile.NamedTemporaryFile(prefix="wristvault-source-", suffix=".mp4", delete=False) as tmp:
            tmp_path = tmp.name
            async for chunk in request.stream():
                total += len(chunk)
                if total > max_bytes:
                    raise HTTPException(status_code=413, detail="MP4 exceeds the 50 MiB upload limit")
                tmp.write(chunk)
        if total == 0:
            raise HTTPException(status_code=400, detail="Empty request body")

        job_id = uuid.uuid4().hex
        source_name = "sources/%s.mp4" % job_id
        source_file_id = None
        try:
            source_file_id = await asyncio.to_thread(_upload_source_object, tmp_path, source_name)
            job = {
                "jobId": job_id,
                "sourceType": "admin-upload",
                "sourceFileId": source_file_id,
                "fileSize": total,
                "title": title,
                "status": "queued",
                "createdAt": _now(),
                "updatedAt": _now(),
            }
            await asyncio.to_thread(_insert_admin_job, job)
        except HTTPException:
            if source_file_id is not None:
                try:
                    await asyncio.to_thread(_delete_source_object, source_file_id)
                except Exception:
                    log.warning("could not clean up unqueued GridFS source")
            raise
        except Exception as exc:
            log.warning("GridFS upload could not be queued: %s", type(exc).__name__)
            if source_file_id is not None:
                try:
                    await asyncio.to_thread(_delete_source_object, source_file_id)
                except Exception:
                    log.warning("could not clean up unqueued GridFS source")
            if "space quota" in str(exc).lower() or "storage quota" in str(exc).lower():
                raise HTTPException(
                    status_code=507,
                    detail="MongoDB storage is full. Delete old videos or upgrade the database tier.",
                ) from None
            raise HTTPException(status_code=503, detail="MongoDB storage or queue is unavailable") from None

        _worker_wake.set()
        return {"job": {"id": job_id, "title": title, "sourceSizeBytes": total, "status": "queued"}}
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


@app.get("/api/admin/jobs/{job_id}")
def admin_job_status(job_id: str, request: Request):
    _require_api_key(request, "ADMIN_API_KEY")
    if not re.fullmatch(r"[a-f0-9]{32}", job_id):
        raise HTTPException(status_code=404, detail="Job not found")
    try:
        _ensure_indexes()
        doc = _db().jobs.find_one({"jobId": job_id})
        if not doc:
            raise HTTPException(status_code=404, detail="Job not found")
        job = {
            "id": job_id,
            "title": doc.get("title", "Video"),
            "status": doc.get("status", "queued"),
        }
        if doc.get("error"):
            job["error"] = str(doc["error"])[:240]
        if doc.get("videoId"):
            job["videoId"] = doc["videoId"]
        updated = doc.get("updatedAt")
        if hasattr(updated, "isoformat"):
            job["updatedAt"] = updated.isoformat()
        return {"job": job}
    except HTTPException:
        raise
    except Exception as exc:
        log.warning("job status unavailable: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Job status is temporarily unavailable") from None


@app.get("/api/admin/videos")
def admin_list_videos(request: Request):
    _require_api_key(request, "ADMIN_API_KEY")
    try:
        _ensure_indexes()
        docs = _db().videos.find({"status": "ready"}).sort("createdAt", -1).limit(100)
        return {"videos": [_public_video(doc) for doc in docs]}
    except HTTPException:
        raise
    except Exception as exc:
        log.warning("admin video list unavailable: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Video list is temporarily unavailable") from None


@app.delete("/api/admin/videos/{video_id}")
def admin_delete_video(video_id: str, request: Request):
    _require_api_key(request, "ADMIN_API_KEY")
    if not re.fullmatch(r"[a-f0-9]{32}", video_id):
        raise HTTPException(status_code=404, detail="Video not found")
    try:
        _ensure_indexes()
        db = _db()
        doc = db.videos.find_one({"videoId": video_id})
        if not doc:
            raise HTTPException(status_code=404, detail="Video not found")
        file_id = doc.get("fileId")
        if file_id is not None:
            try:
                _gridfs().delete(file_id)
            except NoFile:
                pass
        db.videos.delete_one({"videoId": video_id})
        return {"ok": True, "deleted": video_id}
    except HTTPException:
        raise
    except Exception as exc:
        log.warning("video deletion unavailable: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Video could not be deleted") from None


@app.get("/api/videos")
def list_videos(request: Request):
    _require_api_key(request, "WATCH_API_KEY")
    try:
        _ensure_indexes()
        docs = _db().videos.find({"status": "ready"}).sort("createdAt", -1).limit(100)
        return {"videos": [_public_video(doc) for doc in docs]}
    except HTTPException:
        raise
    except Exception as exc:
        log.warning("catalogue unavailable: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Catalogue is temporarily unavailable") from None


@app.get("/api/videos/{video_id}/file")
def download_video(video_id: str, request: Request):
    _require_api_key(request, "WATCH_API_KEY")
    if not re.fullmatch(r"[a-f0-9]{32}", video_id):
        raise HTTPException(status_code=404, detail="Video not found")
    try:
        _ensure_indexes()
        doc = _db().videos.find_one({"videoId": video_id, "status": "ready"})
        if not doc:
            raise HTTPException(status_code=404, detail="Video not found")
        total = int(doc["sizeBytes"])
        range_header = request.headers.get("range")
        selected = _parse_range(range_header, total) if range_header else None
        if range_header and selected is None:
            return JSONResponse(
                status_code=416,
                content={"detail": "Range not satisfiable"},
                headers={"Content-Range": "bytes */%d" % total, "Accept-Ranges": "bytes"},
            )
        body = _gridfs().open_download_stream(doc["fileId"])
        if int(body.length) != total:
            body.close()
            raise HTTPException(status_code=503, detail="Stored video length does not match the catalogue")
        status_code = 200
        response_length = total
        headers = {"Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff"}
        if selected:
            start, end = selected
            body.seek(start)
            status_code = 206
            response_length = end - start + 1
            headers["Content-Range"] = "bytes %d-%d/%d" % (start, end, total)
        headers["Content-Length"] = str(response_length)
        headers["Content-Disposition"] = "attachment; filename*=UTF-8''%s.zvd" % quote(_safe_title(doc.get("title", "Video")))
        headers["ETag"] = '"%s"' % doc.get("sha256", "")
        return StreamingResponse(
            _stream_object(body, length=response_length),
            status_code=status_code,
            media_type="application/octet-stream",
            headers=headers,
        )
    except HTTPException:
        raise
    except NoFile:
        raise HTTPException(status_code=404, detail="Video object not found") from None
    except Exception as exc:
        log.warning("GridFS download unavailable: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Database file storage is temporarily unavailable") from None


@app.post("/api/admin/videos", status_code=201)
async def upload_zvd(request: Request):
    """Stream one already-encoded .zvd to temporary disk and then GridFS.

    Body is raw application/octet-stream; use X-Video-Title and X-API-Key.
    Render's filesystem is only scratch; MongoDB holds the durable copy.
    """
    _require_api_key(request, "ADMIN_API_KEY")
    title = _safe_title(request.headers.get("x-video-title", "Video"))
    max_bytes = _positive_int("MAX_ZVD_BYTES", 128 * 1024 * 1024)
    declared = request.headers.get("content-length")
    if declared:
        try:
            if int(declared) > max_bytes:
                raise HTTPException(status_code=413, detail=".zvd exceeds MAX_ZVD_BYTES")
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid Content-Length") from None

    tmp_path = None
    total = 0
    try:
        with tempfile.NamedTemporaryFile(prefix="wristvault-upload-", suffix=".zvd", delete=False) as tmp:
            tmp_path = tmp.name
            async for chunk in request.stream():
                total += len(chunk)
                if total > max_bytes:
                    raise HTTPException(status_code=413, detail=".zvd exceeds MAX_ZVD_BYTES")
                tmp.write(chunk)
        if total == 0:
            raise HTTPException(status_code=400, detail="Empty request body")
        try:
            video = await asyncio.to_thread(_store_zvd, tmp_path, title, "admin-upload")
        except ZvdFormatError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
        except ValueError as exc:
            raise HTTPException(status_code=413, detail=str(exc)) from None
        except HTTPException:
            raise
        except Exception as exc:
            log.warning("admin upload failed: %s", type(exc).__name__)
            raise HTTPException(status_code=503, detail="Upload could not be stored") from None
        return {"video": video}
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _telegram_base() -> str:
    return _env("TELEGRAM_API_BASE", "https://api.telegram.org").rstrip("/")


def _download_telegram_file(file_id: str, destination: Path, known_size: int) -> int:
    token = _env("TELEGRAM_BOT_TOKEN")
    if not token:
        raise RuntimeError("Telegram bot is not configured")
    max_source = _positive_int("MAX_SOURCE_BYTES", 50 * 1024 * 1024)
    if known_size > max_source:
        raise RuntimeError("Telegram video exceeds MAX_SOURCE_BYTES")
    base = _telegram_base()
    if known_size > 20 * 1024 * 1024 and "api.telegram.org" in base:
        raise RuntimeError("Video is over 20 MiB; configure TELEGRAM_API_BASE to use a local Bot API server")

    try:
        response = requests.get(
            "%s/bot%s/getFile" % (base, token),
            params={"file_id": file_id},
            timeout=(10, 30),
        )
        response.raise_for_status()
        result = response.json()
        if not result.get("ok") or not result.get("result", {}).get("file_path"):
            raise RuntimeError("Telegram getFile failed")
        file_path = result["result"]["file_path"]
    except Exception:
        raise RuntimeError("Telegram could not provide the video file") from None

    url = "%s/file/bot%s/%s" % (base, token, quote(file_path, safe="/"))
    downloaded = 0
    try:
        with requests.get(url, stream=True, timeout=(15, 180)) as response:
            response.raise_for_status()
            content_length = int(response.headers.get("Content-Length", "0") or 0)
            if content_length > max_source:
                raise RuntimeError("Telegram video exceeds MAX_SOURCE_BYTES")
            with destination.open("wb") as output:
                for chunk in response.iter_content(chunk_size=512 * 1024):
                    if not chunk:
                        continue
                    downloaded += len(chunk)
                    if downloaded > max_source:
                        raise RuntimeError("Telegram video exceeds MAX_SOURCE_BYTES")
                    output.write(chunk)
    except RuntimeError:
        raise
    except Exception:
        raise RuntimeError("Telegram download failed; check the Bot API server and network") from None
    if downloaded == 0:
        raise RuntimeError("Telegram returned an empty file")
    return downloaded


def _send_telegram_message(chat_id, text: str) -> None:
    token = _env("TELEGRAM_BOT_TOKEN")
    if not token or chat_id is None:
        return
    try:
        requests.post(
            "%s/bot%s/sendMessage" % (_telegram_base(), token),
            json={"chat_id": chat_id, "text": text[:3500]},
            timeout=(5, 15),
        ).raise_for_status()
    except Exception:
        log.warning("Telegram status message was not delivered")


def _encoder_command(source: Path, output_prefix: Path) -> list[str]:
    if (_env("ZVD_FORMAT", "6") or "6").strip() == "5":
        return _encoder_command_v5(source, output_prefix)
    # ZVD-6. Главная ручка — ZVD_OPS: сколько заливок канваса часы рисуют за
    # кадр. Счётчик в плеере («4.0 fps · 430 оп · 55%») показывает, есть ли запас.
    return [
        sys.executable,
        str(ENCODER),
        str(source),
        "--out",
        str(output_prefix),
        "--fps",
        str(_positive_int("ZVD_FPS", 4)),
        "--w",
        str(_positive_int("ZVD_WIDTH", 240)),
        "--h",
        str(_positive_int("ZVD_HEIGHT", 160)),
        "--colors",
        str(_positive_int("ZVD_COLORS", 64)),
        "--gop",
        str(_positive_int("ZVD_GOP_FRAMES", 40)),
        "--ops",
        str(_positive_int("ZVD_OPS", 450)),
        "--burst",
        str(_nonnegative_float("ZVD_BURST", 4.0)),
        "--thresh",
        str(_nonnegative_float("ZVD_THRESH", 9.0)),
        "--snap-sec",
        str(_nonnegative_float("ZVD_SNAP_SEC", 10.0)),
        "--subtitle-band-pct",
        _env("ZVD_SUBTITLE_BAND_PCT", "20") or "20",
    ]


def _encoder_command_v5(source: Path, output_prefix: Path) -> list[str]:
    command = [
        sys.executable,
        str(ENCODER_V5),
        str(source),
        "--out",
        str(output_prefix),
        "--fps",
        str(_positive_int("ZVD_FPS", 6)),
        "--w",
        str(_positive_int("ZVD_WIDTH", 240)),
        "--h",
        str(_positive_int("ZVD_HEIGHT", 160)),
        "--colors",
        str(_positive_int("ZVD_COLORS", 64)),
        "--gop",
        str(_positive_int("ZVD_GOP_FRAMES", 36)),
        "--dither",
        _env("ZVD_DITHER", "off") or "off",
        "--diff-thresh",
        str(_nonnegative_float("ZVD_DIFF_THRESH", 32.0)),
        "--residue-pct",
        str(_nonnegative_float("ZVD_RESIDUE_PCT", 4.5)),
        "--block-err",
        str(_nonnegative_float("ZVD_BLOCK_ERR", 20.0)),
        "--max-rects",
        str(_positive_int("ZVD_MAX_RECTS", 520)),
        # Только защищённый профиль (нижние строки субтитров) строит дельты
        # ЗАМЕНОЙ снимка, а не поверх предыдущего кадра.
        "--subtitle-band-pct",
        _env("ZVD_SUBTITLE_BAND_PCT", "20") or "20",
    ]
    return command


def _process_job(job: dict) -> None:
    chat_id = job.get("chatId")
    title = _safe_title(job.get("title", "Video"))
    source_type = job.get("sourceType", "telegram")
    source_file_id = job.get("sourceFileId")
    job_query = {"jobId": job["jobId"]} if job.get("jobId") else {"updateId": job.get("updateId")}
    jobs = None
    try:
        jobs = _db().jobs
        max_source = _positive_int("MAX_SOURCE_BYTES", 50 * 1024 * 1024)
        known_size = int(job.get("fileSize") or 0)
        if known_size > max_source:
            raise RuntimeError("Video is larger than the configured source limit")
        # Исходник MP4 и результат энкодера нужны только до сохранения GridFS:
        # каталог удаляется сразу после _store_zvd (и при ошибке), чтобы видео
        # не оставалось на диске сервера.
        with tempfile.TemporaryDirectory(prefix="wristvault-job-", ignore_cleanup_errors=True) as directory:
            folder = Path(directory)
            source = folder / "source.mp4"
            if source_type == "admin-upload":
                if not source_file_id:
                    raise RuntimeError("Uploaded source is unavailable")
                _download_source_object(source_file_id, source, max_source)
                storage_source = "admin-upload"
            else:
                _download_telegram_file(job["fileId"], source, known_size)
                storage_source = "telegram"

            output_prefix = folder / "encoded-video"
            env = os.environ.copy()
            env.update(
                {
                    "OMP_NUM_THREADS": "1",
                    "OPENBLAS_NUM_THREADS": "1",
                    "MKL_NUM_THREADS": "1",
                    "NUMEXPR_NUM_THREADS": "1",
                }
            )
            timeout = _positive_int("ENCODER_TIMEOUT_SECONDS", 6 * 60 * 60)
            result = subprocess.run(
                _encoder_command(source, output_prefix),
                cwd=str(ROOT),
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                timeout=timeout,
                check=False,
            )
            if result.returncode != 0:
                # Never echo full command output to the webhook/user; it may contain paths.
                log.warning("encoder exited with status %d", result.returncode)
                raise RuntimeError("Video encoding failed; check source format or worker limits")
            output_file = Path(str(output_prefix) + ".zvd")
            if not output_file.is_file():
                raise RuntimeError("Encoder did not produce a ZVD file")
            video = _store_zvd(output_file, title, storage_source)

        jobs.update_one(
            job_query,
            {"$set": {"status": "ready", "videoId": video["id"], "updatedAt": _now()}},
        )
        _send_telegram_message(
            chat_id,
            "WristVault: готово — %s (%.1f МБ). Откройте галерею и обновите список." % (
                video["title"],
                video["sizeBytes"] / 1048576.0,
            ),
        )
    except Exception as exc:
        if isinstance(exc, RuntimeError):
            user_message = str(exc)
        elif "space quota" in str(exc).lower() or "storage quota" in str(exc).lower():
            user_message = "В MongoDB закончился лимит места. Удалите старые видео или увеличьте тариф базы."
        else:
            user_message = "Обработка не удалась; попробуйте ещё раз позже."
        try:
            if jobs is None:
                jobs = _db().jobs
            jobs.update_one(
                job_query,
                {"$set": {"status": "failed", "error": user_message[:240], "updatedAt": _now()}},
            )
        except Exception as db_exc:
            log.warning("could not save failed job status: %s", type(db_exc).__name__)
        log.warning("video job %s failed: %s", str(job.get("jobId") or job.get("updateId")), type(exc).__name__)
        _send_telegram_message(chat_id, "WristVault: " + user_message)
    finally:
        if source_file_id:
            try:
                _delete_source_object(source_file_id)
            except Exception as exc:
                log.warning("could not remove temporary source object: %s", type(exc).__name__)


def _worker_loop() -> None:
    while True:
        try:
            _ensure_indexes()
            job = _db().jobs.find_one_and_update(
                {"status": "queued"},
                {"$set": {"status": "processing", "updatedAt": _now()}},
                sort=[("createdAt", 1)],
                return_document=ReturnDocument.AFTER,
            )
        except Exception as exc:
            log.warning("background queue unavailable: %s", type(exc).__name__)
            _worker_wake.wait(10)
            _worker_wake.clear()
            continue
        if job is None:
            _worker_wake.wait(5)
            _worker_wake.clear()
            continue
        _process_job(job)


def _start_worker() -> None:
    global _worker_thread
    if _worker_thread and _worker_thread.is_alive():
        return
    _worker_thread = threading.Thread(target=_worker_loop, name="wristvault-encoder", daemon=True)
    _worker_thread.start()


@app.on_event("startup")
def startup():
    try:
        _ensure_indexes()
        _db().jobs.update_many(
            {"status": "processing", "updatedAt": {"$lt": _now() - timedelta(minutes=30)}},
            {"$set": {"status": "queued", "updatedAt": _now()}},
        )
    except Exception as exc:
        log.warning("database initialization deferred: %s", type(exc).__name__)
    _start_worker()


@app.post("/webhook/telegram")
async def telegram_webhook(request: Request):
    expected = _env("TELEGRAM_WEBHOOK_SECRET")
    if not expected:
        raise HTTPException(status_code=503, detail="Telegram webhook is not configured")
    supplied = request.headers.get("x-telegram-bot-api-secret-token", "")
    if not supplied or not hmac.compare_digest(supplied, expected):
        raise HTTPException(status_code=401, detail="Invalid webhook secret")
    try:
        update = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON update") from None
    message = update.get("message") or update.get("edited_message") or {}
    video = message.get("video")
    if not video:
        document = message.get("document") or {}
        if str(document.get("mime_type", "")).startswith("video/"):
            video = document
    if not video or not video.get("file_id"):
        return {"ok": True, "ignored": True}
    if not _env("TELEGRAM_BOT_TOKEN"):
        raise HTTPException(status_code=503, detail="Telegram bot is not configured")
    allowed_users = {item.strip() for item in _env("TELEGRAM_ALLOWED_USER_IDS").split(",") if item.strip()}
    if not allowed_users:
        raise HTTPException(status_code=503, detail="Telegram allowed users are not configured")
    sender_id = (message.get("from") or {}).get("id")
    if sender_id is None or str(sender_id) not in allowed_users:
        return {"ok": True, "ignored": True}
    update_id = update.get("update_id")
    if update_id is None:
        raise HTTPException(status_code=400, detail="Missing update_id")
    chat_id = (message.get("chat") or {}).get("id")
    raw_title = video.get("file_name") or message.get("caption") or "Video"
    title = _safe_title(Path(str(raw_title)).stem)
    job = {
        "updateId": int(update_id),
        "chatId": chat_id,
        "fileId": str(video["file_id"]),
        "fileSize": int(video.get("file_size") or 0),
        "title": title,
        "status": "queued",
        "createdAt": _now(),
        "updatedAt": _now(),
    }
    try:
        _ensure_indexes()
        _db().jobs.insert_one(job)
    except DuplicateKeyError:
        return {"ok": True, "status": "already-queued"}
    except HTTPException:
        raise
    except Exception as exc:
        log.warning("could not enqueue Telegram update: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Queue is temporarily unavailable") from None
    _worker_wake.set()
    return {"ok": True, "status": "queued"}
