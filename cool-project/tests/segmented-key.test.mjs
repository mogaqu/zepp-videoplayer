import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const source = await readFile(new URL('../utils/zvd.js', import.meta.url), 'utf8')
const { forEachSegmentedRun } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))

// Фикстура из encoder/zvd5_stream_encoder.py (rle_key, ub=2, split=4), тело без заголовка палитры.
// Ожидаемая сетка — то, что энкодер считает показанным на часах.
const FIXTURE = {
  w: 8,
  h: 6,
  hex: '0002040002020107010502020106010701000101010001010400020004010200',
  expected: [[2, 2, 2, 2, 7, 7, 5, 5], [2, 2, 2, 2, 7, 7, 5, 5], [2, 2, 2, 2, 6, 6, 7, 7], [2, 2, 2, 2, 6, 6, 7, 7], [0, 1, 0, 1, 0, 0, 0, 0], [0, 0, 1, 1, 1, 1, 0, 0]],
}

function bodyOf(hex) {
  return new Uint8Array(Buffer.from(hex, 'hex'))
}

// Заливает прямоугольники на сетку и проверяет, что каждый пиксель покрыт ровно один раз.
function rasterize(meta, bytes) {
  const grid = Array.from({ length: meta.h }, () => new Array(meta.w).fill(-1))
  const calls = []
  const n = forEachSegmentedRun(bytes, 0, bytes.length, meta, (x, y, w, h, c) => {
    calls.push([x, y, w, h, c])
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        assert.equal(grid[yy][xx], -1, `pixel ({xx},{yy}) painted twice`)
        grid[yy][xx] = c
      }
    }
  })
  return { grid, n, calls }
}

test('segmented key decodes to exactly the frame the encoder expects', () => {
  const { grid, n } = rasterize({ w: FIXTURE.w, h: FIXTURE.h }, bodyOf(FIXTURE.hex))
  assert.deepEqual(grid, FIXTURE.expected)
  assert.ok(n > 0)
})

test('rectangles are emitted row by row, top to bottom, left to right', () => {
  const { calls } = rasterize({ w: FIXTURE.w, h: FIXTURE.h }, bodyOf(FIXTURE.hex))
  for (let i = 1; i < calls.length; i++) {
    const [px, py] = calls[i - 1]
    const [x, y] = calls[i]
    assert.ok(y > py || (y === py && x > px), `order broken at ${i}`)
  }
})

test('a body that does not start with the segment marker is rejected', () => {
  const bytes = bodyOf(FIXTURE.hex)
  bytes[0] = 2
  assert.equal(forEachSegmentedRun(bytes, 0, bytes.length, { w: FIXTURE.w, h: FIXTURE.h }, () => {}), 0)
})

test('block size that does not divide the frame width is rejected', () => {
  const bytes = bodyOf(FIXTURE.hex)
  bytes[1] = 3 // 8 % 3 != 0
  assert.equal(forEachSegmentedRun(bytes, 0, bytes.length, { w: FIXTURE.w, h: FIXTURE.h }, () => {}), 0)
})

test('a truncated key does not read past the payload', () => {
  const full = bodyOf(FIXTURE.hex)
  const cut = full.subarray(0, full.length - 3)
  const count = forEachSegmentedRun(cut, 0, cut.length, { w: FIXTURE.w, h: FIXTURE.h }, () => {})
  const whole = forEachSegmentedRun(full, 0, full.length, { w: FIXTURE.w, h: FIXTURE.h }, () => {})
  assert.ok(count < whole)
})
