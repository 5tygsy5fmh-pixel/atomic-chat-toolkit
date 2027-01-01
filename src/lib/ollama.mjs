/**
 * Migration Atomic Chat → Ollama.
 *
 * Ollama imports a GGUF with `ollama create <name> -f Modelfile`, where the Modelfile
 * is a `FROM <gguf>` line (plus optional parameters). Chats and cloud provider keys
 * have no Ollama equivalent, so they go into a portable export bundle next to it.
 *
 * `registerModelsInOllama` is the model half alone; the wizard calls it after doing
 * its own export, the `ollama` command calls it through `migrateToOllama`.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { copyFile, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { listModels, pickGguf } from './models.mjs'
import { regenerateModelYml } from './doctor.mjs'
import { exportBundle } from './migrate.mjs'
import { isGguf, readJsonSafe, run, runLive, walk } from './util.mjs'
import { logTransfer, beginTransfer, finishTransfer } from './journal.mjs'

/** The Ollama-safe name of a registry model id. */
export function safeName(id) {
  return (
    id
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 96) || 'imported-model'
  )
}

async function ollamaVersion() {
  const version = await run('ollama', ['--version'])
  return version.code === 0 ? version.stdout.trim().split('\n')[0] : null
}

/**
 * Register every local GGUF model in Ollama. Events (for callers that print):
 *   {type:'version'|'skip'|'unsupported'|'start'|'done'|'fail'|'error', ...}
 * With `live`, `ollama create`'s own progress streams through to the terminal.
 */
export async function registerModelsInOllama(data, { live = false, skipExisting = true, force = false, onEvent } = {}) {
  const version = await ollamaVersion()
  if (!version) {
    onEvent?.({ type: 'error', message: 'Ollama не найдена (`ollama --version` не отвечает).' })
    return { imported: 0, failed: 0, skipped: 0, ollamaMissing: true }
  }
  onEvent?.({ type: 'version', version })

  const transaction = await beginTransfer(data, {
    operation: 'ollama_import',
    source: data.modelsDir,
    destination: 'ollama',
    rollback: { kind: 'ollama-import', names: [] },
  })

  const models = await listModels(data)
  const workDir = await mkdtemp(join(tmpdir(), 'atct-'))
  const names = new Map()
  let imported = 0
  let failed = 0
  let skipped = 0
  const importedNames = []

  const list = await run('ollama', ['list'])
  const existing = new Set(
    (list.stdout || '')
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim().split(/\s+/)[0])
      .filter(Boolean)
  )

  for (const model of models) {
    if (model.kind !== 'gguf') {
      skipped += 1
      onEvent?.({ type: 'unsupported', id: model.id, kind: model.kind })
      continue
    }
    const name = safeName(model.id)
    if (existing.has(name) && skipExisting && !force) {
      skipped += 1
      names.set(model.id, name)
      onEvent?.({ type: 'skip', id: model.id, name })
      continue
    }
    const gguf = pickGguf(model)
    if (!gguf) {
      failed += 1
      onEvent?.({ type: 'fail', id: model.id, detail: 'в папке модели нет читаемого GGUF-файла' })
      continue
    }
    const modelfile = [`FROM ${gguf.path}`]
    const ctx = Number(model.keys?.context_length ?? model.keys?.ctx_len ?? 0)
    if (ctx > 0) modelfile.push(`PARAMETER num_ctx ${ctx}`)
    const modelfilePath = join(workDir, `${name}.Modelfile`)
    try {
      await writeFile(modelfilePath, `${modelfile.join('\n')}\n`)
      onEvent?.({ type: 'start', id: model.id, name })
      const created = live
        ? await runLive('ollama', ['create', name, '-f', modelfilePath], {
            cwd: workDir,
            onChunk: (chunk) => process.stdout.write(chunk),
          })
        : await run('ollama', ['create', name, '-f', modelfilePath], { cwd: workDir })
      if (created.code === 0) {
        imported += 1
        names.set(model.id, name)
        importedNames.push(name)
        onEvent?.({ type: 'done', id: model.id, name })
      } else {
        failed += 1
        onEvent?.({
          type: 'fail',
          id: model.id,
          detail: created.stderr.trim().slice(0, 200) || `код выхода ${created.code}`,
        })
      }
    } catch (error) {
      failed += 1
      onEvent?.({ type: 'fail', id: model.id, detail: error.message })
    }
  }

  await finishTransfer(data, transaction, { created_items: importedNames })
  return { imported, failed, skipped, names: [...names.entries()], ollamaMissing: false }
}

/** The `ollama` command: models into Ollama, chats and keys into the export bundle. */
export async function migrateToOllama(data, { outDir, skipExisting = true, force = false } = {}) {
  const result = await registerModelsInOllama(data, {
    skipExisting,
    force,
    onEvent: (event) => {
      switch (event.type) {
        case 'version':
          console.log(`Using ${event.version}`)
          break
        case 'unsupported':
          console.log(`[SKIP] ${event.id} (${event.kind}) — not a GGUF; pull an equivalent GGUF with \`ollama pull\``)
          break
        case 'skip':
          console.log(`[SKIP] ${event.name} already exists in Ollama`)
          break
        case 'done':
          console.log(`[OK]   ${event.id} → ollama:${event.name}`)
          break
        case 'fail':
          console.log(`[FAIL] ${event.id} — ${event.detail}`)
          break
        case 'error':
          console.log(event.message)
          break
        default:
          break
      }
    },
  })

  if (result.ollamaMissing) {
    console.log('Ollama not found (`ollama --version` failed).')
    console.log('Install it from https://ollama.com/download and run this command again.')
    return { imported: 0, failed: 0 }
  }

  console.log('')
  console.log(`Models imported into Ollama: ${result.imported}${result.failed ? `, failed: ${result.failed}` : ''}`)

  // Chats and cloud provider keys: into a portable bundle, since Ollama stores neither.
  const bundle = await exportBundle(data, outDir, { copyModels: false })
  console.log(`Chats and provider keys exported to ${outDir} (${bundle.counts.chats} chat files, ${bundle.counts.models} model entries).`)
  console.log('Point any OpenAI-compatible client at Ollama: http://localhost:11434/v1')

  return { imported: result.imported, failed: result.failed, names: result.names }
}

/** Where the cloud providers' keys mean elsewhere: a short JSON summary. */
export async function describeProviders(data) {
  const res = await readJsonSafe(data.credentialsFile)
  if (!res.ok) return null
  return res.value
}

/**
 * The other direction: Ollama → Atomic Chat. Ollama keeps every model as a
 * content-addressed blob plus a manifest
 * (`<models>/manifests/registry.ollama.ai/library/<name>/<tag>` with layers of
 * mediaType `application/vnd.ollama.image.model`); each blob is a plain GGUF.
 * This copies the blobs into Atomic Chat's registry (`llamacpp/models/<name>/`)
 * with a generated `model.yml`, so the app sees them after a restart.
 */
export async function importFromOllama(data, { force = false, onEvent } = {}) {
  const say = (line) => (onEvent ? onEvent(line) : console.log(line))
  const { homedir } = await import('node:os')
  const roots = process.env.OLLAMA_MODELS ? [process.env.OLLAMA_MODELS] : []
  roots.push(join(homedir(), '.ollama', 'models'))
  const base = roots.find((root) => existsSync(join(root, 'manifests')))
  if (!base) {
    say('Моделей Ollama не найдено (нет папки manifests). Запустите ollama и скачайте модели командой ollama pull.')
    return { imported: 0, skipped: 0, failed: 0 }
  }

  const found = []
  const manifests = await walk(join(base, 'manifests'), { maxDepth: 4, skip: new Set() })
  for (const entry of manifests) {
    if (entry.dir) continue
    const rel = entry.path.slice(join(base, 'manifests').length + 1).split('\\').join('/')
    // registry.ollama.ai/library/<name>/<tag> → <name>:<tag>
    const parts = rel.split('/')
    if (parts[0] !== 'registry.ollama.ai' || parts[1] !== 'library') continue
    const name = parts[2]
    const tag = parts[3] ?? 'latest'
    try {
      const manifest = JSON.parse(await readFile(entry.path, 'utf8'))
      const modelLayers = (manifest?.layers ?? []).filter(
        (layer) => layer?.mediaType === 'application/vnd.ollama.image.model' && typeof layer.digest === 'string'
      )
      if (modelLayers.length === 0) continue
      found.push({ id: `${name}:${tag}`, layers: modelLayers })
    } catch {
      /* unreadable manifest — skip */
    }
  }

  if (found.length === 0) {
    say('В Ollama нет ни одной модели с GGUF-слоем.')
    return { imported: 0, skipped: 0, failed: 0 }
  }

  let imported = 0
  let skipped = 0
  let failed = 0
  for (const model of found) {
    if (model.layers.length > 1) {
      skipped += 1
      say(`[ПРОПУСК] ${model.id} — составная модель из ${model.layers.length} блобов; заберите исходный GGUF и положите в реестр Atomic Chat вручную`)
      continue
    }
    const layer = model.layers[0]
    const blob = join(base, 'blobs', layer.digest.replace(':', '-'))
    const safeName = model.id.replace(/[^A-Za-z0-9._-]+/g, '-')
    const targetDir = join(data.modelsDir, safeName)
    const targetFile = join(targetDir, 'model.gguf')
    if (existsSync(targetFile) && !force) {
      skipped += 1
      say(`[ПРОПУСК] ${model.id} — уже есть в реестре Atomic Chat (${safeName})`)
      continue
    }
    try {
      await mkdir(targetDir, { recursive: true })
      say(`[ИМПОРТ] ${model.id} — копирую блоб в реестр…`)
      await copyFile(blob, targetFile)
      const size = (await stat(targetFile)).size
      const pseudo = {
        id: safeName,
        dir: targetDir,
        keys: {},
        declaredFiles: [],
        files: [{ name: 'model.gguf', path: targetFile, size, gguf: await isGguf(targetFile) }],
      }
      await regenerateModelYml(data, pseudo)
      imported += 1
      say(`[ГОТОВО]  ${model.id} → ${safeName} (model.yml создан)`)
    } catch (error) {
      failed += 1
      say(`[ОШИБКА]  ${model.id}: ${error.message}`)
    }
  }

  say(`Итог: импортировано — ${imported}, пропущено — ${skipped}, ошибок — ${failed}. Перезапустите Atomic Chat, чтобы увидеть модели.`)
  if (imported > 0) {
    await logTransfer(data, {
      type: 'ollama-import',
      summary: `${imported} модель(ей) из Ollama в реестр Atomic Chat`,
      details: { source: base, target: data.modelsDir, imported },
    })
  }
  return { imported, skipped, failed }
}
