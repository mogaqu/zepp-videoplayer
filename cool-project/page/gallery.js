import hmUI from '@zos/ui'
import { push, back } from '@zos/router'
import { readdirSync } from '@zos/fs'
import { KEY_UP, KEY_DOWN } from '@zos/interaction'
import { setPageBrightTime } from '@zos/display'
import { BasePage } from '@zeppos/zml/base-page'
import * as Styles from 'zosLoader:./gallery.[pf].layout.js'
import { createPressedBtn } from '../components/pressed-btn'
import { PAGE_SIZE, MANIFEST_FILE, CURRENT_FILE, DOWNLOAD_DIR } from '../utils/constants'
import {
  getResourcePath,
  setText,
  setButton,
  parsePageParams,
  readJson,
  writeJson,
  withTimeout,
  bindClickKeys,
  unbindAll,
  isBackKey,
} from '../utils'

function shortTitle(value, max) {
  const text = String(value || 'Video').replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

Page(
  BasePage({
    onInit(params) {
      // Вход «Загрузить» (online): каталог сервера и загрузки доступны.
      // Вход «Смотреть» (offline): только файлы с часов, телефон не нужен,
      // сетевые запросы не запускаем вообще.
      this.online = parsePageParams(params).mode === 'online'
      this.mode = 'local'
      this.pageIndex = 0
      this.localVideos = readJson(MANIFEST_FILE, [])
      if (!Array.isArray(this.localVideos)) this.localVideos = []
      this.remoteVideos = []
      this.rowButtons = []
      this.pendingVideo = null
      // единый источник текста статуса: проценты только монотонно растут,
      // а «Bluetooth» рисует получатель (часы), а не отправитель (телефон)
      this.progressActive = false
      this.phonePercent = -1
      this.btPercent = -1
      this.phase = 'idle'
    },

    build() {
      setPageBrightTime({ brightTime: 120000 })
      hmUI.createWidget(hmUI.widget.FILL_RECT, Styles.BACKGROUND)
      hmUI.createWidget(hmUI.widget.TEXT, { ...Styles.TITLE, text: 'ГАЛЕРЕЯ' })

      this.localTab = createPressedBtn(
        { ...Styles.TAB_LOCAL, text: 'НА ЧАСАХ' },
        () => this.showLocal(),
        hmUI,
      )
      this.remoteTab = createPressedBtn(
        { ...Styles.TAB_REMOTE, text: 'СЕРВЕР' },
        () => this.showRemote(),
        hmUI,
      )

      this.status = hmUI.createWidget(hmUI.widget.TEXT, { ...Styles.STATUS, text: 'Видео на часах' })
      this.counter = hmUI.createWidget(hmUI.widget.TEXT, { ...Styles.COUNTER, text: '' })

      for (let i = 0; i < PAGE_SIZE; i++) {
        this.rowButtons.push(
          createPressedBtn({ ...Styles.rowStyle(i), text: '—' }, () => this.selectRow(i), hmUI),
        )
      }

      createPressedBtn({ ...Styles.PREV_BTN, text: '‹ НАЗАД' }, () => this.changePage(-1), hmUI)
      createPressedBtn({ ...Styles.NEXT_BTN, text: 'ДАЛЕЕ ›' }, () => this.changePage(1), hmUI)

      this.refreshLocal()
      this.paintTabs()
      this.renderRows()
      if (this.online) this.loadRemoteVideos()

      // T-Rex 3 (4 кнопки, без короны): UP — предыдущая страница, DOWN — следующая
      bindClickKeys((key) => {
        if (isBackKey(key)) {
          this.leave()
          return true
        }
        if (key === KEY_UP) {
          this.changePage(-1)
          return true
        }
        if (key === KEY_DOWN) {
          this.changePage(1)
          return true
        }
        return false
      })
    },

    // ---- локальный список: манифест + файлы из data://download/ ----

    refreshLocal() {
      const saved = readJson(MANIFEST_FILE, [])
      const list = Array.isArray(saved) ? saved.slice() : []
      const knownPaths = {}
      const knownIds = {}
      list.forEach((item) => {
        if (!item) return
        if (item.filePath) knownPaths[item.filePath] = true
        if (item.id) knownIds[String(item.id)] = true
      })
      // Страховка: если файл пришёл, пока страница галереи не жила
      // (onReceivedFile не сработал и манифест не записался), .zvd всё равно
      // лежит в download/ — подхватываем его здесь, а не показываем «—».
      let names = null
      try {
        names = readdirSync({ path: DOWNLOAD_DIR })
      } catch (e) {}
      if (Array.isArray(names)) {
        names.forEach((name) => {
          if (!/\.zvd$/i.test(name)) return
          const path = 'data://download/' + name
          const id = name.replace(/\.zvd$/i, '')
          if (knownPaths[path] || knownIds[id]) return
          // имя файла — это id видео; настоящее название подтянется из манифеста
          // при следующей нормальной загрузке, заглушка лучше пустой строки
          list.push({ id: id, title: id, filePath: path, altPath: DOWNLOAD_DIR + '/' + name, sizeBytes: 0 })
        })
      }
      this.localVideos = list
      return list
    },

    // ---- вкладки и список ----

    paintTabs() {
      // BUTTON через MORE требует x/y/w/h — передаём полный стиль, иначе
      // прошивка молча игнорирует обновление (были вечные «—» в строках).
      const localOn = this.mode === 'local'
      setButton(this.localTab, {
        ...Styles.TAB_LOCAL,
        text: 'НА ЧАСАХ',
        ...(localOn ? Styles.TAB_ON : Styles.TAB_OFF),
      })
      setButton(this.remoteTab, {
        ...Styles.TAB_REMOTE,
        text: 'СЕРВЕР',
        ...(localOn ? Styles.TAB_OFF : Styles.TAB_ON),
      })
    },

    showLocal() {
      this.mode = 'local'
      this.pageIndex = 0
      this.refreshLocal()
      this.paintTabs()
      this.progressActive = false
      setText(this.status, 'Видео, сохранённые на часах')
      this.renderRows()
    },

    showRemote() {
      if (!this.online) {
        this.progressActive = false
        setText(this.status, 'Загрузка работает во входе «Загрузить» на старте')
        return
      }
      this.mode = 'remote'
      this.pageIndex = 0
      this.paintTabs()
      setText(this.status, 'Каталог сервера')
      this.renderRows()
      this.loadRemoteVideos()
    },

    listForMode() {
      return this.mode === 'local' ? this.localVideos : this.remoteVideos
    },

    renderRows() {
      const list = this.listForMode()
      const pageCount = Math.max(1, Math.ceil(list.length / PAGE_SIZE))
      if (this.pageIndex >= pageCount) this.pageIndex = pageCount - 1
      const start = this.pageIndex * PAGE_SIZE
      for (let i = 0; i < PAGE_SIZE; i++) {
        const item = list[start + i]
        const label = item ? (this.mode === 'local' ? '▶ ' : '↓ ') + shortTitle(item.title, 24) : '—'
        setButton(this.rowButtons[i], { ...Styles.rowStyle(i), text: label })
      }
      setText(
        this.counter,
        list.length ? this.pageIndex + 1 + ' / ' + pageCount + ' · ' + list.length + ' видео' : '0 видео',
      )
    },

    changePage(delta) {
      const count = Math.max(1, Math.ceil(this.listForMode().length / PAGE_SIZE))
      this.pageIndex = Math.max(0, Math.min(count - 1, this.pageIndex + delta))
      this.renderRows()
    },

    // ---- запросы к телефону ----

    loadRemoteVideos() {
      if (!this.online) return
      withTimeout(this.request({ method: 'vault.list' }), 60000)
        .then((result) => {
          if (!result || !result.ok) {
            if (this.mode === 'remote') {
              setText(this.status, (result && result.error) || 'Сервер не ответил. Проверьте интернет на телефоне')
            }
            return
          }
          this.remoteVideos = Array.isArray(result.videos) ? result.videos : []
          if (this.mode === 'remote') {
            setText(
              this.status,
              this.remoteVideos.length ? 'Выберите видео для загрузки на часы' : 'На сервере пока нет видео',
            )
            this.renderRows()
          }
        })
        .catch(() => {
          if (this.mode === 'remote') setText(this.status, 'Нет связи с телефоном или сервером')
        })
    },

    selectRow(index) {
      const item = this.listForMode()[this.pageIndex * PAGE_SIZE + index]
      if (!item) return
      if (this.mode === 'local') {
        this.openLocalVideo(item)
      } else {
        this.downloadVideo(item)
      }
    },

    openLocalVideo(item) {
      try {
        writeJson(CURRENT_FILE, item)
        unbindAll()
        push({ url: 'page/player' })
      } catch (e) {
        setText(this.status, 'Не удалось открыть видео')
      }
    },

    downloadVideo(item) {
      if (!item || !item.id) return
      this.pendingVideo = item
      this.progressActive = false
      this.phonePercent = -1
      this.btPercent = -1
      this.phase = 'downloading'
      setText(this.status, 'Запрашиваю загрузку на телефон…')
      withTimeout(
        this.request({
          method: 'vault.download',
          params: { id: item.id, title: item.title, sizeBytes: item.sizeBytes },
        }),
        20000,
      )
        .then((result) => {
          if (!result || !result.ok) {
            setText(this.status, (result && result.error) || 'Скачивание не запустилось')
            this.pendingVideo = null
            return
          }
          this.progressActive = true
          this.paintProgress()
        })
        .catch(() => {
          setText(this.status, 'Нет связи с телефоном или API')
          this.pendingVideo = null
        })
    },

    // Единственный писатель процента в статус. Источники прогресса разные
    // (телефон качает с сервера, часы принимают по Bluetooth), но текст
    // один и проценты только растут — без мелькания «Bluetooth: 0%» <-> «На часах: N%».
    paintProgress() {
      if (!this.progressActive) return
      if (this.btPercent >= 0) {
        setText(this.status, 'Bluetooth на часы: ' + this.btPercent + '%')
      } else if (this.phase === 'transferring') {
        setText(this.status, 'Передача на часы…')
      } else if (this.phonePercent >= 0) {
        setText(this.status, 'Телефон скачивает с сервера: ' + this.phonePercent + '%')
      } else {
        setText(this.status, 'Телефон скачивает файл. Не закрывайте приложение.')
      }
    },

    // статус от app-side (this.call({ method, params }))
    onCall(data) {
      const message = (data && data.params) || data || {}
      const percent =
        message.total > 0 && message.loaded >= 0
          ? Math.max(0, Math.min(100, Math.floor((100 * message.loaded) / message.total)))
          : -1
      if (message.phase === 'downloading-to-phone') {
        this.progressActive = true
        this.phase = 'downloading'
        if (percent > this.phonePercent) this.phonePercent = percent
        this.paintProgress()
      } else if (message.phase === 'phone-download-complete') {
        this.progressActive = true
        this.phase = 'transferring'
        this.paintProgress()
      } else if (message.phase === 'transferring') {
        // Процент от side-service (отправитель) ненадёжен: события приходят
        // редко и с loadedSize=0 — отсюда был вечный «Bluetooth: 0%».
        // Реальный процент передачи рисует onReceivedFile ниже (получатель).
        this.progressActive = true
        this.phase = 'transferring'
        this.paintProgress()
      } else if (message.phase === 'transferred') {
        this.progressActive = false
        this.phase = 'done'
        setText(this.status, 'Видео получено. Открываю плеер…')
      } else if (message.phase === 'error') {
        this.progressActive = false
        this.phase = 'idle'
        this.phonePercent = -1
        this.btPercent = -1
        setText(this.status, message.message || 'Ошибка загрузки')
        this.pendingVideo = null
      }
    },

    // ---- приём файла с телефона (как в шаблоне: onReceivedFile из BasePage) ----

    onReceivedFile(fileHandler) {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        this.onFileReceived(fileHandler)
      }
      fileHandler.on('progress', (progress) => {
        const data = (progress && progress.data) || {}
        const total = Number(data.fileSize) || 0
        const loaded = Number(data.loadedSize) || 0
        if (total > 0) {
          const percent = Math.max(0, Math.min(100, Math.floor((100 * loaded) / total)))
          this.progressActive = true
          this.phase = 'transferring'
          if (percent > this.btPercent) this.btPercent = percent
          this.paintProgress()
          // запасной путь, если событие 'transferred' не придёт
          if (loaded >= total) setTimeout(finish, 1500)
        }
      })
      fileHandler.on('change', (event) => {
        const data = (event && event.data) || {}
        if (data.readyState === 'transferred') finish()
        else if (data.readyState === 'error') {
          this.progressActive = false
          setText(this.status, 'Bluetooth-передача прервана')
        }
      })
    },

    onFileReceived(fileHandler) {
      const params = fileHandler.params || {}
      const fileName = String(fileHandler.fileName || '')
      // часы кладут принятые файлы в data://download/ (см. шаблон)
      const path = fileName ? getResourcePath(fileName) : String(fileHandler.filePath || '')
      if (!path) {
        setText(this.status, 'Часы не сообщили путь к файлу')
        return
      }
      const remote = this.pendingVideo || {}
      const entry = {
        id: String(params.videoId || remote.id || Date.now()),
        title: String(params.title || remote.title || fileName.replace(/\.zvd$/i, '') || 'Video'),
        filePath: path,
        altPath: String(fileHandler.filePath || ''),
        sizeBytes: Number(params.sizeBytes || fileHandler.fileSize || remote.sizeBytes) || 0,
      }
      const oldIndex = this.localVideos.findIndex((item) => item.id === entry.id)
      if (oldIndex >= 0) this.localVideos.splice(oldIndex, 1)
      this.localVideos.unshift(entry)
      this.localVideos = this.localVideos.slice(0, 100)
      try {
        writeJson(MANIFEST_FILE, this.localVideos)
        writeJson(CURRENT_FILE, entry)
      } catch (e) {
        setText(this.status, 'Файл получен, но не удалось сохранить список')
        return
      }
      this.progressActive = false
      this.phase = 'done'
      setText(this.status, 'Видео получено. Открываю плеер…')
      this.pendingVideo = null
      setTimeout(() => {
        unbindAll()
        push({ url: 'page/player' })
      }, 500)
    },

    leave() {
      unbindAll()
      back()
    },

    onDestroy() {
      unbindAll()
    },
  }),
)
