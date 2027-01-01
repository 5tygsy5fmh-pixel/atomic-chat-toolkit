/**
 * The portable export bundle: local models (metadata, and the GGUF files with
 * --copy-models), chats and cloud providers (API keys). Everything another
 * Atomic Chat install — or another provider — needs to pick up where you left off.
 */
import { join } from 'node:path'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { listModels } from './models.mjs'
import { exportChats } from './chats.mjs'
import { humanSize, readJsonSafe, ts } from './util.mjs'
import { logTransfer } from './journal.mjs'

export async function exportBundle(data, outDir, { copyModels = false } = {}) {
  await mkdir(outDir, { recursive: true })
  const models = await listModels(data)

  const modelsManifest = []
  for (const model of models) {
    const entry = {
      id: model.id,
      kind: model.kind,
      dir: model.dir.replace(data.root, '<data>'),
      keys: model.keys,
      files: model.files.map((f) => ({ name: f.name, size: f.size, gguf: f.gguf ?? undefined })),
    }
    if (copyModels) {
      const target = join(outDir, 'models', model.id)
      await mkdir(target, { recursive: true })
      for (const f of model.files) {
        if (f.partial || f.pointer || f.size === 0) continue
        try {
          await copyFile(f.path, join(target, f.name))
          entry.copied = (entry.copied ?? 0) + f.size
        } catch {
          entry.copyErrors = entry.copyErrors ?? []
          entry.copyErrors.push(f.name)
        }
      }
    }
    modelsManifest.push(entry)
  }
  await writeFile(join(outDir, 'models.json'), JSON.stringify(modelsManifest, null, 2))

  const chats = await exportChats(data, outDir)

  const providers = { exportedAt: ts(), note: 'Contains live API keys. Do NOT publish or share this bundle.' }
  const credentials = await readJsonSafe(data.credentialsFile)
  if (credentials.ok) providers.credentials = credentials.value
  else providers.credentials = null
  const coreSettings = await readJsonSafe(data.coreSettingsFile)
  providers.coreSettings = coreSettings.ok ? coreSettings.value : null
  await writeFile(join(outDir, 'providers.json'), JSON.stringify(providers, null, 2))

  const manifest = {
    app: 'atomic-chat',
    exportedAt: ts(),
    sourceDataFolder: data.root,
    counts: {
      chats: chats.length,
      models: models.length,
    },
    chats,
    includesModelWeights: copyModels,
  }
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2))

  await logTransfer(data, {
    type: 'bundle-export',
    summary: `Бандл: ${manifest.counts.chats} чат(ов), ${manifest.counts.models} модель(ей) → ${outDir}`,
    details: { out_dir: outDir, includes_model_weights: copyModels },
  })

  return manifest
}

/**
 * Import an export bundle into a data folder: chats back under their own folder,
 * model directories back into the model tree (relative `model.yml` paths then
 * resolve against the new `<data>` automatically), provider keys merged.
 */
export async function importBundle(data, bundleDir, { yes = false } = {}) {
  const notes = []

  // 1. Chats.
  const chats = await importChats(bundleDir, data)
  notes.push(`${chats} chat file(s) imported`)

  // 2. Models — each exported model directory keeps its id as its relative path under
  //    `<bundle>/models`; relative `model.yml` paths then resolve against the new
  //    `<data>` on their own.
  let modelsManifest = []
  try {
    modelsManifest = JSON.parse(await readFile(join(bundleDir, 'models.json'), 'utf8'))
  } catch {
    /* no model list in the bundle */
  }
  const walk = (await import('./util.mjs')).walk
  let copiedModels = 0
  const entries = await walk(join(bundleDir, 'models'), { maxDepth: 8, skip: new Set() })
  for (const e of entries) {
    if (e.dir || e.rel.split('/').pop() !== 'model.yml') continue
    const modelDir = e.path.slice(0, -'model.yml'.length - 1)
    const id = modelDir.replace(/\\/g, '/').slice(e.path.replace(/\\/g, '/').indexOf('/models/') + '/models/'.length)
    const manifestEntry = modelsManifest.find((m) => m.id === id)
    const targetRoot =
      manifestEntry?.kind === 'mlx'
        ? data.mlxModelsDir
        : manifestEntry?.kind === 'managed'
          ? data.managedModelsDir
          : data.modelsDir
    const target = join(targetRoot, id)
    await mkdir(target, { recursive: true })
    const files = await walk(modelDir, { maxDepth: 2, skip: new Set() })
    for (const f of files) {
      if (f.dir) continue
      try {
        await copyFile(f.path, join(target, f.name))
      } catch {
        /* ignore */
      }
    }
    copiedModels += 1
  }
  notes.push(`${copiedModels} model(s) imported (weights were copied only if the export included them)`)

  // 3. Providers — merge, never clobber blindly.
  try {
    const providers = JSON.parse(await readFile(join(bundleDir, 'providers.json'), 'utf8'))
    if (providers.credentials && Object.keys(providers.credentials).length > 0) {
      const existing = await readJsonSafe(data.credentialsFile)
      const merged = existing.ok ? { ...existing.value, ...providers.credentials } : providers.credentials
      await mkdir(data.coreDir, { recursive: true })
      if (existing.ok && !existing.missing && !yes) {
        notes.push('provider keys: existing credentials.json found — merged on top of it (existing keys win on conflicts)')
      }
      await writeFile(data.credentialsFile, JSON.stringify(merged, null, 2))
      notes.push('cloud provider keys imported')
    }
  } catch {
    /* no providers in the bundle */
  }

  await logTransfer(data, {
    type: 'bundle-import',
    summary: `Импорт бандла ${bundleDir}: ${chats} чат(ов), ${copiedModels} модель(ей)`,
    details: { bundle: bundleDir, chats, models: copiedModels },
  })

  return notes
}

/** Human summary of a bundle directory. */
export async function describeBundle(bundleDir) {
  try {
    const manifest = JSON.parse(await readFile(join(bundleDir, 'manifest.json'), 'utf8'))
    return `${manifest.counts?.chats ?? 0} chat file(s), ${manifest.counts?.models ?? 0} model(s), weights: ${manifest.includesModelWeights ? 'included' : 'not included'}`
  } catch {
    return 'no manifest.json — the folder may not be an export bundle'
  }
}

export { humanSize }
