/**
 * Chat integrity check for right after an Atomic Chat update: every chat file is
 * parsed and checked against the current schema shape (valid JSON, role/message
 * fields somewhere inside). Suspicious files are listed with paths, and their
 * copies can be moved to a quarantine folder before the app rewrites them.
 */
import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { findChats } from './chats.mjs'
import { choose } from './ui.mjs'

/** A document "reads by the current schema" when role+content pairs (or a messages list) are found anywhere. */
function looksReadable(doc) {
  const scan = (value, depth = 0) => {
    if (depth > 5 || !value || typeof value !== 'object') return false
    if (Array.isArray(value)) return value.some((item) => scan(item, depth + 1))
    const keys = Object.keys(value)
    if (keys.includes('role') && keys.includes('content')) return true
    if (keys.includes('messages') || keys.includes('msgs')) {
      const messages = value.messages ?? value.msgs
      if (typeof messages === 'string') return true
      if (Array.isArray(messages) && messages.some((m) => scan(m, depth + 1))) return true
    }
    return Object.values(value).some((child) => scan(child, depth + 1))
  }
  return scan(doc)
}

/** Verdict for one chat file: null when it reads fine, a reason when not. */
async function inspectChat(chat) {
  const { readFile } = await import('node:fs/promises')
  let text
  try {
    text = await readFile(chat.path, 'utf8')
  } catch (error) {
    return `файл не читается: ${error.message}`
  }
  if (text.trim() === '') return 'пустой файл'
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    return 'JSON не читается (обрыв или битая кодировка)'
  }
  if (!looksReadable(doc)) return 'схема не распознана — нет полей роли/сообщений'
  return null
}

export async function checkChats(data) {
  console.log('Проверяю файлы чатов по текущей схеме (JSON читается, есть роль и сообщения)…')
  const chats = await findChats(data)
  if (chats.length === 0) {
    console.log('Чатов в папке данных не найдено — проверять нечего.')
    return
  }
  const suspicious = []
  for (const chat of chats) {
    const reason = await inspectChat(chat)
    if (reason) suspicious.push({ chat, reason })
  }
  console.log(`Проверено файлов: ${chats.length}, подозрительных: ${suspicious.length}.`)
  for (const { chat, reason } of suspicious) {
    console.log(`[ПЛОХО] ${chat.root}/${chat.rel}`)
    console.log(`        ${chat.path}`)
    console.log(`        причина: ${reason}`)
  }
  if (suspicious.length === 0) {
    console.log('Все чаты читаются текущей схемой — обновление ничего не сломало.')
    return
  }

  const quarantine = join(dirname(data.root), `chat-quarantine-${new Date().toISOString().slice(0, 10)}`)
  const go = await choose(`Забрать копии подозрительных файлов в папку ${quarantine} (до того, как приложение их перезапишет)?`, [
    'Да, скопировать',
    'Нет, только показать',
  ])
  if (go !== 0) return
  let copied = 0
  for (const { chat } of suspicious) {
    const target = join(quarantine, chat.root, chat.rel)
    try {
      await mkdir(dirname(target), { recursive: true })
      await copyFile(chat.path, target)
      copied += 1
    } catch (error) {
      console.log(`[ОШИБКА] ${chat.rel}: ${error.message}`)
    }
  }
  console.log(`Скопировано: ${copied}/${suspicious.length} → ${quarantine}`)
  console.log('Оригиналы не тронуты; восстановить можно командой import, указав эту папку как бандл (раздел chats).')
}
