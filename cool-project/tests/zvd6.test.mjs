// ZVD-6: декодер и плеер против эталона Python.
// Фикстуру создаёт `python tests/gen_zvd6_fixture.py`: маленький ролик и CRC
// канваса после каждого кадра. Здесь тот же файл проигрывает НАСТОЯЩИЙ
// page/player.js с канвасом-растром вместо часов.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { crc32 } from 'node:zlib'

const decoderSource = await readFile(new URL('../utils/zvd.js', import.meta.url), 'utf8')
const decoder = await import('data:text/javascript;base64,' + Buffer.from(decoderSource).toString('base64'))
const source = await readFile(new URL('../page/player.js', import.meta.url), 'utf8')
const bytes = await readFile(new URL('./fixtures/zvd6-sample.zvd', import.meta.url))
const expected = JSON.parse(await readFile(new URL('./fixtures/zvd6-sample.json', import.meta.url), 'utf8'))

const UP = 1
const DOWN = 2
const SELECT = 3
const { CHUNK_OPS, CHUNK_SNAP, CHUNK_INDEX, CHUNK_EMPTY } = decoder

class Raster {
  constructor(w, h) {
    this.w = w
    this.h = h
    this.px = new Uint32Array(w * h)
    this.calls = 0
  }
  drawRect({ x1, y1, x2, y2, color }) {
    this.calls++
    assert.ok(x1 >= 0 && y1 >= 0 && x2 <= this.w && y2 <= this.h && x2 > x1 && y2 > y1, 'rect inside canvas')
    for (let y = y1; y < y2; y++) this.px.fill(color, y * this.w + x1, y * this.w + x2)
  }
  // CRC канваса в координатах видео, в RGB565 — как считает эталон Python
  crc(scale) {
    const w = this.w / scale
    const h = this.h / scale
    const out = Buffer.alloc(w * h * 2)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const c = this.px[y * scale * this.w + x * scale]
        out.writeUInt16LE((((c >> 16) & 255) >> 3 << 11) | (((c >> 8) & 255) >> 2 << 5) | ((c & 255) >> 3), (y * w + x) * 2)
      }
    }
    return crc32(out)
  }
}

function makePlayer(data) {
  let keyClick
  let page
  let now = 5000
  let timerSeq = 0
  let raster = null
  let rectWidgets = 0
  const timers = new Map()
  runInNewContext(source.replace(/^import\s+[\s\S]*? from '[^']+'\r?\n/gm, ''), {
    ...decoder,
    KEY_UP: UP, KEY_DOWN: DOWN, KEY_SELECT: SELECT,
    DEVICE_WIDTH: 480, DEVICE_HEIGHT: 480, CURRENT_FILE: 'current-video.json', O_RDONLY: 0,
    prop: { MORE: 'more', TEXT: 'text' },
    widget: { FILL_RECT: 'rect', TEXT: 'text', CANVAS: 'canvas', IMG: 'img' },
    align: {}, event: {},
    Page: (value) => { page = value },
    setPageBrightTime() {}, back() {},
    readJson: () => ({ filePath: 'video.zvd' }),
    openSync: () => 1, closeSync() {},
    readSync({ buffer, options = {} }) {
      const { position = 0, length = buffer.byteLength } = options
      const part = data.subarray(position, position + length)
      new Uint8Array(buffer).set(part)
      return part.length
    },
    writeFileSync() {}, rmSync() {},
    setText(target, text) { if (target) target.text = text },
    createWidget(type, options) {
      if (type === 'rect') rectWidgets++
      if (type === 'canvas') {
        raster = new Raster(options.w, options.h)
        return { ...options, addEventListener() {}, drawRect: (p) => raster.drawRect(p), drawImage() {} }
      }
      return { ...options, setProperty() {}, addEventListener() {} }
    },
    bindClickKeys(handler) { keyClick = handler },
    unbindAll() {},
    isUpperKey: (key) => key === UP || key === SELECT,
    isLowerKey: (key) => key === DOWN,
    isBackKey: (key) => key === 4,
    Date: { now: () => now },
    setInterval(callback, ms) { timers.set(++timerSeq, { callback, ms }); return timerSeq },
    clearInterval(id) { timers.delete(id) },
  })
  page.onInit()
  page.build()
  const session = page.currentSession()
  return {
    page,
    session,
    timers,
    click: (key) => keyClick(key),
    raster: () => raster,
    rectWidgets: () => rectWidgets,
    crc: () => raster.crc(session.s),
    // тик таймера; cost — сколько «стоит» один кадр на воображаемых часах
    tick() {
      for (const t of [...timers.values()]) {
        now += t.ms
        t.callback()
      }
    },
    playToEnd() {
      let guard = 0
      while (session.playing && guard++ < 100000) this.tick()
    },
  }
}

test('decoder reproduces the Python reference frame by frame', () => {
  const meta = decoder.parseHeader(new Uint8Array(bytes.buffer, bytes.byteOffset, 152))
  assert.equal(meta.version, 6)
  assert.equal(meta.frames, expected.frames)
  assert.equal(meta.snapEvery, expected.snapEvery)
  const sx = decoder.makeScaleTable(meta.w, 1)
  const sy = decoder.makeScaleTable(meta.h, 1)
  const cv = new Raster(meta.w, meta.h)
  const prm = { x1: 0, y1: 0, x2: 0, y2: 0, color: 0 }
  const colors = new Array(256).fill(0)
  let pos = meta.headerSize
  let frame = 0
  while (pos < bytes.length) {
    const type = bytes[pos]
    const size = bytes[pos + 1] | (bytes[pos + 2] << 8) | (bytes[pos + 3] << 16)
    const u8 = bytes.subarray(pos + 4, pos + 4 + size)
    pos += 4 + size
    if (type === CHUNK_SNAP) {
      if (frame === 0) assert.ok(decoder.paintSnap(u8, size, sx, sy, cv, prm) > 0)
      continue
    }
    if (type === CHUNK_INDEX) {
      assert.deepEqual(decoder.parseSnapIndex(u8, meta.snapCount).filter((_, i) => i % 2 === 0), [0, 8, 16, 24, 32, 40])
      continue
    }
    if (type === CHUNK_OPS) {
      const body = decoder.applyPaletteOps(u8, size, colors)
      assert.equal(decoder.paintOps(u8, body, size, sx, sy, colors, cv, prm, false), expected.ops[frame])
    } else {
      assert.equal(type, CHUNK_EMPTY)
    }
    assert.equal(cv.crc(1), expected.crc[frame], 'frame ' + frame)
    frame++
  }
  assert.equal(frame, expected.frames)
})

test('paintOps rejects streams that would draw outside the frame', () => {
  const sx = decoder.makeScaleTable(8, 1)
  const sy = decoder.makeScaleTable(8, 1)
  const cv = new Raster(8, 8)
  const prm = {}
  const run = (arr) => decoder.paintOps(Uint8Array.from(arr), 0, arr.length, sx, sy, [1, 2], cv, prm, false)
  assert.equal(run([0, 1, 1, 0, 8, 1]), 1)
  assert.equal(run([0, 1, 1, 4, 5, 1]), -1) // x + w > ширины
  assert.equal(run([7, 2, 1, 0, 1, 1]), -1) // y + h > высоты
  assert.equal(run([0, 1, 2, 0, 1, 1]), -1) // обрыв
})

test('player plays ZVD-6 to the end on the canvas only and reports fps', () => {
  const p = makePlayer(bytes)
  const { session } = p
  assert.equal(session.v6, true)
  p.click(SELECT)
  assert.equal(session.frame, 1)
  assert.equal(p.crc(), expected.crc[0])
  p.playToEnd()
  assert.equal(session.ended, true)
  assert.equal(session.frame, expected.frames)
  assert.equal(p.crc(), expected.crc[expected.frames - 1])
  assert.equal(session.pool.length, 0) // пула FILL_RECT нет
  assert.equal(p.rectWidgets(), 2) // только фон и рамка
  // заливок ровно столько, сколько в файле: снимок кадра 0 + операции кадров
  assert.match(session.fpsTxt.text, /^4 fps · \d+ оп · \d+%$/)
  assert.match(session.statusTxt.text, /конец/)
  assert.equal(p.timers.size, 0)
})

test('player never skips frames: a slow watch just plays slower', () => {
  const p = makePlayer(bytes)
  p.click(SELECT)
  const seen = [p.session.frame]
  let guard = 0
  while (p.session.playing && guard++ < 100000) {
    p.tick()
    if (p.session.frame !== seen[seen.length - 1]) seen.push(p.session.frame)
  }
  assert.deepEqual(seen, Array.from({ length: expected.frames }, (_, i) => i + 1))
})

test('seek lands on snapshots and playback continues with the right palette', () => {
  const p = makePlayer(bytes)
  const { session } = p
  p.click(UP) // +30 с от начала 12-секундного ролика -> последний снимок
  assert.equal(session.frame, 41)
  assert.equal(session.playing, false)
  assert.equal(p.crc(), expected.crc[40])
  assert.equal(session.counterTxt.text, '0:10 / 0:12')
  p.click(UP)
  assert.equal(session.frame, 41) // дальше снимков нет — остаёмся
  p.click(SELECT) // продолжить с кадра 41
  assert.equal(session.playing, true)
  p.playToEnd()
  assert.equal(p.crc(), expected.crc[expected.frames - 1])
  p.click(DOWN) // −30 с -> начало
  assert.equal(session.frame, 1)
  assert.equal(session.ended, false)
  assert.equal(p.crc(), expected.crc[0])

  p.page.seekKey(session, 1) // тап по правой трети: следующий снимок
  assert.equal(session.frame, 9)
  assert.equal(p.crc(), expected.crc[8])
  p.page.seekKey(session, 1)
  assert.equal(p.crc(), expected.crc[16])
  p.page.seekKey(session, -1)
  assert.equal(p.crc(), expected.crc[8])
  p.click(SELECT)
  p.click(DOWN) // перемотка во время показа не останавливает его
  assert.equal(session.playing, true)
  assert.equal(p.timers.size, 1)
  p.playToEnd()
  assert.equal(p.crc(), expected.crc[expected.frames - 1])
})

test('a truncated ZVD-6 file stops with an error instead of drawing garbage', () => {
  const p = makePlayer(bytes.subarray(0, Math.floor(bytes.length * 0.6)))
  p.click(SELECT)
  p.playToEnd()
  assert.equal(p.session.playing, false)
  assert.match(p.session.statusTxt.text, /ошибка/)
})
