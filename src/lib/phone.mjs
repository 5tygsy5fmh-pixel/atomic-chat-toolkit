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
import { choose, askText } from './ui.mjs'
import { lanAddresses, run } from './util.mjs'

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
export async function runPhone() {
  for (;;) {
    const choice = await choose('Телефон — что настроить:', [
      { label: 'Телефон как диск по USB (adb)', hint: 'закинуть/забрать модели, место на телефоне' },
      { label: 'Телефон как сетевой диск (Wi-Fi)', hint: 'буква диска Z: в Проводнике' },
      { label: 'ИИ на самом телефоне', hint: 'Termux + Ollama, второй сервер' },
      { label: 'Проверить ИИ-сервер телефона', hint: 'пинг и список моделей' },
      { label: 'Можно ли добавить VRAM/RAM?', hint: 'честный ответ' },
      { label: 'Назад' },
    ])
    if (choice === 0) await storageFlow()
    else if (choice === 1) await networkDriveFlow()
    else if (choice === 2) await engineFlow()
    else if (choice === 3) await checkServerFlow()
    else if (choice === 4) await vramFlow()
    else return
    console.log('')
    const again = await choose('', ['Ещё что-то по телефону', 'Назад в меню'])
    if (again !== 0) return
  }
}
