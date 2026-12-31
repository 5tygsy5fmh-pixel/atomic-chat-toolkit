/**
 * Migration Atomic Chat → Ollama.
 *
 * Ollama imports a GGUF with `ollama create <name> -f Modelfile`, where the Modelfile
 * is a `FROM <gguf>` line (plus optional parameters). Chats and cloud provider keys
 * have no Ollama equivalent, so they go into a portable export bundle next to it.
 */
import { join } from 'node:path'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { listModels, pickGguf } from './models.mjs'
import { exportBundle } from './migrate.mjs'
import { readJsonSafe, run } from './util.mjs'

function safeName(id) {
  return id
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96) || 'imported-model'
}

export async function migrateToOllama(data, { outDir, skipExisting = true, force = false } = {}) {
  const version = await run('ollama', ['--version'])
  if (version.code !== 0) {
    console.log('Ollama not found (`ollama --version` failed).')
    console.log('Install it from https://ollama.com/download and run this command again.')
    return { imported: 0, failed: 0 }
  }
  console.log(`Using ${version.stdout.trim().split('\n')[0]}`)

  const models = await listModels(data)
  const workDir = await mkdtemp(join(tmpdir(), 'atct-'))
  let imported = 0
  let failed = 0
  const names = new Map()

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
      console.log(`[SKIP] ${model.id} (${model.kind}) — not a GGUF; pull an equivalent GGUF with \`ollama pull\``)
      continue
    }
    const name = safeName(model.id)
    if (existing.has(name) && skipExisting && !force) {
      console.log(`[SKIP] ${name} already exists in Ollama`)
      names.set(model.id, name)
      continue
    }
    const gguf = pickGguf(model)
    if (!gguf) {
      console.log(`[FAIL] ${model.id} — no readable GGUF file found`)
      failed += 1
      continue
    }
    const modelfile = [`FROM ${gguf.path}`]
    const ctx = Number(model.keys?.context_length ?? model.keys?.ctx_len ?? 0)
    if (ctx > 0) modelfile.push(`PARAMETER num_ctx ${ctx}`)
    const modelfilePath = join(workDir, `${name}.Modelfile`)
    try {
      await writeFile(modelfilePath, `${modelfile.join('\n')}\n`)
      const created = await run('ollama', ['create', name, '-f', modelfilePath], { cwd: workDir })
      if (created.code === 0) {
        console.log(`[OK]   ${model.id} → ollama:${name}`)
        names.set(model.id, name)
        imported += 1
      } else {
        console.log(`[FAIL] ${model.id} → ollama create said: ${created.stderr.trim().slice(0, 200)}`)
        failed += 1
      }
    } catch (error) {
      console.log(`[FAIL] ${model.id} — ${error.message}`)
      failed += 1
    }
  }

  console.log('')
  console.log(`Models imported into Ollama: ${imported}${failed ? `, failed: ${failed}` : ''}`)

  // Chats and cloud provider keys: into a portable bundle, since Ollama stores neither.
  const bundle = await exportBundle(data, outDir, { copyModels: false })
  console.log(`Chats and provider keys exported to ${outDir} (${bundle.counts.chats} chat files, ${bundle.counts.models} model entries).`)
  console.log('Point any OpenAI-compatible client at Ollama: http://localhost:11434/v1')

  return { imported, failed, names: [...names.entries()] }
}

/** What the cloud providers' keys mean elsewhere: a short JSON summary. */
export async function describeProviders(data) {
  const res = await readJsonSafe(data.credentialsFile)
  if (!res.ok) return null
  return res.value
}
