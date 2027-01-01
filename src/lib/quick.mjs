/**
 * Quick actions — everything from the user's day-to-day behind one menu button:
 * the "Failed to load the model" fix, the local endpoint and its key for phone
 * apps, and data transfer between providers (Ollama, another Atomic Chat,
 * Android by cable, iPhone and other Wi-Fi apps by bundle or endpoint).
 */
import { existsSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { choose, askText, pause } from './ui.mjs'
import { runDoctor } from './doctor.mjs'
import { probePort, readJsonSafe, run, lanAddresses } from './util.mjs'
import { migrateToOllama } from './ollama.mjs'
import { exportBundle } from './migrate.mjs'
import { modelFlow, bindNodeFlow, writeProvider, waitForClosed } from './phone.mjs'
import { closeAtomicChat } from './wizard.mjs'
import { openWebUIMenu } from './openwebui.mjs'
import { backendFixMenu } from './backend-fix.mjs'

/** The engine builds the chat providers load their models from. */
const LLAMA_ENGINES = [
  { id: 'llamacpp', label: 'llama.cpp TurboQuant' },
  { id: 'llamacpp-upstream', label: 'llama.cpp upstream' },
  { id: 'atomic-prism', label: 'PrismML llama.cpp' },
  { id: 'atomic-engine', label: 'atomic-engine' },
]

async function installedBackends(data, engineId) {
  try {
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(join(data.root, engineId, 'backends'), { withFileTypes: true })
    return entries.filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
}

async function hasNvidia() {
  const res = await run('nvidia-smi', [])
  return res.code === 0
}

/**
 * One button for "Failed to load the model" (на скриншоте: «No llama.cpp backend
 * is installed in this data folder, looked for <build>-cuda-12-5-x64»):
 * the doctor's auto-fix, the stale engine-choice cache reset, then the engine
 * status and the exact one-click step in the app that installs the build.
 */
async function fixModelLoad(data) {
  console.log('Шаг 1/3 — диагностика и автопочинка (битые файлы, зависшие локи)…')
  await runDoctor(data, { fix: true, yes: true })

  console.log('')
  console.log('Шаг 2/3 — сброс кэша выбора движка (optimal-backend.json)…')
  const cache = join(data.coreDir, 'optimal-backend.json')
  if (existsSync(cache)) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      await rename(cache, `${cache}.${stamp}.bak`)
      console.log('Кэш сброшен — приложение пересчитает подходящую сборку при следующем запуске.')
    } catch (error) {
      console.log(`Не получилось: ${error.message}`)
    }
  } else {
    console.log('Кэша нет — сбрасывать нечего.')
  }

  console.log('')
  console.log('Шаг 3/3 — установленные сборки движков:')
  const nvidia = await hasNvidia()
  let missing = []
  for (const engine of LLAMA_ENGINES) {
    const backends = await installedBackends(data, engine.id)
    if (backends.length === 0) {
      missing.push(engine)
      console.log(`[НЕТ]  ${engine.label} — сборок не установлено: приложение и не сможет запустить модель («Failed to load the model»).`)
    } else {
      console.log(`[ЕСТЬ] ${engine.label}: ${backends.join(', ')}`)
    }
  }
  if (missing.length > 0) {
    console.log('')
    console.log('Что нажать в приложении, чтобы ошибка ушла (одна кнопка):')
    console.log('  Atomic Chat → слева «Inference engines» → найдите «llama.cpp» (или')
    console.log('  «llama.cpp upstream») → кнопка Install/Update. Сборка под вашу систему')
    console.log(`  (${nvidia ? 'NVIDIA найдена — придёт сборка cuda-12-x' : 'NVIDIA не видна — возьмите Vulkan или CPU-сборку'})`)
    console.log('  скачается в папку backends, и модели загрузятся.')
    console.log('Если в приложении движок уже стоит, а ошибка осталась — запустите этот пункт ещё раз')
    console.log('после обновления приложения: свежие сборки кладутся в новую папку версии.')
  }

  console.log('')
  const probe = await probePort(1337)
  console.log(probe.healthy ? 'Сервер :1337 отвечает — можно проверять загрузку модели прямо в приложении.' : 'Сервер :1337 не отвечает — откройте Atomic Chat и загрузите модель снова.')
  console.log('Если ошибка осталась — запустите «Отчёт для багрепорта» и приложите файл к issue.')
}

/**
 * One button for "узнать локальный хост и API-ключ": prints the endpoint,
 * the server's key (from the state files, field names only elsewhere), and
 * paste-ready values for phone apps.
 */
async function endpointInfo(data) {
  let key = null
  let keyFile = null
  for (const file of [data.serverStateFile, join(data.coreDir, 'local-api-server.json')]) {
    const res = await readJsonSafe(file)
    if (!res.ok || !res.value || typeof res.value !== 'object') continue
    for (const [field, value] of Object.entries(res.value)) {
      if (/api[_-]?key/i.test(field) && typeof value === 'string' && value.length > 0) {
        key = value
        keyFile = file
      }
    }
  }
  const probe = await probePort(1337)
  console.log(`Сервер Atomic Chat: ${probe.healthy ? 'работает' : probe.open ? 'слушает порт' : 'не запущен (откройте приложение и загрузите модель)'}`)
  console.log('')
  console.log('Локальный адрес (на этом компьютере):')
  console.log('  http://localhost:1337/v1')
  console.log('')
  console.log(`API-ключ: ${key ? key : 'не задан — сервер без пароля, ключ не нужен'}`)
  if (key) console.log(`  (прочитан из ${keyFile}; никому его не передавайте)`)
  console.log('')
  const addresses = lanAddresses()
  if (addresses.length > 0) {
    console.log('Для приложений на телефоне (Serval, Happier, FreeMilk и любых OpenAI-совместимых):')
    for (const ip of addresses) {
      console.log(`  http://${ip}:1337/v1`)
    }
    console.log('Чтобы телефон видел компьютер: в Atomic Chat поставьте host 0.0.0.0,')
    console.log('иначе сервер отвечает только самому компьютеру.')
  } else {
    console.log('LAN-адресов нет — подключите компьютер к Wi-Fi.')
  }
}

/**
 * Transfer between providers: every source we have is Atomic Chat's data folder;
 * the targets differ — Ollama, another Atomic Chat (bundle), an Android phone by
 * cable, and Wi-Fi apps (including iPhone apps) as a node or by a shared bundle.
 */
async function transferMenu(data) {
  const choice = await choose('Куда перенести данные (модели, чаты, ключи):', [
    { label: '→ Ollama на этом компьютере', hint: 'GGUF-модели через ollama create' },
    { label: '← Из Ollama в этот Atomic Chat', hint: 'обратно: блобы Ollama в реестр' },
    { label: '→ Другой Atomic Chat / другой компьютер', hint: 'бандл: чаты + модели + ключи' },
    { label: '→ Open WebUI (веб-интерфейс Ollama)', hint: 'чаты в формате импорта Open WebUI' },
    { label: '→ Android-телефон по кабелю', hint: 'модели в /sdcard/atomic-chat' },
    { label: '→ Телефон/компьютер по Wi-Fi как узел', hint: 'вписать endpoint в Atomic Chat' },
    { label: '→ iPhone и другие по обмену файлов', hint: 'бандл, который можно передать файлом' },
    { label: 'Назад' },
  ])
  if (choice === 0) {
    const out = join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`)
    await migrateToOllama(data, { outDir: out, skipExisting: true, force: false })
    await pause()
    return
  }
  if (choice === 1) {
    await importFromOllama(data)
    await pause()
    return
  }
  if (choice === 2) {
    const out = await askText('Куда сохранить бандл', join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`))
    const manifest = await exportBundle(data, out, { copyModels: false })
    console.log(`Готово: ${manifest.counts.chats} чат(ов), ${manifest.counts.models} модель(ей), ключи — в providers.json.`)
    console.log('На другом компьютере: запустите этот toolkit и выберите «Импорт бандла» (или команду import).')
    await pause()
    return
  }
  if (choice === 3) {
    await openWebUIMenu(data)
    await pause()
    return
  }
  if (choice === 4) {
    await modelFlow(data)
    await pause()
    return
  }
  if (choice === 5) {
    await bindNodeFlow(data)
    await pause()
    return
  }
  if (choice === 6) {
    const out = await askText('Куда сохранить бандл для передачи', join(homedir(), 'Desktop', `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`))
    const manifest = await exportBundle(data, out, { copyModels: false })
    console.log(`Бандл готов: ${out} (${manifest.counts.chats} чат(ов), ключи в providers.json).`)
    console.log('')
    console.log('Как передать на iPhone (и любой телефон без adb):')
    console.log('  1. Скопируйте папку бандла в iCloud Drive / Telegram «Избранное» /')
    console.log('     Google Drive — или по кабелю через Проводник (iPhone виден как устройство).')
    console.log('  2. На iPhone откройте Файлы → распакуйте ZIP (долгое нажатие → Распаковать).')
    console.log('  3. Прямого доступа к памяти iPhone у этого toolkit нет (у iOS нет adb),')
    console.log('     поэтому чаты и ключи на iPhone переносятся этим файлом, а модели — нет.')
    console.log('  4. Приложения на iPhone (FreeMilk и любые OpenAI-совместимые) подключаются')
    console.log('     к серверу компьютера по Wi-Fi: пункт «Телефон/компьютер по Wi-Fi как узел».')
    await pause()
    return
  }
}

/**
 * The other way to fix a broken backend: if the error survives the doctor's fix,
 * put the models to work through Ollama and register Ollama inside Atomic Chat as
 * a cloud provider — the usual chat UI keeps working on the same models.
 */
async function bypassToOllama(data) {
  console.log('Обходной путь: пока бэкенд Atomic Chat не чинится, модели уходят в Ollama,')
  console.log('а Atomic Chat вписывает её как облачного провайдера — чат-интерфейс продолжает работать.')
  const version = await run('ollama', ['--version'])
  if (version.code !== 0) {
    console.log('Ollama не найдена — установите её с https://ollama.com/download и повторите пункт.')
    return
  }
  const out = join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`)
  const result = await migrateToOllama(data, { outDir: out, skipExisting: true, force: false })

  const list = await run('ollama', ['list'])
  const names = (list.stdout || '')
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[0])
    .filter(Boolean)
  if (names.length === 0) {
    console.log('В Ollama нет ни одной модели — выполните `ollama pull qwen2.5:3b` и повторите пункт.')
    return
  }

  const appProbe = await probePort(1337)
  if (appProbe.open) {
    const choice = await choose('Atomic Chat запущен — чтобы вписать провайдера, его нужно закрыть. Закрыть?', [
      'Да, закрой сам',
      'Отмена — ничего не меняю',
    ])
    if (choice !== 0) return
    await closeAtomicChat()
    if (!(await waitForClosed())) {
      console.log('Atomic Chat всё ещё работает — закройте окно и повторите пункт ещё раз.')
      return
    }
  }

  try {
    await writeProvider(data, {
      provider: 'ollama-local',
      baseUrl: 'http://localhost:11434/v1',
      models: names,
      apiKey: '',
    })
  } catch (error) {
    console.log(`[ОШИБКА] Не получилось вписать провайдера: ${error.message}`)
    console.log('Подсказка: сначала выполните «Проверить компьютер» с починкой — битые настройки мешают записи.')
    return
  }
  console.log('')
  console.log(`Готово: провайдер «ollama-local» вписан (${result.imported} модель(ей) перенесено, ${names.length} доступно).`)
  console.log('Перезапустите Atomic Chat → Cloud providers → «ollama-local» — и чатуйте моделями через Ollama,')
  console.log('пока llama.cpp-бэкенд не будет починен (сборка ставится кнопкой в Inference engines).')
  console.log('Вернуть всё обратно: тот же пункт после починки, плюс «← Из Ollama в этот Atomic Chat».')
}

/** The quick-actions menu. */
export async function quickMenu(data) {
  for (;;) {
    const choice = await choose('Быстрые действия:', [
      { label: 'Починить «Failed to load the model»', hint: 'одна кнопка: диагностика + кэш движка + что нажать' },
      { label: 'Починить бэкенд до конца', hint: 'догрузить сборку из ошибки: поиск + SHA256' },
      { label: 'Обходной путь: через Ollama', hint: 'ошибка осталась? модели работают через Ollama' },
      { label: 'Локальный хост и API-ключ', hint: 'для подключения телефона одной кнопкой' },
      { label: 'Перенести данные между провайдерами', hint: 'Ollama · Atomic Chat · Android · iPhone · Wi-Fi' },
      { label: 'Назад' },
    ])
    if (choice === 0) await fixModelLoad(data)
    else if (choice === 1) await backendFixMenu(data)
    else if (choice === 2) await bypassToOllama(data)
    else if (choice === 3) await endpointInfo(data)
    else if (choice === 4) await transferMenu(data)
    else return
    console.log('')
    const again = await choose('', ['Ещё быстрое действие', 'Назад в меню'])
    if (again !== 0) return
  }
}
