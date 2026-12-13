import { getDeviceInfo } from "@zos/device";
// 设备信息
export const DEVICE_INFO = getDeviceInfo();

// 设备形状
export const DEVICE_SHAPE = DEVICE_INFO.screenShape === 0 ? "square" : "round";

// 设备宽高
export const { width: DEVICE_WIDTH, height: DEVICE_HEIGHT } = DEVICE_INFO;

// ---- WristVault ----
export const PAGE_SIZE = 5 // строк в списке галереи
export const MANIFEST_FILE = 'videos.json' // список видео на часах
export const CURRENT_FILE = 'current-video.json' // видео, которое откроет плеер
export const DOWNLOAD_DIR = 'download' // сюда TransferFile кладёт принятые .zvd (data://download/)

// PIN для офлайн-входа («Смотреть» без телефона). Должен совпадать с PIN
// галереи из настроек приложения на телефоне (galleryPin). Это только
// блокировка интерфейса: .zvd на часах не шифруются.
// Заполните локально перед сборкой; пустое значение = офлайн-вход закрыт.
export const WATCH_PIN = '1337'
