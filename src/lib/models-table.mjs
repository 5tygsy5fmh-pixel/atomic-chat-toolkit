/**
 * The model registry as a table: engine, size, architecture, file status, with a
 * name search, the filters «только GGUF», «только битые», «больше 10 ГБ», and the
 * actions that make sense from the table — delete a broken model or open its folder.
 */
import { rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { choose, askText, pause } from './ui.mjs'
import { listModels } from './models.mjs'
import { humanSize } from './util.mjs'

const BIG_BYTES = 10 * 1024 * 1024 * 1024 // «больше 10 ГБ»

/** Whether every file `model.yml` declares exists. */
async function declaredMissingCount(data, model) {
  let missing = 0
  for (const declared of model.declaredFiles) {
    if (!declared.path) continue
    const absolute = declared.path.match(/^([a-zA-Z]:)?[\\/]/)
    const p = absolute ? declared.path : join(data.root, declared.path)
    if (!existsSync(p)) missing += 1
  }
  return missing
}

/** One-line verdict about the model's files. */
async function statusOf(data, model) {
  const missing = await declaredMissingCount(data, model)
  if (missing > 0) return `БИТАЯ (нет ${missing} файл(ов) из model.yml)`
  if (model.kind === 'gguf' && !model.files.some((f) => f.gguf === true)) {
    return 'БИТАЯ (нет читаемого GGUF)'
  }
  if (model.files.some((f) => f.gguf === false)) {
    return 'БИТАЯ (битый заголовок GGUF)'
  }
  const partial = model.files.filter((f) => f.partial).length
  if (partial > 0) return `НЕДОКАЧАНА (${partial} файл(ов) не готово)`
  return 'OK'
}

function isBroken(status) {
  return status.startsWith('БИТАЯ')
}

function architecture(model) {
  const raw = model.keys?.architectures
  if (typeof raw !== 'string' || raw === '') return '—'
  return raw.replace(/^\[|\]$/g, '').split(',')[0].trim() || '—'
}

function applyFilters(models, statuses, filters) {
  const search = filters.search.trim().toLowerCase()
  return models
    .map((model, i) => ({ model, status: statuses[i] }))
    .filter(({ model, status }) => {
      if (search && !model.id.toLowerCase().includes(search)) return false
      if (filters.gguf && model.kind !== 'gguf') return false
      if (filters.broken && !isBroken(status)) return false
      if (filters.big) {
        const size = model.files.reduce((sum, f) => sum + f.size, 0)
        if (size <= BIG_BYTES) return false
      }
      return true
    })
}

function printTable(rows) {
  if (rows.length === 0) {
    console.log('Под фильтры ничего не попало.')
    return
  }
  const width = 52
  console.log(`  #  ${'Модель'.padEnd(width)}  Движок    Размер     Архитектура        Статус`)
  console.log(`  ─${'─'.repeat(width + 2)}─┬─────────┬──────────┬──────────────────┴────────────────────`)
  rows.forEach(({ model, status }, i) => {
    const size = model.files.reduce((sum, f) => sum + f.size, 0)
    const id = model.id.length > width ? `${model.id.slice(0, width - 1)}…` : model.id
    console.log(
      `  ${String(i + 1).padStart(2)}  ${id.padEnd(width)}  ${model.kind.padEnd(8)}  ${humanSize(size).padEnd(8)}  ${architecture(model).slice(0, 18).padEnd(18)}  ${status}`
    )
  })
  console.log(`  Всего: ${rows.length} модель(ей).`)
}

function openFolder(dir) {
  try {
    const command = process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open'
    spawn(command, [dir], { detached: true, stdio: 'ignore' }).unref()
    console.log(`Открыл папку: ${dir}`)
  } catch (error) {
    console.log(`Не получилось открыть папку (${error.message}) — она вот: ${dir}`)
  }
}

/** Delete one model from disk, with a confirmation and a size report. */
async function deleteModel(model, status) {
  const size = model.files.reduce((sum, f) => sum + f.size, 0)
  console.log(`Модель: ${model.id} (${humanSize(size)}) — статус: ${status}`)
  if (!isBroken(status)) {
    console.log('ВНИМАНИЕ: модель не битая — удаление уберёт рабочие файлы.')
  }
  const go = await choose('Удалить модель с диска? (_atomic Chat при следующем запуске просто перестанет её видеть)', ['Удалить', 'Отмена'])
  if (go !== 0) {
    console.log('Отменено.')
    return
  }
  try {
    await rm(model.dir, { recursive: true, force: true })
    console.log(`Удалено: ${model.dir} (освобождено ${humanSize(size)}). Перезапустите Atomic Chat.`)
  } catch (error) {
    console.log(`[ОШИБКА] ${error.message} — закройте Atomic Chat и попробуйте ещё раз.`)
  }
}

/** The table menu, used by the main menu and by the `models` command. */
export async function modelsTableMenu(data) {
  const filters = { search: '', gguf: false, broken: false, big: false }
  for (;;) {
    const models = await listModels(data)
    const statuses = []
    for (const model of models) statuses.push(await statusOf(data, model))
    const rows = applyFilters(models, statuses, filters)
    console.log('')
    console.log(`Таблица моделей — поиск: «${filters.search || 'нет'}», фильтры: ` +
      [
        filters.gguf ? 'только GGUF' : null,
        filters.broken ? 'только битые' : null,
        filters.big ? 'больше 10 ГБ' : null,
      ].filter(Boolean).join(', ') || 'нет')
    printTable(rows)

    const choice = await choose('Что сделать:', [
      'Поиск по имени',
      'Фильтры: только GGUF / только битые / больше 10 ГБ',
      'Действие с моделью (удалить / открыть папку)',
      'Обновить таблицу',
      'Назад',
    ])
    if (choice === 0) {
      filters.search = await askText('Часть имени модели (пусто — без поиска)', '')
      continue
    }
    if (choice === 1) {
      const filter = await choose('Какой фильтр переключить:', [
        `${filters.gguf ? '[вкл] ' : '[   ] '}только GGUF`,
        `${filters.broken ? '[вкл] ' : '[   ] '}только битые`,
        `${filters.big ? '[вкл] ' : '[   ] '}больше 10 ГБ`,
        'Сбросить все фильтры и поиск',
        'Назад',
      ])
      if (filter === 0) filters.gguf = !filters.gguf
      else if (filter === 1) filters.broken = !filters.broken
      else if (filter === 2) filters.big = !filters.big
      else if (filter === 3) {
        filters.gguf = false
        filters.broken = false
        filters.big = false
        filters.search = ''
      }
      continue
    }
    if (choice === 2) {
      if (rows.length === 0) {
        console.log('Сначала сузьте или снимите фильтры — таблица пуста.')
        await pause()
        continue
      }
      const pick = await choose('Какая модель?', rows.map(({ model, status }, i) => ({ label: model.id, hint: status })))
      if (pick < 0) continue
      const { model, status } = rows[pick]
      const action = await choose(`Модель «${model.id}» (${model.dir}):`, [
        'Открыть её папку',
        'Удалить модель с диска',
        'Назад',
      ])
      if (action === 0) openFolder(model.dir)
      else if (action === 1) await deleteModel(model, status)
      await pause()
      continue
    }
    if (choice === 3) continue
    return
  }
}
