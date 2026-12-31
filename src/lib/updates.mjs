/**
 * Update checks against GitHub releases: the installed engine builds in the data
 * folder (llama.cpp variants, atomic-engine), the Atomic Chat app itself, and this
 * toolkit. Prints what is installed, what is fresh, links, and — for engines — the
 * ready update path inside the app.
 */
import { readdir, readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const UA = 'atomic-chat-toolkit'

/** Engines whose builds live in `<data>/<engine id>/backends/<version>/…`. */
const ENGINES = [
  { id: 'llamacpp', label: 'llama.cpp TurboQuant (встроенный форк)', repo: 'AtomicBot-ai/atomic-llama-cpp-turboquant' },
  { id: 'llamacpp-upstream', label: 'llama.cpp upstream', repo: 'ggml-org/llama.cpp' },
  { id: 'atomic-prism', label: 'PrismML llama.cpp (Bonsai)', repo: 'PrismML-Eng/llama.cpp' },
  { id: 'atomic-engine', label: 'atomic-engine', repo: 'AtomicBot-ai/atomic-engine' },
]

const APP_REPO = 'AtomicBot-ai/Atomic-Chat'
const TOOLKIT_REPO = '5tygsy5fmh-pixel/atomic-chat-toolkit'
const toolkitZipUrl = `https://github.com/${TOOLKIT_REPO}/releases/latest/download/atomic-chat-toolkit.zip`

function versionTokens(version) {
  return (version.match(/\d+/g) ?? []).map(Number)
}

/** Token-wise numeric comparison; false when equal or older. */
export function isNewer(remote, local) {
  const remoteTokens = versionTokens(remote)
  const localTokens = versionTokens(local)
  for (let i = 0; i < Math.max(remoteTokens.length, localTokens.length); i += 1) {
    const a = remoteTokens[i] ?? 0
    const b = localTokens[i] ?? 0
    if (a !== b) return a > b
  }
  return false
}

async function latestRelease(repo) {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return null
    const body = await res.json()
    if (!body?.tag_name) return null
    return { tag: String(body.tag_name), url: String(body.html_url ?? `https://github.com/${repo}/releases`), published: body.published_at ?? null }
  } catch {
    return null
  }
}

/** Installed build versions of one engine: the `<version>` folder names. */
export async function installedVersions(data, engineId) {
  try {
    const entries = await readdir(join(data.root, engineId, 'backends'), { withFileTypes: true })
    return entries.filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
}

/** The freshest version folder, compared token-wise. */
function newestVersion(versions) {
  if (versions.length === 0) return null
  return versions.reduce((best, v) => (isNewer(v, best) ? v : best), versions[0])
}

/** The app's own version, best effort: the newest core log names it. */
export async function appVersionFromLogs(data) {
  try {
    const logs = await readdir(data.logsDir)
    const files = logs.filter((f) => f.toLowerCase().endsWith('.log')).sort().reverse()
    for (const file of files.slice(0, 3)) {
      const text = await readFile(join(data.logsDir, file), 'utf8')
      const match = text.match(/atomic[ -]?chat[^\n]{0,40}?v?(\d+\.\d+\.\d+)/i)
      if (match) return match[1]
    }
  } catch {
    /* no logs — fall through */
  }
  return null
}

function toolkitVersion() {
  const path = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json')
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return typeof parsed?.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

export async function remoteToolkitVersion() {
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${TOOLKIT_REPO}/main/package.json`, {
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return null
    const body = await res.json()
    return typeof body?.version === 'string' ? body.version : null
  } catch {
    return null
  }
}

export async function runUpdates(data, options = {}) {
  console.log('Проверяю обновления на GitHub (releases)…')
  console.log('')

  // 1. Engines installed in the data folder.
  for (const engine of ENGINES) {
    const versions = await installedVersions(data, engine.id)
    if (versions.length === 0) {
      console.log(`[—]    ${engine.label}: не установлен (папки backends нет)`)
      continue
    }
    const newest = await latestRelease(engine.repo)
    const local = newestVersion(versions)
    console.log(`[УСТ.] ${engine.label}: установлено — ${versions.join(', ')}`)
    if (!newest) {
      console.log(`        свежий релиз проверить не удалось (GitHub не ответил) — releases: https://github.com/${engine.repo}/releases`)
      continue
    }
    console.log(`        свежий релиз: ${newest.tag} (${newest.url})`)
    if (isNewer(newest.tag, local)) {
      console.log(`        [ОБНОВЛЕНИЕ] есть новая сборка. Готовое обновление из приложения:`)
      console.log(`        Atomic Chat → Settings → Providers → «${engine.label}» → Update.`)
    } else {
      console.log('        [OK] установленная версия совпадает или новее (если схемы имён различаются — сверьтесь по ссылке).')
    }
    console.log('')
  }

  // 2. The Atomic Chat app itself.
  {
    const local = await appVersionFromLogs(data)
    const newest = await latestRelease(APP_REPO)
    console.log(`[APP]  Atomic Chat: ${local ? `установлена v${local}` : 'версию из логов определить не удалось'}`)
    if (newest) {
      console.log(`       свежий релиз: ${newest.tag} (${newest.url})`)
      if (local && isNewer(newest.tag, local)) {
        console.log('       [ОБНОВЛЕНИЕ] доступна новая версия приложения.')
        console.log('       Обновление: в приложении — встроенный апдейтер (Settings → Updates),')
        console.log(`       или установщик с ${newest.url} (файлы .dmg/.exe/.AppImage в Assets).`)
      }
    } else {
      console.log(`       свежий релиз проверить не удалось — https://github.com/${APP_REPO}/releases`)
    }
    console.log('')
  }

  // 3. The toolkit itself.
  {
    const local = toolkitVersion()
    const remote = await remoteToolkitVersion()
    console.log(`[KIT]  Atomic Chat Toolkit: у вас v${local ?? '?'}`)
    if (remote && local && isNewer(remote, local)) {
      console.log(`       [ОБНОВЛЕНИЕ] на GitHub выложена v${remote}.`)
      console.log(`       Скачайте свежий ZIP одним кликом: ${toolkitZipUrl}`)
      console.log('       (распакуйте поверх старой папки — настройки и данные не трогаются).')
    } else if (remote && local) {
      console.log('       [OK] у вас актуальная версия.')
    } else {
      console.log(`       свежую версию проверить не удалось — https://github.com/${TOOLKIT_REPO}/releases`)
    }
  }

  if (options.pause !== false) {
    const { pause } = await import('./ui.mjs')
    await pause()
  }
}
