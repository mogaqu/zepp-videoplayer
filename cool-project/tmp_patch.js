const fs = require('fs')

const path = 'page/player.js'
let src = fs.readFileSync(path, 'utf8')

const start = src.indexOf('// ---- [fade] доводчик движения')
const end = src.indexOf('// ---- воспроизведение ----')
if (start < 0 || end < 0 || end < start) throw new Error('region not found')

const block = `// ---- [fade] доводчик движения для файлов < 6 fps ----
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
  //     Каждый putRect пишет ровно ту alpha, что дал paint/phase1; значение
  //     запоминается в lastRects[5], чтобы вторая фаза шла по тем же слотам
  //     и геометрии и не могла «застеклить» цвет поверх своего же альфа.
  //   - s.lastN: рект, отрисованные в первой фазе. phase1 берёт их из
  //     s.rects по тем же номерам, поэтому фаза всегда про ОДИН кадр.
  //   - ключи (PNG/INLINE/PAN) и равные кадры (EMPTY) всегда полные и
  //     сбрасывают s.pass = 1, s.lastN = 0.
  putRect(s, slot, x0, y0, x1, y1, ci, alpha) {
    const last = s.lastRects
    const l = slot * 5
    if (
      last[l] === x0 && last[l + 1] === y0 && last[l + 2] === x1 &&
      last[l + 3] === y1 && last[l + 4] === ci && s.lastAlpha[slot] === alpha
    ) return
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
  // прямоугольников). Без blend alpha сразу 255 — поведение 6-fps профиля.
  paint(s, n) {
    const rects = s.rects
    const pool = s.pool
    const half = s.blend
    const alpha = half ? 128 : 255
    let slot = 0
    for (let i = 0; i < n && slot < pool.length; i++, slot++) {
      const o = i * 5
      const left = Math.round(rects[o] * s.s)
      const top = Math.round(rects[o + 1] * s.s)
      const x1 = Math.round((rects[o] + rects[o + 2]) * s.s)
      const y1 = Math.round((rects[o + 1] + rects[o + 3]) * s.s)
      if (x1 <= left || y1 <= top) continue
      this.putRect(s, slot, left, top, x1, y1, rects[o + 4], alpha)
    }
    for (let i = slot; i < s.usedSlots; i++) {
      const l = i * 5
      if (s.lastRects[l + 2] !== 0 || s.lastRects[l + 3] !== 0) {
        s.lastRects[l + 2] = 0
        s.lastRects[l + 3] = 0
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
    s.usedSlots = slot
    s.lastN = slot
    s.pass = half ? 0 : 1
  },

  // Вторая фаза: те же слоты и геометрия, полный цвет. Живёт до следующего
  // тика насоса; если кадр был пустым (EMPTY) — нечего добивать.
  phase1(s) {
    s.pass = 1
    if (!s.blend || !s.lastN) return
    const rects = s.rects
    const pool = s.pool
    for (let i = 0; i < s.lastN && i < pool.length; i++) {
      const o = i * 5
      const left = Math.round(rects[o] * s.s)
      const top = Math.round(rects[o + 1] * s.s)
      const x1 = Math.round((rects[o] + rects[o + 2]) * s.s)
      const y1 = Math.round((rects[o + 1] + rects[o + 3]) * s.s)
      if (x1 <= left || y1 <= top) continue
      this.putRect(s, i, left, top, x1, y1, rects[o + 4], 255)
    }
  },

  `

src = src.slice(0, start) + block + src.slice(end)
fs.writeFileSync(path, src)
console.log('replaced', end - start, '->', block.length)
