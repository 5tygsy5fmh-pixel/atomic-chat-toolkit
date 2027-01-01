/**
 * Choose where chat files physically live: the current disk, another disk on the
 * computer, or a connected phone through its SMB/WebDAV-mounted drive. The chats
 * folder is moved (after a backup) and a junction is created at the old path, so
 * Atomic Chat notices nothing. Honest warnings included: when the phone goes away,
 * the chats are temporarily unreachable — and chats cannot be written to /sdcard
 * over adb directly, only through a mounted drive.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { copyFile, mkdir, readdir, rename, rm, rmdir, symlink } from 'node:fs/promises'
import { probePort, run, walk, freeDiskBytes } from './util.mjs'
import { choose, askText, pause } from './ui.mjs'
import { configPath, readConfig, saveConfig } from './reminder.mjs'
import { closeAtomicChat } from './wizard.mjs'
import { waitForClosed } from './phone.mjs'
import { logTransfer, beginTransfer, finishTransfer } from './journal.mjs'

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

/** The chats folder: the first candidate that exists, else the default (threads). */
function chatsDir(data) {
  for (const candidate of data.chatCandidates) {
    if (existsSync(candidate)) return candidate
  }
  return data.chatCandidates[0]
}

/** The toolkit config keeps the record of where the chats were moved. */
async function currentRecord(data) {
  const config = await readConfig(data)
  return config.chat_location && typeof config.chat_location === 'object' ? config.chat_location : null
}

async function countFiles(dir) {
  const entries = await walk(dir, { maxDepth: 8, skip: new Set() })
  return entries.filter((e) => !e.dir).length
}

async function copyTree(src, dst) {
  await mkdir(dst, { recursive: true })
  const entries = await walk(src, { maxDepth: 8, skip: new Set() })
  let files = 0
  for (const entry of entries) {
    if (entry.dir) continue
    const target = join(dst, entry.rel)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(entry.path, target)
    files += 1
  }
  return files
}

/** Create the junction (Windows) or directory symlink (elsewhere) at `linkPath`. */
async function createLink(linkPath, target) {
  if (process.platform === 'win32') {
    const res = await run('cmd', ['/c', 'mklink', '/J', linkPath, target])
    return res.code === 0
  }
  try {
    await symlink(target, linkPath, 'dir')
    return true
  } catch {
    return false
  }
}

/** Remove a junction/symlink without touching its contents. */
async function removeLink(linkPath) {
  try {
    await rmdir(linkPath)
    return true
  } catch {
    return false
  }
}

async function ensureAppClosed() {
  const probe = await probePort(1337)
  if (!probe.open) return true
  const choice = await choose('Atomic Chat запущен — во время переноса чатов его надо закрыть. Закрыть?', [
    'Да, закрой сам',
    'Отмена',
  ])
  if (choice !== 0) return false
  await closeAtomicChat()
  if (!(await waitForClosed())) {
    console.log('Atomic Chat всё ещё работает — закройте окно и повторите пункт ещё раз.')
    return false
  }
  return true
}

/** Move the chats folder to `target` and link the old path to it. */
async function moveTo(data, target, sourceLabel) {
  const dir = chatsDir(data)
  if (dir.toLowerCase() === target.replace(/[\\/]+$/, '').toLowerCase()) {
    console.log('Это уже текущее место чатов.')
    return
  }
  if (!(await ensureAppClosed())) return
  const transaction = await beginTransfer(data, {
    operation: 'chats_transfer',
    source: dir,
    destination: target,
    rollback: { kind: 'chats-location' },
  })

  const free = await freeDiskBytes(dirname(target))
  if (free !== null) console.log(`Свободно на месте назначения: ${(free / 1024 ** 3).toFixed(1)} ГБ.`)

  console.log(`Делаю бэкап чатов перед переносом…`)
  const backup = join(dirname(data.root), `chats-backup-${stamp()}`)
  const backedUp = await copyTree(dir, backup)
  console.log(`Бэкап: ${backup} (${backedUp} файл(ов)) — останется на диске, что бы ни случилось.`)

  console.log(`Копирую чаты в ${sourceLabel}: ${target} …`)
  await mkdir(target, { recursive: true })
  const copied = await copyTree(dir, target)
  const verified = await countFiles(target)
  if (verified < copied) {
    await finishTransfer(data, transaction, {
      status: 'failed',
      backup_path: backup,
      error: `на месте назначения ${verified} файл(ов) из ${copied}`,
    })
    console.log(`[ОШИБКА] На месте назначения оказалось ${verified} файл(ов) из ${copied} — перенос отменён, оригинал не тронут.`)
    console.log('Подсказка: проверьте, что диск смонтирован и не переполнен.')
    return
  }

  console.log('Ставлю переключение: старый путь станет ссылкой на новое место…')
  const temp = `${dir}.moving-${stamp()}`
  let moved = false
  try {
    await rename(dir, temp)
    moved = true
    if (!(await createLink(dir, target))) throw new Error('не удалось создать junction')
    // Проверка: через старый путь видны файлы с нового места.
    if (!existsSync(join(dir, 'atct-verify'))) {
      // Файла может не быть — проверяем сам вход в папку.
      await readdir(dir)
    }
    await rm(temp, { recursive: true, force: true })
  } catch (error) {
    console.log(`[ОШИБКА] Переключение не удалось: ${error.message} — откатываю…`)
    try {
      await removeLink(dir)
    } catch {
      /* ссылки могло и не быть */
    }
    if (moved) {
      try {
        await rename(temp, dir)
        console.log('Откат выполнен: чаты на прежнем месте, ничего не потеряно.')
      } catch {
        console.log(`[ВАЖНО] Откат не удался — оригинал лежит в ${temp}; перенесите папку вручную.`)
      }
    }
    return
  }

  const config = await readConfig(data)
  config.chat_location = { target, junction: dir, moved_at: new Date().toISOString() }
  await saveConfig(data, config)
  console.log('')
  console.log(`Готово: чаты живут в ${target}, а старый путь ${dir} — ссылка на них (Atomic Chat ничего не заметит).`)
  console.log(`Бэкап остался в ${backup}. Записей в конфиге: ${configPath(data)}`)
  await finishTransfer(data, transaction, { backup_path: backup, overwritten_items: [{ path: dir, backup }] })
  await logTransfer(data, {
    type: 'chats-location',
    summary: `Чаты: ${dir} → ${target}`,
    details: { from: dir, to: target, backup, files: copied },
    undo: { kind: 'chats-location' },
  })
}

/** Bring the chats back to the original path and remove the link. */
export async function moveBack(data) {
  const record = await currentRecord(data)
  if (!record) {
    console.log('Перенос чатов не выполнялся — возвращать нечего.')
    return
  }
  if (!(await ensureAppClosed())) return
  const dir = record.junction
  const target = record.target
  const go = await choose(`Вернуть чаты из ${target} на ${dir}?`, ['Вернуть', 'Отмена'])
  if (go !== 0) return

  if (!(await removeLink(dir))) {
    console.log('[ОШИБКА] Не удалось убрать ссылку — проверьте, что путь не занят.')
    return
  }
  await mkdir(dir, { recursive: true })
  const copied = await copyTree(target, dir)
  const verified = await countFiles(dir)
  if (verified < copied) {
    console.log(`[ОШИБКА] Скопировалось ${copied}, на месте оказалось ${verified} — чаты остаются в ${target}.`)
    return
  }
  const config = await readConfig(data)
  delete config.chat_location
  await saveConfig(data, config)
  console.log(`Готово: чаты снова на ${dir} (${copied} файл(ов)). Папка ${target} оставлена как есть — удалите её сами, если там больше ничего нет.`)
}

/** The honest warnings about the phone target. */
function phoneWarnings() {
  console.log('Важно про телефон:')
  console.log('  • Напрямую в /sdcard по adb чаты писать нельзя: adb не превращает телефон')
  console.log('    в диск для программ компьютера. Нужен смонтированный диск — SMB или')
  console.log('    WebDAV-сервер на телефоне (см. раздел «Телефон» → сетевой диск).')
  console.log('  • Если телефон отключится (кабель, Wi-Fi, сон), чаты временно недоступны —')
  console.log('    приложение будет ругаться, пока телефон не вернётся. Вернуть чаты на')
  console.log('    компьютер можно этим же пунктом («Вернуть чаты на исходное место»).')
}

/** The chats-location menu. */
export async function chatLocationMenu(data) {
  for (;;) {
    const dir = chatsDir(data)
    const record = await currentRecord(data)
    console.log('')
    console.log(`Папка чатов: ${dir}`)
    if (record) console.log(`Сейчас перенесены в: ${record.target} (с ${record.moved_at ?? '—'})`)
    else console.log('Перенос не выполнялся — чаты на месте, как их оставило приложение.')

    const choice = await choose('Место для чатов:', [
      'Перенести в другое место (другой диск или телефон)',
      'Вернуть чаты на исходное место',
      'Как это работает и предупреждения',
      'Назад',
    ])
    if (choice === 0) {
      const targetKind = await choose('Куда перенести:', [
        { label: 'Другая папка на этом компьютере', hint: 'другой диск, где свободнее' },
        { label: 'Подключённый телефон (смонтированный диск)', hint: 'SMB/WebDAV-диск из раздела «Телефон»' },
        { label: 'Отмена' },
      ])
      if (targetKind === 0) {
        const target = await askText('Полный путь к новой папке чатов', join(dirname(data.root), 'chats-on-d2'))
        if (target) await moveTo(data, target, 'папку компьютера')
        await pause()
      } else if (targetKind === 1) {
        phoneWarnings()
        console.log('')
        const target = await askText('Путь на смонтированном диске телефона (например, Z:\\atomic-chat-chats)', '')
        if (target) {
          if (!existsSync(target)) {
            console.log('[ОШИБКА] Путь не существует — сначала смонтируйте диск телефона и проверьте букву.')
          } else {
            await moveTo(data, target, 'память телефона')
          }
        }
        await pause()
      }
      continue
    }
    if (choice === 1) {
      await moveBack(data)
      await pause()
      continue
    }
    if (choice === 2) {
      console.log('Как это работает:')
      console.log('  1. Чаты копируются на новое место (перед этим — полный бэкап рядом с папкой данных).')
      console.log('  2. Старая папка становится junction-ссылкой на новое место: Atomic Chat читает')
      console.log('     и пишет чаты по привычному пути и ничего не замечает.')
      console.log('  3. Вернуть всё — пункт «Вернуть чаты на исходное место».')
      phoneWarnings()
      await pause()
      continue
    }
    return
  }
}
