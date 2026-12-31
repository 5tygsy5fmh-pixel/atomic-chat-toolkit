/**
 * The bug-report bundle: everything a GitHub issue needs in one text file on the
 * Desktop — engine and app versions, the doctor's findings, the model list,
 * recent log errors and the server addresses. No API keys: this module never
 * reads credentials.json or the server state's secret fields, and says so in the file.
 */
import { existsSync } from 'node:fs'
import { homedir, platform, release } from 'node:os'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { runDoctor } from './doctor.mjs'
import { listModels } from './models.mjs'
import { installedVersions, appVersionFromLogs } from './updates.mjs'
import { probePort, readJsonSafe, ts } from './util.mjs'
import { toolkitVersionLabel } from './version.mjs'

const ENGINES = [
  { id: 'llamacpp', label: 'llama.cpp TurboQuant' },
  { id: 'llamacpp-upstream', label: 'llama.cpp upstream' },
  { id: 'atomic-prism', label: 'PrismML llama.cpp' },
  { id: 'atomic-engine', label: 'atomic-engine' },
]

/** Capture what a step prints, to embed it verbatim into the report. */
function captureConsole() {
  const chunks = []
  const originalOut = process.stdout.write.bind(process.stdout)
  const originalErr = process.stderr.write.bind(process.stderr)
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(String(chunk))
    return originalOut(chunk, ...rest)
  }
  process.stderr.write = (chunk, ...rest) => {
    chunks.push(String(chunk))
    return originalErr(chunk, ...rest)
  }
  return { text: () => chunks.join('').replace(/\x1B\[[0-9;?]*[a-zA-Z]/g, ''), restore: () => { process.stdout.write = originalOut; process.stderr.write = originalErr } }
}

function serverSummary(data) {
  const state = data.serverStateFile
  const summary = { file: state, present: false, fields: [] }
  // Only the field *names* are reported — a state file can hold the server's key.
  return readJsonSafe(state).then((res) => {
    if (res.ok && res.value && typeof res.value === 'object') {
      summary.present = true
      summary.fields = Object.keys(res.value)
    }
    return summary
  })
}

export async function runReport(data, { outDir } = {}) {
  const lines = []
  const add = (text = '') => lines.push(text)

  add('Atomic Chat Toolkit — отчёт о системе')
  add(`Дата: ${ts()}`)
  add(`Утилита: v${toolkitVersionLabel()}`)
  add(`Система: ${platform()} ${release()}`)
  add(`Папка данных Atomic Chat: ${data.root}`)
  add('Ключи API не собирались: credentials.json и секретные поля файлов состояния не читались.')
  add('')

  add('── Версии ──')
  const app = await appVersionFromLogs(data)
  add(`Atomic Chat (из логов): ${app ? `v${app}` : 'определить не удалось'}`)
  for (const engine of ENGINES) {
    const versions = await installedVersions(data, engine.id)
    add(`${engine.label}: ${versions.length > 0 ? versions.join(', ') : 'не установлен'}`)
  }
  add('')

  add('── Диагностика (doctor) ──')
  const capture = captureConsole()
  try {
    await runDoctor(data, {})
  } finally {
    capture.restore()
  }
  add(capture.text().trimEnd())
  add('')

  add('── Модели ──')
  const models = await listModels(data)
  if (models.length === 0) add('Реестр пуст.')
  for (const model of models) {
    const size = model.files.reduce((sum, f) => sum + f.size, 0)
    add(`${model.kind} | ${model.id} | ${size} байт | файлов: ${model.files.length}`)
  }
  add('')

  add('── Серверы ──')
  const atomic = await probePort(1337)
  add(`Atomic Chat :1337 — ${atomic.healthy ? 'отвечает на /v1/models' : atomic.open ? `слушает, но HTTP ${atomic.status}` : 'не запущен'}`)
  const ollama = await probePort(11434)
  add(`Ollama :11434 — ${ollama.healthy ? 'отвечает на /v1/models' : ollama.open ? `слушает, но HTTP ${ollama.status}` : 'не запущен'}`)
  const stateSummary = await serverSummary(data)
  add(`Файл состояния сервера (${stateSummary.file}): ${stateSummary.present ? `есть, поля: ${stateSummary.fields.join(', ')}` : 'нет'}`)
  add('')

  add('── Последние ошибки из логов ──')
  const { walk } = await import('./util.mjs')
  const logs = await walk(data.logsDir, { maxDepth: 2, skip: new Set() })
  const logFiles = logs.filter((e) => !e.dir).sort((a, b) => b.path.localeCompare(a.path))
  let errorLines = 0
  for (const log of logFiles) {
    if (errorLines >= 25) break
    try {
      const { readFile: readText } = await import('node:fs/promises')
      const text = await readText(log.path, 'utf8')
      for (const line of text.split(/\r?\n/).reverse()) {
        if (errorLines >= 25) break
        if (/error|fail|exception|panic/i.test(line)) {
          add(`${log.rel}: ${line.trim().slice(0, 240)}`)
          errorLines += 1
        }
      }
    } catch {
      /* unreadable log */
    }
  }
  if (errorLines === 0) add('Свежих ошибок не найдено.')
  add('')

  // The Desktop when it exists, otherwise the home folder, otherwise the working directory.
  const desktop = join(homedir(), 'Desktop')
  const targetDir = existsSync(desktop) ? desktop : homedir()
  const stamp = ts().replace(/[:.]/g, '-').slice(0, 19)
  const file = join(outDir ?? targetDir, `atomic-chat-report-${stamp}.txt`)
  await writeFile(file, `${lines.join('\n')}\n`)

  console.log('')
  console.log(`Отчёт сохранён: ${file}`)
  console.log('')
  console.log('Готовая ссылка на раздел Issues:')
  console.log('  https://github.com/AtomicBot-ai/Atomic-Chat/issues/new/choose')
  console.log('')
  console.log('Шаблон тела багрепорта (вставьте в описание, файл приложите или вставьте его текст):')
  console.log('  ┌─────────────')
  console.log('  │ Что случилось: <опишите ошибку, например «Failed to load the model»>')
  console.log('  │ Как воспроизвести: <шаги>')
  console.log('  │ Ожидание: <что должно было произойти>')
  console.log('  │ Версия Atomic Chat: <см. отчёт>')
  console.log('  │ ОС и железо: <Windows 11, RTX 3050 …>')
  console.log('  │ Подробности: в приложенном отчёте atomic-chat-report-….txt')
  console.log('  └─────────────')
  return file
}
