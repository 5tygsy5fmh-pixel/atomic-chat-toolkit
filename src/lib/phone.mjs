/**
 * The phone module: a spare Android phone as extra storage and as a second AI node.
 *
 * What is real, and what is not:
 *  - Disk: yes. Over USB via adb (scriptable, no app needed on the phone), or as a
 *    network drive (SMB/WebDAV app on the phone mapped with `net use` on Windows).
 *  - A second inference node: yes. Termux + Ollama or llama.cpp runs models on the
 *    phone's own CPU/NPU; the computer and other apps reach it over Wi-Fi.
 *  - Extra VRAM/RAM for the computer: no. A GPU's memory is addressed over PCIe and
 *    cannot be extended by a USB device, and Windows cannot use a phone as RAM
 *    (the pagefile must live on a local disk). The guide explains the alternatives
 *    that actually give the same result: more stored models, and inference on the
 *    phone itself.
 */
import { basename, dirname, join } from 'node:path'
import { mkdir, stat } from 'node:fs/promises'
import { choose, askText } from './ui.mjs'
import { humanSize, isGguf, lanAddresses, run, runLive } from './util.mjs'
import { listModels } from './models.mjs'
import { regenerateModelYml } from './doctor.mjs'

const PHONE_DIR = '/sdcard/atomic-chat'

/** `adb devices` — empty when the platform-tools are not installed or no phone is attached. */
async function adbDevices() {
  const res = await run('adb', ['devices'])
  if (res.code !== 0) return { ok: false, installed: false, devices: [] }
  const devices = res.stdout
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.split(/\t/)[0].trim())
    .filter((s) => s.length > 0)
  return { ok: true, installed: true, devices }
}

async function adbShell(args) {
  return run('adb', ['shell', ...args])
}

async function adbSpace() {
  const res = await adbShell(['df', '-h', '/sdcard'])
  return res.code === 0 ? res.stdout.trim() : `df failed: ${res.stderr.trim()}`
}

async function adbListDir(dir = PHONE_DIR) {
  const res = await adbShell(['ls', '-lh', dir])
  if (res.code !== 0) return `папки ${dir} ещё нет — она появится после первой закачки`
  return res.stdout.trim()
}

const ADB_SETUP = [
  'adb не найден на компьютере. Разовая настройка:',
  '  1. Скачайте Android platform-tools: https://developer.android.com/tools/releases/platform-tools',
  '  2. Распакуйте, например в C:\\platform-tools, и добавьте эту папку в PATH',
  '     (или запускайте toolkit из этой папки: set PATH=%PATH%;C:\\platform-tools)',
  '  3. На Redmi: Настройки → О телефоне → тапните 7 раз по «Версия ОС» (HyperOS/MIUI)',
  '  4. Настройки → Расширенные настройки → Для разработчиков → включите «Отладка по USB»',
  '  5. Подключите кабелем; на экране телефона подтвердите отладку (галочка «Всегда разрешать»)',
]

/** Storage submenu: check the phone, put files on it, take files back. */
async function storageFlow() {
  for (;;) {
    const devices = await adbDevices()
    if (!devices.installed) {
      console.log(ADB_SETUP.join('\n'))
      return
    }
    if (devices.devices.length === 0) {
      console.log('adb работает, но телефон не виден. Подключите кабелем и подтвердите отладку на экране телефона.')
      console.log('Кабель должен быть данным, не только зарядным.')
      return
    }
    console.log(`Телефон подключен: ${devices.devices.join(', ')}`)
    console.log('Память /sdcard:')
    console.log((await adbSpace()).split('\n').slice(-2).join('\n'))

    const choice = await choose('Что сделать:', [
      'Список файлов на телефоне (/sdcard/atomic-chat)',
      'Закинуть файл/папку на телефон',
      'Забрать файл с телефона на компьютер',
      'Назад',
    ])
    if (choice === 0) {
      console.log(await adbListDir())
      return
    }
    if (choice === 1) {
      const local = await askText('Путь к файлу или папке на компьютере')
      if (!local) return
      const res = await run('adb', ['push', local, PHONE_DIR])
      console.log(res.code === 0 ? `Готово: ${local} → ${PHONE_DIR}` : `Ошибка: ${res.stderr.trim()}`)
      return
    }
    if (choice === 2) {
      const remote = await askText('Имя файла на телефоне (в /sdcard/atomic-chat)', 'model.gguf')
      const target = await askText('Куда сохранить на компьютере', process.cwd())
      const res = await run('adb', ['pull', `${PHONE_DIR}/${remote}`, target])
      console.log(res.code === 0 ? `Готово: ${PHONE_DIR}/${remote} → ${target}` : `Ошибка: ${res.stderr.trim()}`)
      return
    }
    return
  }
}

/** Free bytes on the phone's /sdcard, parsed from `df -k`; null when it cannot be read. */
async function phoneFreeBytes() {
  const res = await adbShell(['df', '-k', '/sdcard'])
  if (res.code !== 0) return null
  for (const line of res.stdout.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/)
    if (columns.length >= 4 && /^\d+$/.test(columns[1]) && /^\d+$/.test(columns[3])) {
      // Filesystem  1K-blocks  Used  Available  Use%  Mounted on
      return Number(columns[3]) * 1024
    }
  }
  return null
}

function remotePath(id, name = '') {
  return `${PHONE_DIR}/${id}${name ? `/${name}` : ''}`
}

/** Device shell commands take one combined string, so paths with spaces stay intact. */
function shell(command) {
  return run('adb', ['shell', command])
}

/** `adb push` with its own percentage output parsed into one updating progress line. */
async function pushWithProgress(source, target, index, total) {
  let buffer = ''
  let lastPct = null
  const res = await runLive('adb', ['push', source, target], {
    onChunk: (chunk) => {
      buffer += String(chunk)
      const matches = [...buffer.matchAll(/\[\s*(\d+)%\]/g)]
      if (matches.length === 0) return
      const pct = Number(matches[matches.length - 1][1])
      if (pct !== lastPct) {
        lastPct = pct
        process.stdout.write(`\r  файл ${index}/${total} — ${String(pct).padStart(3)}%  ${basename(source).slice(0, 44).padEnd(44)}`)
      }
    },
  })
  process.stdout.write('\n')
  return res
}

/** Real files to move for a model: everything but `.part`/`.tmp` stubs and `.url` pointers. */
function transferableFiles(model) {
  return model.files.filter((f) => !f.pointer && !f.partial && f.size > 0)
}

/**
 * Push one registry model to the phone: /sdcard/atomic-chat/<id>/…, file by file,
 * with the model.yml that lets the other end re-register it.
 */
async function pushModelToPhone(data) {
  const devices = await adbDevices()
  if (!devices.installed) {
    console.log(ADB_SETUP.join('\n'))
    return
  }
  if (devices.devices.length === 0) {
    console.log('Телефон не виден: подключите кабелем и подтвердите отладку на экране телефона.')
    return
  }

  const models = await listModels(data)
  if (models.length === 0) {
    console.log('В реестре Atomic Chat нет ни одной модели.')
    return
  }
  const options = models.map((m) => {
    const total = transferableFiles(m).reduce((sum, f) => sum + f.size, 0)
    return { label: m.id, hint: `${m.kind}, ${humanSize(total)}` }
  })
  const pick = await choose('Какую модель закачать на телефон:', options)
  if (pick < 0) return
  const model = models[pick]

  const files = transferableFiles(model)
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0)
  console.log(`Файлов: ${files.length}, всего ${await humanSize(totalBytes)}.`)

  const free = await phoneFreeBytes()
  if (free !== null) {
    console.log(`Свободно на телефоне: ${await humanSize(free)}.`)
    const oversized = files.filter((f) => f.size > free)
    if (oversized.length > 0) {
      for (const f of oversized) {
        console.log(`[ВНИМАНИЕ] ${f.name} (${await humanSize(f.size)}) больше свободного места на телефоне — adb его не запишет.`)
      }
    }
    if (totalBytes > free) {
      const go = await choose('Модели не хватает места на телефоне. Всё равно начать (часть файлов не запишется)?', ['Начать', 'Отмена'])
      if (go !== 0) return
    }
  } else {
    console.log('Размер /sdcard определить не удалось — adb сам сообщит, если места не хватит.')
  }

  const remoteDir = remotePath(model.id)
  await shell(`mkdir -p "${remoteDir}"`)
  let pushed = 0
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    const target = remotePath(model.id, file.name)
    const parent = target.slice(0, target.lastIndexOf('/'))
    await shell(`mkdir -p "${parent}"`)
    const res = await pushWithProgress(file.path, target, i + 1, files.length)
    if (res.code === 0) {
      pushed += 1
    } else {
      console.log(`[ОШИБКА] ${file.name}: ${res.stderr.trim().split('\n')[0].slice(0, 160)}`)
    }
  }
  console.log(`Записано на телефон: ${pushed}/${files.length} файл(ов) → ${remoteDir}`)
}

/**
 * Pull a model back from the phone into a data folder's registry:
 * /sdcard/atomic-chat/<id>/… → <data>/llamacpp/models/<id>/…, and a model.yml
 * is generated when the copy on the phone does not carry one.
 */
async function pullModelFromPhone() {
  const devices = await adbDevices()
  if (!devices.installed) {
    console.log(ADB_SETUP.join('\n'))
    return
  }
  if (devices.devices.length === 0) {
    console.log('Телефон не виден: подключите кабелем и подтвердите отладку на экране телефона.')
    return
  }

  const listing = await shell(`find "${PHONE_DIR}" -maxdepth 4 -type f -name model.yml`)
  const ids = (listing.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\r$/, ''))
    .filter((line) => line.startsWith(PHONE_DIR))
    .map((line) => line.slice(PHONE_DIR.length + 1).replace(/\/model\.yml$/, ''))
    .filter(Boolean)
  if (ids.length === 0) {
    console.log('На телефоне в /sdcard/atomic-chat нет ни одной модели (ищу по model.yml).')
    return
  }
  const pick = await choose('Какую модель забрать с телефона:', ids)
  if (pick < 0) return
  const id = ids[pick]

  const { resolveDataFolder, dataLayout } = await import('./paths.mjs')
  const defaultRoot = resolveDataFolder()
  const targetRoot = await askText('В какую папку данных восстановить реестр', defaultRoot)
  const targetData = dataLayout(targetRoot)
  const localDir = join(targetData.modelsDir, ...id.split('/'))
  await mkdir(localDir, { recursive: true })

  const files = await shell(`find "${remotePath(id)}" -type f`)
  const remoteFiles = (files.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\r$/, ''))
    .filter((line) => line.startsWith(remotePath(id)))
  if (remoteFiles.length === 0) {
    console.log('На телефоне в этой модели нет ни одного файла.')
    return
  }

  let pulled = 0
  for (const remote of remoteFiles) {
    const rel = remote.slice(remotePath(id).length + 1).split('\\').join('/')
    const localPath = join(localDir, ...rel.split('/'))
    await mkdir(dirname(localPath), { recursive: true })
    const res = await run('adb', ['pull', remote, localPath])
    if (res.code === 0) pulled += 1
    else console.log(`[ОШИБКА] ${rel}: ${res.stderr.trim().split('\n')[0].slice(0, 160)}`)
  }
  console.log(`Забрано с телефона: ${pulled}/${remoteFiles.length} файл(ов) → ${localDir}`)

  // Registry restore: without a model.yml the file is just a file, not a model.
  let hasYml = false
  try {
    hasYml = (await stat(join(localDir, 'model.yml'))).isFile()
  } catch {
    hasYml = false
  }
  if (!hasYml) {
    console.log('model.yml на телефоне нет — создаю минимальный, чтобы Atomic Chat увидел модель.')
    const pseudo = { id, dir: localDir, keys: {}, declaredFiles: [], files: [] }
    for (const remote of remoteFiles) {
      const rel = remote.slice(remotePath(id).length + 1).split('\\').join('/')
      const localPath = join(localDir, ...rel.split('/'))
      let size = 0
      try {
        size = (await stat(localPath)).size
      } catch {
        size = 0
      }
      const file = { name: rel, path: localPath, size }
      if (rel.toLowerCase().endsWith('.gguf')) file.gguf = await isGguf(localPath)
      pseudo.files.push(file)
    }
    const created = await regenerateModelYml(targetData, pseudo)
    if (created) console.log(`model.yml создан: ${join(localDir, 'model.yml')}`)
  }
  console.log('Перезапустите Atomic Chat — модель появится в реестре.')
}

/** The models submenu of the phone section. */
async function modelFlow(data) {
  const choice = await choose('Модели между компьютером и телефоном:', [
    'Модель из реестра → на телефон',
    'Модель с телефона → в реестр Atomic Chat',
    'Назад',
  ])
  if (choice === 0) await pushModelToPhone(data)
  else if (choice === 1) await pullModelFromPhone()
}

/** Map the phone as a Windows drive letter via an SMB/WebDAV server app on the phone. */
async function networkDriveFlow() {
  const ips = lanAddresses()
  const ip = ips[0] ?? '192.168.1.10'
  console.log([
    'Телефон как сетевой диск (без кабеля, по Wi-Fi):',
    '',
    '  1. На телефоне поставьте из Play Market любой SMB- или WebDAV-сервер',
    '     (например, «LAN drive — SAMBA Server» или Material Files с WebDAV),',
    '     дайте ему доступ к памяти и включите сервер.',
    `  2. На компьютере откройте терминал и выполните (IP подставьте с экрана телефона):`,
    '',
    `     SMB:    net use Z: \\\\${ip}\\share /persistent:yes`,
    `     WebDAV: net use Z: http://${ip}:8080/ /persistent:yes`,
    '',
    '  3. Диск Z: появится в Проводнике — 128 ГБ рядом с компьютером.',
    '',
    '  Замечание: это хранилище для моделей, архивов и чатов. Запускать оттуда',
    '  большие модели на видеокарте не стоит — Wi-Fi медленнее локального диска,',
    '  файл всё равно копируется в память компьютера перед загрузкой.',
  ].join('\n'))
}

/** Run the inference engine on the phone itself (Termux + Ollama). */
async function engineFlow() {
  console.log([
    'ИИ на самом телефоне (второй сервер, который не занимает видеокарту):',
    '',
    '  1. Установите F-Droid (https://f-droid.org), затем в нём — Termux.',
    '  2. В Termux:',
    '',
    '     pkg update -y && pkg install tur-repo -y && pkg install ollama -y',
    '     OLLAMA_HOST=0.0.0.0 ollama serve &',
    '     ollama pull qwen2.5:3b        # или другая модель до 4B',
    '',
    '  3. Установите галочку в уведомлении Termux («Acquire wakelock»), чтобы телефон',
    '     не засыпал, и оставьте его на зарядке.',
    '  4. Компьютер и телефонные приложения обращаются к нему по Wi-Fi:',
    '',
    `     http://<IP-телефона>:11434/v1`,
    '',
    '  Телефонный «GPU» (Adreno/NPU) Ollama не использует — работает CPU, поэтому',
    '     тяните модели 1–4B (2–4 токена/сек достаточно для чата). Большие модели',
    '     остаются на компьютере с RTX 3050.',
  ].join('\n'))
}

/** Probe a phone (or any machine) for an OpenAI-compatible server and print paste-ready endpoints. */
async function checkServerFlow() {
  const ips = lanAddresses()
  const defIp = ips[0] ?? '192.168.1.10'
  const ip = await askText('IP-адрес телефона (виден в Termux командой ifconfig или в настройках Wi-Fi)', defIp)
  const ports = [
    { port: 11434, name: 'Ollama' },
    { port: 8080, name: 'llama.cpp / llama-server' },
    { port: 1337, name: 'Atomic Chat' },
  ]
  for (const { port, name } of ports) {
    const url = `http://${ip}:${port}/v1/models`
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) })
      if (res.ok) {
        const body = await res.json().catch(() => null)
        const models = body?.data?.map((m) => m.id).slice(0, 5).join(', ') ?? '(список моделей не разобран)'
        console.log(`[OK]   ${name}: ${url} — модели: ${models}`)
        console.log(`       Вставьте этот адрес в приложение как провайдер «OpenAI-compatible».`)
      } else {
        console.log(`[FAIL] ${name}: ${url} — HTTP ${res.status}`)
      }
    } catch {
      console.log(`[—]    ${name}: ${url} не отвечает`)
    }
  }
}

/** The honest answer about VRAM/RAM. */
async function vramFlow() {
  console.log([
    'Можно ли телефоном добавить видеопамять (VRAM) или оперативную память (RAM)?',
    '',
    '  VRAM — нет. Память видеокарты адресуется напрямую по шине PCIe: ни USB, ни Wi-Fi',
    '  не позволяют «доклеить» к RTX 3050 чужие 128 ГБ — слои модели нельзя исполнять',
    '  на устройстве, подключённом как внешняя память. Такой механизм не существует.',
    '',
    '  RAM — тоже нет. Windows не умеет размещать файл подкачки на телефоне:',
    '  файл подкачки обязан лежать на локальном диске.',
    '',
    '  Что даёт тот же результат по-настоящему:',
    '   1. Телефон как диск — архив моделей: качаете большое по мере надобности,',
    '      работаете с тем, что влезает в 16 ГБ видеокарты.',
    '   2. Телефон как второй ИИ-сервер — модели 1–4B крутятся на его CPU, а RTX 3050',
    '      остаётся свободной для большой модели. Пункт 3 меню — настройка.',
    '   3. На самой видеокарте: модели MoE (активных параметров мало), квантование',
    '      IQ4/IQ3, частичная выгрузка слоёв в обычную RAM компьютера.',
  ].join('\n'))
}

/** The phone submenu, called from the main menu and from `atct phone`. */
export async function runPhone(data) {
  for (;;) {
    const choice = await choose('Телефон — что настроить:', [
      { label: 'Модели: на телефон и обратно', hint: 'выбор из реестра, прогресс, восстановление' },
      { label: 'Телефон как диск по USB (adb)', hint: 'закинуть/забрать любые файлы, место на телефоне' },
      { label: 'Телефон как сетевой диск (Wi-Fi)', hint: 'буква диска Z: в Проводнике' },
      { label: 'ИИ на самом телефоне', hint: 'Termux + Ollama, второй сервер' },
      { label: 'Проверить ИИ-сервер телефона', hint: 'пинг и список моделей' },
      { label: 'Можно ли добавить VRAM/RAM?', hint: 'честный ответ' },
      { label: 'Назад' },
    ])
    if (choice === 0) await modelFlow(data)
    else if (choice === 1) await storageFlow()
    else if (choice === 2) await networkDriveFlow()
    else if (choice === 3) await engineFlow()
    else if (choice === 4) await checkServerFlow()
    else if (choice === 5) await vramFlow()
    else return
    console.log('')
    const again = await choose('', ['Ещё что-то по телефону', 'Назад в меню'])
    if (again !== 0) return
  }
}
