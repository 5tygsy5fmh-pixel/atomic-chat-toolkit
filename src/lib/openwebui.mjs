/**
 * Open WebUI chat exchange, both ways.
 *
 * Export: our chat files are scanned for role/content messages, grouped by their
 * thread folder, and written as the JSON array Open WebUI accepts on import
 * (`[{ id, title, chat: { id, title, messages: [{role, content}] } }]`).
 *
 * Import: an Open WebUI export is written back into the data folder's threads tree
 * as one JSON per chat (best effort — the app's internal thread schema is not a
 * published contract, so files are placed where chat files are found).
 */
import { join, dirname } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { findChats } from './chats.mjs'
import { readJsonSafe } from './util.mjs'
import { choose, askText, pause } from './ui.mjs'

/** Не полагаемся на глобальный crypto — он есть не во всех Node 18. */
function uuid() {
  return randomBytes(16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

const ROLES = new Set(['user', 'assistant', 'system', 'tool'])

/** Collect every {role, content} pair anywhere in a document. */
function extractMessages(value, out, depth = 0) {
  if (depth > 6 || !value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) extractMessages(item, out, depth + 1)
    return
  }
  const role = typeof value.role === 'string' ? value.role.toLowerCase() : null
  const content = typeof value.content === 'string' ? value.content : null
  if (role && ROLES.has(role) && content !== null) {
    out.push({ id: uuid(), role, content })
  }
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') extractMessages(child, out, depth + 1)
  }
}

function titleFor(messages, fallback) {
  const firstUser = messages.find((m) => m.role === 'user' && m.content.trim() !== '')
  if (firstUser) return firstUser.content.trim().slice(0, 80)
  return fallback || 'Чат из Atomic Chat'
}

/** Export every chat found in the data folder as one Open WebUI import file. */
export async function exportToOpenWebUI(data, outDir) {
  const chats = await findChats(data)
  const groups = new Map() // thread key → { messages: [], titleHints: [] }
  for (const chat of [...chats].sort((a, b) => a.rel.localeCompare(b.rel))) {
    const text = await readFile(chat.path, 'utf8').catch(() => null)
    if (text === null) continue
    let doc
    try {
      doc = JSON.parse(text)
    } catch {
      continue
    }
    const threadKey = chat.rel.includes('/') ? chat.rel.slice(0, chat.rel.lastIndexOf('/')) : chat.root
    const group = groups.get(threadKey) ?? { messages: [], titleHints: [] }
    extractMessages(doc, group.messages)
    const title = typeof doc?.title === 'string' ? doc.title : typeof doc?.name === 'string' ? doc.name : null
    if (title) group.titleHints.push(title)
    groups.set(threadKey, group)
  }

  const now = new Date()
  const exported = []
  for (const [threadKey, group] of groups) {
    if (group.messages.length === 0) continue
    const title = titleFor(group.messages, group.titleHints[0])
    const id = uuid()
    exported.push({
      id,
      title,
      chat: { id, title, messages: group.messages },
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
      timestamp: now.getTime(),
    })
  }

  await mkdir(outDir, { recursive: true })
  const file = join(outDir, `openwebui-chats-${now.toISOString().slice(0, 10)}.json`)
  await writeFile(file, `${JSON.stringify(exported, null, 2)}\n`)
  console.log(`Экспортировано чатов: ${exported.length} → ${file}`)
  console.log('Импорт в Open WebUI: аватар профиля → Settings → Chats → Import chats (выберите этот файл).')
  return { file, count: exported.length }
}

/** Import an Open WebUI export back into the data folder. */
export async function importFromOpenWebUI(data, filePath) {
  const res = await readJsonSafe(filePath)
  if (!res.ok) {
    console.log(`[ОШИБКА] ${filePath} не читается как JSON${res.error ? `: ${res.error.message}` : ''}`)
    return 0
  }
  const array = Array.isArray(res.value) ? res.value : [res.value]
  const targetDir = join(data.root, 'threads', 'imported-openwebui')
  let written = 0
  let messagesTotal = 0
  for (const entry of array) {
    const inner = entry?.chat && typeof entry.chat === 'object' ? entry.chat : entry
    const messages = []
    extractMessages(inner, messages)
    if (messages.length === 0) continue
    const title = typeof entry?.title === 'string' ? entry.title : typeof inner?.title === 'string' ? inner.title : null
    const id = String(entry?.id ?? inner?.id ?? uuid()).replace(/[^A-Za-z0-9._-]+/g, '-')
    const file = join(targetDir, `${id}.json`)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify({ title: title ?? 'Импорт из Open WebUI', messages }, null, 2)}\n`)
    written += 1
    messagesTotal += messages.length
  }
  console.log(`Импортировано чатов: ${written} (${messagesTotal} сообщений) → ${targetDir}`)
  console.log('Честная оговорка: внутренняя схема чатов Atomic Chat — не публичный контракт, поэтому')
  console.log('файлы записаны в общий вид (title + messages). Если приложение их не покажет, оригинал')
  console.log('Open WebUI остался нетронутым — чаты можно снова выгрузить этим же меню.')
  return written
}

/** The menu used from the export menu and the `openwebui` command. */
export async function openWebUIMenu(data, outDir) {
  const choice = await choose('Open WebUI — что сделать:', [
    'Экспортировать чаты для Open WebUI',
    'Импортировать чаты из файла Open WebUI',
    'Назад',
  ])
  if (choice === 0) {
    await exportToOpenWebUI(data, outDir ?? join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`))
    await pause()
    return
  }
  if (choice === 1) {
    const path = await askText('Путь к файлу экспорта Open WebUI (JSON)')
    if (!path) return
    await importFromOpenWebUI(data, path)
    await pause()
  }
}
