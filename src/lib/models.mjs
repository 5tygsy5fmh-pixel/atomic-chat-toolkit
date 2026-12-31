/**
 * Model discovery over Atomic Chat's shared GGUF tree (`<data>/llamacpp/models`),
 * the MLX tree (`<data>/mlx/models`) and the managed store (`<data>/managed-models`).
 *
 * A model is a directory holding a `model.yml` (see atomic-chat-core
 * `src/contracts/model-yml.ts`): `repository`, `revision`, `architectures`,
 * `files: [{path, size, sha256}]`. Relative `path` values are joined onto `<data>`;
 * absolute ones stay as they are.
 */
import { join, relative, sep } from 'node:path'
import { readFile } from 'node:fs/promises'
import { isGguf, walk } from './util.mjs'

/**
 * Deliberately tiny YAML reader: it only has to survive this app's `model.yml`
 * (simple `key: value` lines and one `files:` list of `- key: value` entries).
 * Comments are stripped; quoted values are unquoted.
 */
export function parseModelYml(text) {
  const keys = {}
  const files = []
  let inFiles = false
  let current = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trimEnd()
    if (!line.trim()) continue
    const indent = (line.match(/^\s*/) ?? [''])[0].length
    const trimmed = line.trim()

    if (inFiles && trimmed.startsWith('- ')) {
      current = {}
      files.push(current)
      const rest = trimmed.slice(2).trim()
      const m = rest.match(/^([\w.-]+):\s*(.*)$/)
      if (m) current[m[1]] = unquote(m[2])
      continue
    }
    const m = trimmed.match(/^([\w.-]+):\s*(.*)$/)
    if (!m) continue
    const [, key, value] = m
    if (indent <= 2) {
      inFiles = key === 'files'
      current = null
      if (value !== '') keys[key] = unquote(value)
    } else if (current) {
      current[key] = unquote(value)
    }
  }
  return { keys, files }
}

function unquote(value) {
  return value.replace(/^["']|["']$/g, '')
}

/** Id from the directory holding its `model.yml`: relative to `modelsDir`, `\` → `/`. */
export function modelIdFromDir(modelsDir, modelDir) {
  return relative(modelsDir, modelDir).split(sep).join('/')
}

function kindFor(modelsDir, dir) {
  if (dir.startsWith(modelsDir.gguf)) return 'gguf'
  if (dir.startsWith(modelsDir.mlx)) return 'mlx'
  if (dir.startsWith(modelsDir.managed)) return 'managed'
  return 'unknown'
}

/** Every registered model, with its declared files checked against what is on disk. */
export async function listModels(data) {
  const roots = {
    gguf: data.modelsDir,
    mlx: data.mlxModelsDir,
    managed: data.managedModelsDir,
  }
  const models = []
  for (const [kind, dir] of Object.entries(roots)) {
    const entries = await walk(dir, { maxDepth: 8 })
    for (const entry of entries) {
      if (entry.dir || entry.rel.split('/').pop() !== 'model.yml') continue
      const modelDir = entry.path.slice(0, -'model.yml'.length - 1)
      const id = modelIdFromDir(dir, modelDir)
      let text = ''
      try {
        text = await readFile(entry.path, 'utf8')
      } catch {
        text = ''
      }
      const { keys, files } = parseModelYml(text)
      const actual = await listModelFiles(modelDir)
      models.push({
        kind,
        id,
        dir: modelDir,
        ymlPath: entry.path,
        keys,
        declaredFiles: files,
        files: actual,
      })
    }
  }
  return models.sort((a, b) => a.id.localeCompare(b.id))
}

async function listModelFiles(modelDir) {
  const entries = await walk(modelDir, { maxDepth: 2, skip: new Set() })
  const out = []
  for (const e of entries) {
    if (e.dir) continue
    const lower = e.rel.toLowerCase()
    const file = {
      name: e.rel,
      path: e.path,
      size: e.size,
      partial: lower.endsWith('.part') || lower.endsWith('.tmp') || lower.endsWith('.unfinished'),
      pointer: lower.endsWith('.url'),
    }
    if (lower.endsWith('.gguf')) file.gguf = await isGguf(e.path)
    out.push(file)
  }
  return out
}

/**
 * The GGUF to hand to a backend: the first shard of a split GGUF, else the largest one.
 * llama.cpp and Ollama both resolve the remaining shards from the first one.
 */
export function pickGguf(model) {
  const ggufs = model.files.filter((f) => f.gguf === true)
  if (ggufs.length === 0) return null
  const firstShard = ggufs.find((f) => /-00001-of-\d+-/.test(f.name) || /-00001-of-/.test(f.name))
  if (firstShard) return firstShard
  return ggufs.reduce((best, f) => (f.size > best.size ? f : best), ggufs[0])
}

/**
 * Where a `model.yml` file entry lives on disk: absolute paths stay, relative ones
 * are joined onto `<data>` (the app's `resolve_model_by_id` rule).
 */
export function resolveDeclaredPath(data, model, declared) {
  const p = declared?.path
  if (!p) return null
  return p.match(/^([a-zA-Z]:)?[\\/]/) ? p : join(data.root, p)
}
