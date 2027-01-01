/**
 * Disk usage report and cleanup: space by category (registry models, engine
 * caches, backend builds, image/video galleries), interrupted downloads, and the
 * safe actions on top — move the model archive to the connected phone, remove
 * Ollama ↔ Atomic Chat duplicates, purge interrupted downloads.
 */
import { rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { choose, pause } from './ui.mjs'
import { humanSize, walk, run } from './util.mjs'
import { listModels } from './models.mjs'
import { safeName } from './ollama.mjs'
import { modelFlow } from './phone.mjs'

const ENGINES = ['llamacpp', 'llamacpp-upstream', 'atomic-prism', 'atomic-engine', 'mlx']

const PARTIAL_EXTS = ['.part', '.tmp', '.unfinished', '.url']

async function dirSize(dir, { maxDepth = 8 } = {}) {
  if (!existsSync(dir)) return { bytes: 0, files: 0 }
  const entries = await walk(dir, { maxDepth, skip: new Set() })
  let bytes = 0
  let files = 0
  for (const entry of entries) {
    if (entry.dir) continue
    bytes += entry.size
    files += 1
  }
  return { bytes, files }
}

/** Interrupted downloads anywhere in the model trees. */
async function partialFiles(data) {
  const out = []
  for (const dir of [data.modelsDir, data.mlxModelsDir, data.diffusionModelsDir, data.audioModelsDir]) {
    const entries = await walk(dir, { maxDepth: 8 })
    for (const entry of entries) {
      if (entry.dir) continue
      if (PARTIAL_EXTS.some((ext) => entry.rel.toLowerCase().endsWith(ext))) out.push(entry)
    }
  }
  return out
}

/** Registry models whose GGUF is also imported into Ollama — stored twice. */
async function duplicates(data) {
  const models = await listModels(data)
  const list = await run('ollama', ['list'])
  const ollama = new Map()
  for (const line of (list.stdout || '').split(/\r?\n/).slice(1)) {
    const columns = line.trim().split(/\s+/)
    if (columns.length >= 3) ollama.set(columns[0], columns[2] ?? '?')
  }
  const pairs = []
  for (const model of models) {
    if (model.kind !== 'gguf') continue
    if (!model.files.some((f) => f.gguf === true)) continue
    const name = safeName(model.id)
    if (ollama.has(name)) {
      pairs.push({
        name,
        registryId: model.id,
        registryBytes: model.files.reduce((sum, f) => sum + f.size, 0),
        registryDir: model.dir,
        ollamaSize: ollama.get(name),
      })
    }
  }
  return pairs
}

async function printReport(data) {
  console.log('Считаю занятое место…')
  const models = await listModels(data)
  const modelRows = models
    .map((m) => ({ id: m.id, bytes: m.files.reduce((sum, f) => sum + f.size, 0) }))
    .sort((a, b) => b.bytes - a.bytes)
  const modelsBytes = modelRows.reduce((sum, r) => sum + r.bytes, 0)

  const caches = await dirSize(join(data.coreDir, 'managed-runtimes', 'caches'))
  const backends = []
  for (const engine of ENGINES) {
    const dir = join(data.root, engine, 'backends')
    if (!existsSync(dir)) continue
    const entries = await walk(dir, { maxDepth: 6, skip: new Set() })
    for (const entry of entries) {
      if (!entry.dir || entry.depth !== 0) continue // one row per version folder
    }
    const versions = entries.filter((e) => e.dir && e.depth === 0)
    for (const version of versions) {
      const size = await dirSize(version.path)
      if (size.bytes > 0) backends.push({ engine, version: version.rel, ...size })
    }
  }
  const backendsBytes = backends.reduce((sum, b) => sum + b.bytes, 0)

  const galleries = []
  for (const [label, dir] of [
    ['Картинки', data.imagesDir],
    ['Видео', data.videosDir],
    ['Аудио', data.audiosDir],
  ]) {
    const size = await dirSize(dir)
    if (size.files > 0) galleries.push({ label, ...size })
  }

  const partial = await partialFiles(data)
  const partialBytes = partial.reduce((sum, p) => sum + p.size, 0)

  console.log('')
  console.log('── Модели реестра (по размеру) ──')
  if (modelRows.length === 0) console.log('  (пусто)')
  for (const row of modelRows) console.log(`  ${humanSize(row.bytes).padStart(9)}  ${row.id}`)
  console.log(`  Итого: ${humanSize(modelsBytes)}`)

  console.log('')
  console.log('── Кэши движков (managed-runtimes/caches) ──')
  console.log(`  ${humanSize(caches.bytes).padStart(9)}  (${caches.files} файл(ов))`)

  console.log('')
  console.log('── Сборки бэкендов ──')
  if (backends.length === 0) console.log('  (не установлены)')
  for (const b of backends) console.log(`  ${humanSize(b.bytes).padStart(9)}  ${b.engine} / ${b.version}`)
  console.log(`  Итого: ${humanSize(backendsBytes)}`)

  console.log('')
  console.log('── Галереи ──')
  if (galleries.length === 0) console.log('  (пусто)')
  for (const g of galleries) console.log(`  ${humanSize(g.bytes).padStart(9)}  ${g.label} (${g.files} файл(ов))`)

  console.log('')
  console.log('── Оборванные загрузки ──')
  console.log(`  ${partial.length} файл(ов), ${humanSize(partialBytes)}`)

  return { models, modelRows, partial, duplicates: await duplicates(data) }
}

async function purgePartial(partial) {
  if (partial.length === 0) {
    console.log('Оборванных загрузок нет.')
    return
  }
  const bytes = partial.reduce((sum, p) => sum + p.size, 0)
  console.log(`Найдено: ${partial.length} файл(ов), ${humanSize(bytes)} — включая недокачанные .part/.unfinished.`)
  const go = await choose('Удалить их все? (недокачанные придётся качать заново)', ['Удалить', 'Отмена'])
  if (go !== 0) return
  let freed = 0
  for (const file of partial) {
    try {
      freed += file.size
      await rm(file.path, { force: true })
    } catch {
      /* ignore */
    }
  }
  console.log(`Удалено, освобождено ${humanSize(freed)}.`)
}

async function dedupeFlow(pairs) {
  if (pairs.length === 0) {
    console.log('Дублей нет: ни одна GGUF-модель не хранится одновременно в Ollama и в реестре Atomic Chat.')
    return
  }
  console.log('Одни и те же модели лежат и в реестре Atomic Chat, и в Ollama (блобах):')
  pairs.forEach((p, i) => {
    console.log(`  ${i + 1}. ${p.name} — реестр: ${humanSize(p.registryBytes)}, Ollama: ${p.ollamaSize}`)
  })
  const pick = await choose('Какой дубль разобрать?', [
    ...pairs.map((p) => ({ label: p.name, hint: `${humanSize(p.registryBytes)} + ${p.ollamaSize}` })),
    { label: 'Отмена' },
  ])
  if (pick < 0 || pick === pairs.length) return
  const pair = pairs[pick]
  const side = await choose(`Что удалить у «${pair.name}»?`, [
    `Копию в Ollama (ollama rm ${pair.name}) — реестр Atomic Chat останется`,
    `Папку в Atomic Chat (${humanSize(pair.registryBytes)}) — Ollama останется`,
    'Отмена',
  ])
  if (side === 0) {
    const res = await run('ollama', ['rm', pair.name])
    console.log(res.code === 0 ? `Удалено из Ollama: ${pair.name}` : `[ОШИБКА] ${res.stderr.trim()}`)
    return
  }
  if (side === 1) {
    const confirm = await choose(`Удалить папку модели целиком (${humanSize(pair.registryBytes)})?`, ['Удалить', 'Отмена'])
    if (confirm !== 0) return
    try {
      await rm(pair.registryDir, { recursive: true, force: true })
      console.log(`Удалено: ${pair.registryDir}. Перезапустите Atomic Chat.`)
    } catch (error) {
      console.log(`[ОШИБКА] ${error.message} — закройте приложения, использующие папку.`)
    }
  }
}

/** The disk report menu. */
export async function diskReportMenu(data) {
  for (;;) {
    const report = await printReport(data)
    const choice = await choose('Что сделать с найденным:', [
      'Перенести модели на подключённый телефон',
      'Разобрать дубли Ollama ↔ Atomic Chat',
      'Вычистить оборванные загрузки',
      'Обновить отчёт',
      'Назад',
    ])
    if (choice === 0) {
      await modelFlow(data)
      await pause()
      continue
    }
    if (choice === 1) {
      await dedupeFlow(report.duplicates)
      await pause()
      continue
    }
    if (choice === 2) {
      await purgePartial(report.partial)
      await pause()
      continue
    }
    if (choice === 3) continue
    return
  }
}
