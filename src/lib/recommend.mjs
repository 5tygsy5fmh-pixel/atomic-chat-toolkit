/**
 * GPU-fit recommendations: the registry sorted by size (and by measured speed
 * from the benchmark CSV when it exists) into three buckets — fits the 8 GB VRAM
 * whole, runs with layers offloaded to RAM, better kept on the phone — each with
 * a ready-to-paste run line.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { choose, askText, pause } from './ui.mjs'
import { humanSize, run } from './util.mjs'
import { readConfig } from './reminder.mjs'
import { listModels, pickGguf } from './models.mjs'
import { safeName } from './ollama.mjs'

const VRAM_GB_DEFAULT = 8
const OVERHEAD_BYTES = 1 * 1024 ** 3 // запас на KV-кэш и прослойку

/** Latest measured tokens/s per model name from a benchmark CSV (empty when none). */
async function measuredSpeeds(csvFiles) {
  const speeds = new Map()
  for (const file of csvFiles) {
    if (!file || !existsSync(file)) continue
    let rows
    try {
      rows = (await readFile(file, 'utf8')).split(/\r?\n/).slice(1)
    } catch {
      continue
    }
    for (const line of rows) {
      const columns = line.split(',')
      if (columns.length < 6) continue
      const model = columns[2]
      if (!model || model === 'verdict') continue
      const tokensPerSecond = Number(columns[5])
      if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) continue
      speeds.set(model, { tokensPerSecond, date: columns[0] })
    }
  }
  return speeds
}

async function ollamaNames() {
  const list = await run('ollama', ['list'])
  return new Set(
    (list.stdout || '')
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim().split(/\s+/)[0])
      .filter(Boolean)
  )
}

export async function recommendMenu(data) {
  const config = await readConfig(data)
  const vramBytes = (Number(await askText('Сколько ГБ видеопамяти', String(VRAM_GB_DEFAULT))) || VRAM_GB_DEFAULT) * 1024 ** 3
  const budget = Math.max(0, vramBytes - OVERHEAD_BYTES)

  const csvCandidates = [
    config.bench_schedule?.csv_dir ? join(config.bench_schedule.csv_dir, 'atct-benchmarks.csv') : null,
    join(process.cwd(), 'atct-benchmarks.csv'),
  ]
  const speeds = await measuredSpeeds(csvCandidates)
  const inOllama = await ollamaNames()

  const models = await listModels(data)
  const rows = []
  for (const model of models) {
    if (model.kind !== 'gguf') continue
    const gguf = pickGguf(model)
    if (!gguf) continue
    const name = safeName(model.id)
    const speed = speeds.get(name)
    rows.push({ model, name, bytes: gguf.size, inOllama: inOllama.has(name), speed })
  }
  if (rows.length === 0) {
    console.log('В реестре нет GGUF-моделей — рекомендовать нечего.')
    await pause()
    return
  }

  const fits = rows.filter((r) => r.bytes <= budget)
  const offload = rows.filter((r) => r.bytes > budget && r.bytes <= vramBytes * 2)
  const archive = rows.filter((r) => r.bytes > vramBytes * 2)
  const speedNote = (r) => (r.speed ? ` — замер: ${r.speed.tokensPerSecond.toFixed(1)} ток/с` : '')

  console.log('')
  console.log(`Бюджет видеокарты: ${vramBytes / 1024 ** 3} ГБ, на веса моделей — ${humanSize(budget)} (остальное — KV-кэш и прослойка).`)
  console.log('')

  console.log('── Спокойно живёт на видеокарте целиком ──')
  if (fits.length === 0) console.log('  (никакая модель целиком не влезает)')
  for (const r of fits.sort((a, b) => b.bytes - a.bytes)) {
    console.log(`  ✓ ${r.name} (${humanSize(r.bytes)})${speedNote(r)}`)
    console.log(`      запуск: ${r.inOllama ? `ollama run ${r.name}` : 'сначала кнопка «Модели → на видеокарту», затем ollama run ' + r.name}`)
  }

  console.log('')
  console.log('── Пойдёт с выгрузкой части слоёв в обычную RAM ──')
  if (offload.length === 0) console.log('  (таких нет)')
  for (const r of offload.sort((a, b) => a.bytes - b.bytes)) {
    console.log(`  ~ ${r.name} (${humanSize(r.bytes)})${speedNote(r)}`)
    console.log(`      вариант A: ${r.inOllama ? `ollama run ${r.name} — Ollama сама выгрузит лишние слои в RAM` : 'сначала «Модели → на видеокарту», затем ollama run ' + r.name}`)
    console.log(`      вариант B (llama.cpp, тонкая настройка): llama-server -m "${ggufPath(r)}" -ngl 99 --n-cpu-moe 20 --ctx-size 8192`)
  }

  console.log('')
  console.log('── Лучше хранить на телефоне/диске ──')
  if (archive.length === 0) console.log('  (таких нет)')
  for (const r of archive.sort((a, b) => b.bytes - a.bytes)) {
    console.log(`  − ${r.name} (${humanSize(r.bytes)}) — в VRAM не поместится даже наполовину`)
    console.log(`      хранить: кнопка «Телефон: память» → «Модели: на телефон и обратно»`)
  }

  const nonGguf = models.filter((m) => m.kind !== 'gguf').length
  if (nonGguf > 0) {
    console.log('')
    console.log(`Не-GGUF моделей в реестре: ${nonGguf} — они работают только через свои движки Atomic Chat, в Ollama не переносятся.`)
  }
  await pause()
}

function ggufPath(row) {
  const gguf = pickGguf(row.model)
  return gguf?.path ?? `<путь к ${row.name}.gguf>`
}
