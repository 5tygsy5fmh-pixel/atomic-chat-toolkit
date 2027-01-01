/**
 * GPU speed benchmark on the user's own models: load a chosen model through
 * Ollama or another OpenAI-compatible endpoint (llama-server / Atomic Chat),
 * measure tokens per second and time-to-first-token on the same prompt, run
 * several models back to back for comparison, and append every run to a CSV.
 */
import { existsSync } from 'node:fs'
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { choose, askText, pause } from './ui.mjs'
import { probePort } from './util.mjs'
import { readConfig } from './reminder.mjs'
import { listModelsOn } from './bench-list.mjs'

export const DEFAULT_PROMPT = 'Напиши короткий абзац (5–7 предложений) о том, зачем нужен локальный ИИ на своём компьютере.'

/** Endpoints the benchmark can drive. */
const ENDPOINTS = [
  { label: 'Ollama (localhost:11434)', base: 'http://localhost:11434/v1', name: 'Ollama' },
  { label: 'Atomic Chat (localhost:1337)', base: 'http://localhost:1337/v1', name: 'Atomic Chat' },
  { label: 'Другой OpenAI-совместимый endpoint', base: null, name: 'custom' },
]

/** The endpoint picker shared by the benchmark, the comparison and the chains. */
export async function pickEndpoint() {
  const kind = await choose('На каком endpoint:', ENDPOINTS.map((e) => ({ label: e.label })))
  if (kind < 0) return null
  const endpoint = ENDPOINTS[kind]
  let base = endpoint.base
  if (!base) {
    base = (await askText('Базовый адрес OpenAI-совместимого API', 'http://localhost:8080/v1')).replace(/\/+$/, '')
  }
  if (endpoint.name === 'Ollama' && !(await ensureOllamaServing())) {
    console.log('Ollama не отвечает на :11434 даже после запуска — выполните `ollama serve` и повторите.')
    return null
  }
  return { base, name: endpoint.name }
}

/** One plain (non-streaming) chat call with timing and token counts. */
export async function chatOnce(base, model, messages, maxTokens = 512) {
  const started = performance.now()
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, temperature: 0.7, max_tokens: maxTokens }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status} ${text.slice(0, 160)}`)
  }
  const body = await res.json()
  const content = body?.choices?.[0]?.message?.content ?? ''
  return {
    content,
    duration: (performance.now() - started) / 1000,
    tokens: body?.usage?.completion_tokens ?? (content ? Math.max(1, Math.round(content.length / 4)) : 0),
    promptTokens: body?.usage?.prompt_tokens ?? null,
  }
}

/** Make sure the Ollama server is up; start it detached when it is not. */
export async function ensureOllamaServing() {
  let probe = await probePort(11434)
  if (probe.open) return true
  try {
    const { spawn } = await import('node:child_process')
    spawn('ollama', ['serve'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  } catch {
    return false
  }
  for (let attempt = 0; attempt < 12; attempt += 1) {
    probe = await probePort(11434)
    if (probe.open) return true
    await new Promise((resolve) => setTimeout(resolve, 600))
  }
  return false
}

/** One measured run: stream the completion, time the first content chunk (TTFT),
 * count content chunks as tokens and use the exact count when the server
 * reports usage in the final chunk.
 */
export async function benchOnce(base, model, prompt, maxTokens) {
  const started = performance.now()
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: true, max_tokens: maxTokens, temperature: 0 }),
  })
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status} ${text.slice(0, 120)}`)
  }
  let ttft = null
  let chunks = 0
  let completionTokens = null
  let promptTokens = null
  let contentChars = 0
  let buffer = ''
  const decoder = new TextDecoder()
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (payload === '[DONE]') continue
      let parsed
      try {
        parsed = JSON.parse(payload)
      } catch {
        continue
      }
      const delta = parsed?.choices?.[0]?.delta?.content
      if (typeof delta === 'string' && delta.length > 0) {
        if (ttft === null) ttft = (performance.now() - started) / 1000
        chunks += 1
        contentChars += delta.length
      }
      if (parsed?.usage?.completion_tokens != null) completionTokens = parsed.usage.completion_tokens
      if (parsed?.usage?.prompt_tokens != null) promptTokens = parsed.usage.prompt_tokens
    }
  }
  const duration = (performance.now() - started) / 1000
  const tokens = completionTokens ?? chunks
  if (tokens === 0) throw new Error('модель не выдала ни одного токена')
  return {
    ttft: ttft ?? duration,
    tokens,
    completionTokens,
    promptTokens,
    contentChars,
    duration,
    tokensPerSec: tokens / duration,
  }
}

/** Run the same prompt on every chosen model, one by one. */
async function benchAll(base, label, targets, prompt, maxTokens) {
  const results = []
  for (const model of targets) {
    console.log(`[МЕРЯЮ] ${model} …`)
    try {
      const result = await benchOnce(base, model, prompt, maxTokens)
      results.push({ model, ok: true, ...result })
      console.log(
        `        готово: ${result.tokensPerSec.toFixed(1)} ток/с, ` +
          `первый токен через ${result.ttft.toFixed(2)} с, ${result.tokens} токенов за ${result.duration.toFixed(1)} с`
      )
    } catch (error) {
      results.push({ model, ok: false, error: error.message })
      console.log(`        [ОШИБКА] ${error.message}`)
      console.log('        Подсказка: модель может не влезать в 8 ГБ VRAM целиком — часть уйдёт в RAM, это медленнее.')
    }
  }
  return { label, results }
}

function printComparison(runs) {
  console.log('')
  console.log('── Сравнение (быстрее сверху) ──')
  const rows = runs.filter((r) => r.ok).sort((a, b) => b.tokensPerSec - a.tokensPerSec)
  if (rows.length > 0) {
    console.log(`  ${'Модель'.padEnd(44)}  ток/с    1-й токен  токенов`)
    for (const r of rows) {
      console.log(`  ${r.model.slice(0, 44).padEnd(44)}  ${r.tokensPerSec.toFixed(1).padStart(6)}  ${r.ttft.toFixed(2).padStart(8)} с  ${r.tokens}`)
    }
  }
  for (const r of runs.filter((x) => !x.ok)) {
    console.log(`  [ОШИБКА] ${r.model}: ${r.error}`)
  }
}

const CSV_HEADER = 'date,endpoint,model,ttft_s,completion_tokens,tokens_per_s,duration_s,content_chars,prompt_tokens'

/** Append benchmark rows to the shared CSV, creating it with a header when new. */
export async function saveCsv(file, label, results) {
  const lines = []
  for (const r of results) {
    if (!r.ok) {
      lines.push(`${new Date().toISOString()},${label},${r.model},,,ERROR: ${String(r.error).replace(/[,\n]/g, ' ')}`)
      continue
    }
    lines.push(
      [
        new Date().toISOString(),
        label,
        r.model,
        r.ttft.toFixed(3),
        r.tokens,
        r.tokensPerSec.toFixed(2),
        r.duration.toFixed(2),
        r.contentChars,
        r.promptTokens ?? '',
      ].join(',')
    )
  }
  if (!existsSync(file)) await writeFile(file, `${CSV_HEADER}\n`)
  await appendFile(file, `${lines.join('\n')}\n`)
  return file
}

/** The benchmark menu. */
export async function benchMenu(data) {
  if (data) {
    try {
      const config = await readConfig(data)
      const record = config.bench_schedule
      if (record?.model) {
        const { slowdownVerdict } = await import('./bench-schedule.mjs')
        const verdict = await slowdownVerdict(join(record.csv_dir, 'atct-benchmarks.csv'), record.model)
        if (verdict) console.log(verdict.message)
      }
    } catch {
      /* the slowdown hint must never break the menu */
    }
  }
  const endpoint = await pickEndpoint()
  if (!endpoint) return
  const base = endpoint.base

  console.log(`Читаю список моделей: ${base}/models …`)
  let ids
  try {
    ids = await listModelsOn(base)
  } catch (error) {
    console.log(`[ОШИБКА] ${error.message} — проверьте, что сервер запущен и модель загружена.`)
    await pause()
    return
  }

  const targets = []
  for (;;) {
    const pick = await choose(
      `Модели для сравнения (${targets.length} выбрано):`,
      [...targets.map((t) => ({ label: `✓ ${t}` })), ...ids.filter((id) => !targets.includes(id)).map((id) => ({ label: id })), { label: '▶ Готово — начать замер' }],
    )
    if (pick < targets.length && pick >= 0 && targets.length > 0) {
      targets.splice(pick, 1)
      continue
    }
    if (pick === targets.length + ids.filter((id) => !targets.includes(id)).length) break
    const remaining = ids.filter((id) => !targets.includes(id))
    const chosen = remaining[pick - targets.length]
    if (chosen) targets.push(chosen)
    if (targets.length >= 6) {
      console.log('Максимум 6 моделей за один прогон — начинаем.')
      break
    }
  }
  if (targets.length === 0) {
    console.log('Не выбрано ни одной модели.')
    await pause()
    return
  }

  const prompt = await askText('Промпт (одинаковый для всех)', DEFAULT_PROMPT)
  const maxTokens = Number((await askText('Лимит токенов ответа', '200'))) || 200

  console.log('')
  console.log('Замеряю. Первая модель обычно медленнее — это прогрев (загрузка весов в VRAM).')
  const run = await benchAll(base, endpoint.name, targets, prompt, maxTokens)
  printComparison(run.results)

  const file = join(process.cwd(), 'atct-benchmarks.csv')
  await saveCsv(file, endpoint.name, run.results)
  console.log('')
  console.log(`Результаты дописаны в ${file} — прогоняйте замеры после смены квантования или драйвера и сравнивайте по CSV.`)
  await pause()
}
