/**
 * Chat auto-backup: a daily bundle of chats (with the provider keys, without the
 * model weights), the last 7 copies kept, and a restore that compares the copies
 * by date. The daily run is a Windows scheduled task this module creates (schtasks);
 * elsewhere it prints the crontab line.
 */
import { join, dirname } from 'node:path'
import { readdir, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { exportBundle } from './migrate.mjs'
import { importChats } from './chats.mjs'
import { importBundle, describeBundle } from './migrate.mjs'
import { readJsonSafe, run } from './util.mjs'
import { choose, askText } from './ui.mjs'

const TASK_NAME = 'AtomicChatToolkitBackup'
const KEEP = 7
const PATTERN = /^atomic-chat-backup-(\d{4}-\d{2}-\d{2}-\d{4})$/

/** The toolkit's own CLI entry, for the scheduled task's command line. */
const scriptPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'atct.mjs')

export function defaultBackupDir(data) {
  return join(dirname(data.root), 'atomic-chat-backups')
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

export async function listBackups(backupDir) {
  try {
    const entries = await readdir(backupDir, { withFileTypes: true })
    return entries
      .filter((e) => e.isDirectory() && PATTERN.test(e.name))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

/** Keep the newest KEEP copies, remove the rest. Returns what is kept. */
export async function pruneBackups(backupDir) {
  const dirs = await listBackups(backupDir)
  const excess = dirs.slice(0, Math.max(0, dirs.length - KEEP))
  for (const name of excess) {
    await rm(join(backupDir, name), { recursive: true, force: true })
  }
  return dirs.slice(-KEEP)
}

/** One backup copy, right now. Used by the menu and by the scheduled task. */
export async function runBackupNow(data, backupDir) {
  const dir = join(backupDir, `atomic-chat-backup-${stamp()}`)
  console.log(`Делаю бэкап: ${dir}`)
  const manifest = await exportBundle(data, dir, { copyModels: false })
  console.log(`Готово: чатов — ${manifest.counts.chats}, записей о моделях — ${manifest.counts.models} (веса не копируются).`)
  console.log('providers.json внутри содержит API-ключи — папку бэкапов никому не передавайте.')
  const kept = await pruneBackups(backupDir)
  console.log(`Хранится копий: ${kept.length} (лимит ${KEEP}, лишние удалены).`)
  return dir
}

async function scheduleWindows(data, backupDir, time) {
  const batPath = join(backupDir, 'atomic-chat-backup-task.bat')
  const bat = [
    '@echo off',
    `if not exist "${backupDir}" mkdir "${backupDir}"`,
    `"${process.execPath}" "${scriptPath}" backup-now --data-folder "${data.root}" --backup-dir "${backupDir}" >> "${join(backupDir, 'backup-task.log')}" 2>&1`,
  ].join('\r\n')
  await mkdirWrap(dirname(batPath))
  await writeFile(batPath, `${bat}\r\n`)
  const res = await run('schtasks', ['/Create', '/TN', TASK_NAME, '/SC', 'DAILY', '/ST', time, '/TR', `"${batPath}"`, '/F'])
  return { res, batPath }
}

async function mkdirWrap(dir) {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
}

async function scheduleFlow(data) {
  const backupDir = await askText('Где хранить бэкапы', defaultBackupDir(data))
  if (process.platform === 'win32') {
    const time = await askText('Во сколько каждый день (ЧЧ:ММ)', '12:00')
    const { res, batPath } = await scheduleWindows(data, backupDir, time)
    if (res.code === 0) {
      console.log(`Задача «${TASK_NAME}» создана: каждый день в ${time}, команда — ${batPath}.`)
      console.log('Проверить/удалить: одноимённые пункты этого меню.')
    } else {
      console.log(`[ОШИБКА] Планировщик не принял задачу: ${res.stderr.trim() || res.stdout.trim()}`)
      console.log('Подсказка: создайте задачу из обычного (не админ) терминала один раз — задача останется вашей.')
    }
    return
  }
  console.log('Здесь нет Планировщика Windows — добавьте в crontab строку (crontab -e):')
  console.log(`  0 12 * * * "${process.execPath}" "${scriptPath}" backup-now --data-folder "${data.root}" --backup-dir "${backupDir}"`)
}

async function taskStatusFlow() {
  if (process.platform !== 'win32') {
    console.log('Проверка задачи работает в Windows (schtasks); на этой системе смотрите crontab.')
    return
  }
  const res = await run('schtasks', ['/Query', '/TN', TASK_NAME, '/FO', 'LIST'])
  if (res.code === 0) {
    console.log(res.stdout.trim())
  } else {
    console.log(`Задача «${TASK_NAME}» не настроена.`)
  }
}

async function taskDeleteFlow() {
  if (process.platform !== 'win32') {
    console.log('Удаление задачи работает в Windows (schtasks); на этой системе уберите строку из crontab.')
    return
  }
  const res = await run('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'])
  console.log(res.code === 0 ? `Задача «${TASK_NAME}» удалена.` : `Не удалось удалить: ${res.stderr.trim()}`)
}

/** Restore: compare the copies by date, choose one, bring the chats back. */
async function restoreFlow(data, backupDir) {
  const dirs = await listBackups(backupDir)
  if (dirs.length === 0) {
    console.log('Бэкапов пока нет — сделайте первый пункт «Сделать бэкап сейчас».')
    return
  }
  const options = []
  for (const name of [...dirs].reverse()) {
    const manifestRes = await readJsonSafe(join(backupDir, name, 'manifest.json'))
    const counts = manifestRes.ok ? manifestRes.value?.counts : null
    options.push({
      label: name,
      hint: counts ? `чатов: ${counts.chats}, моделей: ${counts.models}` : 'без описи',
    })
  }
  const pick = await choose('Какую копию восстановить?', options)
  if (pick < 0) return
  const bundle = join(backupDir, dirs[dirs.length - 1 - pick])
  console.log(`Копия: ${await describeBundle(bundle)}`)
  const scope = await choose('Что вернуть:', [
    'Только чаты (безопасно, ничего больше не трогает)',
    'Всё содержимое бандла (чаты + модели + ключи провайдеров)',
    'Отмена',
  ])
  if (scope === 0) {
    const chatsResult = await importChats(bundle, data)
    const copied = chatsResult.count
    console.log(`Восстановлено файлов чатов: ${copied}. Перезапустите Atomic Chat.`)
    return
  }
  if (scope === 1) {
    const notes = await importBundle(data, bundle, { yes: true })
    for (const note of notes) console.log(`- ${note}`)
    console.log('Перезапустите Atomic Chat.')
    return
  }
  console.log('Отменено.')
}

/** The auto-backup menu, used by the main menu and by the `backup` command. */
export async function backupMenu(data, backupDirInput) {
  for (;;) {
    const backupDir = backupDirInput ?? defaultBackupDir(data)
    const existing = await listBackups(backupDir)
    const choice = await choose(`Автобэкап чатов — папка: ${backupDir}, копий: ${existing.length}/${KEEP}`, [
      'Сделать бэкап сейчас',
      'Настроить автозапуск раз в день',
      'Проверить задачу планировщика',
      'Удалить задачу планировщика',
      'Восстановить из бэкапа',
      'Назад',
    ])
    if (choice === 0) await runBackupNow(data, backupDir)
    else if (choice === 1) await scheduleFlow(data)
    else if (choice === 2) await taskStatusFlow()
    else if (choice === 3) await taskDeleteFlow()
    else if (choice === 4) await restoreFlow(data, backupDir)
    else return
    console.log('')
    const again = await choose('', ['Ещё что-то по бэкапам', 'Назад в меню'])
    if (again !== 0) return
  }
}
