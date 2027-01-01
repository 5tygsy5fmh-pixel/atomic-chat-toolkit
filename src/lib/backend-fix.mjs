/**
 * Backend auto-repair: from the error text ("looked for <tag>-cuda-…-x64 under
 * …\<provider>\backends") extract the exact build the app wants, find its
 * download in the public Atomic Chat conf manifests, download and SHA256-verify
 * it, unpack so llama-server.exe sits right in `backends/<tag>/`, fetch the
 * cudart companion beside it, and verify the binary launches.
 *
 * Builds are published only by the app itself, so the link search covers the
 * public conf repository and release assets; when nothing is found the flow
 * prints exactly what to place where instead of pretending.
 */
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { askText, pause } from './ui.mjs'
import { run, walk } from './util.mjs'
import { logTransfer } from './journal.mjs'

const CONF_REPO = 'AtomicBot-ai/atomic-chat-conf'

/** Pull the wanted build from the newest log lines, or from pasted error text. */
export function parseBackendError(text) {
  const match = String(text).match(/looked for\s+([\w.\-]+)\s+under\s+([^\s"]+)/i)
  if (!match) return null
  const tag = match[1]
  const path = match[2].replace(/\//g, '\\')
  const segments = path.split(/[\\/]/).filter(Boolean)
  const backendsAt = segments.lastIndexOf('backends')
  const provider = backendsAt > 0 ? segments[backendsAt - 1] : null
  return { tag, provider, path }
}

/** The newest "looked for …" line in the Atomic Chat logs. */
async function errorFromLogs(data) {
  const entries = await walk(data.logsDir, { maxDepth: 2, skip: new Set() })
  const files = entries.filter((e) => !e.dir).sort((a, b) => b.path.localeCompare(a.path))
  for (const log of files.slice(0, 5)) {
    try {
      const { readFile } = await import('node:fs/promises')
      const text = await readFile(log.path, 'utf8')
      const lines = text.split(/\r?\n/).reverse()
      for (const line of lines) {
        const parsed = parseBackendError(line)
        if (parsed) return { ...parsed, from: log.rel }
      }
    } catch {
      /* unreadable log */
    }
  }
  return null
}

/** Search the public conf repository for a manifest that names this build. */
async function findInConf(tag, provider) {
  const headers = { 'User-Agent': 'atomic-chat-toolkit' }
  let tree
  try {
    const res = await fetch(`https://api.github.com/repos/${CONF_REPO}/git/trees/main?recursive=1`, {
      headers,
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return null
    tree = (await res.json())?.tree ?? []
  } catch {
    return null
  }
  const manifestFiles = tree
    .filter((e) => e.type === 'blob' && /\.json$/i.test(e.path) && /backend|manifest/i.test(e.path))
    .map((e) => e.path)
  // The provider's own manifest first, then everything else.
  manifestFiles.sort((a, b) => {
    const score = (p) => (provider && p.toLowerCase().includes(provider.toLowerCase()) ? 0 : 1)
    return score(a) - score(b)
  })

  for (const path of manifestFiles.slice(0, 12)) {
    try {
      const res = await fetch(`https://raw.githubusercontent.com/${CONF_REPO}/main/${path}`, { headers, signal: AbortSignal.timeout(10000) })
      if (!res.ok) continue
      const text = await res.text()
      if (!text.includes(tag)) continue
      // Around the tag: the asset URL and the SHA256 that guards it.
      const at = text.indexOf(tag)
      const window = text.slice(Math.max(0, at - 2000), at + 3000)
      const urlMatch = window.match(/https:\/\/[^\s"'\\]+\.(?:zip|tar\.gz|tgz|7z)/i)
      const shaMatch = window.match(/"sha256"\s*:\s*"([a-fA-F0-9]{64})"/) ?? window.match(/\b([a-fA-F0-9]{64})\b/)
      const companionUrl = (window.match(/"companion"\s*:\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i) ?? [])[1] ?? null
      const companionSha = (window.match(/"companion"\s*:\s*\{[^}]*?"sha256"\s*:\s*"([a-fA-F0-9]{64})"/i) ?? [])[1] ?? null
      if (urlMatch) {
        return { source: `conf:${path}`, url: urlMatch[0], sha256: shaMatch?.[1] ?? null, companionUrl, companionSha }
      }
    } catch {
      /* next manifest */
    }
  }
  return null
}

/** Fallback: the Atomic Chat releases page may carry backend archives. */
async function findInReleases(tag) {
  try {
    const res = await fetch('https://api.github.com/repos/AtomicBot-ai/Atomic-Chat/releases?per_page=10', {
      headers: { 'User-Agent': 'atomic-chat-toolkit' },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return null
    for (const release of await res.json()) {
      for (const asset of release.assets ?? []) {
        if (asset.name.includes(tag)) {
          return { source: `release:${release.tag_name}`, url: asset.browser_download_url, sha256: null, companionUrl: null, companionSha: null }
        }
      }
    }
  } catch {
    /* offline */
  }
  return null
}

async function downloadFile(url, dest) {
  const res = await fetch(url, { headers: { 'User-Agent': 'atomic-chat-toolkit' } })
  if (!res.ok) throw new Error(`HTTP ${res.status} при скачивании ${url}`)
  const total = Number(res.headers.get('content-length')) || 0
  await mkdir(dirname(dest), { recursive: true })
  const stream = createWriteStream(dest)
  let received = 0
  let lastPercent = -1
  for await (const chunk of res.body) {
    received += chunk.length
    stream.write(chunk)
    if (total > 0) {
      const percent = Math.floor((received / total) * 100)
      if (percent !== lastPercent) {
        lastPercent = percent
        process.stdout.write(`\r  скачивание: ${String(percent).padStart(3)}%  ${humanPart(received, total)}   `)
      }
    }
  }
  await new Promise((resolve) => stream.end(resolve))
  process.stdout.write('\n')
}

function humanPart(received, total) {
  const fmt = (n) => (n > 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} ГБ` : `${Math.round(n / 1024 ** 2)} МБ`)
  return total > 0 ? `${fmt(received)} / ${fmt(total)}` : fmt(received)
}

async function sha256(file) {
  const { createReadStream } = await import('node:fs')
  const { createHash: nodeHash } = await import('node:crypto')
  return new Promise((resolve, reject) => {
    const hash = nodeHash('sha256')
    const stream = createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

/** Unpack so that llama-server(.exe) ends up directly in the build folder. */
async function unpackArchive(archive, buildDir, tempDir) {
  await mkdir(tempDir, { recursive: true })
  const res = await run('tar', ['-xf', archive, '-C', tempDir])
  if (res.code !== 0) {
    // On Windows tar reads zip too; if it still failed, try PowerShell for zip.
    if (archive.toLowerCase().endsWith('.zip')) {
      const ps = await run('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath "${archive}" -DestinationPath "${tempDir}" -Force`])
      if (ps.code !== 0) throw new Error(`не удалось распаковать архив: ${ps.stderr.trim().slice(0, 160)}`)
    } else {
      throw new Error(`не удалось распаковать архив: ${res.stderr.trim().slice(0, 160)}`)
    }
  }
  const entries = await walk(tempDir, { maxDepth: 6, skip: new Set() })
  const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  const exe = entries.find((e) => !e.dir && basename(e.path).toLowerCase() === exeName)
  if (!exe) throw new Error('в архиве не найден llama-server — это может быть не бэкенд-сборка')
  const exeDir = dirname(exe.path)
  // Всё из папки с llama-server — прямо в папку сборки (dll лежат рядом с ним).
  await mkdir(buildDir, { recursive: true })
  for (const entry of entries) {
    if (entry.dir) continue
    if (dirname(entry.path) === exeDir || dirname(entry.path).startsWith(exeDir)) {
      const rel = entry.path.slice(exeDir.length + 1).split('\\').join('/')
      const target = join(buildDir, rel)
      await mkdir(dirname(target), { recursive: true })
      const { copyFile } = await import('node:fs/promises')
      await copyFile(entry.path, target)
    }
  }
  return join(buildDir, exeName)
}

/** The whole button: parse the error, find, download, verify, unpack, verify launch. */
export async function backendFixMenu(data) {
  console.log('Автопочинка бэкенда: достану из ошибки нужную сборку, найду её в манифесте,')
  console.log('скачаю с проверкой SHA256 и разложу так, как ожидает Atomic Chat.')
  console.log('')

  let parsed = await errorFromLogs(data)
  if (parsed) {
    console.log(`Найдено в логах (${parsed.from}): сборка ${parsed.tag}, движок ${parsed.provider ?? '?'}`)
  } else {
    const text = await askText('В логах ошибки не нашлось. Вставьте текст ошибки (или строку «looked for … under …»)')
    parsed = text ? parseBackendError(text) : null
    if (!parsed) {
      console.log('В тексте не нашлось строки вида «looked for <сборка> under <путь>».')
      await pause()
      return
    }
  }

  const provider = parsed.provider ?? 'llamacpp-upstream'
  const buildDir = join(data.root, provider, 'backends', parsed.tag)
  const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  if (existsSync(join(buildDir, exeName)) || existsSync(join(buildDir, 'build', 'bin', exeName))) {
    console.log('[OK] Сборка уже установлена: ' + buildDir)
    console.log('Если ошибка осталась — в приложении выберите этот движок заново или проверьте папку выше.')
    await pause()
    return
  }

  console.log('Ищу ссылку на сборку в манифестах conf и релизах…')
  const found = (await findInConf(parsed.tag, provider)) ?? (await findInReleases(parsed.tag))
  if (!found) {
    console.log('[НЕ НАЙДЕНО] Публичного архива для этой сборки нет — её публикует только приложение.')
    console.log(`Что сделать вручную (2 минуты):`)
    console.log(`  1. Atomic Chat → Inference engines → ${provider} → Install/Update.`)
    console.log(`  2. Приложение само скачает сборку ${parsed.tag} в:`)
    console.log(`     ${buildDir}`)
    console.log(`  3. Внутри должен появиться ${exeName} (прямо в этой папке или в build\\bin).`)
    await pause()
    return
  }
  console.log(`Найдено (${found.source}): ${found.url}`)

  const tempArchive = join(data.root, provider, 'tmp', `atct-${parsed.tag}-${basename(found.url).split('?')[0]}`)
  try {
    await downloadFile(found.url, tempArchive)
    if (found.sha256) {
      console.log('Проверяю SHA256 по манифесту…')
      const actual = await sha256(tempArchive)
      if (actual.toLowerCase() !== found.sha256.toLowerCase()) {
        throw new Error(`SHA256 не совпал (${actual.slice(0, 12)}… ≠ ${found.sha256.slice(0, 12)}…) — файл удалён.`)
      }
      console.log('SHA256 совпал.')
    } else {
      console.log('В манифесте нет SHA256 для этой сборки — проверка пропущена.')
    }

    console.log('Распаковываю в ' + buildDir + ' …')
    const exePath = await unpackArchive(tempArchive, buildDir, join(dirname(tempArchive), `atct-unpack-${parsed.tag}`))

    if (found.companionUrl) {
      console.log('Докачиваю cudart (companion) рядом с llama-server…')
      const companionArchive = tempArchive.replace(/[\\/][^\\/]+$/, '-cudart-' + basename(found.companionUrl).split('?')[0])
      try {
        await downloadFile(found.companionUrl, companionArchive)
        if (found.companionSha) {
          const companionHash = await sha256(companionArchive)
          if (companionHash.toLowerCase() !== found.companionSha.toLowerCase()) {
            throw new Error('SHA256 cudart не совпал')
          }
        }
        const companionTemp = join(dirname(tempArchive), `atct-unpack-cudart-${parsed.tag}`)
        await unpackArchive(companionArchive, buildDir, companionTemp)
        console.log('cudart разложен рядом с llama-server.')
      } catch (error) {
        console.log(`[ВНИМАНИЕ] cudart не докачан: ${error.message} — без него CUDA-сборке может понадобиться CUDA Toolkit.`)
      }
    }

    console.log('Проверяю запуск llama-server…')
    const check = await run(exePath, ['--version'])
    if (check.code === 0) {
      console.log(`[ГОТОВО] Бэкенд установлен и запускается: ${buildDir}`)
      console.log(`Версия: ${(check.stdout || '').trim().split('\n')[0].slice(0, 100)}`)
      console.log('Теперь в Atomic Chat загрузите модель — ошибка «Failed to load the model» уйдёт.')
    } else {
      console.log(`[ВНИМАНИЕ] Сборка установлена, но --version вернул код ${check.code}.`)
      console.log((check.stderr || '').trim().slice(0, 200))
      console.log('Частая причина на CUDA: не хватает cudart — пункт выше обычно его докачивает.')
    }

    await logTransfer(data, {
      type: 'backend-fix',
      summary: `Бэкенд ${provider}/${parsed.tag} установлен из ${found.source}`,
      details: { build_dir: buildDir, url: found.url, exe: exePath },
    })
  } catch (error) {
    console.log(`[ОШИБКА] ${error.message}`)
    console.log('Подсказка: путь к сборке, который ожидает приложение: ' + buildDir)
  } finally {
    try {
      const { unlink } = await import('node:fs/promises')
      if (existsSync(tempArchive)) await unlink(tempArchive)
    } catch {
      /* ignore */
    }
  }
  await pause()
}
