/**
 * The transfer journal: every transfer (phone, Ollama, bundles, chats, providers)
 * is recorded in the toolkit config with paths and outcome, plus a human-readable
 * `transfers.log` next to it. On top of the journal — a rollback button for each
 * operation where it is safe: chats-location returns via its own move-back,
 * a phone push is removed from the phone, Ollama imports are removed with
 * `ollama rm`, a written provider is stripped from the settings. Destructive
 * operations (deletions, dedupe) are recorded but never auto-rolled-back.
 */
import { appendFile, chmod, dirname, join, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { run, readConfig, saveConfig, readJsonSafe } from './util.mjs'
import { configPath } from './reminder.mjs'
import { choose, pause } from './ui.mjs'

const KEEP = 50

const TYPE_LABELS = {
  'phone-push': 'На телефон (adb push)',
  'phone-pull': 'С телефона в реестр (adb pull)',
  'ollama-import': 'Модели → Ollama',
  'bundle-export': 'Экспорт бандла',
  'bundle-import': 'Импорт бандла',
  'provider-add': 'Провайдер вписан в Atomic Chat',
  'chats-location': 'Чаты перенесены',
}

/** Record one finished transfer. `undo` describes the safe rollback, when any. */
export async function logTransfer(data, record) {
  try {
    const config = await readConfig(data)
    const entry = {
      id: randomBytes(8).toString('hex'),
      at: new Date().toISOString(),
      undone: false,
      ...record,
    }
    config.transfers = [...(config.transfers ?? []), entry].slice(-KEEP)
    await saveConfig(data, config)
    const logFile = join(dirname(configPath(data)), 'transfers.log')
    await mkdir(dirname(logFile), { recursive: true })
    await appendFile(logFile, `[${entry.at}] ${TYPE_LABELS[entry.type] ?? entry.type} — ${entry.summary}\n`)
  } catch {
    /* the journal must never break the transfer itself */
  }
}

/** Remove one provider record from Atomic Chat's settings and credentials. */
async function removeProvider(data, provider) {
  const settingsRes = await readJsonSafe(data.coreSettingsFile)
  if (settingsRes.ok) {
    const settings = settingsRes.value
    if (settings?.cloud && Array.isArray(settings.cloud.providers)) {
      const before = settings.cloud.providers.length
      settings.cloud.providers = settings.cloud.providers.filter((p) => p?.provider !== provider)
      if (settings.cloud.providers.length !== before) {
        await writeAtomic(data.coreSettingsFile, settings)
        console.log(`Провайдер «${provider}» убран из settings.json`)
      }
    }
  }
  const credentialsRes = await readJsonSafe(data.credentialsFile)
  if (credentialsRes.ok && credentialsRes.value?.providers?.[provider]) {
    delete credentialsRes.value.providers[provider]
    await writeAtomic(data.credentialsFile, credentialsRes.value, { mode: 0o600 })
    console.log(`Ключ провайдера «${provider}» убран из credentials.json`)
  }
}

async function writeAtomic(path, doc, { mode } = {}) {
  const tmp = `${path}.tmp`
  await mkdir(dirname(path), { recursive: true })
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, mode ? { mode } : undefined)
  if (mode && process.platform !== 'win32') await chmod(tmp, mode)
  await rename(tmp, path)
}

async function removePhoneLibraryEntry(data, modelId) {
  const file = join(data.coreDir, 'phone-library.json')
  if (!existsSync(file)) return
  try {
    const lib = JSON.parse(await readFile(file, 'utf8'))
    if (lib?.models?.[modelId]) {
      delete lib.models[modelId]
      await writeFile(file, `${JSON.stringify(lib, null, 2)}\n`)
      console.log(`Запись о модели убрана из журнала телефона.`)
    }
  } catch {
    /* журнал телефона не читается — не критично */
  }
}

/** Perform the safe rollback for one record. */
async function performUndo(data, record) {
  switch (record.undo.kind) {
    case 'chats-location': {
      const { moveBack } = await import('./chat-location.mjs')
      await moveBack(data)
      return true
    }
    case 'phone-push': {
      const remote = record.undo.remote
      console.log(`Убираю с телефона: ${remote} …`)
      const res = await run('adb', ['shell', `rm -rf "${remote}"`])
      if (res.code !== 0) {
        console.log(`[ОШИБКА] adb: ${res.stderr.trim() || 'телефон не виден — подключите кабель и повторите откат'}`)
        return false
      }
      console.log('С телефона убрано.')
      if (record.undo.model_id) await removePhoneLibraryEntry(data, record.undo.model_id)
      return true
    }
    case 'ollama-import': {
      for (const name of record.undo.names ?? []) {
        const res = await run('ollama', ['rm', name])
        console.log(res.code === 0 ? `Удалено из Ollama: ${name}` : `[ОШИБКА] ${name}: ${res.stderr.trim()}`)
      }
      return true
    }
    case 'provider-add': {
      await removeProvider(data, record.undo.provider)
      console.log('Перезапустите Atomic Chat.')
      return true
    }
    default:
      return false
  }
}

/** The journal menu. */
export async function journalMenu(data) {
  for (;;) {
    const config = await readConfig(data)
    const transfers = [...(config.transfers ?? [])].reverse()
    console.log('')
    if (transfers.length === 0) {
      console.log('Журнал пуст — переносов ещё не было. Каждая запись появится здесь автоматически.')
      await pause()
      return
    }
    console.log('Журнал переносов (свежие сверху; «ОТМЕНЕНО» — уже откатаны):')
    transfers.slice(0, 15).forEach((record, i) => {
      const label = TYPE_LABELS[record.type] ?? record.type
      const mark = record.undone ? 'ОТМЕНЕНО' : record.undo ? 'можно откатить' : 'только запись'
      console.log(`  ${i + 1}. ${record.at.slice(0, 16).replace('T', ' ')} — ${label} — ${record.summary} [${mark}]`)
    })

    const pick = await choose('Выберите запись:', [
      ...transfers.slice(0, 15).map((r) => ({
        label: `${(TYPE_LABELS[r.type] ?? r.type).slice(0, 28)} — ${r.summary.slice(0, 48)}`,
        hint: r.undone ? 'отменено' : r.undo ? 'можно откатить' : 'запись',
      })),
      { label: 'Назад' },
    ])
    if (pick < 0 || pick === Math.min(transfers.length, 15)) return
    const record = transfers[pick]

    if (record.undo && !record.undone) {
      console.log('Подробности:')
      for (const [key, value] of Object.entries(record.details ?? {})) {
        console.log(`  ${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`)
      }
      const go = await choose('Откатить этот перенос? (бэкапы и оригиналы остаются на месте)', ['Да, откатить', 'Только показать', 'Назад'])
      if (go === 0) {
        const done = await performUndo(data, record)
        if (done) {
          const fresh = await readConfig(data)
          const found = (fresh.transfers ?? []).find((t) => t.id === record.id)
          if (found) {
            found.undone = true
            await saveConfig(data, fresh)
          }
          console.log('Перенос откачан (запись помечена в журнале).')
        }
      }
    } else {
      console.log('Подробности:')
      for (const [key, value] of Object.entries(record.details ?? {})) {
        console.log(`  ${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`)
      }
      if (!record.undo) console.log('У этой операции нет безопасного отката (например, это удаление).')
    }
    await pause()
  }
}
