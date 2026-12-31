/**
 * Locating Atomic Chat on disk — a faithful port of the app's own resolution
 * (atomic-chat-core `src/config/data-folder.ts`, which follows
 * `src-tauri/src/core/app/{commands,models,constants}.rs`).
 *
 * The app keeps a tiny `settings.json` (`{ data_folder, autostart_preference }`) in its config
 * dir and everything else under `<data_folder>`. Two config dirs exist for historical reasons:
 * the legacy `Atomic-Chat` (Cargo package name) and the current `chat.atomic.app` (bundle id);
 * the legacy one wins whenever it exists.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const APP_IDENTIFIER = 'chat.atomic.app'
export const LEGACY_PACKAGE_NAME = 'Atomic-Chat'
export const DATA_FOLDER_ENV = 'ATOMIC_CORE_DATA_FOLDER'

/** `dirs::data_dir()` — Roaming AppData / Application Support / XDG data. */
function baseDir() {
  if (process.platform === 'win32') {
    return process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support')
  }
  return process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share')
}

/** `dirs::config_dir()` — only differs from data_dir on Linux (`~/.config`). */
function configBaseDir() {
  if (process.platform === 'linux') {
    return process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
  }
  return baseDir()
}

/** Where the app reads/writes its `settings.json`. */
export function resolveConfigFilePath() {
  const current = join(baseDir(), APP_IDENTIFIER)
  const legacy =
    process.platform === 'linux'
      ? join(configBaseDir(), LEGACY_PACKAGE_NAME)
      : join(baseDir(), LEGACY_PACKAGE_NAME)
  return join(existsSync(legacy) ? legacy : current, 'settings.json')
}

/** `build_default_data_folder` + the `.ai.app` suffix strip. */
export function defaultDataFolder() {
  const appName = process.env.APP_NAME ?? 'Atomic Chat'
  const path = join(baseDir(), appName, 'data')
  return path.endsWith('.ai.app') ? path.slice(0, -'.ai.app'.length) : path
}

/** `<data>`: explicit --data-folder → env override → `settings.json` → default location. */
export function resolveDataFolder(explicit) {
  if (explicit) return explicit
  const env = process.env[DATA_FOLDER_ENV]
  if (env && env.trim() !== '') return env
  try {
    const cfg = JSON.parse(readFileSync(resolveConfigFilePath(), 'utf8'))
    if (cfg && typeof cfg.data_folder === 'string') return cfg.data_folder
  } catch {
    // Fall through to the default location, exactly like the app does.
  }
  return defaultDataFolder()
}

/**
 * On-disk layout under `<data>` (atomic-chat-core `src/config/paths.ts`):
 *
 *   <data>/llamacpp/models/<id>/{model.yml, model.gguf, mmproj.gguf, *.part, *.tmp, *.url}
 *   <data>/mlx/models/<id>/{model.yml, config.json, *.safetensors}
 *   <data>/managed-models/<id>/                     (TensorRT-LLM / vLLM / SGLang store)
 *   <data>/atomic-core/{credentials.json, settings.json, instance.lock, logs/}
 *   <data>/local-api-server.json
 */
export function dataLayout(root) {
  const coreDir = join(root, 'atomic-core')
  return {
    root,
    appConfigFile: resolveConfigFilePath(),
    serverStateFile: join(root, 'local-api-server.json'),
    modelsDir: join(root, 'llamacpp', 'models'),
    mlxModelsDir: join(root, 'mlx', 'models'),
    managedModelsDir: join(root, 'managed-models'),
    diffusionModelsDir: join(root, 'diffusion', 'models'),
    audioModelsDir: join(root, 'audio', 'models'),
    coreDir,
    credentialsFile: join(coreDir, 'credentials.json'),
    coreSettingsFile: join(coreDir, 'settings.json'),
    processesFile: join(coreDir, 'processes.json'),
    instanceLockFile: join(coreDir, 'instance.lock'),
    logsDir: join(coreDir, 'logs'),
    imagesDir: join(root, 'images'),
    videosDir: join(root, 'videos'),
    audiosDir: join(root, 'audios'),
    chatCandidates: [join(root, 'threads'), join(root, 'chats'), join(root, 'conversations')],
  }
}
