// Стенд плеера: гоняет НАСТОЯЩИЙ page/player.js на .zvd с подменёнными @zos-модулями
// и считает то, за что часы платят временем: вызовы через мост JS -> UI
// (canvas.drawRect, setProperty виджетов) и время самого JS.
//
//   node --jitless tools/bench/player-bench.mjs <cool-project> <file.zvd> [--json]
//
// --jitless = интерпретатор без JIT, ближе всего к QuickJS на часах (по
// характеру, не по абсолютным цифрам: часы медленнее в десятки раз).
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [project, zvdPath, ...flags] = process.argv.slice(2)
if (!project || !zvdPath) {
  console.error('usage: player-bench.mjs <cool-project> <file.zvd> [--json]')
  process.exit(2)
}
const root = resolve(project)
const decoder = await import(pathToFileURL(resolve(root, 'utils/zvd.js')).href + '?' + Date.now())
const source = await readFile(resolve(root, 'page/player.js'), 'utf8')
const bytes = await readFile(zvdPath)

let now = 1000
let page
let keyClick
let timerSeq = 0
const timers = new Map()
const c = { drawRect: 0, drawImage: 0, rectProps: 0, otherProps: 0, setText: 0, reads: 0 }

runInNewContext(source.replace(/^import\s+[\s\S]*? from '[^']+'\r?\n/gm, ''), {
  ...decoder,
  KEY_UP: 1, KEY_DOWN: 2, KEY_SELECT: 3,
  DEVICE_WIDTH: 480, DEVICE_HEIGHT: 480,
  CURRENT_FILE: 'current-video.json', O_RDONLY: 0,
  prop: { MORE: 'more', TEXT: 'text' },
  widget: { FILL_RECT: 'rect', TEXT: 'text', CANVAS: 'canvas', IMG: 'img' },
  align: {}, event: {},
  Page: (value) => { page = value },
  setPageBrightTime() {}, setScrollMode() {}, getSwiperIndex: () => 0, back() {},
  readJson: () => ({ filePath: 'video.zvd', title: 'bench' }),
  openSync: () => 1, openAssetsSync: () => 0, closeSync() {},
  readSync({ buffer, options = {} }) {
    const { position = 0, length = buffer.byteLength } = options
    const data = bytes.subarray(position, position + length)
    new Uint8Array(buffer).set(data)
    c.reads++
    return data.length
  },
  writeFileSync() {}, rmSync() {},
  setText(target, text) { c.setText++; if (target) target.text = text },
  createWidget(type, options) {
    return {
      ...options,
      setProperty() { if (type === 'rect') c.rectProps++; else c.otherProps++ },
      addEventListener() {},
      drawImage() { c.drawImage++ },
      drawRect() { c.drawRect++ },
    }
  },
  bindClickKeys(handler) { keyClick = handler },
  unbindAll() {},
  isUpperKey: (key) => key === 1 || key === 3,
  isLowerKey: (key) => key === 2,
  isBackKey: (key) => key === 4,
  Date: { now: () => now },
  setInterval(callback, ms) { timers.set(++timerSeq, { callback, ms: ms || 50 }); return timerSeq },
  clearInterval(id) { timers.delete(id) },
  Uint8Array, Uint16Array, Int16Array, Int32Array, ArrayBuffer, Math, String, Array, Number, console,
})
page.onInit()
page.build()
const s = page.currentSession()
if (!s || !s.meta) {
  console.error('player did not accept the file')
  process.exit(1)
}

const perFrame = []
let lastFrame = 0
let lastCalls = 0
const calls = () => c.drawRect + c.drawImage + c.rectProps
const t0 = performance.now()
keyClick(3) // SELECT = играть
let guard = 0
while (s.playing && guard++ < 4e6) {
  for (const t of [...timers.values()]) {
    now += t.ms
    t.callback()
  }
  if (s.frame !== lastFrame) {
    const n = calls()
    perFrame.push((n - lastCalls) / (s.frame - lastFrame))
    lastCalls = n
    lastFrame = s.frame
  }
}
const jsMs = performance.now() - t0
const frames = s.meta.frames
const dump = flags.find((f) => f.startsWith('--dump='))
if (dump) (await import('node:fs')).writeFileSync(dump.slice(7), JSON.stringify(perFrame.map((v) => Math.round(v))))
perFrame.sort((a, b) => a - b)
const out = {
  file: zvdPath.split('/').pop(),
  version: s.meta.version,
  fps: s.meta.fps,
  frames,
  framesReached: s.frame,
  bridgeCallsPerFrame: +(calls() / frames).toFixed(1),
  bridgeCallsP95: perFrame.length ? +perFrame[Math.floor(perFrame.length * 0.95)].toFixed(0) : 0,
  bridgeCallsMax: perFrame.length ? +perFrame[perFrame.length - 1].toFixed(0) : 0,
  drawRect: c.drawRect,
  widgetSetProperty: c.rectProps,
  setText: c.setText,
  jsMsPerFrame: +(jsMs / frames).toFixed(3),
}
if (flags.includes('--json')) console.log(JSON.stringify(out))
else console.log(out)
