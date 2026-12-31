/**
 * Doctor: the checks and repairs this toolkit can perform without the app running.
 * Every destructive step backs the file up first, and every fix is opt-in (--fix).
 */
import { join, dirname } from 'node:path'
import { mkdir, readFile, stat, unlink } from 'node:fs/promises'
import {
  ask,
  backupFile,
  freeDiskBytes,
  humanSize,
  markers,
  probePort,
  readJsonSafe,
  walk,
} from './util.mjs'
import { listModels, pickGguf } from './models.mjs'

const PARTIAL_EXTS = ['.part', '.tmp', '.unfinished', '.url']

/** Remove files by extension only inside the model trees — never elsewhere. */
function isPartial(name) {
  const lower = name.toLowerCase()
  return PARTIAL_EXTS.some((ext) => lower.endsWith(ext))
}

export async function runDoctor(data, options = {}) {
  const checks = []
  const add = (name, status, detail, fix = null) => checks.push({ name, status, detail, fix })

  // 1. The app's config file.
  {
    const res = await readJsonSafe(data.appConfigFile)
    if (res.missing) {
      add('App config (settings.json)', 'warn', `not found at ${data.appConfigFile} — the default data folder is used`)
    } else if (!res.ok) {
      add('App config (settings.json)', 'fail', `corrupt JSON: ${res.error.message}`, async () => {
        const bak = await backupFile(data.appConfigFile)
        return bak ? `backed up to ${bak} — delete the original so the app recreates it` : 'backup failed'
      })
    } else {
      add('App config (settings.json)', 'ok', `data_folder: ${res.value.data_folder ?? '(default)'}`)
    }
  }

  // 2. The data folder itself.
  {
    let ok = true
    try {
      await stat(data.root)
    } catch {
      ok = false
    }
    add(
      'Data folder',
      ok ? 'ok' : 'fail',
      ok ? data.root : `${data.root} does not exist — Atomic Chat has not been run on this account yet`
    )
  }

  // 3. Corrupt JSON anywhere in the core's own folder and the data folder top level.
  {
    const corrupt = []
    const scanRoots = [data.coreDir, data.root]
    for (const root of scanRoots) {
      const entries = await walk(root, { maxDepth: 3, skip: new Set(['backends', 'cache', 'tmp', 'atomic-managed-runtimes', 'docker-config', 'heartbeats', 'executions', 'logs']) })
      for (const e of entries) {
        if (e.dir || !e.rel.toLowerCase().endsWith('.json')) continue
        if (e.rel.endsWith('.cache.json')) continue // tolerant caches
        const res = await readJsonSafe(e.path)
        if (!res.ok && !res.missing) corrupt.push({ path: e.path, message: res.error.message })
      }
    }
    if (corrupt.length === 0) {
      add('JSON files', 'ok', 'every settings/state file parses')
    } else {
      add(
        'JSON files',
        'fail',
        corrupt.map((c) => `${c.path} — ${c.message}`).join('; '),
        async () => {
          const notes = []
          for (const c of corrupt) {
            const bak = await backupFile(c.path)
            if (bak) {
              try {
                await unlink(c.path)
              } catch {
                /* already moved by the backup rename */
              }
              notes.push(`${c.path} → ${bak}`)
            }
          }
          return `backed up and removed: ${notes.join(', ')} (the app recreates them)`
        }
      )
    }
  }

  // 4. Stale instance lock.
  {
    try {
      await stat(data.instanceLockFile)
      add('Instance lock', 'warn', `${data.instanceLockFile} exists — stale if the app is closed right now`, async () => {
        const bak = await backupFile(data.instanceLockFile, 'stale')
        return bak ? `renamed to ${bak}` : 'rename failed'
      })
    } catch {
      add('Instance lock', 'ok', 'no lock on disk')
    }
  }

  // 5. The OpenAI-compatible server on :1337.
  {
    const probe = await probePort(1337)
    if (!probe.open) {
      add('Local API (:1337)', 'warn', 'nothing is listening — start Atomic Chat, or load a model to serve')
    } else if (!probe.healthy) {
      add('Local API (:1337)', 'warn', `something listens on :1337 but /v1/models answered HTTP ${probe.status}`)
    } else {
      add('Local API (:1337)', 'ok', 'serving OpenAI-compatible API at http://localhost:1337/v1')
    }
  }

  // 6. Partial and interrupted downloads.
  {
    const partial = []
    for (const dir of [data.modelsDir, data.mlxModelsDir, data.diffusionModelsDir, data.audioModelsDir]) {
      const entries = await walk(dir, { maxDepth: 8 })
      partial.push(...entries.filter((e) => !e.dir && isPartial(e.rel)))
    }
    const total = partial.reduce((sum, e) => sum + e.size, 0)
    if (partial.length === 0) {
      add('Partial downloads', 'ok', 'none found')
    } else {
      add(
        'Partial downloads',
        'warn',
        `${partial.length} file(s), ${await humanSize(total)}: ${partial.slice(0, 6).map((p) => p.rel).join(', ')}${partial.length > 6 ? ', …' : ''}`,
        async () => {
          // `.part`/`.unfinished` are resumable, so only `.tmp` and stale `.url`
          // pointers go — a fresh download re-creates them.
          let removed = 0
          let freed = 0
          for (const p of partial) {
            if (!p.rel.toLowerCase().endsWith('.tmp') && !p.rel.toLowerCase().endsWith('.url')) continue
            try {
              freed += p.size
              await unlink(p.path)
              removed += 1
            } catch {
              /* ignore */
            }
          }
          return `removed ${removed} file(s), freed ${await humanSize(freed)} (.part/.unfinished kept for resuming)`
        }
      )
    }
  }

  // 7. Model registry integrity.
  {
    const models = await listModels(data)
    const problems = []
    for (const model of models) {
      const ggufs = model.files.filter((f) => f.gguf === true)
      if (model.kind === 'gguf' && ggufs.length === 0) {
        problems.push(`${model.id}: no valid GGUF in ${model.dir}`)
        continue
      }
      for (const f of model.files) {
        if (f.gguf === false) {
          problems.push(`${model.id}/${f.name}: a .gguf file with a bad header (interrupted download)`)
        }
      }
      for (const declared of model.declaredFiles) {
        if (!declared.path) continue
        const absolute = declared.path.match(/^([a-zA-Z]:)?[\\/]/)
        const p = absolute ? declared.path : join(data.root, declared.path)
        try {
          const s = await stat(p)
          const expected = Number(declared.size)
          if (expected > 0 && s.size !== expected) {
            problems.push(
              `${model.id}: ${declared.path} is ${await humanSize(s.size)}, model.yml says ${await humanSize(expected)}`
            )
          }
        } catch {
          problems.push(`${model.id}: declared file missing: ${declared.path}`)
        }
      }
    }
    if (problems.length === 0) {
      add('Models', 'ok', `${models.length} registered model(s), all files check out`)
    } else {
      add('Models', 'fail', problems.slice(0, 10).join('; '), null)
    }
  }

  // 8. Credentials.
  {
    const res = await readJsonSafe(data.credentialsFile)
    if (res.missing) {
      add('API keys (credentials.json)', 'warn', 'not found — no cloud provider keys stored')
    } else if (!res.ok) {
      add('API keys (credentials.json)', 'fail', `corrupt JSON: ${res.error.message}`, async () => {
        const bak = await backupFile(data.credentialsFile)
        return bak ? `backed up to ${bak}` : 'backup failed'
      })
    } else {
      add('API keys (credentials.json)', 'ok', 'parses — contains your API keys, keep it private')
    }
  }

  // 9. Disk space.
  {
    const free = await freeDiskBytes(data.root)
    if (free !== null) {
      const gb = free / 1024 ** 3
      add('Free disk space', gb < 5 ? 'warn' : 'ok', `${gb.toFixed(1)} GB free under ${data.root}`)
    }
  }

  // 10. Recent log errors.
  {
    const logs = await walk(data.logsDir, { maxDepth: 2, skip: new Set() })
    const files = logs.filter((e) => !e.dir).sort((a, b) => b.path.localeCompare(a.path))
    const lines = []
    for (const log of files.slice(0, 3)) {
      try {
        const text = await readFile(log.path, 'utf8')
        for (const line of text.split(/\r?\n/).reverse()) {
          if (/error|fail|exception|panic/i.test(line) && lines.length < 12) {
            lines.push(`${log.rel}: ${line.trim().slice(0, 160)}`)
          }
        }
      } catch {
        /* ignore */
      }
    }
    if (lines.length === 0) {
      add('Logs', 'ok', 'no recent error lines')
    } else {
      add('Logs', 'warn', lines.join(' | '))
    }
  }

  // Report.
  let failed = 0
  let warned = 0
  for (const c of checks) {
    const mark = c.status === 'ok' ? markers.ok : c.status === 'warn' ? markers.warn : markers.fail
    if (c.status === 'fail') failed += 1
    if (c.status === 'warn') warned += 1
    console.log(`[${mark}] ${c.name}`)
    console.log(`       ${c.detail}`)
  }
  console.log('')
  console.log(
    failed > 0
      ? `Result: ${failed} problem(s) to fix, ${warned} warning(s). Run again with --fix for the safe repairs.`
      : warned > 0
        ? `Result: ${warned} warning(s), nothing broken.`
        : 'Result: everything looks healthy.'
  )

  if (options.fix) {
    console.log('')
    for (const c of checks) {
      if (!c.fix || c.status === 'ok') continue
      if (!options.yes) {
        const go = await ask(`Fix "${c.name}"? ${c.detail.slice(0, 100)}`)
        if (!go) continue
      }
      try {
        const note = await c.fix()
        console.log(`[FIXED] ${c.name}: ${note}`)
      } catch (error) {
        console.log(`[ERROR] ${c.name}: ${error.message}`)
      }
    }
  }

  return { checks, failed, warned }
}

/** Best effort: write a minimal `model.yml` for a GGUF the app lost the metadata for. */
export async function regenerateModelYml(data, model) {
  const gguf = pickGguf(model)
  if (!gguf) return false
  const rel = gguf.path.slice(data.root.length + 1).split('\\').join('/')
  const yml = [
    `# Generated by atomic-chat-toolkit on ${new Date().toISOString()}`,
    `repository: ${model.id}`,
    'revision: main',
    'architectures: []',
    'files:',
    `  - path: ${rel}`,
    `    size: ${gguf.size}`,
  ].join('\n')
  const target = join(model.dir, 'model.yml')
  await mkdir(dirname(target), { recursive: true })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(target, `${yml}\n`, 'utf8')
  return true
}
