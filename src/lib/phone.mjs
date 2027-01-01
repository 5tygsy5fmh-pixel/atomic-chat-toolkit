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
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, rename, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { choose, askText } from './ui.mjs'
import { humanSize, isGguf, lanAddresses, probePort, readJsonSafe, run, runLive } from './util.mjs'
import { listModels } from './models.mjs'
import { regenerateModelYml } from './doctor.mjs'
import { closeAtomicChat } from './wizard.mjs'
import { logTransfer, beginTransfer, finishTransfer } from './journal.mjs'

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
 * The computer-side journal of what is stored on the phone: a model's files live on
 * the phone's memory, but the record — what was pushed, when, how big — stays in the
 * computer's Atomic Chat data folder.
 */
function phoneLibraryPath(data) {
  return join(data.coreDir, 'phone-library.json')
}

async function readPhoneLibrary(data) {
  const res = await readJsonSafe(phoneLibraryPath(data))
  const lib = res.ok && res.value && typeof res.value === 'object' && !Array.isArray(res.value) ? res.value : {}
  lib.models = lib.models && typeof lib.models === 'object' && !Array.isArray(lib.models) ? lib.models : {}
  return lib
}

async function savePhoneLibrary(data, lib) {
  await mkdir(dirname(phoneLibraryPath(data)), { recursive: true })
  await writeFile(phoneLibraryPath(data), `${JSON.stringify(lib, null, 2)}\n`)
}

/** Free space on the phone plus what is already stored there, as one overview. */
async function memoryFlow(data) {
  const devices = await adbDevices()
  if (!devices.installed) {
    console.log(ADB_SETUP.join('\n'))
    return
  }
  if (devices.devices.length === 0) {
    console.log('Телефон не виден: подключите кабелем (данным, не зарядным) и подтвердите отладку на экране телефона.')
    return
  }
  console.log(`Телефон подключен: ${devices.devices.join(', ')}`)

  const free = await phoneFreeBytes()
  console.log(free !== null ? `Свободно на телефоне: ${humanSize(free)}.` : 'Свободное место определить не удалось (adb не дал прочитать df).')

  const lib = await readPhoneLibrary(data)
  const entries = Object.entries(lib.models)
  const stored = entries.reduce((sum, [, record]) => sum + (record.bytes || 0), 0)
  if (entries.length > 0) {
    console.log(`Уже скачано на телефон (файлы там, запись — на компьютере): ${entries.length} шт., ${humanSize(stored)}:`)
    for (const [id, record] of entries) {
      console.log(`  - ${id} — ${humanSize(record.bytes)} (записано ${record.pushed_at ?? '—'})`)
    }
  } else {
    console.log('На телефон ещё ничего не скачано.')
  }

  const models = await listModels(data)
  const capacity = free === null ? null : free
  const fitting = []
  const tooBig = []
  for (const model of models) {
    if (lib.models[model.id]) continue // уже на телефоне
    const size = transferableFiles(model).reduce((sum, f) => sum + f.size, 0)
    if (size === 0) continue
    if (capacity === null || size <= capacity) fitting.push([model.id, size])
    else tooBig.push([model.id, size])
  }
  fitting.sort((a, b) => b[1] - a[1])
  console.log('')
  if (fitting.length === 0 && tooBig.length === 0) {
    console.log('В реестре нет других моделей, которые можно было бы скачать.')
  } else {
    console.log('Можно скачать туда (помещается в свободное место):')
    for (const [id, size] of fitting) console.log(`  + ${id} — ${humanSize(size)}`)
    if (tooBig.length > 0) {
      console.log('Не поместится сейчас:')
      for (const [id, size] of tooBig) console.log(`  − ${id} — ${humanSize(size)}`)
    }
  }
  console.log('')
  console.log('Скачивайте из пункта «Модели: на телефон и обратно». Модель хранится в памяти телефона,')
  console.log('а числится на компьютере; пользоваться ей можно, забрав обратно — на телефоне она сама не запустится.')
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
  const transaction = await beginTransfer(data, {
    operation: 'phone_export',
    source: model.dir,
    destination: remoteDir,
    rollback: { kind: 'phone-push', remote: remoteDir, model_id: model.id },
  })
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
  if (pushed > 0) {
    await finishTransfer(data, transaction, { created_items: [remoteDir] })
    // Числится на компьютере: файлы на телефоне, запись — в папке данных Atomic Chat.
    const lib = await readPhoneLibrary(data)
    lib.models[model.id] = {
      pushed_at: new Date().toISOString(),
      files: pushed,
      bytes: totalBytes,
    }
    await savePhoneLibrary(data, lib)
    console.log(`Запись в журнале телефона обновлена: ${model.id} — ${humanSize(totalBytes)}.`)
    await logTransfer(data, {
      type: 'phone-push',
      summary: `${model.id} → телефон (${humanSize(totalBytes)})`,
      details: { remote: remotePath(model.id), files: pushed, bytes: totalBytes },
      undo: { kind: 'phone-push', remote: remotePath(model.id), model_id: model.id },
    })
  }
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
  const transaction = await beginTransfer(targetData, {
    operation: 'phone_import',
    source: remotePath(id),
    destination: localDir,
  })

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
  const createdFiles = []
  for (const remote of remoteFiles) {
    const rel = remote.slice(remotePath(id).length + 1).split('\\').join('/')
    const localPath = join(localDir, ...rel.split('/'))
    await mkdir(dirname(localPath), { recursive: true })
    const res = await run('adb', ['pull', remote, localPath])
    if (res.code === 0) {
      pulled += 1
      createdFiles.push(localPath)
    } else console.log(`[ОШИБКА] ${rel}: ${res.stderr.trim().split('\n')[0].slice(0, 160)}`)
  }
  console.log(`Забрано с телефона: ${pulled}/${remoteFiles.length} файл(ов) → ${localDir}`)
  await finishTransfer(targetData, transaction, { created_items: createdFiles })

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

  // Модель снова локальная — снимаем её с учёта в журнале телефона.
  const lib = await readPhoneLibrary(targetData)
  if (lib.models[id]) {
    delete lib.models[id]
    await savePhoneLibrary(targetData, lib)
    console.log('Из журнала телефона запись убрана — модель снова полностью на компьютере.')
  }
  await logTransfer(targetData, {
    type: 'phone-pull',
    summary: `${id} с телефона → ${localDir} (${pulled} файл(ов))`,
    details: { from: remotePath(id), to: localDir, files: pulled },
  })
}

/** The models submenu of the phone section. */
export async function modelFlow(data) {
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

/**
 * The key's `bound_to` value: sha256 of `[provider, base_url, custom_headers, models]`,
 * exactly what the core's CloudRegistry computes when it stores a key.
 */
function bindingFor(provider, baseUrl, models) {
  return createHash('sha256').update(JSON.stringify([provider, baseUrl, [], models])).digest('hex')
}

/** Atomic write, the way the core persists its files: `.tmp` + rename, mode restated. */
async function writeAtomic(path, doc, { mode } = {}) {
  const tmp = `${path}.tmp`
  await mkdir(dirname(path), { recursive: true })
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, mode ? { mode } : undefined)
  if (mode && process.platform !== 'win32') await chmod(tmp, mode)
  await rename(tmp, path)
}

/** A `.atct-backup` copy beside the file before it is replaced. */
async function backupBeforeWrite(path) {
  try {
    await copyFile(path, `${path}.atct-backup`)
  } catch {
    // No previous version — nothing to back up.
  }
}


/**
 * Write the node into Atomic Chat's own settings: the non-secret half
 * (`settings.json` → `cloud.providers`) and, when the node wants a key,
 * the key into `credentials.json` with its binding.
 */
export async function writeProvider(data, { provider, baseUrl, models, apiKey }) {
  const transaction = await beginTransfer(data, {
    operation: 'provider_add',
    source: baseUrl,
    destination: provider,
  })
  const overwritten = []
  const finish = async (status, error = null) =>
    finishTransfer(data, transaction, { status, error, overwritten_items: overwritten })
  try {
    const settingsRes = await readJsonSafe(data.coreSettingsFile)
    if (settingsRes.ok === false && !settingsRes.missing) {
      throw new Error(`${data.coreSettingsFile} повреждён — сначала запустите проверку с ремонтом`)
    }
    const settings = settingsRes.ok ? settingsRes.value : {}
    const cloud = settings.cloud && typeof settings.cloud === 'object' && !Array.isArray(settings.cloud) ? settings.cloud : {}
    const list = Array.isArray(cloud.providers) ? cloud.providers.filter((p) => p?.provider !== provider) : []
    list.push({ provider, base_url: baseUrl, custom_headers: [], models })
    cloud.providers = list
    settings.cloud = cloud
    const settingsBackup = `${data.coreSettingsFile}.atct-backup`
    if (existsSync(data.coreSettingsFile)) {
      await copyFile(data.coreSettingsFile, settingsBackup)
      overwritten.push({ path: data.coreSettingsFile, backup: settingsBackup })
    }
    await writeAtomic(data.coreSettingsFile, settings)

    if (apiKey) {
      const credRes = await readJsonSafe(data.credentialsFile)
      if (credRes.ok === false && !credRes.missing) {
        throw new Error(`${data.credentialsFile} повреждён — сначала запустите проверку с ремонтом`)
      }
      const credentials = credRes.ok ? credRes.value : { version: 1, providers: {} }
      credentials.version = typeof credentials.version === 'number' ? credentials.version : 1
      const providers =
        credentials.providers && typeof credentials.providers === 'object' && !Array.isArray(credentials.providers)
          ? credentials.providers
          : {}
      providers[provider] = {
        api_key: apiKey,
        updated_at: new Date().toISOString(),
        bound_to: bindingFor(provider, baseUrl, models),
      }
      credentials.providers = providers
      const credentialsBackup = `${data.credentialsFile}.atct-backup`
      if (existsSync(data.credentialsFile)) {
        await copyFile(data.credentialsFile, credentialsBackup)
        overwritten.push({ path: data.credentialsFile, backup: credentialsBackup })
      }
      await writeAtomic(data.credentialsFile, credentials, { mode: 0o600 })
    }
    await finish('completed')
  } catch (error) {
    await finish('failed', error?.message ?? String(error))
    throw error
  }
}

export async function waitForClosed() {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const probe = await probePort(1337)
    if (!probe.open) return true
    await new Promise((resolve) => setTimeout(resolve, 700))
  }
  return false
}

/** The second AI node: probe it, choose its models and names, register it in Atomic Chat. */
export async function bindNodeFlow(data) {
  const ips = lanAddresses()
  const ip = await askText('IP узла (телефона или компьютера с сервером)', ips[0] ?? '192.168.1.10')
  const port = await askText('Порт (11434 — Ollama, 8080 — llama-server, 1337 — Atomic Chat)', '11434')
  const baseUrl = `http://${ip}:${port}/v1`

  console.log(`Проверяю ${baseUrl}/models …`)
  let upstreamIds
  try {
    const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    upstreamIds = (body?.data ?? []).map((m) => m?.id).filter((id) => typeof id === 'string')
    if (upstreamIds.length === 0) throw new Error('сервер ответил, но списка моделей в ответе нет')
  } catch (error) {
    console.log(`[ОШИБКА] Узел не отвечает: ${error.message}`)
    console.log('Подсказка: проверьте, что сервер запущен и оба устройства в одной Wi-Fi-сети;')
    console.log('для Ollama нужен запуск OLLAMA_HOST=0.0.0.0, иначе она отвечает только самому телефону.')
    return
  }
  console.log(`Узел отвечает. Модели: ${upstreamIds.join(', ')}`)

  // Which models become available, and under which name.
  const chosen = []
  for (const upstreamId of upstreamIds) {
    const include = await choose(`Модель «${upstreamId}» — подключить?`, ['Да, подключить', 'Нет'])
    if (include !== 0) continue
    const name = (await askText('Имя, под которым она будет доступна', upstreamId)).trim() || upstreamId
    if (name !== upstreamId) {
      console.log(`  Внимание: узел получит запрос с именем «${name}» — если он знает только «${upstreamId}», такой запрос вернёт ошибку.`)
    }
    chosen.push(name)
  }
  if (chosen.length === 0) {
    console.log('Ни одной модели не выбрано — ничего не меняю.')
    return
  }

  const defaultId = `node-${ip.split('.').join('-')}-${port}`
  const provider = (
    (await askText('Имя провайдера в Atomic Chat', defaultId)).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  ) || defaultId
  const apiKey = await askText('API-ключ узла (Enter — узел без ключа)', '')

  // The app must not hold the settings files open while they change.
  const appProbe = await probePort(1337)
  if (appProbe.open) {
    const choice = await choose('Atomic Chat сейчас запущен — его файлы настроек нельзя менять на ходу. Закрыть приложение?', [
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
    await writeProvider(data, { provider, baseUrl, models: chosen, apiKey })
  } catch (error) {
    console.log(`[ОШИБКА] Не получилось вписать провайдера: ${error.message}`)
    console.log('Подсказка: предыдущие версии файлов сохранены рядом (*.atct-backup).')
    return
  }

  console.log('')
  console.log(`Провайдер «${provider}» вписан в Atomic Chat (${data.coreSettingsFile}).`)
  await logTransfer(data, {
    type: 'provider-add',
    summary: `Провайдер «${provider}» → ${baseUrl}`,
    details: { provider, base_url: baseUrl, models: chosen, settings: data.coreSettingsFile },
    undo: { kind: 'provider-add', provider },
  })
  console.log('Перезапустите Atomic Chat — он появится в списке провайдеров, чаты смогут ходить на узел.')
  console.log('')
  console.log('Готовые значения для приложений на телефоне (Serval, Happier, FreeMilk и любых OpenAI-совместимых):')
  console.log(`  Base URL : ${baseUrl}`)
  console.log(`  API key  : ${apiKey ? '(тот же ключ узла — вписывайте его же)' : 'не нужен'}`)
  console.log(`  Модели   : ${chosen.join(', ')}`)
  console.log(`  Имя провайдера: ${provider}`)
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
      { label: 'Память телефона: сколько влезет', hint: 'сколько ГБ свободно и сколько ИИ можно скачать' },
      { label: 'Телефон как диск по USB (adb)', hint: 'закинуть/забрать любые файлы, место на телефоне' },
      { label: 'Телефон как сетевой диск (Wi-Fi)', hint: 'буква диска Z: в Проводнике' },
      { label: 'ИИ на самом телефоне', hint: 'Termux + Ollama, второй сервер' },
      { label: 'Проверить ИИ-сервер телефона', hint: 'пинг и список моделей' },
      { label: 'Подключить узел к Atomic Chat', hint: 'вписать в настройки + значения для приложений' },
      { label: 'Можно ли добавить VRAM/RAM?', hint: 'честный ответ' },
      { label: 'Назад' },
    ])
    if (choice === 0) await modelFlow(data)
    else if (choice === 1) await memoryFlow(data)
    else if (choice === 2) await storageFlow()
    else if (choice === 3) await networkDriveFlow()
    else if (choice === 4) await engineFlow()
    else if (choice === 5) await checkServerFlow()
    else if (choice === 6) await bindNodeFlow(data)
    else if (choice === 7) await vramFlow()
    else return
    console.log('')
    const again = await choose('', ['Ещё что-то по телефону', 'Назад в меню'])
    if (again !== 0) return
  }
}
