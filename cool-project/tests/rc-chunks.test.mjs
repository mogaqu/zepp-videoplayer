import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const source = await readFile(new URL('../utils/zvd.js', import.meta.url), 'utf8')
const api = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
const fixture = JSON.parse(await readFile(new URL('./fixtures/rc-chunks.json', import.meta.url), 'utf8'))

// Фикстура сделана Python-энкодером (tests/gen_rc_fixture.py): hex — тело чанка,
// rects — прямоугольники, которые обязан выдать декодер на часах.

test('типы чанков 7 и 8 объявлены', () => {
  assert.equal(api.CHUNK_DELTA_RC, 7)
  assert.equal(api.CHUNK_KEY_RC, 8)
})

fixture.keys.forEach((c, i) => {
  test('ключ KEY_RC #' + i + ' (' + c.w + 'x' + c.h + ', ' + c.colors + ' цветов) даёт ровно те же прямоугольники', () => {
    const bytes = new Uint8Array(Buffer.from(c.hex, 'hex'))
    const got = []
    const n = api.forEachKeyRc(bytes, 0, bytes.length, { w: c.w, h: c.h }, (x, y, w, h, color) => got.push([x, y, w, h, color]))
    assert.equal(n, c.rects.length)
    assert.deepEqual(got, c.rects)
  })
})

fixture.deltas.forEach((c, i) => {
  test('дельта DELTA_RC #' + i + ' (' + c.w + 'x' + c.h + ') даёт ровно те же прямоугольники', () => {
    const bytes = new Uint8Array(Buffer.from(c.hex, 'hex'))
    const out = new Int32Array(c.rects.length * 5 + 10)
    const n = api.decodeChunk(api.CHUNK_DELTA_RC, bytes, bytes.length, { w: c.w, h: c.h }, out)
    assert.equal(n, c.rects.length)
    const got = []
    for (let k = 0; k < n; k++) got.push(Array.from(out.subarray(k * 5, k * 5 + 5)))
    assert.deepEqual(got, c.rects)
  })
})

test('декодер не падает на мусоре и не пишет за пределы массива', () => {
  const meta = { w: 240, h: 160 }
  let seed = 12345
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8
  for (let t = 0; t < 300; t++) {
    const len = 1 + (rnd() % 200)
    const junk = new Uint8Array(len)
    for (let i = 0; i < len; i++) junk[i] = rnd() & 255
    const out = new Int32Array(64 * 5)
    const n = api.decodeChunk(api.CHUNK_DELTA_RC, junk, len, meta, out)
    assert.ok(n >= 0 && n <= 64)
    api.forEachKeyRc(junk, 0, len, meta, () => {})
  }
})

test('обрезанный ключ не зацикливается', () => {
  const c = fixture.keys[0]
  const full = new Uint8Array(Buffer.from(c.hex, 'hex'))
  const cut = full.subarray(0, Math.floor(full.length / 2))
  api.forEachKeyRc(cut, 0, cut.length, { w: c.w, h: c.h }, () => {})
})
