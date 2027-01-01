/**
 * Long memory: the AI runs on the GPU, the history lives on disk or the connected
 * phone. Honest physics first: a model's context is limited by the VRAM reserved
 * for the KV cache, not by where chats are stored — so this button does not
 * "extend" the context. It gives memory without VRAM: a full history archive at
 * the chosen location plus an auto-refreshed memory file (a digest of the recent
 * chats) that gets pasted into the context as the system prompt. Separately, the
 * recipes that DO grow the real context: KV-cache quantization and MoE layers
 * offloaded to regular RAM, with ready flags for an 8 GB card.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { walk } from './util.mjs'
import { readConfig } from './reminder.mjs'
import { findChats } from './chats.mjs'
import { choose, askText, pause } from './ui.mjs'

/** Where the chats currently live (the chat-location record, else the data folder). */
async function chatsRoot(data) {
  const config = await readConfig(data)
  const record = config.chat_location
  return record?.target ?? dirname(data.root)
}

/** The archive folder the user picked (remembered between runs). */
async function archiveDir(data) {
  const config = await readConfig(data)
  return config.long_memory?.archive ?? join(await chatsRoot(data), 'atomic-chat-history')
}

async function saveArchiveDir(data, dir) {
  const config = await readConfig(data)
  config.long_memory = { ...(config.long_memory ?? {}), archive: dir, updated_at: new Date().toISOString() }
  const { saveConfig } = await import('./reminder.mjs')
  await saveConfig(data, config)
}

/** Full copy of the chats into the archive, keeping the relative structure. */
async function buildArchive(data, archive) {
  const chats = await findChats(data)
  let copied = 0
  for (const chat of chats) {
    const target = join(archive, chat.root, chat.rel)
    await mkdir(dirname(target), { recursive: true })
    try {
      await copyFile(chat.path, target)
      copied += 1
    } catch {
      /* unreadable file — skip */
    }
  }
  return { chats: chats.length, copied }
}

/** Thread key from a chat record: the folder it lives in. */
function threadKey(chat) {
  return chat.rel.includes('/') ? chat.rel.slice(0, chat.rel.lastIndexOf('/')) : chat.root
}

/** Collect {role, content} pairs anywhere in a document. */
function extractMessages(value, out, depth = 0) {
  if (depth > 6 || !value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) extractMessages(item, out, depth + 1)
    return
  }
  const role = typeof value.role === 'string' ? value.role.toLowerCase() : null
  const content = typeof value.content === 'string' ? value.content : null
  if (role && content !== null) out.push({ role, content })
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') extractMessages(child, out, depth + 1)
  }
}

function cut(text, max = 120) {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

/**
 * The memory file: a digest of the recent chats — what each conversation was
 * about and where it ended. This is the "summary that goes into the context".
 */
async function buildMemoryFile(data, archive, { keepThreads = 30 } = {}) {
  const chats = await findChats(data)
  const groups = new Map()
  for (const chat of [...chats].sort((a, b) => a.rel.localeCompare(b.rel))) {
    const text = await readFile(chat.path, 'utf8').catch(() => null)
    if (text === null) continue
    let doc
    try {
      doc = JSON.parse(text)
    } catch {
      continue
    }
    const key = threadKey(chat)
    const group = groups.get(key) ?? { messages: [], titleHints: [] }
    extractMessages(doc, group.messages)
    const title = typeof doc?.title === 'string' ? doc.title : typeof doc?.name === 'string' ? doc.name : null
    if (title) group.titleHints.push(title)
    groups.set(key, group)
  }

  const lines = [
    '# Память чатов',
    `Обновлено: ${new Date().toISOString()}`,
    'Это указатель последних разговоров пользователя. Опирайтесь на него, когда',
    'пользователь ссылается на прошлые разговоры; подробности — в архиве истории.',
    '',
  ]
  const recent = [...groups.entries()].slice(-keepThreads)
  for (const [key, group] of recent) {
    if (group.messages.length === 0) continue
    const userMessages = group.messages.filter((m) => m.role === 'user' && m.content.trim() !== '')
    const first = userMessages[0]?.content ?? ''
    const last = userMessages[userMessages.length - 1]?.content ?? ''
    lines.push(`## ${key} — ${group.messages.length} сообщений`)
    if (group.titleHints[0]) lines.push(`Название: ${cut(group.titleHints[0], 80)}`)
    if (first) lines.push(`Началось с: ${cut(first)}`)
    if (last && userMessages.length > 1) lines.push(`Последний запрос: ${cut(last)}`)
    lines.push('')
  }

  const file = join(archive, 'MEMORY.md')
  await mkdir(archive, { recursive: true })
  await writeFile(file, `${lines.join('\n')}\n`)
  const size = (await stat(file)).size
  return { file, threads: recent.length, size }
}

function contextRecipes() {
  console.log([
    'Рецепты РЕАЛЬНОГО роста контекста (это про VRAM, а не про место хранения):',
    '',
    '  1. Квантование KV-кэша — тот же контекст занимает в 2–4 раза меньше VRAM.',
    '     Ollama (переменные окружения перед запуском):',
    '       set OLLAMA_FLASH_ATTENTION=1',
    '       set OLLAMA_KV_CACHE_TYPE=q8_0     (или q4_0 — ещё вдвое меньше, чуть ниже точность)',
    '     llama-server (в Atomic Chat это поле аргументов llama.cpp):',
    '       --flash-attn on  --cache-type-k q8_0  --cache-type-v q8_0',
    '',
    '  2. Выгрузка MoE-слоёв в обычную RAM — экспертные слои живут на CPU,',
    '     внимания и KV-кэш остаются на видеокарте. Для MoE-моделей (Qwen/Mixtral/DeepSeek):',
    '       llama-server … --n-gpu-layers 99 --n-cpu-moe 20',
    '     Число 20 подберите под 8 ГБ: уменьшайте, пока модель влезает и скорость устраивает.',
    '     Вариант тем же смыслом: --override-tensor "exps=CPU".',
    '',
    '  3. Держите контекст реалистичным для 8 ГБ: модели до ~14B при q4 + q8_0 KV',
    '     спокойно тянут 8–16К токенов; больше — только с пунктами выше или меньшей моделью.',
    '',
    '  4. Эта кнопка добавляет то, чего VRAM не даёт: память о старых разговорах —',
    '     через файл памяти в системном промпте, бесплатно для видеокарты.',
  ].join('\n'))
}

/** The long-memory menu. */
export async function longMemoryMenu(data) {
  for (;;) {
    const archive = await archiveDir(data)
    const memoryPath = join(archive, 'MEMORY.md')
    const hasMemory = existsSync(memoryPath)
    console.log('')
    console.log(`Архив истории: ${archive}`)
    console.log(`Файл памяти:   ${memoryPath}${hasMemory ? ' (готов)' : ' (ещё не создан)'}`)

    const choice = await choose('Долгая память:', [
      'Собрать архив полной истории в выбранном месте',
      'Обновить файл памяти (саммари последних чатов)',
      'Сменить место архива (диск компьютера или телефон)',
      'Рецепты реального роста контекста (VRAM)',
      'Назад',
    ])
    if (choice === 0) {
      const result = await buildArchive(data, archive)
      console.log(`Архив обновлён: найдено файлов чатов — ${result.chats}, скопировано — ${result.copied}.`)
      await pause()
      continue
    }
    if (choice === 1) {
      const result = await buildMemoryFile(data, archive)
      console.log(`Файл памяти обновлён: ${result.file}`)
      console.log(`Покрыто последних тредов: ${result.threads}, размер: ${(result.size / 1024).toFixed(1)} КБ.`)
      console.log('Как пользоваться: вставьте содержимое файла в системный промпт ассистента')
      console.log('(или приложите файл к чату) — модель «вспомнит» прошлое без расхода VRAM.')
      console.log('Обновляйте этот пункт после важных разговоров — он пересобирает саммари заново.')
      await pause()
      continue
    }
    if (choice === 2) {
      const suggested = await chatsRoot(data)
      console.log('Где хранить архив (архив — это обычная папка файлов; телефон должен быть')
      console.log('смонтирован как диск, напрямую в /sdcard по adb писать нельзя).')
      const next = await askText('Путь к архиву', suggested)
      if (next) {
        await saveArchiveDir(data, next)
        console.log(`Архив теперь: ${next}`)
      }
      await pause()
      continue
    }
    if (choice === 3) {
      contextRecipes()
      await pause()
      continue
    }
    return
  }
}
