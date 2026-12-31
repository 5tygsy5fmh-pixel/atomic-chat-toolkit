/** Shared helpers: filesystem walking, JSON safety, GGUF sniffing, subprocesses, LAN addresses. */
import { open, readdir, readFile, rename, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { networkInterfaces } from 'node:os'
import readline from 'node:readline'

export async function readJsonSafe(path) {
  try {
    return { ok: true, value: JSON.parse(await readFile(path, 'utf8')) }
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: false, missing: true }
    return { ok: false, error }
  }
}

export async function humanSize(bytes) {
  if (bytes === 0) return '0 B'
  if (!bytes || Number.isNaN(bytes)) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

/** Recursive listing that never enters engine build trees, caches or archives staging. */
export const DEFAULT_SKIP = new Set([
  'backends',
  'tmp',
  'cache',
  'node_modules',
  'atomic-managed-runtimes',
  'docker-config',
  'heartbeats',
  'executions',
])

export async function walk(dir, { maxDepth = 6, skip = DEFAULT_SKIP } = {}) {
  const out = []
  async function rec(current, depth, rel) {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue
      const path = join(current, entry.name)
      const r = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        out.push({ path, rel: r, dir: true, size: 0, depth })
        await rec(path, depth + 1, r)
      } else {
        let size = 0
        try {
          size = (await stat(path)).size
        } catch {
          // The file may vanish mid-walk; keep it with size 0.
        }
        out.push({ path, rel: r, dir: false, size, depth })
      }
    }
  }
  await rec(dir, 0, '')
  return out
}

/** True when the first four bytes are the GGUF magic. `null` when unreadable. */
export async function isGguf(path) {
  try {
    const handle = await open(path, 'r')
    const buf = Buffer.alloc(4)
    await handle.read(buf, 0, 4, 0)
    await handle.close()
    return buf.toString('latin1') === 'GGUF'
  } catch {
    return null
  }
}

/** Run a subprocess and capture its output. Never inherits the user's console. */
export function run(command, args, { cwd } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { cwd, windowsHide: true, shell: false })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => (stdout += chunk))
    child.stderr?.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: `${stderr}${String(error)}` }))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

/**
 * Run a subprocess with its output streaming through, so progress bars
 * (`ollama create` prints its own with \r) show live in the terminal.
 * Everything is still collected and returned.
 */
export function runLive(command, args, { cwd, onChunk } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { cwd, windowsHide: true, shell: false })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
      onChunk?.(chunk, 'out')
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
      onChunk?.(chunk, 'err')
    })
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: `${stderr}${String(error)}` }))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

/** Rename a file next to itself before it is overwritten or removed. */
export async function backupFile(path, suffix = 'corrupt') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = `${path}.${suffix}-${stamp}.bak`
  try {
    await rename(path, target)
    return target
  } catch {
    return null
  }
}

export async function freeDiskBytes(path) {
  try {
    const info = await statfs(path)
    return info.bavail * info.bsize
  } catch {
    return null
  }
}

/** IPv4 addresses worth handing to a phone app on the same Wi-Fi. */
export function lanAddresses() {
  const out = []
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family !== 'IPv4' || ni.internal) continue
      // 169.254.x.x (link-local) and CGNAT ranges are not useful on a phone.
      const octets = ni.address.split('.').map(Number)
      if (octets[0] === 169 && octets[1] === 254) continue
      if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) continue
      out.push(ni.address)
    }
  }
  return out
}

export function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((resolve) => {
    rl.question(`${question} [y/N] `, (answer) => {
      rl.close()
      resolve(/^y(es)?$/i.test(answer.trim()))
    })
  })
}

export function ts() {
  return new Date().toISOString()
}

export const markers = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL' }

/** POST/GET probe of the local OpenAI-compatible server on :1337. */
export function probePort(port, path = '/v1/models') {
  return new Promise((resolve) => {
    const req = fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000) })
      .then((res) => resolve({ open: true, status: res.status, healthy: res.ok }))
      .catch(() => resolve({ open: false, status: 0, healthy: false }))
    return req
  })
}
