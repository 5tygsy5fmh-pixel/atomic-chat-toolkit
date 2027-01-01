/**
 * The local servers block: Atomic Chat (:1337) and Ollama (:11434). Reads the
 * server state file for port/prefix/API key, lists served models, can launch the
 * Atomic Chat app when the server is down, and prints the paste-ready summary
 * the wizard finishes with.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { probePort, readJsonSafe } from './util.mjs'
import { choose, askText } from './ui.mjs'

/** Read `<data>/local-api-server.json` defensively: port, prefix and any API key field. */
export async function readServerState(data) {
  const res = await readJsonSafe(data.serverStateFile)
  if (!res.ok || !res.value || typeof res.value !== 'object') return null
  const state = res.value
  const keyField = Object.keys(state).find(
    (field) => /api[_-]?key/i.test(field) && typeof state[field] === 'string' && state[field].length > 0
  )
  const port = Number(state.port) > 0 ? Number(state.port) : 1337
  const prefix = typeof state.prefix === 'string' ? state.prefix.replace(/^\/+|\/+$/g, '') : ''
  return {
    port,
    prefix,
    apiKey: keyField ? state[keyField] : null,
    keyField,
    requiresApiKey: Boolean(keyField),
    fields: Object.keys(state),
  }
}

/** GET /v1/models with an optional bearer key. */
export async function fetchModels(base, apiKey = null) {
  try {
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
    const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(5000) })
    if (!res.ok) return { ok: false, status: res.status }
    const body = await res.json()
    return { ok: true, models: (body?.data ?? []).map((m) => m?.id).filter((id) => typeof id === 'string') }
  } catch (error) {
    return { ok: false, status: 0, error: error.message }
  }
}

/** Try to start the Atomic Chat desktop app from the usual install paths. */
export async function tryLaunchAtomicChat() {
  const local = process.env.LOCALAPPDATA ?? ''
  const candidates = [
    local ? join(local, 'Programs', 'Atomic Chat', 'Atomic Chat.exe') : null,
    local ? join(local, 'Programs', 'atomic-chat', 'Atomic Chat.exe') : null,
    'C:\\Program Files\\Atomic Chat\\Atomic Chat.exe',
    'C:\\Program Files\\atomic-chat\\Atomic Chat.exe',
    '/Applications/Atomic Chat.app',
  ].filter(Boolean)
  const exe = candidates.find((path) => existsSync(path))
  if (!exe) return { launched: false, found: false }
  try {
    spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    return { launched: true, found: true, exe }
  } catch {
    return { launched: false, found: true, exe }
  }
}

/** The paste-ready summary of both local servers. */
export async function printServersSummary(data, { leftInAtomic = [], importedCount = null, ollamaNames = null } = {}) {
  console.log('=== ЛОКАЛЬНЫЕ СЕРВЕРЫ ===')

  // Atomic Chat.
  const state = await readServerState(data)
  const port = state?.port ?? 1337
  const base = state?.prefix ? `http://127.0.0.1:${port}/${state.prefix}/v1` : `http://127.0.0.1:${port}/v1`
  const key = state?.apiKey ?? null
  const probe = await probePort(port)
  let atomicModels = null
  if (probe.healthy) {
    const res = await fetchModels(base, key)
    atomicModels = res.ok ? res.models : null
  }
  console.log(`[Atomic Chat] (рекомендуется для видео и мультимодальных моделей)`)
  console.log(`URL: ${base}`)
  console.log(`API Key: ${key ? key : '(не требуется)'}`)
  console.log(`Модели: ${atomicModels && atomicModels.length > 0 ? atomicModels.join(', ') : 'сервер не отвечает — запустите приложение и загрузите модель'}`)

  // Ollama.
  const ollama = await probePort(11434)
  let ollamaModels = ollamaNames
  if (!Array.isArray(ollamaModels) && ollama.healthy) {
    const res = await fetchModels('http://localhost:11434/v1')
    ollamaModels = res.ok ? res.models : null
  }
  console.log(`[Ollama] (для текста и кода)`)
  console.log(`URL: http://localhost:11434/v1`)
  console.log(`API Key: (не требуется)`)
  console.log(`Модели: ${Array.isArray(ollamaModels) && ollamaModels.length > 0 ? ollamaModels.join(', ') : ollama.healthy ? '(в Ollama нет моделей)' : 'не запущен — ollama serve'}`)

  if (importedCount !== null) console.log(`Перенесено в Ollama: ${importedCount}`)
  if (leftInAtomic.length > 0) {
    console.log(`Оставлено в Atomic Chat (несовместимо с Ollama): ${leftInAtomic.length} (${leftInAtomic.join(', ')})`)
    console.log('Эти модели полностью работают через URL Atomic Chat выше.')
  }
  console.log('===')

  return { atomicUrl: base, atomicKey: key, ollamaUrl: 'http://localhost:11434/v1' }
}

/** Offer to launch the app and wait until the user loads a model (server on). */
export async function ensureAtomicServerUp(data, { ask = true } = {}) {
  let probe = await probePort(1337)
  if (probe.open) return true
  const launch = await tryLaunchAtomicChat()
  if (launch.launched) {
    console.log('Atomic Chat запущен.')
  } else if (launch.found) {
    console.log('Приложение найдено, но не запустилось — откройте его вручную.')
  } else {
    console.log('Приложение Atomic Chat не найдено в стандартных путях — откройте его вручную.')
  }
  console.log('ВАЖНО: локальный сервер включается, когда в приложении загружена модель.')
  if (!ask) return false
  await askText('Загрузите в Atomic Chat любую модель и нажмите Enter')
  for (let attempt = 0; attempt < 5; attempt += 1) {
    probe = await probePort(1337)
    if (probe.open) return true
    await new Promise((resolve) => setTimeout(resolve, 800))
  }
  return false
}
