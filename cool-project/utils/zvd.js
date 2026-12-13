/**
 * zvd.js — декодер формата ZVD-1 (Zepp Video Delta) для Zepp OS 3.0+
 *
 * Чистая логика, без импортов из @zos — тот же файл тестируется в Node.
 *
 * Память: никаких аллокаций на кадр. Прямоугольники пишутся в общий
 * preallocated-массив out (5 чисел на прямоугольник: x, y, w, h, colorIndex).
 */

export const CHUNK_PNG = 0 // ключевой кадр = PNG-файл (payload: u16 индекс)
export const CHUNK_DELTA = 1 // дельта: bbox + RLE-полосы
export const CHUNK_BLOCK = 2 // блочный ключевой кадр (fallback)
export const CHUNK_EMPTY = 3 // ничего не изменилось
export const CHUNK_PAN = 4 // панорама: широкий PNG + сдвиг окна + регионы
export const CHUNK_INLINE_PNG = 5
export const CHUNK_BLOCK_PAL = 6 // BLOCK с заголовком палитры GOP (ZVD5) // PNG-ключ хранится прямо в чанке .zvd
export const CHUNK_DELTA_RC = 7 // дельта на range-кодере (1.2.4), замена типа 1
export const CHUNK_KEY_RC = 8 // полный ключ на range-кодере (1.2.4) с заголовком палитры, замена типа 6
// ZVD-6 (1.3.0): операции по канвасу с бюджетом, см. encoder/zvd6_encoder.py
export const CHUNK_OPS = 9 // кадр: правки палитры + заливки прямо на канвас
export const CHUNK_SNAP = 10 // НЕ кадр: снимок канваса для перемотки (при показе пропускается)
export const CHUNK_INDEX = 11 // НЕ кадр: индекс снимков в конце файла

export const HEADER_SIZE = 56 // минимум (16 цветов); реальный заголовок = 24 + palCount*2
export const MAGIC0 = 0x5a // 'Z'
export const MAGIC1 = 0x56 // 'V'
export const MAGIC2 = 0x44 // 'D'
export const MAGIC3 = 0x34 // '4'

/**
 * Парсинг заголовка из первых 56 байт файла.
 * @param {Uint8Array} u8
 * @returns {object|null} { w, h, frames, fps, maxRects, maxChunk, palette:[0xRRGGBB] }
 */
export function parseHeader(u8) {
  if (!u8 || u8.length < 24) return null
  if (u8[0] !== MAGIC0 || u8[1] !== MAGIC1 || u8[2] !== MAGIC2) {
    return null
  }
  // ZVD4: magic '...4', version 4. ZVD5: magic '...5', version 5,
  // заголовок фиксированный 152 байта (палитра первого GOP + хвост).
  let version = 0
  if (u8[3] === MAGIC3 && u8[4] === 4) version = 4
  else if (u8[3] === 0x35 && u8[4] === 5) version = 5
  else if (u8[3] === 0x36 && u8[4] === 6) return parseHeader6(u8)
  else return null

  const fps = u8[6]
  const w = u8[8] | (u8[9] << 8)
  const h = u8[10] | (u8[11] << 8)
  const frames =
    (u8[12] | (u8[13] << 8) | (u8[14] << 16) | (u8[15] << 24)) >>> 0
  const maxRects = u8[16] | (u8[17] << 8)
  const palCount = u8[18] | (u8[19] << 8)
  const maxChunk =
    (u8[20] | (u8[21] << 8) | (u8[22] << 16) | (u8[23] << 24)) >>> 0
  const headerSize = version === 5 ? 24 + 64 * 2 : 24 + palCount * 2

  // ФИКС: раньше требовалось только 56 байт и палитра читалась из них же —
  // при palCount > 16 (заголовок длиннее 56 Б) записи с 17-й выходили за
  // пределы буфера и превращались в чёрный цвет. Теперь требуем полный
  // заголовок (плеер читает буфер с запасом на 64 цвета).
  if (u8.length < headerSize) return null

  const palette = []
  for (let i = 0; i < palCount; i++) {
    const o = 24 + i * 2
    const v = u8[o] | (u8[o + 1] << 8)
    // RGB565 -> RGB888 (0xRRGGBB для FILL_RECT)
    const r5 = (v >> 11) & 31
    const g6 = (v >> 5) & 63
    const b5 = v & 31
    const r = (r5 << 3) | (r5 >> 2)
    const g = (g6 << 2) | (g6 >> 4)
    const b = (b5 << 3) | (b5 >> 2)
    palette.push((r << 16) | (g << 8) | b)
  }

  return {
    version: version,
    w: w,
    h: h,
    frames: frames,
    fps: fps,
    replacementOverlays: (u8[7] & 1) !== 0,
    maxRects: maxRects,
    maxChunk: maxChunk,
    palette: palette,
    headerSize: headerSize,
  }
}

/**
 * Декодирование DELTA/BLOCK чанка в прямоугольники (в координатах видео).
 * PNG/EMPTY чанки прямоугольников не дают.
 *
 * @param {number} type CHUNK_*
 * @param {Uint8Array} u8 payload чанка
 * @param {number} len длина payload
 * @param {object} meta результат parseHeader (нужен w/h для BLOCK)
 * @param {Array|Int32Array} out preallocated массив, >= maxRects*5
 * @returns {number} число прямоугольников
 */
export function decodeChunk(type, u8, len, meta, out) {
  if (type === CHUNK_DELTA_RC) return decodeDeltaRc(u8, len, meta, out)

  if (type === CHUNK_DELTA) {
    // v2: u8 nRegions, затем регионы: bbox(x,y,w,h по u16) + RLE-опкоды
    if (len < 1) return 0
    let p = 0
    const nRegions = u8[p++]
    let n = 0

    for (let r = 0; r < nRegions; r++) {
      if (p + 8 > len) break
      const bx = u8[p] | (u8[p + 1] << 8)
      const by = u8[p + 2] | (u8[p + 3] << 8)
      const bw = u8[p + 4] | (u8[p + 5] << 8)
      const bh = u8[p + 6] | (u8[p + 7] << 8)
      p += 8

      let pos = 0
      const total = bw * bh
      // цикл ведётся терминатором (skip==255), не заполнением bbox:
      // последний оп региона может закончиться ровно на границе total
      while (p + 1 < len) {
        const skip = u8[p++]
        const cnt = u8[p++]
        if (skip === 255) break // терминатор региона
        pos += skip
        if (cnt === 0) continue // чистый пропуск
        if (pos >= total) break // защита от мусора
        const c = u8[p++]
        let count = cnt
        let px = pos
        while (count > 0) {
          const col = px % bw
          let line = bw - col // не пересекаем границу строки bbox
          if (line > count) line = count
          const o = n * 5
          out[o] = bx + col
          out[o + 1] = by + (px - col) / bw
          out[o + 2] = line
          out[o + 3] = 1
          out[o + 4] = c
          n++
          px += line
          count -= line
        }
        pos += cnt
      }
    }
    return n
  }

  if (type === CHUNK_BLOCK) {
    if (len < 2) return 0
    let p = 0
    const cw = u8[p++]
    const ch = u8[p++]
    if (cw < 1 || ch < 1) return 0
    const cols = Math.floor(meta.w / cw)
    const rows = Math.floor(meta.h / ch)
    if (cols < 1 || rows < 1) return 0

    let n = 0
    let pos = 0
    const total = cols * rows
    while (pos < total && p + 1 < len) {
      const cnt = u8[p++]
      const c = u8[p++]
      if (cnt === 0) continue
      let count = cnt
      let px = pos
      while (count > 0) {
        const col = px % cols
        let line = cols - col
        if (line > count) line = count
        const o = n * 5
        out[o] = col * cw
        out[o + 1] = (px - col) / cols * ch
        out[o + 2] = line * cw
        out[o + 3] = ch
        out[o + 4] = c
        n++
        px += line
        count -= line
      }
      pos += cnt
    }
    return n
  }

  return 0
}

// ---------------------------------------------------------------------------
// ZVD-5 RC (1.2.4): компактные чанки на адаптивном range-кодере (как в LZMA).
//   тип 7 DELTA_RC — вместо типа 1;  тип 8 KEY_RC — вместо типа 6.
// Прямоугольники получаются ровно те же, что и у старых типов, но файл в
// 2.5-3 раза меньше. Эталон формата и энкодер: encoder/zvd_rc.py.
// Модель вероятностей сбрасывается в начале каждого чанка (перемотка на
// любой ключ самодостаточна). Аллокаций на кадр нет: массивы вероятностей
// и строки ключа создаются один раз и переиспользуются.
// ---------------------------------------------------------------------------

const RC_EG = 72 // слотов вероятностей на один Exp-Golomb
const D_MORE = 0
const D_SKIP = 1 // 3 класса
const D_CNT = D_SKIP + 3 * RC_EG // 2 класса
const D_COL = D_CNT + 2 * RC_EG // дерево цвета до 8 бит
const D_TOTAL = D_COL + 256
const K_H = 20 // 5 классов * 4 решения режима
const K_HIT = K_H + RC_EG
const K_COL = K_HIT + 8
const K_TOTAL = K_COL + 256

const deltaProbs = new Uint16Array(D_TOTAL + 80)
const keyProbs = new Uint16Array(K_TOTAL + 80)

// состояние range-декодера (один декодер на модуль: чанки читаются по очереди)
let rcU8 = null
let rcP = 0
let rcEnd = 0
let rcRange = 0
let rcCode = 0

function rcInit(u8, pos, end) {
  rcU8 = u8
  rcP = pos
  rcEnd = end
  rcRange = 0xffffffff
  rcCode = 0
  for (let i = 0; i < 4; i++) {
    rcCode = rcCode * 256 + (rcP < rcEnd ? rcU8[rcP] : 0)
    rcP++
  }
}

function rcReset(probs) {
  for (let i = 0; i < probs.length; i++) probs[i] = 1024
}

function rcBit(probs, i) {
  const p = probs[i]
  const bound = (rcRange >>> 11) * p
  let bit
  if (rcCode < bound) {
    rcRange = bound
    probs[i] = p + ((2048 - p) >> 5)
    bit = 0
  } else {
    rcRange -= bound
    rcCode -= bound
    probs[i] = p - (p >> 5)
    bit = 1
  }
  if (rcRange < 16777216) {
    rcRange = (rcRange << 8) >>> 0
    rcCode = ((rcCode << 8) | (rcP < rcEnd ? rcU8[rcP] : 0)) >>> 0
    rcP++
  }
  return bit
}

function rcDirect(n) {
  let v = 0
  while (n > 0) {
    n--
    rcRange = rcRange >>> 1
    if (rcCode >= rcRange) {
      rcCode -= rcRange
      v = (v << 1) | 1
    } else {
      v = v << 1
    }
    if (rcRange < 16777216) {
      rcRange = (rcRange << 8) >>> 0
      rcCode = ((rcCode << 8) | (rcP < rcEnd ? rcU8[rcP] : 0)) >>> 0
      rcP++
    }
  }
  return v
}

// адаптивный Exp-Golomb; -1 — битый поток
function rcEg(probs, base) {
  let n = 1
  while (rcBit(probs, base + (n < 16 ? n - 1 : 15))) {
    n++
    if (n > 24) return -1
  }
  const m = n - 1
  let v1 = 1
  if (m >= 1) {
    const b1 = rcBit(probs, base + 16 + n)
    v1 = (v1 << 1) | b1
    if (m >= 2) {
      const b2 = rcBit(probs, base + 36 + n * 2 + b1)
      v1 = (v1 << 1) | b2
      if (m >= 3) v1 = (v1 << (m - 2)) | rcDirect(m - 2)
    }
  }
  return v1 - 1
}

function rcTree(probs, base, nbits) {
  let node = 1
  for (let i = 0; i < nbits; i++) node = (node << 1) | rcBit(probs, base + node)
  return node - (1 << nbits)
}

function bitsFor(v) {
  let n = 1
  while (v >> n > 0) n++
  return n
}

/**
 * Дельта типа 7 -> прямоугольники (x, y, w, h, color) в out, как decodeChunk
 * для типа 1.
 * @returns {number} число прямоугольников
 */
export function decodeDeltaRc(u8, len, meta, out) {
  rcInit(u8, 0, len)
  rcReset(deltaProbs)
  const P = deltaProbs
  const cb = rcDirect(4)
  const nRegions = rcDirect(4)
  const xb = bitsFor(meta.w - 1)
  const yb = bitsFor(meta.h - 1)
  const cap = Math.floor(out.length / 5)
  let n = 0

  for (let r = 0; r < nRegions; r++) {
    const bx = rcDirect(xb)
    const by = rcDirect(yb)
    const bw = rcDirect(xb) + 1
    const bh = rcDirect(yb) + 1
    const total = bw * bh
    let pos = 0
    let prevSkip = 2
    let prevCnt = 0
    while (rcBit(P, D_MORE)) {
      const skip = rcEg(P, D_SKIP + prevSkip * RC_EG)
      const cnt = rcEg(P, D_CNT + prevCnt * RC_EG) + 1
      const c = rcTree(P, D_COL, cb)
      if (skip < 0 || cnt < 1) return n // битый поток
      prevSkip = skip === 0 ? 0 : skip < 8 ? 1 : 2
      prevCnt = cnt === 1 ? 0 : 1
      pos += skip
      if (pos >= total) break // защита от мусора
      let count = cnt
      let px = pos
      while (count > 0) {
        const col = px % bw
        let line = bw - col // не пересекаем границу строки bbox
        if (line > count) line = count
        if (n >= cap) return n
        const o = n * 5
        out[o] = bx + col
        out[o + 1] = by + (px - col) / bw
        out[o + 2] = line
        out[o + 3] = 1
        out[o + 4] = c
        n++
        px += line
        count -= line
      }
      pos += cnt
    }
    if (rcP > rcEnd + 8) break // читаем за концом чанка — мусор
  }
  return n
}

// буферы строк ключа: растут по мере надобности, затем переиспользуются
let keyRowA = new Uint8Array(0)
let keyRowB = new Uint8Array(0)
let keyChg = new Uint16Array(0)

// Одна сетка ключа (cols x rows ячеек размером scale). Возвращает число
// ранов или -1, если поток битый.
function keyGrid(cols, rows, scale, yOff, cb, emit) {
  if (keyRowA.length < cols) {
    keyRowA = new Uint8Array(cols)
    keyRowB = new Uint8Array(cols)
    keyChg = new Uint16Array(cols + 1)
  }
  const P = keyProbs
  let ref = keyRowA
  let cur = keyRowB
  let haveRef = false
  let count = 0
  for (let y = 0; y < rows; y++) {
    let nch = 0
    if (haveRef) {
      for (let x = 1; x < cols; x++) {
        if (ref[x] !== ref[x - 1]) keyChg[nch++] = x
      }
    }
    keyChg[nch++] = cols
    let ci = 0
    let a0 = 0
    let prevc = -1
    let c2 = -1
    let pm = 0
    while (a0 < cols) {
      while (keyChg[ci] <= a0) ci++
      const b1 = keyChg[ci]
      const mb = pm * 4
      let e
      let mode
      if (rcBit(P, mb) === 0) {
        if (rcBit(P, mb + 1) === 0) {
          e = b1
          mode = 1
        } else {
          const plus = rcBit(P, mb + 2)
          const two = rcBit(P, mb + 3)
          const k = two ? 2 : 1
          e = plus ? b1 + k : b1 - k
          mode = two ? 3 : 2
        }
      } else {
        const l = rcEg(P, K_H)
        if (l < 0) return -1
        e = a0 + l + 1
        mode = 4
      }
      if (e <= a0 || e > cols) return -1
      let p1 = -1
      if (haveRef) {
        p1 = ref[a0]
        if (p1 === prevc) p1 = b1 < cols ? ref[b1] : -1
        if (p1 === prevc) p1 = -1
      }
      const p2 = c2 >= 0 && c2 !== p1 ? c2 : -1
      const hb = K_HIT + (mode - 1) * 2
      let c = -1
      if (p1 >= 0 && rcBit(P, hb) === 0) c = p1
      else if (p2 >= 0 && rcBit(P, hb + 1) === 0) c = p2
      if (c < 0) c = rcTree(P, K_COL, cb)
      for (let x = a0; x < e; x++) cur[x] = c
      emit(a0 * scale, yOff + y * scale, (e - a0) * scale, scale, c)
      count++
      c2 = prevc
      prevc = c
      pm = mode
      a0 = e
    }
    const t = ref
    ref = cur
    cur = t
    haveRef = true
  }
  return count
}

/**
 * Полный ключ типа 8: [ub u8][u16 split] + rc-поток (после заголовка палитры).
 * Прямоугольники выдаются построчно сверху вниз и слева направо — тот же
 * порядок и те же прямоугольники, что у forEachSegmentedRun для типа 6.
 *
 * @param {Uint8Array} u8 payload чанка
 * @param {number} off смещение тела (после заголовка палитры)
 * @param {number} len длина payload
 * @param {{w:number,h:number}} meta
 * @param {(x:number,y:number,w:number,h:number,color:number)=>void} emit
 * @returns {number} сколько прямоугольников выдано; 0 — тело битое
 */
export function forEachKeyRc(u8, off, len, meta, emit) {
  if (len - off < 4) return 0
  const ub = u8[off]
  const split = u8[off + 1] | (u8[off + 2] << 8)
  const W = meta.w
  const H = meta.h
  if (ub < 1 || W % ub !== 0 || split % ub !== 0 || split > H) return 0
  rcInit(u8, off + 3, len)
  rcReset(keyProbs)
  const cb = rcDirect(4)
  let count = 0
  if (split > 0) {
    const n = keyGrid(W / ub, split / ub, ub, 0, cb, emit)
    if (n < 0) return 0
    count += n
  }
  if (H - split > 0) {
    const n = keyGrid(W, H - split, 1, split, cb, emit)
    if (n < 0) return 0
    count += n
  }
  return count
}

function paletteFrom565(u8, offset, count) {
  const palette = []
  for (let i = 0; i < count; i++) {
    const o = offset + i * 2
    const v = u8[o] | (u8[o + 1] << 8)
    const r5 = (v >> 11) & 31
    const g6 = (v >> 5) & 63
    const b5 = v & 31
    const r = (r5 << 3) | (r5 >> 2)
    const g = (g6 << 2) | (g6 >> 4)
    const b = (b5 << 3) | (b5 >> 2)
    palette.push((r << 16) | (g << 8) | b)
  }
  return palette
}

/**
 * Заголовок палитры GOP в начале payload чанков ZVD5 (тип 5/6):
 * [u16 count][count * u16 RGB565]. count=0 — палитра не меняется.
 * @returns {{count:number, palette:number[], bodyOff:number}|null}
 */
export function parsePaletteHeader(u8) {
  if (!u8 || u8.length < 2) return null
  const count = u8[0] | (u8[1] << 8)
  const bodyOff = 2 + count * 2
  if (count > 256 || u8.length < bodyOff) return null
  return {
    count: count,
    palette: count > 0 ? paletteFrom565(u8, 2, count) : [],
    bodyOff: bodyOff,
  }
}

/** Индекс PNG-ключевого кадра из payload PNG-чанка. */
export function pngIndex(u8) {
  return u8[0] | (u8[1] << 8)
}

/**
 * Заголовок PAN-чанка: широкий PNG и видимая область (окно) в его координатах.
 * @returns {{pngIdx:number, pngW:number, pngH:number, viewX:number, viewY:number, bodyOff:number}}
 */
export function decodePanHeader(u8) {
  const pngIdx = u8[0] | (u8[1] << 8)
  const pngW = u8[2] | (u8[3] << 8)
  const pngH = u8[4] | (u8[5] << 8)
  let vx = u8[6] | (u8[7] << 8)
  if (vx >= 0x8000) vx -= 0x10000
  let vy = u8[8] | (u8[9] << 8)
  if (vy >= 0x8000) vy -= 0x10000
  const nR = u8[10]
  void nR
  return { pngIdx: pngIdx, pngW: pngW, pngH: pngH, viewX: vx, viewY: vy, bodyOff: 10 }  // байт 10 = nRegions, входит в дельта-блок
}

/** 'anime_0' + 7 -> 'anime_0_kf007.png' */
export function kfPath(prefix, index) {
  let s = '' + index
  if (s.length < 2) s = '00' + s
  else if (s.length < 3) s = '0' + s
  return prefix + '_kf' + s + '.png'
}

/**
 * Полный ключевой кадр без картинок (тип 6, тело с маркером 0):
 *   [0][ub][u16 split] + ops верхней части (сетка ub x ub, строки [0, split))
 *                       + ops полосы субтитров (по пикселю, строки [split, H)).
 * Оп — пара (cnt u8, color u8); cnt = 0 пропускается. Прямоугольники выдаются
 * построчно, сверху вниз и слева направо: если drawRect включает правую или
 * нижнюю границу, перекрытие съедает следующий прямоугольник, поэтому кадр
 * получается одинаковым в обеих трактовках границ.
 *
 * Поток, без промежуточного массива: память на часах важнее всего.
 *
 * @param {Uint8Array} u8 payload чанка
 * @param {number} off смещение тела (после заголовка палитры)
 * @param {number} len длина payload
 * @param {{w:number,h:number}} meta размеры кадра из заголовка
 * @param {(x:number,y:number,w:number,h:number,color:number)=>void} emit
 * @returns {number} сколько прямоугольников выдано; 0 — тело битое
 */
export function forEachSegmentedRun(u8, off, len, meta, emit) {
  if (len - off < 4 || u8[off] !== 0) return 0
  const ub = u8[off + 1]
  const split = u8[off + 2] | (u8[off + 3] << 8)
  const W = meta.w
  const H = meta.h
  if (ub < 1 || W % ub !== 0 || split % ub !== 0 || split > H) return 0

  let p = off + 4
  let count = 0

  const cols = W / ub
  const upTotal = cols * (split / ub)
  let pos = 0
  while (pos < upTotal && p + 1 < len) {
    const cnt = u8[p]
    const color = u8[p + 1]
    p += 2
    let left = cnt
    while (left > 0 && pos < upTotal) {
      const col = pos % cols
      const row = (pos - col) / cols
      let line = cols - col
      if (line > left) line = left
      emit(col * ub, row * ub, line * ub, ub, color)
      count++
      pos += line
      left -= line
    }
  }

  const bandTotal = W * (H - split)
  pos = 0
  while (pos < bandTotal && p + 1 < len) {
    const cnt = u8[p]
    const color = u8[p + 1]
    p += 2
    let left = cnt
    while (left > 0 && pos < bandTotal) {
      const col = pos % W
      const row = (pos - col) / W
      let line = W - col
      if (line > left) line = left
      emit(col, split + row, line, 1, color)
      count++
      pos += line
      left -= line
    }
  }
  return count
}

// ---------------------------------------------------------------------------
// Ускорение отрисовки (1.2.5). Декодер выдаёт горизонтальные раны высотой в
// 1 пиксель — каждый такой ран на часах это отдельный setProperty у виджета
// FILL_RECT (или отдельный drawRect на канвасе), а мост JS -> UI самое дорогое
// место плеера. Ниже — три чистых функции, которые уменьшают число вызовов,
// не меняя картинку (кроме capRects, она осознанно с потерями).
// ---------------------------------------------------------------------------

const mergeTab = new Int16Array(1024)

/**
 * Склеивает по вертикали прямоугольники FILL_RECT: если рана (x, w, цвет)
 * начинается ровно там, где закончился такой же ран выше, — высота растёт.
 * Работает на месте над массивом из 5 чисел на прямоугольник (x, y, w, h, ci).
 * Пиксель в пиксель даёт ту же картинку, потому что границы у виджетов
 * точные, а прямоугольники дельты не перекрываются.
 * @returns {number} новое число прямоугольников
 */
export function mergeRectsV(out, n) {
  if (n < 2) return n
  const tab = mergeTab
  tab.fill(0)
  let m = 0
  for (let i = 0; i < n; i++) {
    const o = i * 5
    const x = out[o]
    const y = out[o + 1]
    const w = out[o + 2]
    const h = out[o + 3]
    const c = out[o + 4]
    const slot = (x * 31 + w * 17 + c * 131) & 1023
    const j = tab[slot]
    if (j > 0) {
      const q = (j - 1) * 5
      if (out[q] === x && out[q + 2] === w && out[q + 4] === c && out[q + 1] + out[q + 3] === y) {
        out[q + 3] += h
        continue
      }
    }
    const d = m * 5
    if (d !== o) {
      out[d] = x
      out[d + 1] = y
      out[d + 2] = w
      out[d + 3] = h
      out[d + 4] = c
    }
    m++
    tab[slot] = m // индекс + 1
  }
  return m
}

const CAP_BUCKETS = 96
const capHist = new Int32Array(CAP_BUCKETS)

function areaBucket(area) {
  if (area < 64) return area
  const b = 64 + (area >> 6)
  return b < CAP_BUCKETS ? b : CAP_BUCKETS - 1
}

/**
 * Оставляет не больше cap прямоугольников, выбрасывая самые мелкие по площади
 * (порядок остальных сохраняется). Это единственная функция с потерями:
 * пропавшая мелочь остаётся цвета ключа, а так как дельта считается от ключа,
 * ошибка не копится от кадра к кадру.
 * @returns {number} новое число прямоугольников
 */
export function capRects(out, n, cap) {
  if (n <= cap) return n
  if (cap < 1) return 0
  const hist = capHist
  hist.fill(0)
  for (let i = 0; i < n; i++) hist[areaBucket(out[i * 5 + 2] * out[i * 5 + 3])]++
  // идём от крупных корзин к мелким, пока влезает в cap
  let keep = 0
  let thr = CAP_BUCKETS - 1
  while (thr > 0 && keep + hist[thr] <= cap) {
    keep += hist[thr]
    thr--
  }
  let spare = cap - keep // сколько взять из пограничной корзины thr
  let m = 0
  for (let i = 0; i < n; i++) {
    const o = i * 5
    const b = areaBucket(out[o + 2] * out[o + 3])
    if (b < thr) continue
    if (b === thr) {
      if (spare <= 0) continue
      spare--
    }
    const d = m * 5
    if (d !== o) {
      out[d] = out[o]
      out[d + 1] = out[o + 1]
      out[d + 2] = out[o + 2]
      out[d + 3] = out[o + 3]
      out[d + 4] = out[o + 4]
    }
    m++
  }
  return m
}

/**
 * Склейка для ключа на канвасе, где граница drawRect может быть включающей
 * (поэтому нельзя менять порядок рисования). Работает «полосами»: подряд идущие
 * строки с ОДИНАКОВЫМ набором ранов рисуются одним набором прямоугольников
 * высотой в несколько строк; соседние раны одного цвета в строке склеиваются.
 * Порядок остаётся построчным, слева направо, как у исходных ранов, так что
 * результат совпадает с исходным при любой трактовке границы.
 *
 * @param {(x:number,y:number,w:number,h:number,c:number)=>void} draw
 * @param {number} maxRuns верхняя граница числа ранов в строке (ширина кадра)
 * @returns {{emit: Function, flush: Function}}
 */
export function createBandMerger(draw, maxRuns) {
  const cap = Math.max(8, maxRuns | 0) + 2
  let rowX = new Int32Array(cap)
  let rowW = new Int32Array(cap)
  let rowC = new Int32Array(cap)
  let bandX = new Int32Array(cap)
  let bandW = new Int32Array(cap)
  let bandC = new Int32Array(cap)
  let rn = 0
  let bn = 0
  let rowY = 0
  let rowH = 0
  let bandY = 0
  let bandH = 0

  function flushBand() {
    for (let i = 0; i < bn; i++) draw(bandX[i], bandY, bandW[i], bandH, bandC[i])
    bn = 0
  }

  function closeRow() {
    if (rn === 0) return
    let same = bn === rn && rowY === bandY + bandH
    if (same) {
      for (let i = 0; i < rn; i++) {
        if (rowX[i] !== bandX[i] || rowW[i] !== bandW[i] || rowC[i] !== bandC[i]) {
          same = false
          break
        }
      }
    }
    if (same) {
      bandH += rowH
    } else {
      flushBand()
      let t = bandX
      bandX = rowX
      rowX = t
      t = bandW
      bandW = rowW
      rowW = t
      t = bandC
      bandC = rowC
      rowC = t
      bn = rn
      bandY = rowY
      bandH = rowH
    }
    rn = 0
  }

  return {
    emit(x, y, w, h, c) {
      if (rn > 0 && y !== rowY) closeRow()
      if (rn === 0) {
        rowY = y
        rowH = h
      } else if (rowX[rn - 1] + rowW[rn - 1] === x && rowC[rn - 1] === c) {
        rowW[rn - 1] += w // тот же цвет вплотную справа — один прямоугольник
        return
      }
      if (rn >= cap) return // битый поток: в строке больше ранов, чем пикселей
      rowX[rn] = x
      rowW[rn] = w
      rowC[rn] = c
      rn++
    },
    flush() {
      closeRow()
      flushBand()
    },
  }
}


// ---------------------------------------------------------------------------
// ZVD-6: операции по канвасу
//
// Кадр — список заливок (x, y, w, h, цвет), которые рисуются прямо на канвас
// поверх прошлого кадра. Поток байтовый: группы [y][h][n] и n раз [x][w][c].
// Никаких битовых кодеров, сортировок и хешей: на операцию уходит три чтения
// из массива, четыре из таблиц масштаба и один вызов drawRect.
// ---------------------------------------------------------------------------

function u32at(u8, o) {
  return (u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16) | (u8[o + 3] << 24)) >>> 0
}

export function rgb565to888(v) {
  const r5 = (v >> 11) & 31
  const g6 = (v >> 5) & 63
  const b5 = v & 31
  return (((r5 << 3) | (r5 >> 2)) << 16) | (((g6 << 2) | (g6 >> 4)) << 8) | ((b5 << 3) | (b5 >> 2))
}

function parseHeader6(u8) {
  if (u8.length < 152) return null
  const w = u8[8] | (u8[9] << 8)
  const h = u8[10] | (u8[11] << 8)
  if (!w || !h || w > 252 || h > 252) return null
  return {
    version: 6,
    w: w,
    h: h,
    frames: u32at(u8, 12),
    fps: u8[6],
    replacementOverlays: false,
    maxRects: 0, // пул виджетов не нужен
    maxChunk: u32at(u8, 20),
    palette: [],
    headerSize: 152,
    indexPos: u32at(u8, 24),
    snapCount: u32at(u8, 28),
    opsBudget: u8[32] | (u8[33] << 8),
    maxFrameOps: u8[34] | (u8[35] << 8),
    snapEvery: u8[36] | (u8[37] << 8),
    maxSnapOps: u8[38] | (u8[39] << 8),
  }
}

/** Таблица «координата видео -> пиксель экрана» (0..n включительно). */
export function makeScaleTable(n, scale) {
  const t = new Int16Array(n + 1)
  for (let i = 0; i <= n; i++) t[i] = Math.round(i * scale)
  return t
}

/**
 * Правки палитры в начале чанка OPS: [u8 n][n * (u8 slot, u16 rgb565)].
 * @returns {number} смещение потока операций или -1, если чанк битый
 */
export function applyPaletteOps(u8, len, colors) {
  if (len < 1) return -1
  const n = u8[0]
  const end = 1 + n * 3
  if (end > len) return -1
  for (let p = 1; p < end; p += 3) colors[u8[p]] = rgb565to888(u8[p + 1] | (u8[p + 2] << 8))
  return end
}

/**
 * Рисует поток операций на канвас.
 * @param {Uint8Array} u8 буфер чанка
 * @param {number} p начало потока, @param {number} end конец
 * @param {Int16Array} sx, sy таблицы масштаба (makeScaleTable)
 * @param {Array|Int32Array} colors цвета 0xRRGGBB по индексу
 * @param {object} cv канвас (нужен метод drawRect)
 * @param {object} prm переиспользуемый объект {x1,y1,x2,y2,color} — без аллокаций
 * @param {boolean} wide двухбайтовый индекс цвета (только SNAP с > 256 цветами)
 * @returns {number} число операций или -1, если поток битый
 */
export function paintOps(u8, p, end, sx, sy, colors, cv, prm, wide) {
  const maxX = sx.length - 1
  const maxY = sy.length - 1
  const step = wide ? 4 : 3
  let count = 0
  while (p < end) {
    const y = u8[p]
    const n = u8[p + 2]
    const yEnd = y + u8[p + 1]
    p += 3
    if (n === 0 || yEnd > maxY || yEnd === y || p + n * step > end) return -1
    prm.y1 = sy[y]
    prm.y2 = sy[yEnd]
    const stop = p + n * step
    if (wide) {
      for (; p < stop; p += 4) {
        const x = u8[p]
        const xEnd = x + u8[p + 1]
        if (xEnd > maxX) return -1
        prm.x1 = sx[x]
        prm.x2 = sx[xEnd]
        prm.color = colors[u8[p + 2] | (u8[p + 3] << 8)]
        cv.drawRect(prm)
      }
    } else {
      for (; p < stop; p += 3) {
        const x = u8[p]
        const xEnd = x + u8[p + 1]
        if (xEnd > maxX) return -1
        prm.x1 = sx[x]
        prm.x2 = sx[xEnd]
        prm.color = colors[u8[p + 2]]
        cv.drawRect(prm)
      }
    }
    count += n
  }
  return count
}

/**
 * Снимок канваса (чанк SNAP): [u16 nCol][nCol * u16 rgb565] + поток операций.
 * @returns {number} число операций или -1, если чанк битый
 */
export function paintSnap(u8, len, sx, sy, cv, prm) {
  if (len < 2) return -1
  const nCol = u8[0] | (u8[1] << 8)
  const body = 2 + nCol * 2
  if (body > len) return -1
  const colors = new Array(nCol)
  for (let i = 0; i < nCol; i++) colors[i] = rgb565to888(u8[2 + i * 2] | (u8[3 + i * 2] << 8))
  return paintOps(u8, body, len, sx, sy, colors, cv, prm, nCol > 256)
}

/** Чанк INDEX -> плоский массив [frame0, pos0, frame1, pos1, ...]. */
export function parseSnapIndex(u8, count) {
  const keys = new Array(count * 2)
  for (let i = 0; i < count; i++) {
    keys[i * 2] = u32at(u8, i * 8)
    keys[i * 2 + 1] = u32at(u8, i * 8 + 4)
  }
  return keys
}
