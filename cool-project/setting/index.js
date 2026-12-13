// Страница настроек WristVault в приложении Zepp на телефоне.
// Значения лежат в settingsStorage телефона, а НЕ в пакете приложения (.zab):
// их не видно в исходниках и не нужно пересобирать приложение при смене сервера.
// Side Service читает их через settingsLib.getItem (см. app-side/api-module.js).
AppSettingsPage({
  build(props) {
    return Section({}, [
      View(
        {
          style: {
            marginTop: '40px',
            textAlign: 'center',
          },
        },
        [Text({}, ['WristVault'])]
      ),
      View(
        {
          style: {
            marginTop: '24px',
          },
        },
        [
          TextInput({
            label: 'URL сервера',
            placeholder: 'https://clocks-zpli.onrender.com',
            settingsKey: 'serverUrl',
          }),
        ]
      ),
      View(
        {
          style: {
            marginTop: '16px',
          },
        },
        [
          TextInput({
            label: 'Watch API key',
            placeholder: 'WATCH_API_KEY из Render',
            settingsKey: 'watchApiKey',
          }),
        ]
      ),
      View(
        {
          style: {
            marginTop: '16px',
          },
        },
        [
          TextInput({
            label: 'PIN галереи',
            placeholder: '4 цифры',
            settingsKey: 'galleryPin',
          }),
        ]
      ),
      View(
        {
          style: {
            marginTop: '24px',
            marginBottom: '40px',
            textAlign: 'center',
          },
        },
        [
          Text({}, [
            'PIN для офлайн-входа «Смотреть» на часах задаётся в utils/constants.js (WATCH_PIN) перед сборкой и должен совпадать с PIN выше.',
          ]),
        ]
      ),
    ])
  },
})
