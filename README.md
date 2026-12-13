<div align="center">

<h1>English</h1>

</div>
# WristVault — gallery for Amazfit T-Rex 3

WristVault consists of a Zepp OS app (1.3.0), a Python/FastAPI API, and a streaming MP4→ZVD-6 encoder (see "Changes in 1.3.0" for the fast format and the FPS counter). The watch does not store video in the install package: it receives the selected `.zvd` from the server catalog through the phone's Side Service and Zepp TransferFile. Player 1.1.0 still plays old ZVD-4 files; the server encodes new uploads as ZVD-5 (these require app 1.1.0).

## What the server does

- `GET /admin` — an MP4 upload page. The administrator enters `ADMIN_API_KEY`, selects an MP4 up to **50 MiB**, sets a title, and sees upload/encoding progress. The browser app does not store the key.
- `POST /api/admin/uploads` — streaming MP4 upload with server-side limit enforcement. The incoming file is written to a temporary disk in small blocks, then goes into MongoDB GridFS and is queued.
- A single background worker sequentially downloads the source from GridFS to a temporary file, runs the streaming encoder, validates the ZVD, and saves the result back to GridFS. After processing, the source MP4 is deleted.
- `GET /api/admin/jobs/{id}` — job status; the `/admin` page checks it automatically.
- `GET /api/admin/videos` and `DELETE /api/admin/videos/{id}` — list and delete files in GridFS; the `/admin` page shows the catalog and deletes videos to free up the M0 quota.
- `GET /api/videos` and Range download of `.zvd` for the watch app. The catalog/queue and files live in MongoDB; the Render filesystem is used only for temporary files.
- The Telegram webhook remains optional; senders can be restricted with `TELEGRAM_ALLOWED_USER_IDS`.

GridFS is used for files larger than 16 MiB: MongoDB stores them in chunks in a separate pair of collections rather than in a single BSON document. Official description: [MongoDB GridFS](https://www.mongodb.com/docs/manual/core/gridfs/).

**The input limit is 50 MiB (52,428,800 bytes).** The ZVD output is limited by `MAX_ZVD_BYTES` (128 MiB by default). ZVD is designed for watches, so the conversion does not guarantee that any video will end up smaller than the source: the size depends on motion and duration. For the old profile, in a full local test a 12.79 MB / 23-minute source produced a ZVD-5 of about 12 MiB, while ZVD-4 produced 7.75 MiB with a noticeably coarser picture.

## Free MongoDB Atlas

MongoDB Atlas **Free / M0** is suitable for free personal testing. The Blueprint asks only for `MONGODB_URI`; S3 and a separate object storage service are no longer needed. M0 has a hard limit of **0.5 GB (512 MB)** for documents and indexes, including GridFS chunks; it is not an unlimited archive. The source is deleted after encoding, but while a job is running both the input and the output are in the database at the same time. M0 has no regular automatic backups — keep your sources yourself. Official limits: [Atlas Free Cluster Limits](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/).

## Preparing and running on Render

`render.yaml` is in the repository root and runs Python from the repository root so that the encoder is also included in the deploy. To create the service:

1. Create a free MongoDB Atlas **M0** cluster, a database/user, and copy the connection URI. Add Render to the Atlas allowed IP list; for a hobby deployment `0.0.0.0/0` is usually used, but then protect the database with a long password and do not publish the URI.
2. Upload the project to a GitHub repository and in Render choose **New → Blueprint**, then connect the repository. Render reads `render.yaml` from the root.
3. When syncing the Blueprint, enter the URI in `MONGODB_URI`. The Blueprint itself creates separate random `WATCH_API_KEY`, `ADMIN_API_KEY`, and `TELEGRAM_WEBHOOK_SECRET`.
4. After the deploy, check `https://<service-name>.onrender.com/health`; open the upload page at `https://<service-name>.onrender.com/admin`.
5. Copy `ADMIN_API_KEY` from the Render Environment into the `/admin` form. In the watch app settings, enter the service URL and **`WATCH_API_KEY`**. Do not put `ADMIN_API_KEY` into the watch and do not send secrets in chat.

The Blueprint uses the Render `free` plan in the Frankfurt region and a single Uvicorn worker. A Free Web Service goes to sleep after 15 minutes without incoming requests; keep the `/admin` page open during packaging, since it polls the job every 2.5 seconds. For round-the-clock operation without sleep you need a paid always-on plan. See [Render Free limitations](https://render.com/docs/free).

## Uploading MP4 via the API

You can use the `/admin` web page or send the raw file directly (not `multipart/form-data`):

```bash
curl -X POST 'https://<имя-сервиса>.onrender.com/api/admin/uploads' \
  -H 'X-API-Key: <ADMIN_API_KEY>' \
  -H 'X-Video-Title-Encoded: Episode%201' \
  -H 'Content-Type: video/mp4' \
  --data-binary @episode.mp4
```

The `202` response contains the job ID. You can check it like this:

```bash
curl 'https://<имя-сервиса>.onrender.com/api/admin/jobs/<JOB_ID>' \
  -H 'X-API-Key: <ADMIN_API_KEY>'
```

When `status` becomes `ready`, the video appears in the "SERVER" tab of the app. The finished ZVD is self-contained: the keys are embedded in a single file. You can delete an unneeded video and free up space with the "Delete" button on `/admin` or with this request:

```bash
curl -X DELETE 'https://<имя-сервиса>.onrender.com/api/admin/videos/<VIDEO_ID>' \
  -H 'X-API-Key: <ADMIN_API_KEY>'
```

### Telegram limit

The standard cloud Telegram Bot API downloads files up to 20 MB via `getFile`. For larger videos use `/admin`; to send larger videos directly through Telegram you would need a separate local Bot API Server.

## Local encoding

You need the dependencies from `server/requirements.txt`:

```bash
python encoder/zvd6_encoder.py input.mp4 --out output --fps 4 --w 240 --h 160 --colors 64 --ops 450
```

This is the new ZVD-6 format (player 1.3.0+), described in "Changes in 1.3.0". The previous ZVD-5 encoder is retained: `python encoder/zvd5_stream_encoder.py input.mp4 --out output --fps 6 --w 240 --h 160 --colors 64`; the paragraphs below describe it.

Since version 1.2.4, keys and deltas are written as compact chunks 8/7 (range coder, file 2.5–2.8 times smaller, see "Changes in 1.2.4"); `--legacy-ops` restores the previous types 6/1.

The T‑Rex 3 profile uses 240×160, 6 fps, and up to 64 colors per group of 36 frames. Since version 1.2.3, keys are encoded as RLE over the GOP palette (no PNG), and changes are described relative to the nearest key. The subtitle area (the bottom 20% of the frame) gets triple weight when training the group palette and is cropped more sharply than the upper part: white letters get their own place in the palette instead of fading out against a dark background. The player fits the frame into the round 480×480 screen. With the standard settings the video area is approximately 396×264. Dithering is off by default.

The old ZVD-4 encoder (`encoder/zvd_stream_encoder.py`) is kept for compatibility and local experiments; the server uses ZVD-5.

## Building the Zepp OS app

Requires Node.js 22+ and Zeus CLI. The build script pins the versions of Zeus CLI and the helper package:

```bash
cd cool-project
npm install
npm test
npm run build
```

`app.json` keeps `appId: 28391` from the original project and the T-Rex 3 target profiles. To publish through your own Zepp account, replace the appId with the one issued to your account. `npm run build` confirms that the package builds, but does not replace a physical check of installation and transfer on the watch.

## Checks

```bash
python -m unittest discover -s tests -v
python -m py_compile server/app/main.py server/app/zvd.py encoder/zvd_encoder_v5.py encoder/zvd_stream_encoder.py
cd cool-project && npm test && npm run build
```

## App settings (no secrets in code)

The server address, Watch API key, and PIN are **not stored in the source code**. After installing the app on the watch, open the WristVault settings in Zepp on your phone and fill in three fields: the server URL (for example `https://clocks-zpli.onrender.com`), `WATCH_API_KEY` from Render, and the gallery PIN. The values are stored in the phone's settingsStorage; they are not baked into the `.zab` package.

The PIN for offline "Watch" entry is verified by the watch itself, so it must be duplicated locally once before building: `cool-project/utils/constants.js` → `WATCH_PIN` (the default is empty — offline entry is closed until you fill it in). The file `cool-project/app-side/config.js` is only a dev fallback for the same settings for local builds; it is listed in `.gitignore`, and a template lies next to it (`config.example.js`). Never commit a filled-in `config.js`, `.env`, built `.zab` files, or encoded `.zvd` files.

The PIN in the app is only an interface lock, not video encryption.

The start screen has two entries: "Watch" — offline, the PIN is verified on the watch itself, no phone needed; "Upload" — online, the PIN and catalog go through the phone and server.

Key frames in .zvd are now written as RGB PNG: palette PNGs with bit depth below 8 might not be rendered by the watch decoder (black screen with live deltas). Videos already uploaded to the server must be re-encoded — delete the old video on `/admin` and upload the MP4 again.

## Quick test on a computer (no watch or server)

The `tools/watch-test/` folder contains `watch_test.py`: it encodes a video into `.zvd` with the same encoder and profile as the server, and immediately produces a preview MP4 at the video size used in the player (6 fps, no sound) plus a poster of the middle frame. On Windows it is convenient to drag a video onto `encode_and_preview.bat` (dependencies are installed by `install_deps.bat`). A quick test of a one-minute piece without encoding the whole series:

```bash
python tools/watch-test/watch_test.py video.mp4 --start 600 --duration 60
python tools/watch-test/watch_test.py --preview-from video-watch.zvd   # preview only
```

Details are in `tools/watch-test/README.txt`.

## Changes in 1.1.1

Fix for the first-frame ghost on the watch: inline PNG keys are now written to a new file each time (`inline-k<N>.png`) instead of ping-ponging between two names — IMG and canvas.drawImage cache the image by path, and when returning to the old name the old frame was shown, over which the deltas drew a "ghost" (the first frame of Light was left behind). Old temporary keys are deleted automatically (the last two remain).

## Controls on the T‑Rex 3

The T‑Rex 3 has four buttons and no crown. In the gallery, **UP** is the previous page, **DOWN** is the next page, **BACK** is back. In the player, **UP** is +30 s, **DOWN** is −30 s, **SELECT** is pause and resume, **BACK** is exit. A tap on the left or right third of the video goes to the previous or next key frame; a tap in the center pauses.

## Changes in 1.3.0 — ZVD-6: 9× less work per frame, FPS counter

**Why it was 0.5 fps.** On live video the ZVD-5 encoder wrote almost every frame as a full key (225 frames out of 240 in the test clip), and a key is 2000–7000 `canvas.drawRect` calls plus a range decoder in JS. The watch pays time for every call through the JS → UI bridge, so a frame took about two seconds.

**What it is now.** The new ZVD-6 format (`encoder/zvd6_encoder.py`, used by the server by default):

- A frame is a list of "rectangle with a color" fills that are drawn **directly onto the canvas over the previous frame**. There is no longer a `FILL_RECT` pool over the video (0 widgets), no images and no files, and no keys during normal playback.
- The encoder keeps an exact copy of the watch screen and, for each frame, chooses the fills that reduce the error the most. Whatever does not fit is drawn in the following frames. A static picture costs no operations at all.
- **A hard budget: `--ops` fills per frame** (450 by default). A scene-change frame gets a one-time burst of `--burst` budgets so that the new scene appears whole at once. When too much changes, the frame is laid down as a 16/8/4/2 px mosaic and sharpened by the following frames.
- The stream is byte-based, 3 bytes per fill; the decoder on the watch is a single short loop with no bit coders, hashes, or sorting.
- The subtitle band (bottom 20%) has ten times the priority and a threshold that is twice as strict.
- Seeking uses canvas snapshots every 10 s (`--snap-sec`). During normal playback the snapshots are skipped without reading. UP/DOWN land on the snapshot closest to ±30 s (accuracy ±5 s); a tap on the edge of the video goes to the previous/next snapshot. The snapshot index is at the end of the file and is read in one go (previously — a pass over the entire file).
- 64 colors instead of 32: on the watch this is free.

**FPS counter.** Above the video there is a green line, updated once per second: `4.0 fps · 430 оп · 55%` — actual frames per second, fills per frame, and the share of time taken by decoding and drawing. For old files (ZVD-4/5) it shows `0.5 fps · 1900 мс`.

**Measurements** (the `tools/bench/player-bench.mjs` bench runs the real `page/player.js` with stubbed `@zos` modules; 240×160, 4 fps):

| clip | format | bridge calls per frame | JS per frame (Node `--jitless`) | PSNR | subtitle PSNR | size |
|---|---|---|---|---|---|---|
| cartoon with subtitles, 60 s | ZVD-5 (as before) | 4627 | 10.7 ms | 25.76 dB | 29.00 dB | 731 KB |
| | **ZVD-6, 450 ops** | **525** | **0.11 ms** | 25.62 dB | 28.34 dB | 573 KB |
| trailer, dark, a cut every second, 52 s | ZVD-5 | 1350 | 4.1 ms | 35.31 dB | — | 207 KB |
| | **ZVD-6, 450 ops** | **459** | **0.10 ms** | 35.38 dB | — | 402 KB |

From "2 seconds per frame at 4627 calls" we get no more than ≈0.43 ms per call; then 525 calls take ≤ 230 ms, i.e. 4 fps and higher.

**Honest about the limits.**

- **I did not measure on an actual watch** — I don't have one. The numbers above are call counts and JS time on the bench; the real fps will be shown by the counter in the player.
- The gain depends on the material: on a fast-moving clip the number of calls dropped 8.8×, on the dark trailer 2.9× (there the old format was already lighter). JS time dropped 40–95× in both cases.
- Sharpness during motion is limited by the budget. Still and slow content looks the same or better than before (64 colors), but with constant motion and right after a cut the picture is softer for a few frames: the worst 5% of frames are 21.4 dB versus 22.9 dB. This is the price of speed: the old format drew such frames sharply, but at two seconds each.
- Frames are never skipped (each is drawn over the previous one). If the watch cannot keep up, the video plays slower than real time — there is no sound and subtitles are baked into the frame, so there will be no desync.
- Size: from −20% to ×2 relative to ZVD-5 1.2.4, depending on the material (the stream has no entropy coder, but the decoder is almost free).

**How to choose `ZVD_OPS`** (in `render.yaml` / Environment on Render, locally — `--ops`):

| the counter shows | what to do |
|---|---|
| fps equals the file's fps, percentage below ~50 | there is headroom — raise it: 700, then 1000. The picture will be sharper during motion |
| fps equals the file's fps, percentage 50–80 | leave as is |
| fps is lower than the file's fps | lower it: 350, 250. Or `ZVD_FPS=3` |

**What you need to do.** Rebuild and reinstall the app (`cd cool-project && npm run build`, version 1.3.0) and re-encode your videos: the old player does not read ZVD-6 ("ZVD not found"). Player 1.3.0 plays old ZVD-4/5 files as before. To go back to the previous encoder on the server, set `ZVD_FORMAT=5`.

The format is described in the header of `encoder/zvd6_encoder.py`, the decoder is `cool-project/utils/zvd.js` (`paintOps`, `paintSnap`), and the player path is the "ZVD-6" block in `page/player.js`. Tests: `tests/test_zvd6.py`, `cool-project/tests/zvd6.test.mjs` (fixture — `python tests/gen_zvd6_fixture.py`). The encoder can check itself: `--verify` re-reads the file and compares every seek snapshot with sequential playback.

```bash
python encoder/zvd6_encoder.py input.mp4 --out output --fps 4 --ops 450 --verify
node --jitless tools/bench/player-bench.mjs cool-project output.zvd     # bridge calls and JS time
python tools/bench/quality.py input.mp4 output.zvd                      # PSNR relative to the source
```

## Changes in 1.2.4 — file 2.5–2.8 times smaller, same picture

After the switch from PNG keys to RLE (1.2.3) the file grew: a key weighed 3–6 KB instead of ~1.4 KB for a PNG (RLE does not look at the neighboring row), and deltas were stored at 3 bytes per run, although two thirds of the runs are single pixels. Now the same rectangles are written more compactly; nothing changes on the watch, not by a single pixel.

- **Type 8 `KEY_RC`** (replaces type 6) — a full key in the style of G4 fax: each row is encoded relative to the previous one (a run boundary is almost always in the same column ±2, and the color is the same as the one above it); the stream is an adaptive binary range coder (as in LZMA). Keys are about 3 times smaller.
- **Type 7 `DELTA_RC`** (replaces type 1) — the same `skip/cnt/color`, but with adaptive Exp-Golomb + a color tree; region bboxes are 8 bits instead of 16. Deltas are 2.0–2.8 times smaller.
- The probability model is reset at the start of **every** chunk: seeking to any key and skipping frames work as before, nothing is carried over between frames. Memory on the watch: two arrays of ~600 `Uint16` and two key rows, with no per-frame allocations.
- Rectangles, their order, and palettes match the old types. Verified on every chunk (the Python reference, the player's JS decoder, and the preview simulator produce identical frames).

Measurements on three test clips (240×160, 6 fps, 64 colors, bottom 20% — subtitles):

| clip | before (1.2.3) | after (1.2.4) | ratio |
|---|---|---|---|
| 20 s, noisy, 31 keys | 273,087 B | 106,799 B | 2.56 |
| 10 s, 11 keys | 119,694 B | 46,258 B | 2.59 |
| 13 s, few keys, deltas | 84,648 B | 30,393 B | 2.79 |

What you need to know:

- Files in the new format are played **only by player 1.2.4+** (it still reads old `.zvd` files with types 1/6). Re-encode your videos and reinstall the app.
- The range-coder decoder is heavier than flat RLE: in Node with the JIT disabled (`--jitless`) it takes ~0.6 ms per delta and ~3 ms per key versus 0.05 and 0.25 ms. These are fractions of the 90–150 ms the watch spends on drawing, but **I did not measure on an actual watch**. If you see stuttering on your unit, encode with `--legacy-ops` (old types 1/6, file 2.5 times larger).
- The server (`server/app/zvd.py`) accepts types 7/8 and checks the key grid; `tools/watch-test` shows a preview of the new files (it needs `encoder/zvd_rc.py` next to the encoder, as well as `zvd5_stream_encoder.py`).
- The format and model are described in `encoder/zvd_rc.py`, and the decoder is `cool-project/utils/zvd.js` (`decodeDeltaRc`, `forEachKeyRc`). Tests: `tests/test_zvd_rc.py`, `cool-project/tests/rc-chunks.test.mjs` (the fixture is created by `python tests/gen_rc_fixture.py`).

## Changes in 1.2.3

Key frames are no longer PNG. The watch saved each PNG key into its own file and held the decoded image under its name (see 1.1.1), so memory accumulated, and after a minute or two the player started to lag. Now a key is RLE over the GOP palette indices (type 6, segmented): the watch draws it with rectangles directly on the canvas, with no files or images.

- The subtitle band (bottom 20% of the frame) is always per-pixel. The top is coarsened to 2×2, 4×4, or 8×8 blocks only when it does not fit within `--key-runs` (2000 rectangles by default). The band matches the previous version pixel for pixel; the top does too, until it is coarsened.
- Files need to be re-encoded: the old player draws the new format incorrectly. Old PNG keys are still read in version 1.2.3 but are not recommended.
- The encoder prints key statistics: how many there are, which `ub` values, how many rectangles per key. The server validates segmented keys on upload.
- The `FILL_RECT` widget pool is created based on the real `maxRects`: in a file without deltas no widgets are created.
- The preview (`tools/watch-test`) understands the new keys.
- The crown has been removed: T‑Rex 3 controls are described above.

## Changes in 1.2.2

Seeking in the player became fast and smooth. Previously, after each **UP/DOWN**, playback resumed by redrawing the key frame: the player rewrote the PNG on the watch, and the image widget "twitched" the video and the title. Now the player remembers that the required frame is already on screen and continues from the next one — it feels like an instant jump instead of a frame reload. Seeking still lands exactly within ±30 s and does not go past the start/end of the video. The **DOWN** button finally works: the handler referenced an undefined constant and crashed, so DOWN fell through to the "pause" branch.

The key frame is now drawn in a single layer: into the canvas (`canvas.drawImage`), and the `IMG` widget is enabled only if the canvas did not draw the image. Previously the key was written to both layers, and an `IMG` on top of the canvas could hold the old frame under the new panorama.

Subtitles: with a new conversion, the bottom 20% of the frame trains the group palette with triple weight. Measured on a dark scene with white subtitles: the average color error in the subtitle band decreased by about 7%. As before, only subtitles already "burned into" the video are handled, and old files must be re-encoded. The player itself switches the palette at the boundaries of subtitle groups — sharpness appears without a black plate under the text.

The group palette no longer fails for an empty/uniform image: the median cut could return fewer colors than requested, and encoding aborted with an error.

## Changes in 1.2.1

In the T‑Rex 3 player, the **UP** button seeks 30 seconds forward and **DOWN** 30 seconds back in video time. Pause and resume is the middle button **SELECT** (or a tap on the center of the video). A tap on the left/right third of the video seeks by key frames. When paused, seeking shows the new frame and stays paused; the current time is shown under the video. After seeking, the player resumes playback immediately without redrawing the key frame.

With a new conversion, the server and local preview preserve more detail in the bottom 20% of the frame, where subtitles are usually placed. Only subtitles already visible in the source video are handled. For comparison, the local utility can disable protection of this area with `--subtitle-band-pct 0`. Old ZVD files can still be watched. To apply the profile to them, re-encode the source video.

## Changes in 1.2.0

Playback was sped up 1.33 times (a 6 fps video runs as ~8 fps): the player follows real time and, when the processor falls behind, skips intermediate frames instead of slowing the motion down.

For files slower than 6 fps (for example 4 fps), the player shows each frame in two phases: first the changes are drawn semi-transparent (alpha 128) over the previous frame, and after half a period the same rectangles are redrawn in full color. The timer ticks every 500/fps ms, i.e. the screen updates 8 times per second — like the 6 fps profile with the 1.33 speedup, but with a third fewer frames in the file. Semi-transparency is drawn in hardware (FILL_RECT.alpha, API 3.0) and does not load the processor. Seeking, start, and key frames are always output as a solid frame, with no leftover half-phase. When starting from the beginning, there is a 0.7 s pause after the first frame so that the processor can digest the first key.
<div align="center">

<h1>Russian</h1>

</div>
# WristVault — галерея для Amazfit T-Rex 3

WristVault состоит из Zepp OS-приложения (1.3.0), Python/FastAPI API и потокового MP4→ZVD-6 encoder (см. «Изменения 1.3.0» — быстрый формат и счётчик FPS). Часы не хранят видео в пакете установки: они получают выбранный `.zvd` из каталога сервера через Side Service телефона и Zepp TransferFile. Плеер 1.1.0 по-прежнему проигрывает старые ZVD-4 файлы; новые загрузки сервер кодирует в ZVD-5 (для них нужно приложение 1.1.0).

## Что умеет сервер

- `GET /admin` — страница загрузки MP4. Администратор вводит `ADMIN_API_KEY`, выбирает MP4 до **50 MiB**, задаёт название и видит ход загрузки/кодирования. Ключ не сохраняется приложением в браузере.
- `POST /api/admin/uploads` — потоковая загрузка MP4 с серверной проверкой лимита. Входной файл пишется на временный диск небольшими блоками, затем попадает в MongoDB GridFS и ставится в очередь.
- Один фоновый worker последовательно скачивает source из GridFS во временный файл, запускает потоковый encoder, проверяет ZVD и сохраняет результат обратно в GridFS. После обработки исходный MP4 удаляется.
- `GET /api/admin/jobs/{id}` — статус задачи; страница `/admin` проверяет его автоматически.
- `GET /api/admin/videos` и `DELETE /api/admin/videos/{id}` — список и удаление файлов из GridFS; страница `/admin` показывает каталог и удаляет ролики, чтобы освобождать лимит M0.
- `GET /api/videos` и Range-скачивание `.zvd` для приложения часов. Каталог/очередь и файлы находятся в MongoDB; Render filesystem нужен только для временных файлов.
- Telegram webhook остаётся опциональным; отправители можно ограничить `TELEGRAM_ALLOWED_USER_IDS`.

Для файлов больше 16 MiB используется GridFS: MongoDB сохраняет их частями в отдельной паре коллекций, а не одним BSON-документом. Официальное описание: [MongoDB GridFS](https://www.mongodb.com/docs/manual/core/gridfs/).

**Входной лимит — 50 MiB (52 428 800 байт).** Результат ZVD ограничен `MAX_ZVD_BYTES` (128 MiB по умолчанию). ZVD предназначен для часов, поэтому конверсия не гарантирует, что любой ролик будет меньше исходного: размер зависит от движения и длительности. Для старого профиля в полном локальном тесте исходник 12,79 MB / 23 минуты дал ZVD-5 около 12 MiB, а ZVD-4 давал 7,75 MiB с заметно более грубой картинкой.

## Free MongoDB Atlas

Для бесплатного личного теста подойдёт MongoDB Atlas **Free / M0**. Blueprint просит только `MONGODB_URI`; S3 и отдельный объектный сервис больше не нужны. У M0 жёсткий лимит **0,5 GB (512 MB)** на документы и индексы, включая чанки GridFS; это не безлимитный архив. Исходник удаляется после кодирования, но на время задачи в базе одновременно лежат вход и выход. На M0 нет обычных автоматических резервных копий — сохраняйте исходники у себя. Официальные ограничения: [Atlas Free Cluster Limits](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/).

## Подготовка и запуск на Render

`render.yaml` лежит в корне и запускает Python из корня репозитория, чтобы encoder также попал в deploy. Чтобы создать сервис:

1. Создайте бесплатный MongoDB Atlas кластер **M0**, базу/пользователя и скопируйте URI подключения. Добавьте Render в список разрешённых IP Atlas; для хобби-деплоя обычно используют `0.0.0.0/0`, но тогда надёжно защитите базу длинным паролем и не публикуйте URI.
2. Загрузите проект в GitHub-репозиторий и в Render выберите **New → Blueprint**, затем подключите репозиторий. Render читает `render.yaml` из корня.
3. При синхронизации Blueprint внесите URI в `MONGODB_URI`. Blueprint сам создаёт отдельные случайные `WATCH_API_KEY`, `ADMIN_API_KEY` и `TELEGRAM_WEBHOOK_SECRET`.
4. После deploy проверьте `https://<имя-сервиса>.onrender.com/health`; страницу загрузки откройте по `https://<имя-сервиса>.onrender.com/admin`.
5. Скопируйте `ADMIN_API_KEY` из Environment Render в форму `/admin`. Для приложения часов в настройках укажите URL сервиса и **`WATCH_API_KEY`**. Не вставляйте `ADMIN_API_KEY` в часы и не отправляйте секреты в чат.

В Blueprint стоит Render `free` в регионе Frankfurt и один Uvicorn worker. Free Web Service засыпает после 15 минут без входящих запросов; во время упаковки оставляйте страницу `/admin` открытой, она опрашивает задачу каждые 2,5 секунды. Для постоянной работы без сна понадобится платный always-on тариф. См. [ограничения Render Free](https://render.com/docs/free).

## Загрузка MP4 через API

Можно использовать веб-страницу `/admin` или отправить сырой файл напрямую (не `multipart/form-data`):

```bash
curl -X POST 'https://<имя-сервиса>.onrender.com/api/admin/uploads' \
  -H 'X-API-Key: <ADMIN_API_KEY>' \
  -H 'X-Video-Title-Encoded: Episode%201' \
  -H 'Content-Type: video/mp4' \
  --data-binary @episode.mp4
```

Ответ `202` содержит ID задачи. Проверить её можно так:

```bash
curl 'https://<имя-сервиса>.onrender.com/api/admin/jobs/<JOB_ID>' \
  -H 'X-API-Key: <ADMIN_API_KEY>'
```

Когда `status` станет `ready`, видео появится во вкладке «СЕРВЕР» в приложении. Готовый ZVD самодостаточный: ключи встроены в один файл. Удалить ненужный ролик и освободить место можно кнопкой «Удалить» на `/admin` либо запросом:

```bash
curl -X DELETE 'https://<имя-сервиса>.onrender.com/api/admin/videos/<VIDEO_ID>' \
  -H 'X-API-Key: <ADMIN_API_KEY>'
```

### Лимит Telegram

Стандартный облачный Telegram Bot API скачивает через `getFile` файлы до 20 MB. Для больших видео используйте `/admin`; для отправки более крупных видео непосредственно через Telegram потребуется отдельный локальный Bot API Server.

## Кодирование локально

Нужны зависимости из `server/requirements.txt`:

```bash
python encoder/zvd6_encoder.py input.mp4 --out output --fps 4 --w 240 --h 160 --colors 64 --ops 450
```

Это новый формат ZVD-6 (плеер 1.3.0+), описан в «Изменения 1.3.0». Прежний энкодер ZVD-5 остался: `python encoder/zvd5_stream_encoder.py input.mp4 --out output --fps 6 --w 240 --h 160 --colors 64`; абзацы ниже описывают его.

С версии 1.2.4 ключи и дельты пишутся компактными чанками 8/7 (range-кодер, файл в 2.5–2.8 раза меньше, см. «Изменения 1.2.4»); `--legacy-ops` возвращает прежние типы 6/1.

Профиль T‑Rex 3 использует 240×160, 6 fps и до 64 цветов на группу из 36 кадров. С версии 1.2.3 ключи кодируются как RLE по палитре GOP (без PNG), а изменения описываются относительно ближайшего ключа. Область субтитров (нижние 20% кадра) получает утроенный вес при обучении палитры группы и обрезается резче, чем верхняя часть: белые буквы получают своё место в палитре, а не выцветают на тёмном фоне. Плеер вписывает кадр в круглый экран 480×480. При стандартных настройках область видео занимает примерно 396×264. Дизеринг по умолчанию выключен.

Старый энкодер ZVD-4 (`encoder/zvd_stream_encoder.py`) сохранён для совместимости и локальных экспериментов; сервер использует ZVD-5.

## Сборка приложения Zepp OS

Требуются Node.js 22+ и Zeus CLI. Сборочный скрипт закрепляет версии Zeus CLI и helper-пакета:

```bash
cd cool-project
npm install
npm test
npm run build
```

`app.json` сохраняет `appId: 28391` исходного проекта и целевые профили T-Rex 3. Для публикации через собственный аккаунт Zepp замените appId на выданный аккаунту. `npm run build` подтверждает сборку пакета, но не заменяет физическую проверку установки и передачи на часах.

## Проверки

```bash
python -m unittest discover -s tests -v
python -m py_compile server/app/main.py server/app/zvd.py encoder/zvd_encoder_v5.py encoder/zvd_stream_encoder.py
cd cool-project && npm test && npm run build
```

## Настройки приложения (без секретов в коде)

Адрес сервера, Watch API key и PIN **не хранятся в исходниках**. После установки приложения на часы откройте на телефоне настройки WristVault в Zepp и заполните три поля: URL сервера (например `https://clocks-zpli.onrender.com`), `WATCH_API_KEY` из Render и PIN галереи. Значения лежат в settingsStorage телефона; в пакет `.zab` они не вшиваются.

PIN для офлайн-входа «Смотреть» проверяется самими часами, поэтому его нужно один раз продублировать локально перед сборкой: `cool-project/utils/constants.js` → `WATCH_PIN` (значение по умолчанию пустое — офлайн-вход закрыт, пока не заполните). Файл `cool-project/app-side/config.js` — только dev-фолбэк тех же настроек для локальной сборки; он внесён в `.gitignore`, шаблон лежит рядом (`config.example.js`). Никогда не коммитьте заполненный `config.js`, `.env`, собранные `.zab` и закодированные `.zvd`.

PIN в приложении — только блокировка интерфейса, не шифрование видео.

На стартовом экране два входа: «Смотреть» — офлайн, PIN проверяется на самих часах, телефон не нужен; «Загрузить» — онлайн, PIN и каталог идут через телефон и сервер.

Ключевые кадры в .zvd теперь пишутся как RGB PNG: палитровые PNG битностью ниже 8 декодер часов мог не отрисовывать (чёрный экран при живых дельтах). Уже загруженные на сервер видео нужно перекодировать — удалить старый ролик на `/admin` и загрузить MP4 заново.

## Быстрый тест на компьютере (без часов и сервера)

В папке `tools/watch-test/` лежит `watch_test.py`: кодирует видео в `.zvd` тем же энкодером и профилем, что сервер, и тут же делает превью-MP4 с размером видео в плеере (6 fps, без звука) плюс постер среднего кадра. На Windows удобно перетащить видео на `encode_and_preview.bat` (зависимости ставит `install_deps.bat`). Быстрый тест минутного куска без кодирования всей серии:

```bash
python tools/watch-test/watch_test.py video.mp4 --start 600 --duration 60
python tools/watch-test/watch_test.py --preview-from video-watch.zvd   # только превью
```

Подробности — в `tools/watch-test/README.txt`.

## Изменения 1.1.1

Фикс призрака первого кадра на часах: inline-PNG ключи теперь пишутся каждый раз в новый файл (`inline-k<N>.png`) вместо пинг-понга двух имён — IMG и canvas.drawImage кэшируют картинку по пути, и при возврате к старому имени показывался старый кадр, поверх которого дельты рисовали «призрака» (оставался первый кадр Лайта). Старые временные ключи удаляются автоматически (остаются последние два).

## Управление на T‑Rex 3

У T‑Rex 3 четыре кнопки и нет короны. В галерее **UP** — предыдущая страница, **DOWN** — следующая, **BACK** — назад. В плеере **UP** — +30 с, **DOWN** — −30 с, **SELECT** — пауза и продолжение, **BACK** — выход. Тап по левой или правой трети видео — предыдущий или следующий ключевой кадр, тап по центру — пауза.

## Изменения 1.3.0 — ZVD-6: в 9 раз меньше работы на кадр, счётчик FPS

**Почему было 0.5 fps.** На живом видео энкодер ZVD-5 почти каждый кадр писал полным ключом (в тестовом клипе — 225 кадров из 240), а ключ — это 2000–7000 вызовов `canvas.drawRect` плюс range-декодер на JS. Часы платят временем за каждый вызов через мост JS → UI, поэтому кадр занимал около двух секунд.

**Что теперь.** Новый формат ZVD-6 (`encoder/zvd6_encoder.py`, сервер использует его по умолчанию):

- Кадр — это список заливок «прямоугольник цветом», которые рисуются **прямо на канвас поверх прошлого кадра**. Пула `FILL_RECT` поверх видео больше нет (0 виджетов), картинок и файлов нет, ключей при обычном показе нет.
- Энкодер ведёт точную копию экрана часов и для каждого кадра выбирает заливки, которые сильнее всего уменьшают ошибку. Что не влезло — дорисуется в следующих кадрах. Неподвижная картинка не стоит ни одной операции.
- **Жёсткий бюджет: `--ops` заливок на кадр** (по умолчанию 450). Кадр смены сцены получает разовый всплеск `--burst` бюджетов, чтобы новая сцена появилась сразу цельной. Когда меняется слишком много, кадр кладётся мозаикой 16/8/4/2 px и доводится до резкости следующими кадрами.
- Поток байтовый, 3 байта на заливку; декодер на часах — один короткий цикл без битовых кодеров, хешей и сортировок.
- Полоса субтитров (нижние 20%) имеет десятикратный приоритет и вдвое более строгий порог.
- Перемотка — по снимкам канваса раз в 10 с (`--snap-sec`). При показе снимки перешагиваются без чтения. UP/DOWN встают на снимок, ближайший к ±30 с (точность ±5 с); тап по краю видео — предыдущий/следующий снимок. Индекс снимков лежит в конце файла и читается за один раз (раньше — проход по всему файлу).
- 64 цвета вместо 32: на часах это бесплатно.

**Счётчик FPS.** Над видео зелёная строка, обновляется раз в секунду: `4.0 fps · 430 оп · 55%` — реальные кадры в секунду, заливок на кадр и доля времени, занятая декодом и отрисовкой. Для старых файлов (ZVD-4/5) показывается `0.5 fps · 1900 мс`.

**Замеры** (стенд `tools/bench/player-bench.mjs` гоняет настоящий `page/player.js` с подменёнными `@zos`-модулями; 240×160, 4 fps):

| клип | формат | вызовов моста на кадр | JS на кадр (Node `--jitless`) | PSNR | PSNR субтитров | размер |
|---|---|---|---|---|---|---|
| мультфильм с субтитрами, 60 с | ZVD-5 (как было) | 4627 | 10.7 мс | 25.76 дБ | 29.00 дБ | 731 КБ |
| | **ZVD-6, 450 оп** | **525** | **0.11 мс** | 25.62 дБ | 28.34 дБ | 573 КБ |
| трейлер, тёмный, склейка каждую секунду, 52 с | ZVD-5 | 1350 | 4.1 мс | 35.31 дБ | — | 207 КБ |
| | **ZVD-6, 450 оп** | **459** | **0.10 мс** | 35.38 дБ | — | 402 КБ |

Из «2 секунды на кадр при 4627 вызовах» получается не больше ≈0.43 мс на вызов; тогда 525 вызовов — это ≤ 230 мс, то есть 4 fps и выше.

**Честно о границах.**

- **На самих часах я не мерил** — их у меня нет. Цифры выше — счёт вызовов и времени JS на стенде; реальный fps покажет счётчик в плеере.
- Выигрыш зависит от материала: на подвижном клипе вызовов стало меньше в 8.8 раза, на тёмном трейлере — в 2.9 раза (там и старый формат был легче). Время JS упало в 40–95 раз в обоих случаях.
- Резкость на движении ограничена бюджетом. Неподвижное и медленное выглядит так же или лучше прежнего (64 цвета), но при сплошном движении и сразу после склейки картинка на несколько кадров мягче: худшие 5% кадров — 21.4 дБ против 22.9 дБ. Это плата за скорость: старый формат рисовал такие кадры резко, но по две секунды каждый.
- Кадры не пропускаются никогда (каждый рисуется поверх предыдущего). Если часы не успевают, видео идёт медленнее реального времени — звука нет, субтитры вписаны в кадр, рассинхрона не будет.
- Размер: от −20% до ×2 к ZVD-5 1.2.4 в зависимости от материала (поток без энтропийного кодера, зато декодер почти бесплатный).

**Как подобрать `ZVD_OPS`** (в `render.yaml` / Environment на Render, локально — `--ops`):

| счётчик показывает | что делать |
|---|---|
| fps равен fps файла, процент ниже ~50 | есть запас — поднимайте: 700, затем 1000. Картинка на движении станет резче |
| fps равен fps файла, процент 50–80 | оставьте как есть |
| fps ниже fps файла | опускайте: 350, 250. Либо `ZVD_FPS=3` |

**Что нужно сделать.** Пересобрать и переустановить приложение (`cd cool-project && npm run build`, версия 1.3.0) и перекодировать ролики: старый плеер ZVD-6 не читает («ZVD не найден»). Плеер 1.3.0 старые файлы ZVD-4/5 играет как раньше. Вернуть прежний энкодер на сервере — `ZVD_FORMAT=5`.

Формат описан в шапке `encoder/zvd6_encoder.py`, декодер — `cool-project/utils/zvd.js` (`paintOps`, `paintSnap`), путь плеера — блок «ZVD-6» в `page/player.js`. Тесты: `tests/test_zvd6.py`, `cool-project/tests/zvd6.test.mjs` (фикстура — `python tests/gen_zvd6_fixture.py`). Энкодер умеет проверять себя: `--verify` перечитывает файл и сверяет каждый снимок перемотки с показом подряд.

```bash
python encoder/zvd6_encoder.py input.mp4 --out output --fps 4 --ops 450 --verify
node --jitless tools/bench/player-bench.mjs cool-project output.zvd     # вызовы моста и время JS
python tools/bench/quality.py input.mp4 output.zvd                      # PSNR относительно исходника
```

## Изменения 1.2.4 — файл в 2.5–2.8 раза меньше, картинка та же

После перехода с PNG-ключей на RLE (1.2.3) файл вырос: ключ стал весить 3–6 КБ вместо ~1.4 КБ PNG (RLE не смотрит на соседнюю строку), а дельты хранились по 3 байта на ран, хотя две трети ранов — одиночные пиксели. Теперь те же прямоугольники записываются плотнее; на часах ничего не меняется ни на пиксель.

- **Тип 8 `KEY_RC`** (замена типа 6) — полный ключ в стиле факса G4: каждая строка кодируется относительно предыдущей (граница рана почти всегда в той же колонке ±2, цвет — как над ним), поток — адаптивный бинарный range-кодер (как в LZMA). Ключи ≈ в 3 раза меньше.
- **Тип 7 `DELTA_RC`** (замена типа 1) — те же `skip/cnt/color`, но адаптивный Exp-Golomb + дерево цвета; bbox регионов по 8 бит вместо 16. Дельты в 2.0–2.8 раза меньше.
- Модель вероятностей сбрасывается в начале **каждого** чанка: перемотка на любой ключ и пропуск кадров работают как раньше, ничего не переносится между кадрами. Память на часах: два массива по ~600 `Uint16` и две строки ключа, аллокаций на кадр нет.
- Прямоугольники, их порядок и палитры совпадают со старыми типами. Проверено на каждом чанке (Python-эталон, JS-декодер плеера и превью-симулятор дают идентичные кадры).

Замеры на трёх тестовых роликах (240×160, 6 fps, 64 цвета, нижние 20% — субтитры):

| ролик | было (1.2.3) | стало (1.2.4) | во сколько раз |
|---|---|---|---|
| 20 с, шумное, ключей 31 | 273 087 Б | 106 799 Б | 2.56 |
| 10 с, ключей 11 | 119 694 Б | 46 258 Б | 2.59 |
| 13 с, мало ключей, дельты | 84 648 Б | 30 393 Б | 2.79 |

Что нужно знать:

- Файлы нового формата играет **только плеер 1.2.4+** (старые `.zvd` с типами 1/6 он по-прежнему читает). Перекодируйте ролики и переустановите приложение.
- Декодер range-кодера тяжелее плоского RLE: в Node с отключённым JIT (`--jitless`) ~0.6 мс на дельту и ~3 мс на ключ против 0.05 и 0.25 мс. Это доли от 90–150 мс, которые часы тратят на отрисовку, но **на самих часах я не мерил**. Если на вашем экземпляре появятся подтормаживания, кодируйте с `--legacy-ops` (старые типы 1/6, файл в 2.5 раза больше).
- Сервер (`server/app/zvd.py`) принимает типы 7/8 и проверяет сетку ключа; `tools/watch-test` показывает превью новых файлов (нужен `encoder/zvd_rc.py` рядом с энкодером, как и `zvd5_stream_encoder.py`).
- Формат и модель описаны в `encoder/zvd_rc.py`, декодер — `cool-project/utils/zvd.js` (`decodeDeltaRc`, `forEachKeyRc`). Тесты: `tests/test_zvd_rc.py`, `cool-project/tests/rc-chunks.test.mjs` (фикстура создаётся `python tests/gen_rc_fixture.py`).

## Изменения 1.2.3

Ключевые кадры больше не PNG. Каждый PNG-ключ часы сохраняли в свой файл и держали декодированную картинку под его именем (см. 1.1.1), поэтому память копилась, и через минуту-две плеер начинал тормозить. Теперь ключ — RLE по индексам палитры GOP (тип 6, сегментированный): часы рисуют его прямоугольниками прямо на канвасе, файлов и картинок нет.

- Полоса субтитров (нижние 20% кадра) всегда по пикселю. Верх уплотняется до блоков 2×2, 4×4 или 8×8 только тогда, когда не укладывается в `--key-runs` (по умолчанию 2000 прямоугольников). Полоса совпадает с прежней версией пиксель в пиксель, верх — пока не уплотнён.
- Файлы нужно перекодировать: новый формат старый плеер рисует неверно. Старые PNG-ключи в версии 1.2.3 тоже читаются, но не рекомендуются.
- Энкодер печатает статистику ключей: сколько их, какие `ub`, сколько прямоугольников на ключ. Сервер проверяет сегментированные ключи при загрузке.
- Пул виджетов `FILL_RECT` создаётся по реальному `maxRects`: в файле без дельт виджеты не создаются.
- Предпросмотр (`tools/watch-test`) понимает новые ключи.
- Корона убрана: управление T‑Rex 3 описано выше.

## Изменения 1.2.2

Перемотка в плеере стала быстрой и без рывков. Раньше после каждого **UP/DOWN** возобновление начиналось с повторной отрисовки ключевого кадра: плеер заново записывал PNG на часы, а виджет с картинкой «дёргал» видео и заголовок. Теперь плеер помнит, что нужный кадр уже на экране, и продолжает со следующего — по ощущениям это мгновенный переход вместо перезагрузки кадра. Перемотка по-прежнему точно попадает в ±30 с и не выходит за начало/конец видео. Кнопка **DOWN** наконец работает: обработчик ссылался на неопределённую константу и падал, поэтому DOWN уходил в ветку «пауза».

Ключевой кадр теперь рисуется одним слоем: в канвас (`canvas.drawImage`), а `IMG`-виджет включается только если канвас не нарисовал картинку. Раньше ключ писался в оба слоя, и `IMG` поверх канваса мог держать старый кадр под новой панорамой.

Субтитры: при новой конвертации нижние 20% кадра обучают палитру группы с тройным весом. Замер на тёмной сцене с белыми субтитрами: средняя ошибка цвета в полосе субтитров уменьшилась примерно на 7%. Как и раньше, обрабатываются уже «вписанные» в видео субтитры, а старые файлы нужно перекодировать. Плеер сам меняет палитру на границах групп субтитров — резкость появляется без чёрной плашки под текстом.

Для пустой/однотонной картинки палитра группы больше не падает: медианный срез мог вернуть меньше цветов, чем запрошено, и кодирование прерывалось ошибкой.

## Изменения 1.2.1

В плеере T‑Rex 3 кнопка **UP** перематывает на 30 секунд вперёд, **DOWN** — на 30 секунд назад по времени видео. Пауза и продолжение — средняя кнопка **SELECT** (или тап по центру видео). Тап по левой/правой трети видео перематывает по ключевым кадрам. На паузе перемотка показывает новый кадр и остаётся на паузе; под видео показывается текущее время. После перемотки плеер продолжает воспроизведение сразу, не перерисовывая ключевой кадр.

При новой конвертации сервер и локальный просмотр сохраняют больше деталей в нижних 20% кадра, где обычно размещены субтитры. Обрабатываются субтитры, уже видимые в исходном видео. Для сравнения в локальной утилите можно отключить защиту этой области через `--subtitle-band-pct 0`. Старые файлы ZVD можно продолжать смотреть. Чтобы применить профиль к ним, перекодируйте исходное видео.

## Изменения 1.2.0

Воспроизведение ускорено в 1.33 раза (видео 6 fps идёт как ~8 fps): плеер ведёт часы по реальному времени и при отставании процессора пропускает промежуточные кадры вместо замедления движения.

Для файлов медленнее 6 fps (например 4 fps) плеер показывает каждый кадр в две фазы: сначала изменения идут полупрозрачными (lpha 128) поверх прошлого кадра, через полпериода те же прямоугольники перерисовываются полным цветом. Таймер при этом тикает каждые 500/fps мс, то есть экран обновляется 8 раз в секунду — как в профиле 6 fps с ускорением 1.33, но кадров в файле на треть меньше. Полупрозрачность рисуется аппаратно (FILL_RECT.alpha, API 3.0) и процессор не нагружает. Перемотка, старт и ключевые кадры всегда выводятся цельным кадром, без остаточной полуфазы. При старте с начала — пауза 0.7 с после первого кадра, чтобы процессор успел переварить первый ключ.
