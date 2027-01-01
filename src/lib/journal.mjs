/**
 * The transfer journal: every transfer (phone, Ollama, bundles, chats, providers)
 * is recorded in the toolkit config with paths and outcome, plus a human-readable
 * `transfers.log` next to it. On top of the journal — a rollback button for each
 * operation where it is safe: chats-location returns via its own move-back,
 * a phone push is removed from the phone, Ollama imports are removed with
 * `ollama rm`, a written provider is stripped from the settings. Destructive
 * operations (deletions, dedupe) are recorded but never auto-rolled-back.
 */
import { dirname, join } from 'node:path'
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { run, readJsonSafe } from './util.mjs'
import { configPath, readConfig, saveConfig } from './reminder.mjs'
import { fetchModels } from './servers.mjs'
import { choose, pause } from './ui.mjs'

const KEEP = 50

const TYPE_LABELS = {
  'phone-push': 'На телефон (adb push)',
  'phone-pull': 'С телефона в реестр (adb pull)',
  'ollama-import': 'Модели → Ollama',
  'bundle-export': 'Экспорт бандла',
  'bundle-import': 'Импорт бандла',
  'provider-add': 'Провайдер вписан в Atomic Chat',
  'provider-remove': 'Мёртвый провайдер убран',
  'backend-fix': 'Бэкенд-сборка установлена',
  'chats-location': 'Чаты перенесены',
}

const OPERATION_BY_TYPE = {
  'phone-push': 'phone_export',
  'phone-pull': 'phone_import',
  'ollama-import': 'ollama_import',
  'bundle-export': 'bundle_export',
  'bundle-import': 'bundle_import',
  'provider-add': 'provider_add',
  'chats-location': 'chats_transfer',
}

/**
 * The append-only JSONL journal (one JSON line per event, crash-tolerant),
 * next to the config: `journal/transfers.jsonl`.
 */
function journalDir(data) {
  return join(dirname(configPath(data)), 'journal')
}

function jsonlPath(data) {
  return join(journalDir(data), 'transfers.jsonl')
}

async function appendJsonl(data, entry) {
  await mkdir(journalDir(data), { recursive: true })
  await appendFile(jsonlPath(data), `${JSON.stringify(entry)}\n`)
}

/** Transaction step 1: the planned operation is written before anything changes. */
export async function beginTransfer(data, { operation, source, destination, planned = [], rollback = { kind: 'manual_only' } }) {
  const id = randomBytes(8).toString('hex')
  await appendJsonl(data, {
    id,
    time_started: new Date().toISOString(),
    time_finished: null,
    operation,
    status: 'started',
    source,
    destination,
    backup_path: null,
    created_items: [],
    overwritten_items: [],
    planned,
    rollback,
    error: null,
  })
  return id
}

/** Transaction step 2: the actual outcome, with created/overwritten item lists. */
export async function finishTransfer(data, id, { status = 'completed', backup_path = null, created_items = [], overwritten_items = [], error = null } = {}) {
  await appendJsonl(data, {
    id,
    time_started: null,
    time_finished: new Date().toISOString(),
    operation: null,
    status,
    backup_path,
    created_items,
    overwritten_items,
    error,
  })
}

/** Mark a rollback (or a manual_only verdict) in the JSONL journal. */
export async function markRolledBack(data, id, info, { manualOnly = false } = {}) {
  await appendJsonl(data, { id, time_finished: new Date().toISOString(), status: 'rolled_back', rollback_info: info, manual_only: manualOnly })
}

/** Started without a finished entry — a transfer interrupted mid-flight. */
export async function findInterrupted(data) {
  if (!existsSync(jsonlPath(data))) return []
  let lines
  try {
    lines = (await readFile(jsonlPath(data), 'utf8')).split(/\r?\n/).filter(Boolean)
  } catch {
    return []
  }
  const byId = new Map()
  for (const line of lines) {
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (!entry?.id) continue
    const state = byId.get(entry.id) ?? { id: entry.id }
    if (entry.time_started) {
      state.time_started = entry.time_started
      state.operation = entry.operation
      state.source = entry.source
      state.destination = entry.destination
      state.rollback = entry.rollback ?? { kind: 'manual_only' }
    }
    if (entry.status && entry.status !== 'started') state.finished = entry.status
    byId.set(entry.id, state)
  }
  return [...byId.values()].filter((state) => state.time_started && !state.finished)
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
    await appendJsonl(data, {
      id: entry.id,
      time_started: entry.at,
      time_finished: new Date().toISOString(),
      operation: OPERATION_BY_TYPE[entry.type] ?? entry.type,
      status: record.status ?? 'completed',
      source: record.details?.source ?? record.details?.from ?? null,
      destination: record.details?.to ?? record.details?.remote ?? record.details?.out_dir ?? record.details?.bundle ?? record.summary,
      backup_path: record.details?.backup ?? null,
      created_items: record.details?.created_items ?? [],
      overwritten_items: record.details?.overwritten_items ?? [],
      summary: record.summary,
      rollback: record.undo ?? { kind: 'manual_only' },
      error: record.error ?? null,
    })
    const logFile = join(dirname(configPath(data)), 'transfers.log')
    await mkdir(dirname(logFile), { recursive: true })
    await appendFile(logFile, `[${entry.at}] ${TYPE_LABELS[entry.type] ?? entry.type} — ${entry.summary}\n`)
  } catch {
    /* the journal must never break the transfer itself */
  }
}

/** Remove one provider, backing up first; returns what was removed (for rollback). */
export async function removeProviderRecord(data, provider) {
  const settingsRes = await readJsonSafe(data.coreSettingsFile)
  let settingsEntry = null
  if (settingsRes.ok) {
    const settings = settingsRes.value
    if (settings?.cloud && Array.isArray(settings.cloud.providers)) {
      const at = settings.cloud.providers.findIndex((p) => p?.provider === provider)
      if (at >= 0) {
        settingsEntry = settings.cloud.providers[at]
        settings.cloud.providers.splice(at, 1)
      }
    }
    if (settingsEntry) await writeAtomic(data.coreSettingsFile, settings)
  }
  const credentialsRes = await readJsonSafe(data.credentialsFile)
  let credentialsRecord = null
  if (credentialsRes.ok && credentialsRes.value?.providers?.[provider]) {
    credentialsRecord = { ...credentialsRes.value.providers[provider] }
    delete credentialsRes.value.providers[provider]
    await writeAtomic(data.credentialsFile, credentialsRes.value, { mode: 0o600 })
  }
  return { provider, settingsEntry, credentialsRecord }
}

/** Remove one provider record from Atomic Chat's settings and credentials. */
async function removeProvider(data, provider) {
  const removed = await removeProviderRecord(data, provider)
  if (removed.settingsEntry) console.log(`Провайдер «${provider}» убран из settings.json`)
  if (removed.credentialsRecord) console.log(`Ключ провайдера «${provider}» убран из credentials.json`)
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

/** Perform the safe rollback for one record (kind-based plus item lists). */
export async function performUndo(data, record) {
  switch (record.undo?.kind) {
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
    case 'provider-restore': {
      for (const snap of record.undo.snapshots ?? []) {
        const settingsRes = await readJsonSafe(data.coreSettingsFile)
        if (settingsRes.ok && snap.settingsEntry) {
          const settings = settingsRes.value
          settings.cloud = settings.cloud && typeof settings.cloud === 'object' && !Array.isArray(settings.cloud) ? settings.cloud : {}
          settings.cloud.providers = Array.isArray(settings.cloud.providers) ? settings.cloud.providers : []
          if (!settings.cloud.providers.some((p) => p?.provider === snap.provider)) {
            settings.cloud.providers.push(snap.settingsEntry)
          }
          await writeAtomic(data.coreSettingsFile, settings)
        } else if (snap.settingsEntry) {
          console.log(`[ВНИМАНИЕ] settings.json не читается — запись провайдера «${snap.provider}» не восстановлена.`)
        }
        if (snap.credentialsRecord) {
          const credRes = await readJsonSafe(data.credentialsFile)
          if (credRes.ok) {
            const creds = credRes.value
            creds.providers = creds.providers && typeof creds.providers === 'object' && !Array.isArray(creds.providers) ? creds.providers : {}
            creds.providers[snap.provider] = snap.credentialsRecord
            await writeAtomic(data.credentialsFile, creds, { mode: 0o600 })
          }
        }
        console.log(`Восстановлен провайдер: ${snap.provider}`)
      }
      console.log('Перезапустите Atomic Chat.')
      return true
    }
    default:
      break
  }
  // Item-list rollbacks from the JSONL journal.
  let touched = false
  for (const item of record.created_items ?? []) {
    if (typeof item !== 'string' || !existsSync(item)) continue
    try {
      await rm(item, { recursive: true, force: true })
      console.log(`Удалено созданное: ${item}`)
      touched = true
    } catch (error) {
      console.log(`[ОШИБКА] не удалось удалить ${item}: ${error.message}`)
    }
  }
  for (const item of record.overwritten_items ?? []) {
    if (!item?.path || !item?.backup || !existsSync(item.backup)) continue
    try {
      const { copyFile } = await import('node:fs/promises')
      await mkdir(dirname(item.path), { recursive: true })
      await copyFile(item.backup, item.path)
      console.log(`Восстановлено из бэкапа: ${item.path}`)
      touched = true
    } catch (error) {
      console.log(`[ОШИБКА] не удалось восстановить ${item.path}: ${error.message}`)
    }
  }
  return touched
}

/** The journal menu. */
export async function journalMenu(data) {
  // Прерванные операции: started без completed — предложение восстановить/откатить.
  try {
    const interrupted = await findInterrupted(data)
    for (const broken of interrupted) {
      console.log('')
      console.log(`⚠ В журнале незавершённая операция: ${broken.operation ?? '?'} (${broken.time_started.slice(0, 16).replace('T', ' ')})`)
      console.log(`   ${broken.source ?? '?'} → ${broken.destination ?? '?'}`)
      const fix = await choose('Восстановить/откатить прерванную операцию?', [
        'Да, откатить',
        'Пометить как manual_only',
        'Оставить как есть',
      ])
      if (fix === 0) {
        const done = await performUndo(data, { undo: broken.rollback, created_items: [], overwritten_items: [] })
        await markRolledBack(data, broken.id, done ? 'rolled back after interruption' : 'rollback attempt failed', { manualOnly: !done })
      } else if (fix === 1) {
        await markRolledBack(data, broken.id, 'interrupted, left for manual recovery', { manualOnly: true })
      }
    }
  } catch {
    /* журнал не должен ломать меню */
  }

  for (;;) {
    const config = await readConfig(data)
    const transfers = [...(config.transfers ?? [])].reverse()
    console.log('')
    if (transfers.length === 0) {
      console.log('Журнал переносов пуст — записи появятся после первых переносов.')
    } else {
      console.log('Журнал переносов (свежие сверху; «ОТМЕНЕНО» — уже откатаны):')
      transfers.slice(0, 15).forEach((record, i) => {
        const label = TYPE_LABELS[record.type] ?? record.type
        const mark = record.undone ? 'ОТМЕНЕНО' : record.undo ? 'можно откатить' : 'только запись'
        console.log(`  ${i + 1}. ${record.at.slice(0, 16).replace('T', ' ')} — ${label} — ${record.summary} [${mark}]`)
      })
    }

    const what = await choose('Журнал переносов:', [
      'Провайдеры (Клавиши): проверить живость',
      'Откатить последний перенос',
      'Откатить по выбору',
      'Назад',
    ])
    if (what === 0) {
      await providersCheckFlow(data)
      continue
    }
    if (transfers.length === 0) {
      console.log('Переносов пока нет — откатывать нечего.')
      await pause()
      continue
    }
    if (what === 1) {
      const last = transfers.find((t) => t.undo && !t.undone)
      if (!last) {
        console.log('Нет незавершённых откатываемых переносов.')
        await pause()
        continue
      }
      await pickRecord(data, transfers, transfers.indexOf(last))
      continue
    }
    if (what === 2) {
      const pick = await choose('Выберите запись:', [
        ...transfers.slice(0, 15).map((r) => ({
          label: `${(TYPE_LABELS[r.type] ?? r.type).slice(0, 28)} — ${r.summary.slice(0, 48)}`,
          hint: r.undone ? 'отменено' : r.undo ? 'можно откатить' : 'запись',
        })),
        { label: 'Назад' },
      ])
      if (pick < 0 || pick === Math.min(transfers.length, 15)) return
      await pickRecord(data, transfers, pick)
      continue
    }
    return
  }
}

/** Show one record's details, roll it back when safe, mark it in the journal. */
async function pickRecord(data, transfers, index) {
  const record = transfers[index]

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
        await markRolledBack(data, record.id, 'rolled back via journal menu')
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

/** Провайдеры (Клавиши): пинг /v1/models у каждого вписанного провайдера, мёртвые можно убрать. */
async function providersCheckFlow(data) {
  const settingsRes = await readJsonSafe(data.coreSettingsFile)
  if (!settingsRes.ok) {
    console.log(`settings.json не читается${settingsRes.error ? `: ${settingsRes.error.message}` : ''} — сначала запустите проверку с починкой.`)
    await pause()
    return
  }
  const registered = settingsRes.value?.cloud?.providers ?? []
  const list = registered.filter((p) => p?.provider && typeof p.base_url === 'string' && p.base_url !== '')
  const builtin = registered.filter((p) => p?.provider && !p.base_url)
  if (list.length === 0 && builtin.length === 0) {
    console.log('Вписанных провайдеров нет — раздел «Клавиши» проверять нечего.')
    await pause()
    return
  }

  const credRes = await readJsonSafe(data.credentialsFile)
  const credentials = credRes.ok ? credRes.value?.providers ?? {} : {}

  console.log('Пингую /v1/models у каждого провайдера с endpoint…')
  const dead = []
  for (const p of list) {
    const key = credentials[p.provider]?.api_key ?? null
    const res = await fetchModels(p.base_url.replace(/\/+$/, ''), key)
    if (res.ok) {
      console.log(`[ЖИВОЙ]  ${p.provider}: ${p.base_url} — моделей: ${(res.models ?? []).length}`)
    } else {
      console.log(`[МЁРТВ]  ${p.provider}: ${p.base_url} — ${res.status ? `HTTP ${res.status}` : 'нет ответа'}`)
      dead.push(p)
    }
  }
  for (const p of builtin) console.log(`[—]      ${p.provider}: без endpoint (встроенный облачный) — пропущен`)
  if (dead.length === 0) {
    console.log('Все endpoint-провайдеры живы.')
    await pause()
    return
  }

  const action = await choose(`Мёртвых endpoint: ${dead.length}. Что сделать?`, [
    'Убрать все мёртвые одним подтверждением',
    'Выбирать по одному',
    'Оставить как есть',
  ])
  let toRemove = []
  if (action === 0) toRemove = dead
  else if (action === 1) {
    for (const p of dead) {
      const yes = await choose(`Убрать «${p.provider}» (${p.base_url})?`, ['Да', 'Нет'])
      if (yes === 0) toRemove.push(p)
    }
  } else {
    await pause()
    return
  }
  if (toRemove.length === 0) {
    console.log('Ничего не убрано.')
    await pause()
    return
  }

  const snapshots = []
  for (const p of toRemove) {
    const snapshot = await removeProviderRecord(data, p.provider)
    snapshots.push(snapshot)
    console.log(`Убран: ${p.provider} (настройки${snapshot.credentialsRecord ? ' + ключ' : ''})`)
  }
  await logTransfer(data, {
    type: 'provider-remove',
    summary: `Убрано мёртвых провайдеров: ${snapshots.length} (${snapshots.map((s) => s.provider).join(', ')})`,
    details: { providers: snapshots.map((s) => ({ provider: s.provider, base_url: s.settingsEntry?.base_url ?? null })) },
    undo: { kind: 'provider-restore', snapshots },
  })
  console.log('В журнале создана запись с откатом — все убранные вернутся одним откатом.')
  console.log('Перезапустите Atomic Chat.')
  await pause()
}
