import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const decoderSource = await readFile(new URL('../utils/zvd.js', import.meta.url), 'utf8')
const decoder = await import('data:text/javascript;base64,' + Buffer.from(decoderSource).toString('base64'))
const source = await readFile(new URL('../page/player.js', import.meta.url), 'utf8')

const { CHUNK_BLOCK, CHUNK_BLOCK_PAL, CHUNK_INLINE_PNG, CHUNK_DELTA, CHUNK_EMPTY } = decoder
const UP = 1
const DOWN = 2
const SELECT = 3
const BACK = 4
const SHORTCUT = 5
const block = [2, 2, 1, 0]
const delta = [1, 0, 0, 0, 0, 2, 0, 1, 0, 0, 2, 0, 255, 0]

function fixture(version, { truncateAt = -1, replacementOverlays = false, width = 2, height = 2, fps = 1 } = {}) {
  const header = Buffer.alloc(version === 5 ? 152 : 26)
  header.write('ZVD' + version)
  header[4] = version
  header[6] = fps
  header[7] = replacementOverlays ? 1 : 0
  header.writeUInt16LE(width, 8)
  header.writeUInt16LE(height, 10)
  header.writeUInt32LE(111, 12)
  header.writeUInt16LE(2, 16)
  header.writeUInt16LE(1, 18)
  header.writeUInt32LE(32, 20)
  header.writeUInt16LE(0xf800, 24)

  const chunks = [header]
  for (let frame = 0; frame < 111; frame++) {
    let type = CHUNK_EMPTY
    let payload = []
    if (frame === 0 || frame === 70) {
      type = CHUNK_INLINE_PNG
      const palette = frame === 0 ? 0xf800 : 0x07e0
      payload = version === 5 ? [1, 0, palette & 255, palette >> 8] : []
      payload.push(1, 0, 0, 0, 1)
    } else if (!replacementOverlays && frame === 80) {
      type = version === 5 ? CHUNK_BLOCK_PAL : CHUNK_BLOCK
      payload = version === 5 ? [0, 0, ...block] : block
    } else if (frame === 30 || frame === 90 || (replacementOverlays && frame === 15 && fps < 6)) {
      type = CHUNK_DELTA
      payload = delta
    } else if (replacementOverlays && frame === 60) {
      type = CHUNK_DELTA
      payload = [0]
    }
    chunks.push(Buffer.from([type, payload.length, 0, 0]))
    if (frame === truncateAt) break
    chunks.push(Buffer.from(payload))
  }
  return Buffer.concat(chunks)
}

function makePlayer(bytes) {
  let keyClick
  let page
  let timerCount = 0
  let left = false
  let now = 0
  const timers = new Map()
  const payloadReads = []
  const drawCalls = []
  let fileWrites = 0
  const props = { MORE: 'more', TEXT: 'text' }
  const widgets = { FILL_RECT: 'rect', TEXT: 'text', CANVAS: 'canvas', IMG: 'img' }
  runInNewContext(source.replace(/^import\s+[\s\S]*? from '[^']+'\r?\n/gm, ''), {
    ...decoder,
    KEY_UP: UP,
    KEY_DOWN: DOWN,
    KEY_SELECT: SELECT,
    DEVICE_WIDTH: 480,
    DEVICE_HEIGHT: 480,
    CURRENT_FILE: 'current-video.json',
    O_RDONLY: 0,
    prop: props,
    widget: widgets,
    align: {},
    event: {},
    Page: (value) => { page = value },
    setPageBrightTime() {},
    back() { left = true },
    readJson: () => ({ filePath: 'video.zvd' }),
    openSync: () => 1,
    readSync({ buffer, options = {} }) {
      const { position = 0, length = buffer.byteLength } = options
      if (length === delta.length) payloadReads.push(position)
      const data = bytes.subarray(position, position + length)
      new Uint8Array(buffer).set(data)
      return data.length
    },
    writeFileSync() { fileWrites++ },
    rmSync() {},
    setText(target, text) { if (target) target.text = text },
    createWidget(_type, options) {
      return {
        ...options,
        setProperty(_prop, value) { this.last = { ...value } },
        addEventListener() {},
        drawImage() {},
        drawRect(params) { drawCalls.push({ ...params }) },
      }
    },
    bindClickKeys(handler) { keyClick = handler },
    unbindAll() {},
    isUpperKey: (key) => key === UP || key === SELECT,
    isLowerKey: (key) => key === DOWN || key === SHORTCUT,
    isBackKey: (key) => key === BACK,
    Date: { now: () => now },
    setInterval(callback) {
      timers.set(++timerCount, callback)
      return timerCount
    },
    clearInterval(id) { timers.delete(id) },
  })
  page.onInit()
  page.build()
  return {
    page,
    click: keyClick,
    timers,
    payloadReads,
    drawCalls,
    fileWrites: () => fileWrites,
    session: page.currentSession(),
    left: () => left,
    now: (value) => {
      now = value
    },
    clock: {
      advance(ms) {
        now += ms
      },
    },
    tick(elapsedMs = 150) {
      now += elapsedMs
      for (const callback of timers.values()) callback()
    },
  }
}

for (const version of [4, 5]) {
  test(`ZVD${version} skips land on exact frames across playback states`, () => {
    const { click, timers, session, left } = makePlayer(fixture(version))
    assert.equal(session.started, false)
    assert.equal(session.pool.length, 0)

    assert.equal(click(UP), true)
    assert.equal(session.frame, 31)
    assert.equal(session.pool[0].last.color, 0xff0000)
    assert.equal(session.playing, false)
    assert.equal(timers.size, 0)
    click(UP)
    assert.equal(session.frame, 61)
    click(UP)
    assert.equal(session.frame, 91)
    assert.equal(session.pool[0].last.color, version === 5 ? 0x00ff00 : 0xff0000)
    assert.equal(session.counterTxt.text, '1:30 / 1:51')

    click(SELECT)
    assert.equal(timers.size, 1)
    click(DOWN)
    assert.equal(session.frame, 61)
    assert.equal(session.playing, true)
    assert.equal(timers.size, 1)
    click(UP)
    click(UP)
    assert.equal(session.frame, 111)
    assert.equal(session.ended, true)
    assert.equal(timers.size, 0)
    click(SHORTCUT)
    assert.equal(session.frame, 81)
    assert.equal(session.ended, false)
    assert.equal(session.playing, false)
    assert.equal(session.pool[0].last.color, version === 5 ? 0x00ff00 : 0xff0000)
    click(DOWN)
    click(DOWN)
    click(DOWN)
    assert.equal(session.frame, 1)
    click(BACK)
    assert.equal(left(), true)
  })
}

test('UP/DOWN jump by exactly 30 seconds and clamp at both ends', () => {
  const { click, session } = makePlayer(fixture(5, { replacementOverlays: true }))
  const step = 30 * session.meta.fps // fps в фикстуре 1 → 30 кадров
  // далеко от концов: каждый UP ровно +30с, каждый DOWN ровно −30с
  click(UP)
  click(UP) // цель 60 → показан кадр 60, декодер на 61
  assert.equal(session.frame, 61)
  click(DOWN)
  assert.equal(session.frame, 31)
  click(DOWN)
  assert.equal(session.frame, 1)
  assert.equal(session.ended, false)
  click(DOWN) // не выходим за начало видео
  assert.equal(session.frame, 1)
  assert.ok(step > 0)
})

test('playback resumes with the chunk immediately after the seek destination', () => {
  const { click, tick, session } = makePlayer(fixture(5))
  click(SELECT)
  click(UP)
  assert.equal(session.frame, 31)
  // кадр 30 уже показан перемоткой; следующий тик не перерисовывает его,
  // а сразу декодирует 31 — иначе каждый seek заново писал ключ и «дёргал»
  // картинку (старый баг)
  tick()
  assert.equal(session.frame, 32)
})

test('the flagged profile fits the round display and rounds adjacent rectangle edges together', () => {
  const bytes = fixture(5, { replacementOverlays: true, width: 240, height: 160 })
  const { click, session } = makePlayer(bytes)
  assert.deepEqual([session.ox, session.oy, session.vw, session.vh], [42, 108, 396, 264])
  click(UP)
  // ключ идёт ОДНИМ слоем (canvas.drawImage), IMG включается только если
  // канвас не смог — поэтому панорама не остаётся под старым IMG-кадром
  assert.equal(session.img.last, undefined)
  assert.equal(session.pool[0].last.w, 3)

  const legacy = makePlayer(fixture(5, { width: 240, height: 160 })).session
  assert.deepEqual([legacy.vw, legacy.vh], [480, 320])
})

test('replacement-overlay seeks render only the latest delta and honor an explicit clear', () => {
  const { click, payloadReads, session } = makePlayer(fixture(5, { replacementOverlays: true }))
  assert.equal(session.meta.replacementOverlays, true)
  click(UP)
  assert.equal(session.frame, 31)
  assert.equal(session.usedSlots, 1)
  assert.equal(payloadReads.length, 1)
  click(UP)
  assert.equal(session.frame, 61)
  assert.equal(session.usedSlots, 0)
  assert.equal(payloadReads.length, 1)
  click(UP)
  assert.equal(session.frame, 91)
  assert.equal(session.pool[0].last.color, 0x00ff00)
  click(UP)
  assert.equal(session.frame, 111)
  assert.equal(session.usedSlots, 1)
})

test('a late replacement-overlay timer tick advances one frame and keeps overlay state', () => {
  const { click, tick, session } = makePlayer(fixture(5, { replacementOverlays: true }))
  click(SELECT)
  tick(700 + 16 * 751)
  assert.equal(session.frame, 2)
  assert.equal(session.anchorFrame, 1)
  for (let frame = 2; frame <= 16; frame++) tick(751)
  assert.equal(session.frame, 17)
  assert.equal(session.usedSlots, 1)
})

test('a seek read failure leaves playback stopped and keeps the error visible', () => {
  const { click, timers, session } = makePlayer(fixture(5, { truncateAt: 30 }))
  click(SELECT)
  assert.equal(timers.size, 1)
  click(UP)
  assert.equal(session.playing, false)
  assert.equal(timers.size, 0)
  assert.match(session.statusTxt.text, /ошибка/)
})

test('a 4 fps file is shown in two phases: alpha 128 then the same rect opaque', () => {
  const { page, click, session, clock } = makePlayer(fixture(5, { replacementOverlays: true, fps: 4 }))
  assert.equal(session.blend, true)
  assert.equal(session.meta.fps, 4)
  click(SELECT)
  // первый кадр — ключ, пул пуст, фазы нет
  assert.equal(session.frame, 1)
  assert.equal(session.pass, 1)

  // в фикстуре кадры 1..14 — EMPTY: насос их просто прокручивает,
  // пока не дотянется до первой дельты (кадр 15). Тики двигают часы,
  // иначе первые 700 мс уходят в стартовую паузу.
  for (let i = 0; i < 30 && session.frame < 15; i++) {
    clock.advance(125)
    page.pump(session)
  }
  assert.equal(session.frame, 15)

  // тик на дельте: ректы полупрозрачные
  clock.advance(125)
  page.pump(session)
  assert.equal(session.frame, 16)
  assert.equal(session.pass, 0)
  assert.equal(session.pool[0].last.alpha, 128)
  const halfW = session.pool[0].last.w
  assert.ok(halfW > 0)

  // следующий тик — те же ректы непрозрачными, декодер не двигается
  clock.advance(125)
  page.pump(session)
  assert.equal(session.frame, 16)
  assert.equal(session.pass, 1)
  assert.equal(session.pool[0].last.alpha, 255)
  assert.equal(session.pool[0].last.w, halfW)
})

test('4 fps half-frame timing is twice the frame rate, and a seek lands opaque', () => {
  const { page, click, session } = makePlayer(fixture(5, { replacementOverlays: true, fps: 4 }))
  assert.deepEqual([session.meta.fps, session.blend], [4, true])
  // полукадр = 500/4 = 125 мс: 8 видимых обновлений в секунду.
  assert.equal(page.framePeriod(session), 125)
  // ±30 с при 4 fps — это 120 кадров вперёд, т.е. за конец файла
  click(UP)
  assert.equal(session.pass, 1)
  assert.equal(session.frame, 111)
})

test('6 fps files keep the old single-phase path', () => {
  const { session } = makePlayer(fixture(5, { replacementOverlays: true, fps: 6 }))
  assert.equal(session.blend, false)
  assert.equal(session.pass, 1)
})

test('T-Rex 3 has no digital crown: watch sources must not bind it', async () => {
  for (const file of ['../page/player.js', '../page/gallery.js', '../utils/index.js']) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /bindCrown|onDigitalCrown|offDigitalCrown|CROWN/, file)
  }
})

// ---- T-Rex 3: полный ключ ZVD-5 рисуется прямоугольниками на канвасе ----
// Тело — фикстура из encoder/zvd5_stream_encoder.py (rle_key: w=8, h=6, split=4, ub=2).
const RLE_BODY = '0002040002020107010502020106010701000101010001010400020004010200'
const RLE_EXPECTED = [[2, 2, 2, 2, 7, 7, 5, 5], [2, 2, 2, 2, 7, 7, 5, 5], [2, 2, 2, 2, 6, 6, 7, 7], [2, 2, 2, 2, 6, 6, 7, 7], [0, 1, 0, 1, 0, 0, 0, 0], [0, 0, 1, 1, 1, 1, 0, 0]]
const RLE_PALETTE = [0xf800, 0x001f, 0x07e0, 0xffe0, 0xf81f, 0x07ff, 0x8410, 0x0000]

function rgb565to888(v) {
  const r5 = (v >> 11) & 31
  const g6 = (v >> 5) & 63
  const b5 = v & 31
  const r = (r5 << 3) | (r5 >> 2)
  const g = (g6 << 2) | (g6 >> 4)
  const b = (b5 << 3) | (b5 >> 2)
  return (r << 16) | (g << 8) | b
}

// Тот же кадр, но ключом типа 8 (range-кодер, encoder/zvd_rc.py: key_body(2, 4, ...)).
const RC_BODY = '0204003c577274feb8cf2eb680'

function rleKeyFile(chunkType = 6, bodyHex = RLE_BODY) {
  const palHead = Buffer.alloc(2 + RLE_PALETTE.length * 2)
  palHead.writeUInt16LE(RLE_PALETTE.length, 0)
  RLE_PALETTE.forEach((v, i) => palHead.writeUInt16LE(v, 2 + i * 2))
  const payload = Buffer.concat([palHead, Buffer.from(bodyHex, 'hex')])
  const header = Buffer.alloc(152)
  header.write('ZVD5', 0, 'ascii')
  header[4] = 5
  header[6] = 6
  header.writeUInt16LE(8, 8)
  header.writeUInt16LE(6, 10)
  header.writeUInt32LE(1, 12)
  header.writeUInt32LE(payload.length, 20)
  const chunk = Buffer.from([chunkType, payload.length & 255, (payload.length >> 8) & 255, (payload.length >> 16) & 255])
  return Buffer.concat([header, chunk, payload])
}

for (const [label, type, body] of [['RLE (type 6)', 6, RLE_BODY], ['range-coded (type 8)', 8, RC_BODY]]) test(`T-Rex 3: a segmented ${label} key is drawn with drawRect and writes no image file`, () => {
  const { click, session, drawCalls, fileWrites } = makePlayer(rleKeyFile(type, body))
  click(SELECT) // старт: ключ выводится сразу
  assert.equal(session.s, 2)
  assert.equal(session.vw, 16)
  assert.equal(session.vh, 12)
  const painted = Array.from({ length: session.vh }, () => new Array(session.vw).fill(null))
  for (const r of drawCalls) {
    for (let y = r.y1; y < r.y2; y++) {
      for (let x = r.x1; x < r.x2; x++) {
        assert.equal(painted[y][x], null, `canvas pixel (${x},${y}) painted twice`)
        painted[y][x] = r.color
      }
    }
  }
  for (let y = 0; y < session.vh; y++) {
    for (let x = 0; x < session.vw; x++) {
      const src = RLE_EXPECTED[Math.floor(y / 2)][Math.floor(x / 2)]
      assert.equal(painted[y][x], rgb565to888(RLE_PALETTE[src]), `canvas pixel (${x},${y})`)
    }
  }
  assert.equal(session.usedSlots, 0) // пул FILL_RECT не нужен ключу
  assert.equal(fileWrites(), 0) // картинок на часах не пишется
})
