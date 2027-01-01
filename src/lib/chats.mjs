/**
 * Chat discovery and export. Atomic Chat keeps chats as JSON under the data folder
 * (it began life as a Jan fork, which wrote `<data>/threads/...`). Rather than guess
 * one fixed layout, this scans the known candidate folders first and, if none of them
 * exists, falls back to a content-based scan of the data folder for JSON that looks
 * like chat messages.
 */
import { join } from 'node:path'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { walk } from './util.mjs'

const SCAN_SKIP = new Set([
  'backends',
  'cache',
  'tmp',
  'node_modules',
  'atomic-managed-runtimes',
  'docker-config',
  'heartbeats',
  'executions',
])

/** Chats found on disk, as {path, rel, root} — `root` names the folder they live under. */
export async function findChats(data) {
  const found = []
  for (const candidate of data.chatCandidates) {
    let exists = false
    try {
      exists = (await stat(candidate)).isDirectory()
    } catch {
      exists = false
    }
    if (!exists) continue
    const entries = await walk(candidate, { maxDepth: 6, skip: SCAN_SKIP })
    for (const e of entries) {
      if (!e.dir && e.rel.toLowerCase().endsWith('.json')) {
        found.push({ path: e.path, rel: e.rel, root: candidate.replace(data.root, '').replace(/^[\\/]/, '') })
      }
    }
  }
  if (found.length > 0) return dedupe(found)

  // Fallback: content-based scan.
  const entries = await walk(data.root, { maxDepth: 4, skip: new Set([...SCAN_SKIP, 'models', 'mlx', 'llamacpp', 'managed-models', 'diffusion', 'audio', 'images', 'videos', 'audios']) })
  const looksLikeChat = (text) =>
    text.includes('"role"') && (text.includes('"messages"') || text.includes('"user"') || text.includes('"assistant"'))
  for (const e of entries) {
    if (e.dir || e.size > 8 * 1024 * 1024) continue
    if (!e.rel.toLowerCase().endsWith('.json')) continue
    try {
      const text = await readFile(e.path, 'utf8')
      if (looksLikeChat(text)) {
        found.push({
          path: e.path,
          rel: e.rel,
          root: e.path.slice(data.root.length, -e.rel.length).replace(/^[\\/]/, '').split('\\')[0] || 'threads',
        })
      }
    } catch {
      /* unreadable — skip */
    }
  }
  return dedupe(found)
}

function dedupe(list) {
  const seen = new Set()
  return list.filter((c) => (seen.has(c.path) ? false : (seen.add(c.path), true)))
}

/** Copy every chat into `<bundle>/chats/<root>/<rel>`. */
export async function exportChats(data, bundleDir) {
  const chats = await findChats(data)
  const manifest = []
  for (const chat of chats) {
    const target = join(bundleDir, 'chats', chat.root, chat.rel)
    await mkdir(join(target, '..'), { recursive: true })
    try {
      const text = await readFile(chat.path)
      const { writeFile } = await import('node:fs/promises')
      await writeFile(target, text)
      manifest.push({ root: chat.root, rel: chat.rel })
    } catch {
      /* skip unreadable chat files */
    }
  }
  return manifest
}

/** Copy an exported bundle's chats back into a data folder. */
export async function importChats(bundleDir, data) {
  const manifestPath = join(bundleDir, 'manifest.json')
  let manifest = null
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch {
    /* an export without a manifest still imports its chats */
  }
  const entries = await walk(join(bundleDir, 'chats'), { maxDepth: 6, skip: new Set() })
  const { copyFile, mkdir: mkd } = await import('node:fs/promises')
  let copied = 0
  const paths = []
  for (const e of entries) {
    if (e.dir) continue
    // Chats are stored as `<bundle>/chats/<root>/<rel>` — restore both levels.
    const parts = e.rel.split('/')
    const root = parts.shift()
    const rel = parts.join('/')
    // The export recorded the chats' own folder name (`threads`, `chats`, …) as the
    // first level; restore the chats under that same name in the new data folder.
    const base = root || 'threads'
    const target = join(data.root, base, rel)
    await mkd(join(target, '..'), { recursive: true })
    try {
      await copyFile(e.path, target)
      copied += 1
      paths.push(target)
    } catch {
      /* ignore */
    }
  }
  return { count: copied, paths }
}
