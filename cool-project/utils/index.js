import { prop } from '@zos/ui'
import { readFileSync, writeFileSync } from '@zos/fs'
import {
  onKey,
  offKey,
  KEY_UP,
  KEY_DOWN,
  KEY_SELECT,
  KEY_BACK,
  KEY_EVENT_CLICK,
} from '@zos/interaction'

// Куда часы кладут файлы, пришедшие по Bluetooth (см. шаблон: data://download/)
export function getResourcePath(p, prefix = 'data://download/') {
  if (p.indexOf(prefix) === 0) return p
  return prefix + p
}

// ---- виджеты ----
export function setText(widgetRef, text) {
  if (!widgetRef) return
  widgetRef.setProperty(prop.TEXT, text)
}

export function setColor(widgetRef, color) {
  if (!widgetRef) return
  widgetRef.setProperty(prop.COLOR, color)
}

// У BUTTON текст меняется через prop.MORE (prop.TEXT — только у TEXT).
// ВНИМАНИЕ (docs BUTTON): setProperty для BUTTON обязан получать поля
// x, y, w, h вместе с остальными — вызов с одним { text } прошивка молча
// игнорирует, и кнопка навсегда остаётся с текстом создания ('—' в галерее).
// Поэтому сюда всегда передают ПОЛНЫЙ стиль: { ...rowStyle(i), text: label }.
export function setButton(widgetRef, opts) {
  if (!widgetRef) return
  widgetRef.setProperty(prop.MORE, opts)
}

// Параметры страницы приходят в onInit одной строкой: роутер превращает
// объект в JSON-строку, строка может быть и вида 'mode=offline'.
export function parsePageParams(raw) {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  const text = String(raw)
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') return parsed
  } catch (e) {}
  const out = {}
  text.split('&').forEach((part) => {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1))
  })
  return out
}

// ---- файлы ----
export function readJson(path, fallback) {
  try {
    const raw = readFileSync({ path: path, options: { encoding: 'utf8' } })
    return raw ? JSON.parse(raw) : fallback
  } catch (e) {
    return fallback
  }
}

export function writeJson(path, value) {
  writeFileSync({ path: path, data: JSON.stringify(value), options: { encoding: 'utf8' } })
}

// ---- связь с телефоном ----
// request() из ZML ждёт ответ до 60 с; без телефона экран выглядел бы «мёртвым».
export function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

// ---- физические кнопки T-Rex 3: UP / DOWN / SELECT / BACK (короны нет) ----
export function isUpperKey(key) {
  return key === KEY_UP || key === KEY_SELECT
}

export function isLowerKey(key) {
  return key === KEY_DOWN
}

export function isBackKey(key) {
  return key === KEY_BACK
}

export function bindClickKeys(handler) {
  offKey()
  onKey({
    callback: (key, keyEvent) => {
      if (keyEvent !== KEY_EVENT_CLICK) return false
      return !!handler(key)
    },
  })
}

export function unbindAll() {
  offKey()
}
