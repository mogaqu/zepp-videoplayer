/**
 * player.js — ZVD-видеоплеер для Zepp OS 3.0+ (T-Rex 3)
 *
 * Заменяет старый вариант на IMG_ANIM + тысячи PNG.
 * Видео = один .zvd файл: ключевые кадры и дельты внутри, без картинок.
 *
 * Как рисуем. С API 3.0 есть widget.CANVAS — основной путь:
 *   - полный ключевой кадр ZVD-5 (тип 6, RLE по индексам палитры) — прямоугольники
 *     прямо на канвас, построчно; картинок на часах нет, значит и памяти под
 *     декодированные кадры не копится. Старые PNG-ключи (тип 5) — canvas.drawImage;
 *   - дельта-кадр -> пул FILL_RECT ПОВЕРХ канваса (канвас — персистентный
 *     растр, дельты «стирают» прошлый кадр только виджетами).
 * Тапы: слушатель CLICK_UP на самом канвасе/IMG (info.x -> трети экрана).
 *
 * Память: файл читается из assets посиковно (readSync + position),
 * в RAM лежат только заголовок, палитра и один буфер под чанк (~десятки КБ).
 *
 * [seek] ПЕРЕМОТКА:
 *   - UP — +30 с вперёд, DOWN — −30 с назад (SELECT — пауза/играть);
 *   - тап по ЛЕВОЙ трети видео — назад, по ПРАВОЙ — вперёд,
 *     по ЦЕНТРУ — пауза/играть;
 *   - индекс ключевых кадров строится лениво при первой перемотке
 *     (однократный проход по 4-байтовым заголовкам чанков, ~1-2 с на
 *     20-минутный файл, потом мгновенно). Прыжок идёт строго на ключ
 *     (PNG/BLOCK/PAN), дельты — до целевого кадра.
 *   - ИНВАРИАНТ: s.frame — это индекс СЛЕДУЮЩЕГО к декодированию чанка,
 *     то есть на экране стоит кадр s.frame-1. После перемотки декодер
 *     стоит ровно за целью, поэтому возобновление НЕ перерисовывает
 *     кадр: иначе каждый seek заново писал PNG-ключ и виджеты «дёргали»
 *     картинку с шапкой.
 *   - палитра читается из полного заголовка (до 64 цветов; старый код
 *     читал только 56 байт = 16 цветов, остальное — чёрными).
 *
 * [zvd6] ZVD-6 (1.3.0) — быстрый путь, см. блок «ZVD-6» ниже:
 *   - кадр = список заливок прямо на канвас поверх прошлого кадра; пула
 *     FILL_RECT нет вовсе (0 виджетов поверх видео), ключей при показе нет;
 *   - число заливок на кадр ограничено энкодером (--ops), поэтому время
 *     кадра предсказуемо; кадры не пропускаются (каждый рисуется поверх
 *     предыдущего) — если часы не успевают, видео идёт чуть медленнее;
 *   - перемотка — по снимкам канваса (SNAP) из индекса в конце файла.
 *
 * [fps] Над видео — счётчик: реальные кадры в секунду за последнюю секунду.
 *   Для ZVD-6 рядом — заливок на кадр и доля времени, занятая отрисовкой:
 *   «4.0 fps · 430 оп · 55%». По этим цифрам подбирается --ops энкодера.
 */

import { createWidget, widget, align, event, prop } from '@zos/ui'
import { setScrollMode, SCROLL_MODE_SWIPER, getSwiperIndex } from '@zos/page'
import { back } from '@zos/router'
import { setPageBrightTime } from '@zos/display'
import { KEY_UP, KEY_DOWN, KEY_SELECT } from '@zos/interaction'
import { openAssetsSync, openSync, readSync, closeSync, writeFileSync, rmSync, O_RDONLY } from '@zos/fs'
import { DEVICE_WIDTH, DEVICE_HEIGHT, CURRENT_FILE } from '../utils/constants'
import {
  setText,
  readJson,
  bindClickKeys,
  unbindAll,
  isUpperKey,
  isLowerKey,
  isBackKey,
} from '../utils'
import {
  parseHeader,
  decodeChunk,
  forEachSegmentedRun,
  forEachKeyRc,
  decodePanHeader,
  mergeRectsV,
  capRects,
  createBandMerger,
  pngIndex,
  kfPath,
  CHUNK_PNG,
  CHUNK_INLINE_PNG,
  CHUNK_DELTA,
  CHUNK_BLOCK,
  CHUNK_BLOCK_PAL,
  CHUNK_DELTA_RC,
  CHUNK_KEY_RC,
  parsePaletteHeader,
  CHUNK_EMPTY,
  CHUNK_PAN,
  CHUNK_OPS,
  CHUNK_SNAP,
  CHUNK_INDEX,
  makeScaleTable,
  applyPaletteOps,
  paintOps,
  paintSnap,
  parseSnapIndex,
} from '../utils/zvd'

const W = DEVICE_WIDTH
const H = DEVICE_HEIGHT

// Видео выбирает галерея (current-video.json). Файл ZVD-4 несёт ключевые PNG
// внутри себя (чанк type 5), доп. ресурсы не нужны.
function readCurrentVideo() {
  const item = readJson(CURRENT_FILE, null)
  if (item && item.filePath) {
    return {
      name: String(item.title || 'Video'),
      paths: [String(item.filePath), String(item.altPath || '')].filter(Boolean),
      kf: '',
    }
  }
  return null
}

const USE_CANVAS = true // API 3.0+: фон (ключи+панорамы) через CANVAS
const POOL_CAP = 576 // потолок FILL_RECT на страницу (реально нужно обычно < 100)
const PREF_SCALE = 2 // целочисленный пиксель-даблинг
// [fast] Каждый обновлённый прямоугольник дельты — вызов setProperty через мост
// JS -> UI, это самое дорогое в плеере. Лимит прямоугольников на кадр подстраивается
// под железо: если кадр не укладывается в бюджет времени, самые мелкие (1-3 пикселя)
// отбрасываются, пока не уложится; когда часы справляются — лимит растёт обратно.
const START_RECT_CAP = 320
const MIN_RECT_CAP = 64
const RECT_BUDGET = 0.7 // доля периода кадра, которую можно тратить на декод + виджеты
const ROUND_VIDEO_INSET = 2
// Ускорение воспроизведения: видео 6 fps играется как ~8 fps (x1.33).
// Насос (pump) считает целевой кадр по реальному времени и при отставании
// процессора пропускает промежуточные кадры, а не замедляет движение.
// [fade] Для файлов медленнее 6 fps работает другой путь: каждый кадр ZVD
// показывается в ДВЕ фазы (alpha 128 -> alpha 255), период таймера — полукадр
// 500/fps. Видимых обновлений экрана столько же (8/с на 4 fps), а кадров в
// файле на треть меньше — отсюда экономия веса. См. paint/phase1.
const PLAY_RATE = 1.33
// Пауза после первого кадра при старте с начала: даём процессору
// переварить первый ключ/пул, прежде чем пойдёт поток кадров.
const START_DELAY_MS = 700
const SEEK_SECONDS = 30

function openVideo(paths) {
  const candidates = []
  for (let p = 0; p < paths.length; p++) {
    const value = String(paths[p] || '')
    if (!value) continue
    if (value.indexOf('assets://') === 0) {
      try {
        const assetFd = openAssetsSync({ path: value.slice(9), flag: O_RDONLY })
        if (assetFd) return assetFd
      } catch (e) {}
      candidates.push(value)
    } else if (value.indexOf('data://') === 0) {
      // data://download/x.zvd -> и как есть, и относительно data-каталога
      candidates.push(value, value.slice(7))
    } else {
      candidates.push(value, 'data://' + value)
    }
  }
  for (let i = 0; i < candidates.length; i++) {
    try {
      const fd = openSync({ path: candidates[i], flag: O_RDONLY })
      if (fd) return fd
    } catch (e) {}
  }
  return 0
}

function fmtTime(frames, fps) {
  const sec = Math.floor(frames / Math.max(1, fps))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return m + ':' + (s < 10 ? '0' : '') + s
}

// [fast] хеш прямоугольника для поиска уже лежащего в пуле слота (11 бит)
function hashRect(x0, y0, x1, y1, c) {
  return (
    (Math.imul(x0, 0x9e3779b1) ^ Math.imul(y0, 0x85ebca6b) ^ Math.imul(x1, 0xc2b2ae35) ^
      Math.imul(y1, 0x27d4eb2f) ^ Math.imul(c, 0x165667b1)) >>> 21
  )
}

Page({
  onInit() {
    this.sessions = []
    this.active = 0
    const current = readCurrentVideo()
    this.videos = current ? [current] : []
    this.total = this.videos.length
  },

  build() {
    setPageBrightTime({ brightTime: 180000 })
    if (this.total === 0) {
      createWidget(widget.FILL_RECT, { x: 0, y: 0, w: W, h: H, color: 0x000000 })
      createWidget(widget.TEXT, {
        x: 30, y: Math.floor(H * 0.35), w: W - 60, h: 80,
        text: 'Нет выбранного видео.\nОткройте галерею.', text_size: 22,
        color: 0xffffff, align_h: align.CENTER_H,
      })
      bindClickKeys((key) => {
        if (isBackKey(key) || isLowerKey(key)) {
          this.leave()
          return true
        }
        return false
      })
      return
    }

    if (this.total > 1) {
      setScrollMode({
        mode: SCROLL_MODE_SWIPER,
        options: {
          height: H,
          count: this.total,
          modeParams: {
            crown_enable: false,
            on_page: (pageIndex) => {
              this.pauseAll()
              this.active = pageIndex
            },
          },
        },
      })
    }

    for (let i = 0; i < this.total; i++) {
      this.sessions.push(this.buildPage(i, this.videos[i]))
    }

    bindClickKeys((key) => {
      // Кнопки T-Rex 3 сверху вниз: UP / SELECT / DOWN / BACK (короны нет).
      // Проверяем СНАЧАЛА конкретные кнопки, а не общий isUpperKey/isLowerKey:
      // иначе UP склеивается с SELECT и UP/DOWN уходят в паузу, а не в перемотку.
      //   UP      — +30 с вперёд;
      //   DOWN    — −30 с назад;
      //   SELECT  — пауза/играть;
      //   BACK    — выход из плеера.
      if (key === KEY_UP) {
        this.seekTime(this.currentSession(), SEEK_SECONDS)
        return true
      }
      if (key === KEY_DOWN) {
        this.seekTime(this.currentSession(), -SEEK_SECONDS)
        return true
      }
      if (isBackKey(key)) {
        this.leave()
        return true
      }
      if (key === KEY_SELECT || isUpperKey(key)) {
        this.toggle(this.currentIndex())
        return true
      }
      if (isLowerKey(key)) {
        this.seekTime(this.currentSession(), -SEEK_SECONDS)
        return true
      }
      return false
    })
  },

  buildPage(i, v) {
    const yBase = i * H
    const s = {
      v: v,
      yBase: yBase,
      fd: 0,
      meta: null,
      buf: null,
      u8: null,
      hdr: null,
      pos: 0,
      frame: 0, // индекс СЛЕДУЮЩЕГО к декодированию кадра (на экране frame-1)
      started: false,
      playing: false,
      ended: false,
      timer: 0,
      pool: [],
      params: [],
      lastRects: null,
      lastAlpha: null,
      rects: null,
      usedSlots: 0,
      img: null,
      cv: null,
      useCanvas: false,
      statusTxt: null,
      counterTxt: null,
      ox: 0,
      oy: 0,
      s: 1,
      vw: 0,
      vh: 0,
      palette: null,
      decodeMs: 0,
      keys: null, // [seek] индекс ключей: f0,pos0,f1,pos1,...
      keyPalettePositions: [],
      atKey: -1, // [seek] кадр ключа, который сейчас на экране (-1 — дельта)
      inlineSeq: 0, // счётчик уникальных inline-PNG (имя файла = кэш-ключ IMG/canvas)
      inlineFiles: [], // записанные inline-PNG, старые удаляем (держим последние 2)
      baseStale: true, // показанная картинка отстала от цепочки (пропустили ключ)
      anchorTime: 0, // момент времени кадра anchorFrame (часы воспроизведения)
      anchorFrame: 0,
      lastTapAt: 0, // антидребезг тапов между канвасом и IMG
      // [fade] двухфазный показ для файлов < 6 fps (см. putRect/paint/phase1)
      blend: false, // включён только в buildPage: 3 <= meta.fps < 6
      pass: 1, // какая фаза следующей попадёт в пул (0 = полупрозрачная)
      lastN: 0, // сколько рект в последнем paint
      rectCap: START_RECT_CAP, // [fast] адаптивный лимит прямоугольников дельты
      calm: 0, // [fast] сколько тиков подряд насос не опаздывал
      geo: null, // [fast] геометрия прямоугольников последнего paint (в пикселях экрана)
      slotOf: null, // [fast] rect i -> слот пула, в котором он лежит
      taken: null,
      hashTab: null,
      firstPaint: true, // следующий stepFrame выводится целиком, без фазы A
    }

    createWidget(widget.FILL_RECT, {
      x: 0,
      y: yBase,
      w: W,
      h: H,
      color: 0x000000,
    })

    createWidget(widget.TEXT, {
      x: 0,
      y: yBase + 24,
      w: W,
      h: 28,
      text: v.name,
      text_size: 22,
      color: 0xffffff,
      align_h: align.CENTER_H,
    })

    if (this.total > 1) {
      createWidget(widget.TEXT, {
        x: 0,
        y: yBase + 52,
        w: W,
        h: 22,
        text: i + 1 + ' / ' + this.total,
        text_size: 16,
        color: 0x555555,
        align_h: align.CENTER_H,
      })
    }

    // открываем файл и читаем заголовок
    s.fd = openVideo(v.paths)
    if (s.fd) {
      // [fix] читаем с запасом на палитру 64 цветов (24 + 64*2 = 152 Б).
      // Старый код читал 56 Б — палитра длиннее 16 цветов не влезала.
      const hb = new ArrayBuffer(24 + 64 * 2)
      let got = 0
      try {
        got = readSync({ fd: s.fd, buffer: hb })
      } catch (e) {
        got = 0
      }
      s.meta = got >= 24 ? parseHeader(new Uint8Array(hb, 0, got)) : null
      if (s.meta) s.pos = s.meta.headerSize
    }

    if (!s.meta) {
      s.statusTxt = createWidget(widget.TEXT, {
        x: 0,
        y: yBase + Math.floor(H * 0.45),
        w: W,
        h: 60,
        text: 'ZVD не найден:\n' + v.paths[0],
        text_size: 18,
        color: 0xff4d4d,
        align_h: align.CENTER_H,
      })
      return s
    }

    const meta = s.meta
    s.palette = meta.palette
    // [fade] двухфазный показ только для файлов медленнее 6 fps: у них
    // амплитуда шага больше, и полукадр-переход маскирует рывок. На 6 fps
    // работает прежний PLAY_RATE 1.33, учёт кадров не меняется вовсе —
    // поэтому существующие тесты (fps=1) идут по старому пути.
    s.v6 = meta.version === 6
    s.blend = !s.v6 && meta.fps >= 3 && meta.fps < 6

    const topLimit = this.total > 1 ? 80 : 60
    const bottomLimit = 46
    const roundFit = meta.replacementOverlays || s.v6
    if (roundFit) {
      // Fit the full frame inside the round display, including its border.
      const diameter = Math.min(W, H) - ROUND_VIDEO_INSET * 2
      const diagonal = Math.sqrt(meta.w * meta.w + meta.h * meta.h)
      s.s = Math.min(PREF_SCALE, diameter / diagonal)
    } else {
      s.s = Math.min(Math.floor(W / meta.w) || 1, Math.floor(H / meta.h) || 1, PREF_SCALE)
    }
    s.vw = Math.round(meta.w * s.s)
    s.vh = Math.round(meta.h * s.s)
    s.ox = Math.floor((W - s.vw) / 2)
    s.oy = roundFit
      ? Math.floor((H - s.vh) / 2)
      : topLimit + Math.floor(Math.max(0, H - topLimit - bottomLimit - s.vh) / 2)

    if (s.v6) {
      // [zvd6] таблицы масштаба вместо Math.round на каждую заливку, общий
      // объект параметров drawRect (без аллокаций), палитра на 256 слотов
      s.sx = makeScaleTable(meta.w, s.s)
      s.sy = makeScaleTable(meta.h, s.s)
      s.colors6 = new Array(256).fill(0)
      s.prm6 = { x1: 0, y1: 0, x2: 0, y2: 0, color: 0 }
      s.period6 = 1000 / Math.max(1, meta.fps)
    }

    // рамка
    createWidget(widget.FILL_RECT, {
      x: s.ox - 2,
      y: yBase + s.oy - 2,
      w: s.vw + 4,
      h: s.vh + 4,
      radius: 6,
      color: 0x222222,
      enable: false,
    })

    // фон: CANVAS (ключи + панорамы) либо, в фолбэке, IMG-виджет
    if (USE_CANVAS) {
      try {
        s.cv = createWidget(widget.CANVAS, {
          x: s.ox,
          y: yBase + s.oy,
          w: s.vw,
          h: s.vh,
          enable: false,
        })
        s.useCanvas = true
      } catch (e) {
        s.cv = null
        s.useCanvas = false
      }
    }
    // IMG: тот же слой, что и канвас, но включается только если канвас
    // не смог нарисовать data://-картинку. Спрятан за экраном до первого
    // такого кадра. enable:false — рисуется, но тапы не ловит.
    try {
      s.img = createWidget(widget.IMG, {
        x: -9999,
        y: yBase + s.oy,
        w: s.vw,
        h: s.vh,
        auto_scale: true,
        enable: false,
      })
    } catch (e) {
      s.img = null
    }

    s.counterTxt = createWidget(widget.TEXT, {
      x: 0,
      y: yBase + s.oy + s.vh + 14,
      w: W,
      h: 22,
      text: meta.frames + ' кадр · ' + meta.fps + ' fps',
      text_size: 16,
      color: 0x555555,
      align_h: align.CENTER_H,
    })

    // [fps] счётчик реальной частоты кадров; обновляется раз в секунду
    s.fpsTxt = createWidget(widget.TEXT, {
      x: 0,
      y: yBase + (s.oy >= 84 ? s.oy - 28 : s.oy + s.vh + 62),
      w: W,
      h: 24,
      text: '',
      text_size: 18,
      color: 0x33cc66,
      align_h: align.CENTER_H,
    })

    s.statusTxt = createWidget(widget.TEXT, {
      x: 0,
      y: yBase + s.oy + s.vh + 38,
      w: W,
      h: 26,
      text: 'центр / SEL = играть · UP +30с · DOWN −30с',
      text_size: 16,
      color: 0x777777,
      align_h: align.CENTER_H,
    })

    // [seek] тап по видео: левая треть — назад, центр — пауза, правая — вперёд.
    // Слушатель на канвасе (документирован) и на IMG; прозрачных FILL_RECT
    // поверх видео нет — они могли накрывать кадр чёрным.
    const onVideoTap = (info) => {
      const now = Date.now()
      if (now - s.lastTapAt < 350) return // одно событие могли доставить двум виджетам
      s.lastTapAt = now
      const rawX = info && typeof info.x === 'number' ? info.x : s.vw / 2
      const rx = rawX > s.vw ? rawX - s.ox : rawX // info.x бывает и от края экрана
      if (rx < s.vw / 3) this.seekKey(s, -1)
      else if (rx > (s.vw * 2) / 3) this.seekKey(s, 1)
      else this.toggle(this.currentIndex())
    }
    ;[s.cv, s.img].forEach((target) => {
      if (target && target.addEventListener) {
        try {
          target.addEventListener(event.CLICK_UP, onVideoTap)
        } catch (e) {}
      }
    })

    return s
  },

  currentIndex() {
    if (this.total <= 1) return 0
    try {
      const cur = getSwiperIndex()
      if (typeof cur === 'number' && cur > 0) return cur - 1
    } catch (e) {}
    return this.active || 0
  },

  currentSession() {
    return this.sessions[this.currentIndex()] || null
  },

  toggle(i) {
    const s = this.sessions[i]
    if (!s || !s.meta) return

    if (s.playing) {
      this.pause(s)
      return
    }
    if (s.ended || !s.started) {
      this.start(s)
      return
    }
    // resume: декодер уже стоит на нужном чанке — stepFrame НЕ вызываем,
    // иначе пропускается показанный кадр и заново пишется PNG-ключ.
    this.pauseOthers(i)
    s.playing = true
    this.anchor(s, 0)
    s.timer = setInterval(() => this.pump(s), this.framePeriod(s))
    setText(s.statusTxt, 'пауза')
  },

  start(s) {
    if (s.v6) return this.start6(s)
    this.pauseOthers(this.sessions.indexOf(s))
    this.ensurePool(s)
    // [seek] при возобновлении после перемотки НЕ сбрасываем позицию
    const fresh = !s.started || s.ended
    if (fresh) {
      s.pos = s.meta.headerSize
      s.frame = 0
      s.baseStale = true
      this.applyPalette(s, s.meta.palette)
    }
    s.started = true
    s.ended = false
    s.playing = true
    s.atKey = -1
    s.decodeMs = 0
    s.firstPaint = true
    this.stepFrame(s, true) // первый кадр сразу
    // стартовая пауза: процессор успевает переварить первый ключ и пул
    this.anchor(s, fresh ? START_DELAY_MS : 150)
    setText(s.statusTxt, fresh ? 'запуск…' : 'пауза')
    s.timer = setInterval(() => this.pump(s), this.framePeriod(s))
  },

  pause(s) {
    if (s.timer) {
      clearInterval(s.timer)
      s.timer = 0
    }
    s.playing = false
    this.meterReset(s)
    if (!s.ended) setText(s.statusTxt, 'центр = играть')
  },

  pauseOthers(keepIdx) {
    for (let i = 0; i < this.sessions.length; i++) {
      if (i !== keepIdx) this.pause(this.sessions[i])
    }
  },

  pauseAll() {
    this.pauseOthers(-1)
  },

  // Смена палитры GOP: канвас/IMG уже нарисованы старыми цветами — это
  // нормально (ключевой кадр перекроет), а вот кэш пула обязан сброситься:
  // тот же индекс цвета после смены палитры означает другой цвет.
  applyPalette(s, palette) {
    if (!palette || !palette.length) return
    s.palette = palette
    this.hidePool(s)
    if (s.lastRects && s.lastRects.fill) s.lastRects.fill(-1)
    if (s.lastAlpha && s.lastAlpha.fill) s.lastAlpha.fill(255)
  },

  // ---- пул прямоугольников (создаётся один раз при первом запуске) ----

  ensurePool(s) {
    if (s.rects) return
    // Пул нужен только дельтам и блокам. В файле, где их нет (одни ключи),
    // maxRects = 0 и виджетов не создаём вовсе, а не 576 про запас.
    const count = Math.min(s.meta.maxRects, POOL_CAP)
    const cap = Math.max(16, count)
    for (let i = 0; i < count; i++) {
      s.pool.push(
        createWidget(widget.FILL_RECT, {
          x: 0,
          y: 0,
          w: 0,
          h: 0,
          color: 0x000000,
          enable: false, // пул рисуется поверх зон касания — пусть не перехватывает тапы
        })
      )
      s.params.push({ x: 0, y: 0, w: 0, h: 0, color: 0 })
    }
    s.rects = new Array(cap * 5).fill(0)
    s.lastRects = new Array(cap * 5).fill(-1)
    s.lastAlpha = new Array(cap).fill(255)
    s.geo = new Array(cap * 5).fill(0)
    s.slotOf = new Array(cap).fill(-1)
    s.taken = new Uint8Array(cap)
    s.hashTab = new Int16Array(2048)
  },

  hidePool(s) {
    for (let i = 0; i < s.usedSlots; i++) {
      const l = i * 5
      if (s.lastRects[l + 2] !== 0 || s.lastRects[l + 3] !== 0) {
        s.lastRects[l + 2] = 0
        s.lastRects[l + 3] = 0
        const prm = s.params[i]
        prm.x = 0
        prm.y = 0
        prm.w = 0
        prm.h = 0
        if (prm.alpha && prm.alpha !== 255) prm.alpha = 255
        if (s.lastAlpha) s.lastAlpha[i] = 255
        s.pool[i].setProperty(prop.MORE, prm)
      }
    }
    s.usedSlots = 0
    s.lastN = 0
  },

  // ---- [fade] доводчик движения для файлов < 6 fps ----
  //
  // Кадр ZVD лежит в файле 1/4 секунды (4 fps), а показываем его в ДВА
  // прохода, между которыми тикает насос (framePeriod = 500/fps, т.е. 125 мс):
  //
  //   шаг A (кадр только что декодирован) — ректы-изменения уходят с
  //          alpha 128 поверх прошлого кадра. На экране смесь 50/50
  //          «старой» и «новой» картинки — промежуточный кадр.
  //   шаг B (следующий тик) — те же ректы добиваются полным цветом
  //          (alpha 255). Движение «доезжает» ровно к началу следующего
  //          кадра ZVD, а не стоит рывком.
  //
  // Видимых обновлений экрана становится 8 в секунду — как при 6 fps ×
  // PLAY_RATE 1.33, но кадров в файле на треть меньше (это и есть экономия).
  // Alpha считается аппаратно (FILL_RECT.alpha, API 3.0), CPU не грузит.
  //
  // Инварианты:
  //   - s.pass: 0 — на экране половинчатая фаза кадра, 1 — полный цвет.
  //     putRect пишет ровно ту alpha, что дал paint/phase1, и запоминает её
  //     в s.lastAlpha[slot], чтобы вторая фаза шла по тем же слотам и
  //     геометрии и не могла наложить цвет поверх своего же альфа.
  //   - s.lastN: ректы, отрисованные первой фазой. phase1 берёт их из
  //     s.rects по тем же номерам, поэтому фаза всегда про ОДИН кадр.
  //   - ключи (PNG/INLINE/PAN) и EMPTY сбрасывают фазу: s.pass = 1,
  //     s.lastN = 0.
  putRect(s, slot, x0, y0, x1, y1, ci, alpha) {
    const last = s.lastRects
    const l = slot * 5
    if (
      last[l] === x0 && last[l + 1] === y0 && last[l + 2] === x1 &&
      last[l + 3] === y1 && last[l + 4] === ci && s.lastAlpha[slot] === alpha
    ) {
      return
    }
    last[l] = x0
    last[l + 1] = y0
    last[l + 2] = x1
    last[l + 3] = y1
    last[l + 4] = ci
    s.lastAlpha[slot] = alpha
    const prm = s.params[slot]
    prm.x = s.ox + x0
    prm.y = s.yBase + s.oy + y0
    prm.w = x1 - x0
    prm.h = y1 - y0
    prm.color = ci >= 0 && ci < s.palette.length ? s.palette[ci] : 0x000000
    prm.alpha = alpha
    s.pool[slot].setProperty(prop.MORE, prm)
  },

  // Первая фаза кадра. Геометрия — из s.rects (декодер уже сложил туда n
  // прямоугольников). full=true — кадр показывается сразу целиком (6-fps
  // профиль, перемотка, самый первый кадр после старта). На blend-пути
  // full=false даёт шаг A (alpha 128), затем насос вызовет phase1.
  //
  // [fast] Слоты пула стабильны: прямоугольник, который уже лежит в каком-то
  // слоте с той же геометрией и цветом, остаётся там и НЕ трогается (дельты
  // считаются от ключа, поэтому соседние кадры делят большую часть ректов).
  // Раньше rect i всегда шёл в слот i, и стоило списку чуть сдвинуться — менялись
  // почти все слоты, то есть сотни вызовов setProperty. Теперь setProperty
  // уходит только для действительно изменившихся ректов.
  paint(s, n, full) {
    const rects = s.rects
    const pool = s.pool
    const half = s.blend && !full
    const alpha = half ? 128 : 255
    const sc = s.s
    const cap = pool.length
    const geo = s.geo
    const slotOf = s.slotOf
    const taken = s.taken
    const tab = s.hashTab
    const last = s.lastRects
    const old = s.usedSlots

    // 1. геометрия в пикселях экрана
    let m = 0
    for (let i = 0; i < n && m < cap; i++) {
      const o = i * 5
      const left = Math.round(rects[o] * sc)
      const top = Math.round(rects[o + 1] * sc)
      const x1 = Math.round((rects[o] + rects[o + 2]) * sc)
      const y1 = Math.round((rects[o + 1] + rects[o + 3]) * sc)
      if (x1 <= left || y1 <= top) continue
      const g = m * 5
      geo[g] = left
      geo[g + 1] = top
      geo[g + 2] = x1
      geo[g + 3] = y1
      geo[g + 4] = rects[o + 4]
      m++
    }

    // 2. хеш уже занятых слотов: геометрия + цвет -> слот
    tab.fill(0)
    taken.fill(0)
    for (let i = 0; i < old && i < cap; i++) {
      const l = i * 5
      if (last[l + 2] <= last[l] || last[l + 3] <= last[l + 1]) continue // слот скрыт
      let h = hashRect(last[l], last[l + 1], last[l + 2], last[l + 3], last[l + 4])
      while (tab[h] !== 0) h = (h + 1) & 2047
      tab[h] = i + 1
    }

    // 3. что уже лежит в пуле — оставляем на месте
    for (let k = 0; k < m; k++) {
      const g = k * 5
      let h = hashRect(geo[g], geo[g + 1], geo[g + 2], geo[g + 3], geo[g + 4])
      let found = -1
      let v
      while ((v = tab[h]) !== 0) {
        const slot = v - 1
        const l = slot * 5
        if (
          !taken[slot] && last[l] === geo[g] && last[l + 1] === geo[g + 1] &&
          last[l + 2] === geo[g + 2] && last[l + 3] === geo[g + 3] && last[l + 4] === geo[g + 4]
        ) {
          found = slot
          break
        }
        h = (h + 1) & 2047
      }
      if (found >= 0) taken[found] = 1
      slotOf[k] = found
    }

    // 4. новые ректы — в свободные слоты по порядку; обновляем только их
    let fp = 0
    let maxSlot = -1
    for (let k = 0; k < m; k++) {
      const g = k * 5
      let slot = slotOf[k]
      if (slot >= 0) {
        // уже на экране в полный цвет — на полуфазе не «прозрачнеем» обратно
        const a = alpha === 128 && s.lastAlpha[slot] === 255 ? 255 : alpha
        this.putRect(s, slot, geo[g], geo[g + 1], geo[g + 2], geo[g + 3], geo[g + 4], a)
      } else {
        while (fp < cap && taken[fp]) fp++
        if (fp >= cap) continue // пул кончился
        slot = fp++
        taken[slot] = 1
        slotOf[k] = slot
        this.putRect(s, slot, geo[g], geo[g + 1], geo[g + 2], geo[g + 3], geo[g + 4], alpha)
      }
      if (slot > maxSlot) maxSlot = slot
    }

    // 5. слоты, которые были заняты, а теперь не нужны — прячем
    for (let i = 0; i < old && i < cap; i++) {
      if (taken[i]) continue
      const l = i * 5
      if (last[l + 2] !== 0 || last[l + 3] !== 0) {
        last[l + 2] = 0
        last[l + 3] = 0
        const prm = s.params[i]
        prm.x = 0
        prm.y = 0
        prm.w = 0
        prm.h = 0
        prm.alpha = 255
        s.lastAlpha[i] = 255
        pool[i].setProperty(prop.MORE, prm)
      }
    }
    s.usedSlots = maxSlot + 1
    s.lastN = half ? m : 0
    s.pass = half ? 0 : 1
  },

  // Вторая фаза: те же слоты и геометрия, полный цвет. Живёт до следующего
  // тика насоса; если кадра не было (EMPTY) — добивать нечего.
  phase1(s) {
    s.pass = 1
    if (!s.blend || !s.lastN) return
    const geo = s.geo
    for (let k = 0; k < s.lastN; k++) {
      const slot = s.slotOf[k]
      if (slot < 0) continue
      const g = k * 5
      this.putRect(s, slot, geo[g], geo[g + 1], geo[g + 2], geo[g + 3], geo[g + 4], 255)
    }
  },

  // [fast] склейка + (для дельт) адаптивный потолок числа прямоугольников
  shrink(s, n, lossy) {
    n = mergeRectsV(s.rects, n)
    if (lossy && n > s.rectCap) n = capRects(s.rects, n, s.rectCap)
    return n
  },

  // [fast] подстройка лимита под реальную скорость часов: кадр не уложился в
  // бюджет — режем лимит на 20%, шустро идёт — понемногу возвращаем.
  adaptCap(s, dt) {
    const budget = this.framePeriod(s) * RECT_BUDGET
    if (dt > budget) {
      s.rectCap = Math.max(MIN_RECT_CAP, Math.floor(s.rectCap * 0.8))
      s.calm = 0
    } else if (dt < budget * 0.5 && s.calm > 16) s.rectCap = Math.min(POOL_CAP, s.rectCap + 8)
  },

  // [fade] все ректы пула — в полный цвет, фаза сброшена.
  forceOpaque(s) {
    if (!s.lastAlpha) return
    for (let i = 0; i < s.usedSlots; i++) {
      const l = i * 5
      if (s.lastRects[l + 2] === 0 || s.lastRects[l + 3] === 0) continue
      if (s.lastAlpha[i] === 255) continue
      const prm = s.params[i]
      prm.alpha = 255
      s.lastAlpha[i] = 255
      s.pool[i].setProperty(prop.MORE, prm)
    }
    s.pass = 1
    s.lastN = 0
  },

  // Полный ключ без картинок: прямоугольники пишутся на канвас построчно
  // (порядок важен, см. forEachSegmentedRun). Возвращает число прямоугольников,
  // 0 — тело битое.
  paintSegmentedKey(s, off, len, rc) {
    const sc = s.s
    const palette = s.palette
    const cv = s.cv
    const each = rc ? forEachKeyRc : forEachSegmentedRun // тип 8 (range-кодер) или тип 6
    // [fast] одинаковые подряд строки и соседние раны одного цвета склеиваются в
    // один drawRect (порядок рисования прежний, см. createBandMerger)
    const merger = createBandMerger((x, y, w, h, c) => {
      const x1 = Math.round(x * sc)
      const y1 = Math.round(y * sc)
      const x2 = Math.round((x + w) * sc)
      const y2 = Math.round((y + h) * sc)
      if (x2 <= x1 || y2 <= y1) return
      cv.drawRect({ x1: x1, y1: y1, x2: x2, y2: y2, color: c < palette.length ? palette[c] : 0 })
    }, s.meta.w)
    const count = each(s.u8, off, len, s.meta, merger.emit)
    merger.flush()
    return count
  },

  // ---- [fps] счётчик кадров ----
  //
  // Считает кадры видео, реально показанные за последнюю секунду. Текст
  // обновляется раз в секунду: каждое обновление — вызов через мост, а
  // лишние вызовы и есть то, что тормозит плеер.

  meterReset(s) {
    s.mT0 = 0
    s.mFrames = 0
    s.mOps = 0
    s.mMs = 0
  },

  // ops — заливок на канвасе в этом кадре, ms — сколько заняли декод и отрисовка
  meter(s, ops, ms) {
    const now = Date.now()
    if (!s.mT0) {
      // первый кадр только открывает окно измерения
      s.mT0 = now
      s.mFrames = 0
      s.mOps = 0
      s.mMs = 0
      return
    }
    s.mFrames++
    s.mOps += ops
    s.mMs += ms
    const dt = now - s.mT0
    if (dt < 1000) return
    s.fps = (s.mFrames * 1000) / dt
    let text = Math.round(s.fps * 10) / 10 + ' fps'
    if (s.v6) {
      // заливок на кадр и доля времени, занятая отрисовкой: по ним подбирают --ops
      text += ' · ' + Math.round(s.mOps / s.mFrames) + ' оп · ' + Math.round((s.mMs * 100) / dt) + '%'
      setText(s.counterTxt, fmtTime(s.frame, s.meta.fps) + ' / ' + fmtTime(s.meta.frames, s.meta.fps))
    } else {
      text += ' · ' + Math.round(s.mMs / s.mFrames) + ' мс'
    }
    setText(s.fpsTxt, text)
    s.mT0 = now
    s.mFrames = 0
    s.mOps = 0
    s.mMs = 0
  },

  // ---- [zvd6] ZVD-6: операции по канвасу ----
  //
  // Почему это быстро. Раньше каждый кадр живого видео был полным ключом:
  // 2000–7000 вызовов drawRect плюс range-декодер, а дельты держались сотнями
  // виджетов FILL_RECT поверх канваса. Теперь:
  //   - кадр = не больше бюджета заливок (обычно 300–500), сразу на канвас;
  //   - виджетов поверх видео нет, UI перерисовывает один канвас;
  //   - декод — три байта на заливку, без битовых кодеров, хешей и сортировок;
  //   - снимки для перемотки при показе перешагиваются без чтения.
  // ИНВАРИАНТ тот же: s.frame — следующий к показу кадр, на экране s.frame-1.

  ensure6(s) {
    if (!s.hdr) s.hdr = new ArrayBuffer(4)
    if (!s.hdrU8) s.hdrU8 = new Uint8Array(s.hdr)
    if (!s.buf) s.buf = new ArrayBuffer(Math.max(16, s.meta.maxChunk))
    if (!s.u8) s.u8 = new Uint8Array(s.buf)
  },

  // Заголовок чанка по смещению pos -> s.cType, s.cSize. false — не прочитался.
  head6(s, pos) {
    if (this.readAt(s, s.hdr, 4, pos) !== 4) return false
    const b = s.hdrU8
    s.cType = b[0]
    s.cSize = b[1] | (b[2] << 8) | (b[3] << 16)
    return s.cSize <= s.u8.length
  },

  // Один кадр. Возвращает число заливок, -1 — ошибка (сообщение уже показано).
  step6(s) {
    this.ensure6(s)
    for (;;) {
      if (!this.head6(s, s.pos)) {
        this.fail(s, 'чтение')
        return -1
      }
      // снимки и индекс — не кадры: перешагиваем, не читая содержимое
      if (s.cType !== CHUNK_SNAP && s.cType !== CHUNK_INDEX) break
      s.pos += 4 + s.cSize
    }
    const size = s.cSize
    let count = 0
    if (s.cType === CHUNK_OPS) {
      if (this.readAt(s, s.buf, size, s.pos + 4) !== size) {
        this.fail(s, 'чтение')
        return -1
      }
      const body = applyPaletteOps(s.u8, size, s.colors6)
      if (body >= 0) count = paintOps(s.u8, body, size, s.sx, s.sy, s.colors6, s.cv, s.prm6, false)
      if (body < 0 || count < 0) {
        this.fail(s, 'битый кадр')
        return -1
      }
    } else if (s.cType !== CHUNK_EMPTY) {
      this.fail(s, 'битый чанк')
      return -1
    }
    s.pos += 4 + size
    s.frame++
    s.atKey = -1
    return count
  },

  // Рисует снимок по смещению pos и встаёт сразу за его кадром: на экране
  // кадр frame, декодер — на frame + 1.
  showSnap6(s, pos, frame) {
    this.ensure6(s)
    if (!s.useCanvas || !s.cv) {
      this.fail(s, 'нет канваса')
      return false
    }
    if (!this.head6(s, pos) || s.cType !== CHUNK_SNAP) {
      this.fail(s, 'снимок')
      return false
    }
    let size = s.cSize
    if (
      this.readAt(s, s.buf, size, pos + 4) !== size ||
      paintSnap(s.u8, size, s.sx, s.sy, s.cv, s.prm6) < 0
    ) {
      this.fail(s, 'битый снимок')
      return false
    }
    pos += 4 + size
    // Кадр сразу за снимком уже «внутри» снимка: берём из него только палитру
    // (энкодер кладёт её туда целиком), заливки не рисуем.
    if (!this.head6(s, pos)) {
      this.fail(s, 'чтение')
      return false
    }
    size = s.cSize
    if (s.cType === CHUNK_OPS) {
      if (
        this.readAt(s, s.buf, size, pos + 4) !== size ||
        applyPaletteOps(s.u8, size, s.colors6) < 0
      ) {
        this.fail(s, 'палитра')
        return false
      }
    } else if (s.cType !== CHUNK_EMPTY) {
      this.fail(s, 'битый чанк')
      return false
    }
    s.pos = pos + 4 + size
    s.frame = frame + 1
    s.atKey = frame
    return true
  },

  start6(s) {
    this.pauseOthers(this.sessions.indexOf(s))
    const fresh = !s.started || s.ended
    // показ всегда стартует со снимка: первый чанк файла — SNAP кадра 0
    if (fresh && !this.showSnap6(s, s.meta.headerSize, 0)) return
    s.started = true
    s.ended = false
    s.playing = true
    this.meterReset(s)
    this.anchor(s, fresh ? 300 : 0)
    setText(s.statusTxt, 'пауза')
    s.timer = setInterval(() => this.pump(s), this.framePeriod(s))
  },

  // Насос ZVD-6. s.anchorTime — момент, когда должен появиться следующий кадр.
  // Кадры не пропускаются никогда: каждый рисуется поверх предыдущего.
  pump6(s) {
    const now = Date.now()
    if (now < s.anchorTime) return
    if (s.frame >= s.meta.frames) {
      this.finish6(s)
      return
    }
    const count = this.step6(s)
    if (count < 0) return
    const done = Date.now()
    this.meter(s, count, done - now)
    // Следующий кадр — через период от ПЛАНОВОГО времени этого. Тяжёлый кадр
    // (смена сцены) может опоздать: отставание до одного периода нагоняем,
    // большее прощаем — видео чуть замедлится, но пойдёт ровно.
    let due = s.anchorTime + s.period6
    if (due < done - s.period6) due = done
    s.anchorTime = due
    if (s.frame >= s.meta.frames) this.finish6(s)
  },

  finish6(s) {
    this.pause(s)
    s.ended = true
    setText(s.statusTxt, 'конец · центр = сначала')
  },

  // Индекс снимков: один небольшой чанк в конце файла, читается за один раз.
  index6(s) {
    if (s.keys) return s.keys
    const n = s.meta.snapCount
    const buf = new ArrayBuffer(Math.max(8, n * 8))
    if (n > 0 && n < 100000 && this.readAt(s, buf, n * 8, s.meta.indexPos + 4) === n * 8) {
      s.keys = parseSnapIndex(new Uint8Array(buf), n)
    } else {
      s.keys = [0, s.meta.headerSize] // индекса нет — доступно только начало
    }
    return s.keys
  },

  // ±30 с: встаём на снимок, ближайший к цели (снимки идут раз в ~10 с).
  seekTime6(s, seconds) {
    const keys = this.index6(s)
    const fps = s.meta.fps
    const shown = Math.max(0, s.frame - 1)
    const target = Math.max(0, Math.min(s.meta.frames - 1, shown + seconds * fps))
    let idx = this.keyIndexSearch(s, target + 1, -1) // последний снимок не позже цели
    if (idx < 0) idx = 0
    if (idx + 1 < keys.length / 2 && keys[(idx + 1) * 2] - target < target - keys[idx * 2]) idx++
    const kf = keys[idx * 2]
    if (seconds > 0 && s.started && kf <= shown) {
      setText(s.statusTxt, '⏭ конец')
      return
    }
    if (!this.seekTo6(s, idx)) return
    setText(s.statusTxt, (seconds > 0 ? '⏭ ' : '⏮ ') + fmtTime(kf, fps))
  },

  // тап по краю видео: предыдущий / следующий снимок
  seekKey6(s, dir) {
    const keys = this.index6(s)
    const idx = this.keyIndexSearch(s, Math.max(0, s.frame - 1), dir)
    if (idx < 0) {
      setText(s.statusTxt, dir < 0 ? '⏮ начало' : '⏭ конец')
      return
    }
    if (!this.seekTo6(s, idx)) return
    setText(s.statusTxt, (dir < 0 ? '⏮ ' : '⏭ ') + fmtTime(keys[idx * 2], s.meta.fps))
  },

  seekTo6(s, idx) {
    const wasPlaying = s.playing
    if (wasPlaying) this.pause(s)
    if (!this.showSnap6(s, s.keys[idx * 2 + 1], s.keys[idx * 2])) return false
    s.started = true
    s.ended = s.frame >= s.meta.frames
    setText(s.counterTxt, fmtTime(s.frame - 1, s.meta.fps) + ' / ' + fmtTime(s.meta.frames, s.meta.fps))
    this.anchor(s, 0)
    if (wasPlaying && !s.ended) {
      s.playing = true
      s.timer = setInterval(() => this.pump(s), this.framePeriod(s))
    }
    return true
  },

  // ---- воспроизведение ----

  readAt(s, buf, len, position) {
    try {
      return readSync({ fd: s.fd, buffer: buf, options: { position: position, length: len } })
    } catch (e) {
      return -1
    }
  },

  // ---- [seek] индекс ключевых кадров и перемотка ----

  buildKeyIndex(s) {
    if (s.keys) return s.keys
    const keys = []
    const hb = new ArrayBuffer(4)
    const hu8 = new Uint8Array(hb)
    let pos = s.meta.headerSize
    let frame = 0
    let palettePos = 0
    while (frame < s.meta.frames) {
      const r = this.readAt(s, hb, 4, pos)
      if (r !== 4) break
      const type = hu8[0]
      const size = hu8[1] | (hu8[2] << 8) | (hu8[3] << 16)
      if (size > s.meta.maxChunk) break
      // A ZVD5 key with a zero palette count inherits the prior GOP palette.
      let inheritedPalettePos = palettePos
      if (s.meta.version >= 5 && (type === CHUNK_INLINE_PNG || type === CHUNK_BLOCK_PAL || type === CHUNK_KEY_RC)) {
        if (size < 2 || this.readAt(s, hb, 2, pos + 4) !== 2) break
        if (hu8[0] || hu8[1]) {
          palettePos = pos + 4
          inheritedPalettePos = 0
        }
      }
      // ключ = чанк, полностью перерисовывающий экран
      if (
        type === CHUNK_PNG || type === CHUNK_INLINE_PNG || type === CHUNK_BLOCK ||
        type === CHUNK_BLOCK_PAL || type === CHUNK_KEY_RC || type === CHUNK_PAN
      ) {
        keys.push(frame, pos)
        if (s.meta.version >= 5) s.keyPalettePositions.push(inheritedPalettePos)
      }
      frame++
      pos += 4 + size
    }
    s.keys = keys
    return keys
  },

  keyIndexSearch(s, frame, dir) {
    // бинарный поиск по парам [frame, pos]: dir<0 — последний ключ
    // СТРОГО раньше frame, dir>0 — первый строго позже
    const keys = s.keys
    const n = keys.length / 2
    let lo = 0
    let hi = n - 1
    let ans = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const f = keys[mid * 2]
      if (dir < 0) {
        if (f < frame) {
          ans = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      } else {
        if (f > frame) {
          ans = mid
          hi = mid - 1
        } else {
          lo = mid + 1
        }
      }
    }
    return ans
  },

  seekTime(s, seconds) {
    if (!s || !s.meta || !s.meta.frames || !s.meta.fps) return
    if (s.v6) return this.seekTime6(s, seconds)
    if (!s.keys) setText(s.statusTxt, 'строю индекс…')
    this.buildKeyIndex(s)
    // На экране стоит кадр s.frame-1 (s.frame — следующий к показу), от
    // него и считаем ±30 с. До первого кадра s.frame=0 — берём 0.
    const shown = Math.max(0, s.frame - 1)
    const target = Math.max(0, Math.min(s.meta.frames - 1, shown + seconds * s.meta.fps))
    const idx = this.keyIndexSearch(s, target + 1, -1)
    if (idx < 0) {
      setText(s.statusTxt, 'ключей нет')
      return
    }
    if (!this.seekTo(s, idx, target)) return
    setText(s.counterTxt, fmtTime(target, s.meta.fps) + ' / ' + fmtTime(s.meta.frames, s.meta.fps))
    setText(s.statusTxt, (seconds > 0 ? '⏭ +' : '⏮ −') + Math.abs(seconds) + 'с · ' +
      fmtTime(target, s.meta.fps))
  },

  seekKey(s, dir) {
    if (!s || !s.meta) return
    if (s.v6) return this.seekKey6(s, dir)
    if (!s.keys) setText(s.statusTxt, 'строю индекс…')
    this.buildKeyIndex(s)
    if (s.keys.length < 2) {
      setText(s.statusTxt, 'ключей нет')
      return
    }
    // точка отсчёта: показанный ключ (если стоим на ключе) иначе следующий
    // за экраном кадр
    const eff = s.atKey >= 0 ? s.atKey + 1 : s.frame
    const idx = this.keyIndexSearch(s, eff, dir)
    if (idx < 0) {
      setText(s.statusTxt, dir < 0 ? '⏮ начало' : '⏭ конец')
      return
    }
    const kf = s.keys[idx * 2]
    if (!this.seekTo(s, idx, kf)) return
    setText(s.counterTxt, fmtTime(kf, s.meta.fps) + ' / ' + fmtTime(s.meta.frames, s.meta.fps))
    setText(s.statusTxt, (dir < 0 ? '⏮ ' : '⏭ ') + fmtTime(kf, s.meta.fps) +
      ' · кадр ' + kf + (s.ended ? ' · центр = сначала' : ' · центр = играть'))
  },

  seekTo(s, idx, target) {
    const wasPlaying = s.playing
    if (wasPlaying) this.pause(s)
    this.ensurePool(s)
    this.applyPalette(s, s.meta.palette)
    const palettePos = s.keyPalettePositions[idx]
    if (palettePos) {
      const header = new ArrayBuffer(2)
      if (this.readAt(s, header, 2, palettePos) !== 2) {
        this.fail(s, 'чтение палитры')
        return false
      }
      const bytes = new Uint8Array(header)
      const count = bytes[0] | (bytes[1] << 8)
      if (count > 256) {
        this.fail(s, 'чтение палитры')
        return false
      }
      const len = 2 + count * 2
      const buffer = new ArrayBuffer(len)
      const palette = this.readAt(s, buffer, len, palettePos) === len
        ? parsePaletteHeader(new Uint8Array(buffer))
        : null
      if (!palette) {
        this.fail(s, 'чтение палитры')
        return false
      }
      this.applyPalette(s, palette.palette)
    }
    s.ended = false
    s.started = true
    s.pos = s.keys[idx * 2 + 1]
    s.frame = s.keys[idx * 2]
    s.baseStale = true
    s.firstPaint = true // перемотка встаёт на полный кадр, без остаточной фазы
    if (s.meta.replacementOverlays) {
      if (!this.seekReplacementOverlay(s, target)) return false
    } else {
      // Legacy files follow their original key and delta decoding order.
      // Догоняем ПОКАЗОМ каждого кадра только внутри одного GOP (ключ уже
      // нарисован); через второй ключ дельты поверх показанной базы дают
      // картинку «вперемешку» с прошлым кадром. Для них — перескок по
      // заголовкам до нужного кадра без отрисовки (быстро и без мусора).
      const nextKey = idx + 1 < s.keys.length / 2 ? s.keys[(idx + 1) * 2] : s.meta.frames
      const shownUntil = Math.min(target, nextKey - 1)
      while (s.frame <= shownUntil) {
        const frame = s.frame
        this.stepFrame(s, true)
        if (s.frame === frame) return false
      }
      while (s.frame <= target) {
        const frame = s.frame
        this.stepFrame(s, false)
        if (s.frame === frame) return false
      }
    }
    // Инвариант восстановлен: на экране кадр target, декодер стоит на
    // target+1 (оба пути выше заканчивают цикл именно так). Перерисовки
    // target здесь НЕТ — она давала повторную запись ключа при каждом seek.
    s.ended = target >= s.meta.frames - 1
    // [fade] перемотка встаёт на цельный кадр: снимаем полуфазу со всех
    // рект, что остались в пуле с прошлой половины тика.
    this.forceOpaque(s)
    this.anchor(s, 0)
    if (wasPlaying && !s.ended) {
      s.playing = true
      s.timer = setInterval(() => this.pump(s), this.framePeriod(s))
    }
    return true
  },

  seekReplacementOverlay(s, target) {
    const keyFrame = s.frame
    this.stepFrame(s, true)
    if (s.frame === keyFrame) return false

    // Each DELTA replaces the previous overlay. EMPTY keeps that overlay.
    const header = new Uint8Array(s.hdr)
    let pos = s.pos
    let deltaPos = 0
    let deltaFrame = 0
    for (let frame = s.frame; frame <= target; frame++) {
      if (this.readAt(s, s.hdr, 4, pos) !== 4) {
        this.fail(s, 'чтение')
        return false
      }
      const size = header[1] | (header[2] << 8) | (header[3] << 16)
      if (size > s.meta.maxChunk) {
        this.fail(s, 'битый чанк')
        return false
      }
      if (header[0] === CHUNK_DELTA || header[0] === CHUNK_DELTA_RC) {
        deltaPos = pos
        deltaFrame = frame
      }
      pos += 4 + size
    }
    if (deltaPos) {
      s.pos = deltaPos
      s.frame = deltaFrame
      this.stepFrame(s, true)
      if (s.frame === deltaFrame) return false
    }
    s.pos = pos
    s.frame = target + 1
    if (target !== keyFrame) s.atKey = -1
    return true
  },

  framePeriod(s) {
    // [zvd6] таймер тикает впятеро чаще кадра и сверяется с часами (pump6)
    if (s.v6) return Math.max(16, Math.floor(s.period6 / 5))
    if (s.blend) {
      // [fade] таймер тикает каждый ПОЛУкадр: два тика = один кадр ZVD.
      // 4 fps -> 125 мс на тик, 8 видимых обновлений экрана в секунду.
      return Math.max(30, Math.floor(500 / s.meta.fps))
    }
    // Период кадра с учётом ускорения: 6 fps видео играется как ~8 fps.
    return Math.max(40, Math.floor(1000 / (s.meta.fps * PLAY_RATE)))
  },

  // Якорь часов воспроизведения: кадр anchorFrame должен показаться в anchorTime.
  anchor(s, delayMs) {
    s.anchorTime = Date.now() + (delayMs || 0)
    s.anchorFrame = s.frame
  },

  // Таймерный насос: по реальному времени определяет, какой кадр должен
  // быть на экране сейчас, и догоняет его. Если процессор отстаёт,
  // промежуточные кадры пропускаются без отрисовки (движение не
  // замедляется), а дельты после пропущенного ключа не рисуются —
  // насос идёт дальше до следующего ключа (см. stepFrame/baseStale).
  pump(s) {
    if (!s.playing || !s.meta) return
    if (s.v6) return this.pump6(s)
    if (Date.now() < s.anchorTime) return // стартовая пауза ещё не кончилась
    const now = Date.now()
    if (s.blend) {
      s.calm++ // [fast] на blend-пути лимит возвращается по времени без слёта
      // [fade] такт 4-fps показа: таймер тикает каждый ПОЛУКАДР
      // (framePeriod = 500/fps). Два тика = один кадр ZVD:
      //   тик 1 (pass === 1) — декод следующего кадра, его ректы уходят
      //          полупрозрачными (alpha 128) поверх прошлого кадра;
      //   тик 2 (pass === 0) — phase1: те же ректы в полный цвет.
      // Догонки не делаем: фаза должна ложиться строго на свой кадр,
      // иначе цвет встанет поверх чужого. Опоздание таймера гасится
      // перебазированием часов (anchor), а не прыжками по кадрам.
      if (s.pass === 0) {
        this.phase1(s)
        return
      }
      if (now - s.anchorTime > this.framePeriod(s)) this.anchor(s, 0)
      this.stepFrame(s, true)
      if (s.frame >= s.meta.frames && s.pass === 1) {
        this.pause(s)
        s.ended = true
        setText(s.statusTxt, 'конец · центр = сначала')
      }
      return
    }
    const period = this.framePeriod(s)
    // [fast] отрисовка асинхронна: если насос опаздывает больше чем на 3 периода
    // (UI не успевает за виджетами), сразу ужимаем лимит прямоугольников
    if (s.frame > s.anchorFrame && now - s.anchorTime - (s.frame - s.anchorFrame) * period > period * 3) {
      s.rectCap = Math.max(MIN_RECT_CAP, Math.floor(s.rectCap * 0.85))
      s.calm = 0
    } else {
      s.calm++
    }
    let target =
      s.anchorFrame + Math.floor(Math.max(0, now - s.anchorTime) / period)
    if (s.meta.replacementOverlays && s.frame < target) {
      // Rebase a late tick so rendering old overlays cannot compound the delay.
      this.anchor(s, 0)
      target = s.frame
    }
    let guard = 0
    while (s.playing && s.frame < s.meta.frames && guard++ < 48) {
      if (this.stepFrame(s, s.frame >= target) || s.meta.replacementOverlays) break
    }
    if (s.playing && s.frame >= s.meta.frames) {
      this.pause(s)
      s.ended = true
      setText(s.statusTxt, 'конец · центр = сначала')
    }
  },

  // Один чанк. wantRender=false — только продвинуть позицию (и палитру
  // для INLINE/BLOCK_PAL), картинку не трогать. Возвращает true, если
  // кадр показан (насос останавливается), false — если пропущен.
  stepFrame(s, wantRender) {
    const t0 = Date.now()
    // [fade] первый тик после старта/паузы/перемотки выводит кадр целиком,
    // чтобы на экране не осталась полупрозрачная фаза прошлого кадра.
    const first = s.firstPaint !== false
    s.firstPaint = false
    if (first) s.pass = 1

    if (!s.hdr) s.hdr = new ArrayBuffer(4)
    if (!s.buf) s.buf = new ArrayBuffer(Math.max(16, s.meta.maxChunk))
    if (!s.u8) s.u8 = new Uint8Array(s.buf)

    const hdrU8 = new Uint8Array(s.hdr)
    let r = this.readAt(s, s.hdr, 4, s.pos)
    if (r !== 4) { this.fail(s, 'чтение'); return true }
    const type = hdrU8[0]
    const size = hdrU8[1] | (hdrU8[2] << 8) | (hdrU8[3] << 16)
    if (size > s.u8.length) { this.fail(s, 'битый чанк'); return true }

    const isKey =
      type === CHUNK_PNG || type === CHUNK_INLINE_PNG || type === CHUNK_BLOCK ||
      type === CHUNK_BLOCK_PAL || type === CHUNK_KEY_RC || type === CHUNK_PAN

    // Пропуск без отрисовки: payload нужен только ключевым чанкам с палитрой
    // (INLINE_PNG/BLOCK_PAL) — их обрабатываем ниже. Остальные просто
    // перешагиваем по позиции, даже не читая payload (догонка быстрая).
    if (!wantRender && type !== CHUNK_INLINE_PNG && type !== CHUNK_BLOCK_PAL && type !== CHUNK_KEY_RC) {
      s.pos += 4 + size
      if (isKey) s.baseStale = true
      s.atKey = isKey ? s.frame : -1
      s.frame++
      return false
    }

    if (size > 0) {
      r = this.readAt(s, s.buf, size, s.pos + 4)
      if (r !== size) { this.fail(s, 'чтение'); return true }
    }
    s.pos += 4 + size

    let rendered = false
    const phased = s.blend && s.pass === 1 && !first

    if (type === CHUNK_PNG) {
      if (wantRender) {
        const idx = size >= 2 ? pngIndex(s.u8) : 0
        if (s.useCanvas) {
          s.cv.drawImage({
            x: 0,
            y: 0,
            w: s.vw,
            h: s.vh,
            image: kfPath(s.v.kf, idx),
          })
        } else {
          s.img.setProperty(prop.MORE, {
            x: s.ox,
            y: s.yBase + s.oy,
            w: s.vw,
            h: s.vh,
            src: kfPath(s.v.kf, idx),
          })
        }
        this.hidePool(s)
        s.pass = 1
        s.baseStale = false
        rendered = true
      } else {
        s.baseStale = true
      }
    } else if (type === CHUNK_INLINE_PNG) {
      let palOff = 0
      if (s.meta.version >= 5) {
        const ph = parsePaletteHeader(s.u8)
        if (!ph) { this.fail(s, 'палитра ключа'); return true }
        if (ph.count > 0) this.applyPalette(s, ph.palette)
        palOff = ph.bodyOff
      }
      if (wantRender) {
        if (size < palOff + 4) { this.fail(s, 'PNG-ключ'); return true }
        const pngSize =
          (s.u8[palOff] | (s.u8[palOff + 1] << 8) | (s.u8[palOff + 2] << 16) | (s.u8[palOff + 3] << 24)) >>> 0
        if (pngSize !== size - palOff - 4) { this.fail(s, 'PNG-ключ'); return true }
        const pngData = s.buf.slice(palOff + 4, size)
        // Уникальное имя на КАЖДЫЙ ключ. Раньше был пинг-понг a/b — но IMG
        // (и canvas.drawImage) кэшируют картинку по пути: вернувшись к тому
        // же имени через ключ, виджет показывал СТАРЫЙ кадр, а дельты поверх
        // него давали призрак первого кадра («Лайт остаётся»). Свежий путь
        // ломает кэш гарантированно. Пишем в download/ — туда TransferFile
        // кладёт файлы и оттуда IMG их показывает (ZML пример).
        s.inlineSeq++
        const inlineName = 'inline-k' + s.inlineSeq + '.png'
        let imagePath = ''
        let writtenPath = ''
        try {
          writeFileSync({ path: 'download/' + inlineName, data: pngData })
          imagePath = 'data://download/' + inlineName
          writtenPath = 'download/' + inlineName
        } catch (e) {
          try {
            writeFileSync({ path: inlineName, data: pngData })
            imagePath = 'data://' + inlineName
            writtenPath = inlineName
          } catch (e2) {
            this.fail(s, 'запись PNG')
            return true
          }
        }
        // старые ключи больше не показываются — удаляем, чтобы не забивать
        // память часов (держим текущий и предыдущий на всякий случай)
        s.inlineFiles.push(writtenPath)
        while (s.inlineFiles.length > 2) {
          const oldFile = s.inlineFiles.shift()
          try {
            rmSync({ path: oldFile })
          } catch (e3) {}
        }
        // ОДИН слой: ключ уходит в canvas.drawImage, а в IMG — только если
        // канвас недоступен/не нарисовал. Раньше писали в оба, и IMG
        // (который стоит ПОВЕРХ канваса) накрывал панораму старым ключом.
        let drawn = false
        if (s.useCanvas && s.cv && s.cv.drawImage) {
          try {
            s.cv.drawImage({ x: 0, y: 0, w: s.vw, h: s.vh, image: imagePath })
            drawn = true
          } catch (e) {}
        }
        if (!drawn) {
          if (!s.img) {
            this.fail(s, 'PNG-ключ')
            return true
          }
          s.img.setProperty(prop.MORE, {
            x: s.ox,
            y: s.yBase + s.oy,
            w: s.vw,
            h: s.vh,
            src: imagePath,
          })
        }
        this.hidePool(s)
        s.pass = 1
        s.baseStale = false
        rendered = true
      } else {
        s.baseStale = true
      }
    } else if (type === CHUNK_PAN) {
      if (wantRender) {
        // панорама: широкий сшитый PNG со смещением; регионы поверх
        const ph = decodePanHeader(s.u8)
        if (s.useCanvas) {
          // канвас сам обрезает края — никаких виджетов за границей экрана
          s.cv.drawImage({
            x: -ph.viewX * s.s,
            y: -ph.viewY * s.s,
            w: ph.pngW * s.s,
            h: ph.pngH * s.s,
            image: kfPath(s.v.kf, ph.pngIdx),
          })
        } else {
          s.img.setProperty(prop.MORE, {
            x: s.ox - ph.viewX * s.s,
            y: s.yBase + s.oy - ph.viewY * s.s,
            w: ph.pngW * s.s,
            h: ph.pngH * s.s,
            src: kfPath(s.v.kf, ph.pngIdx),
          })
        }
        if (size > ph.bodyOff) {
          const n = decodeChunk(
            CHUNK_DELTA,
            s.u8.subarray(ph.bodyOff),
            size - ph.bodyOff,
            s.meta,
            s.rects
          )
          const n2 = n > 0 ? this.shrink(s, n, true) : 0
          if (n2 > 0) this.paint(s, n2, false)
          else this.hidePool(s)
        } else {
          this.hidePool(s)
        }
        s.baseStale = false
        rendered = true
      } else {
        s.baseStale = true
      }
    } else if (type === CHUNK_BLOCK_PAL || type === CHUNK_KEY_RC) {
      const ph = parsePaletteHeader(s.u8)
      if (!ph) { this.fail(s, 'палитра блока'); return true }
      if (ph.count > 0) this.applyPalette(s, ph.palette)
      if (wantRender) {
        if (type === CHUNK_KEY_RC || (ph.bodyOff < size && s.u8[ph.bodyOff] === 0)) {
          // полный ключ без картинок: прямоугольники рисуются на канвасе
          if (!s.useCanvas || !s.cv) { this.fail(s, 'нет канваса'); return true }
          if (!this.paintSegmentedKey(s, ph.bodyOff, size, type === CHUNK_KEY_RC)) { this.fail(s, 'битый ключ'); return true }
          this.hidePool(s)
          s.pass = 1
          s.lastN = 0
        } else {
          const n = this.shrink(s, decodeChunk(CHUNK_BLOCK, s.u8.subarray(ph.bodyOff), size - ph.bodyOff, s.meta, s.rects), false)
          this.paint(s, n, !phased)
        }
        s.baseStale = false
        rendered = true
      } else {
        s.baseStale = true
      }
    } else if (type === CHUNK_BLOCK) {
      if (wantRender) {
        const n = this.shrink(s, decodeChunk(CHUNK_BLOCK, s.u8, size, s.meta, s.rects), false)
        this.paint(s, n, !phased)
        s.baseStale = false
        rendered = true
      } else {
        s.baseStale = true
      }
    } else if (type === CHUNK_DELTA || type === CHUNK_DELTA_RC) {
      // Дельту можно рисовать только поверх показанной базы: если ключ
      // был пропущен при догонке (baseStale), дельта даст призрак —
      // насос пропустит её и дойдёт до следующего ключа.
      if (wantRender && !s.baseStale) {
        const n = this.shrink(s, decodeChunk(type, s.u8, size, s.meta, s.rects), true)
        this.paint(s, n, !phased)
        this.adaptCap(s, Date.now() - t0)
        rendered = true
      }
    } // CHUNK_EMPTY — картинка прежняя

    if (type === CHUNK_EMPTY && wantRender && !s.baseStale) rendered = true

    // [seek] помечаем, на каком ключе стоим (для перемотки по короне)
    s.atKey = isKey ? s.frame : -1

    s.frame++
    if (rendered) {
      const dt = Date.now() - t0
      s.decodeMs = s.decodeMs ? s.decodeMs * 0.8 + dt * 0.2 : dt
      if (s.playing) this.meter(s, 0, dt) // [fps]

      if (s.frame % 45 === 0) {
        setText(
          s.counterTxt,
          fmtTime(s.frame, s.meta.fps) +
            ' / ' +
            fmtTime(s.meta.frames, s.meta.fps) +
            ' · ' +
            Math.round(s.decodeMs) +
            ' мс'
        )
      }
    }
    return rendered
  },

  fail(s, why) {
    this.pause(s)
    setText(s.statusTxt, 'ошибка: ' + why)
  },

  leave() {
    // Галерея лежит под плеером в стеке (push): назад = к списку, без
    // повторного PIN и без возврата на стартовый экран.
    this.pauseAll()
    unbindAll()
    back()
  },

  onDestroy() {
    this.pauseAll()
    for (let i = 0; i < this.sessions.length; i++) {
      const s = this.sessions[i]
      if (s.fd) {
        try {
          closeSync(s.fd)
        } catch (e) {}
        s.fd = 0
      }
    }
    unbindAll()
  },
})
