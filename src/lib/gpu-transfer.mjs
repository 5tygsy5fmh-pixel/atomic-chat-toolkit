/**
 * One button: models from the Atomic Chat registry get onto the GPU through Ollama.
 * The registry is compared with what Ollama already has (`ollama list`) and has
 * loaded (`ollama ps`); missing models are imported (`ollama create`), the ones
 * already there are NOT re-transferred — they are listed as "и так на видеокарте".
 * At the end a chosen model is loaded into VRAM right away and `/v1/models` is
 * checked to confirm it answers.
 */
import { spawn } from 'node:child_process'
import { choose } from './ui.mjs'
import { probePort, run } from './util.mjs'
import { listModels } from './models.mjs'
import { registerModelsInOllama, safeName } from './ollama.mjs'
import { logTransfer } from './journal.mjs'

/** Names of models Ollama has imported (`ollama list`, first column). */
async function ollamaListNames() {
  const list = await run('ollama', ['list'])
  return (list.stdout || '')
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[0])
    .filter(Boolean)
}

/** Make sure the Ollama server is up; start it detached when it is not. */
async function ensureOllamaServing() {
  let probe = await probePort(11434)
  if (probe.open) return true
  try {
    spawn('ollama', ['serve'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  } catch {
    return false
  }
  for (let attempt = 0; attempt < 12; attempt += 1) {
    probe = await probePort(11434)
    if (probe.open) return true
    await new Promise((resolve) => setTimeout(resolve, 600))
  }
  return false
}

/** What Ollama currently holds in memory/VRAM (`ollama ps`). */
async function ollamaPs() {
  const res = await run('ollama', ['ps'])
  return res.code === 0 ? res.stdout.trim() : ''
}

export async function gpuTransferMenu(data) {
  const version = await run('ollama', ['--version'])
  if (version.code !== 0) {
    console.log('Ollama не найдена (`ollama --version` не отвечает).')
    console.log('Установите её с https://ollama.com/download — через неё модели и попадают на видеокарту.')
    return
  }

  console.log('Поднимаю сервер Ollama, если он ещё не работает…')
  if (!(await ensureOllamaServing())) {
    console.log('[ОШИБКА] Ollama не отвечает на :11434 даже после запуска — выполните вручную `ollama serve` и повторите.')
    return
  }
  console.log('Ollama работает.')

  const models = await listModels(data)
  const transferable = new Map()
  for (const model of models) {
    if (model.kind !== 'gguf') continue
    if (!model.files.some((f) => f.gguf === true)) continue
    transferable.set(safeName(model.id), model)
  }
  if (transferable.size === 0) {
    console.log('В реестре нет ни одной читаемой GGUF-модели — перекачивать нечего.')
    return
  }

  console.log('Сверяю реестр Atomic Chat с тем, что уже в Ollama…')
  const state = { imported: [], already: [], failed: [] }
  await registerModelsInOllama(data, {
    skipExisting: true,
    force: false,
    onEvent: (event) => {
      switch (event.type) {
        case 'version':
          break
        case 'skip':
          state.already.push(event.name)
          break
        case 'unsupported':
          state.failed.push(`${event.id} (не GGUF)`)
          break
        case 'done':
          state.imported.push(event.name)
          console.log(`[ИМПОРТ] ${event.name} — готово`)
          break
        case 'fail':
          state.failed.push(`${event.id} — ${event.detail}`)
          console.log(`[ОШИБКА] ${event.id}: ${event.detail}`)
          break
        default:
          break
      }
    },
  })

  console.log('')
  if (state.already.length > 0) {
    console.log('Эти модели и так на видеокарте (уже в Ollama) — перекачивать по кругу не нужно:')
    for (const name of state.already) console.log(`  • ${name}`)
  }
  if (state.imported.length > 0) {
    console.log(`Только что импортировано: ${state.imported.length} шт. — ${state.imported.join(', ')}`)
    await logTransfer(data, {
      type: 'ollama-import',
      summary: `${state.imported.length} модель(ей) реестра импортировано в Ollama (кнопка «на видеокарту»)`,
      details: { imported: state.imported.length, names: state.imported },
      undo: { kind: 'ollama-import', names: state.imported },
    })
  }
  if (state.failed.length > 0) {
    console.log('Не перенеслись:')
    for (const note of state.failed) console.log(`  − ${note}`)
  }

  const ps = await ollamaPs()
  console.log('')
  console.log('Сейчас загружено в память/VRAM (ollama ps):')
  console.log(ps || '  (ничего не загружено — модели грузятся при первом запросе)')

  const available = [...transferable.keys()].filter((name) => state.already.includes(name) || state.imported.includes(name))
  if (available.length === 0) {
    console.log('Нет ни одной готовой модели — загрузить в VRAM нечего.')
    return
  }
  const load = await choose('Загрузить модель в VRAM прямо сейчас?', [
    ...available.map((name) => ({ label: name })),
    { label: 'Не сейчас' },
  ])
  if (load < 0 || load === available.length) {
    console.log('Хорошо — модели загрузятся сами при первом запросе.')
  } else {
    const name = available[load]
    console.log(`Загружаю ${name} в VRAM (одноразовый запрос, это может занять минуты — модель весит немало)…`)
    const res = await run('ollama', ['run', name, 'Answer with the single word: OK'])
    if (res.code === 0) {
      console.log(`Ответ модели: ${res.stdout.trim().split('\n')[0].slice(0, 80) || '(пусто)'}`)
      console.log((await ollamaPs()).split('\n').slice(1).join('\n'))
    } else {
      console.log(`[ОШИБКА] загрузки: ${res.stderr.trim().slice(0, 200)}`)
      console.log('Подсказка: если модель больше 8 ГБ VRAM, Ollama выгрузит часть слоёв в обычную RAM — это нормально.')
    }
  }

  const probe = await probePort(11434)
  if (probe.healthy) {
    console.log('[ГОТОВО] http://localhost:11434/v1 отвечает на /v1/models — модели доступны видеокарте и любым клиентам.')
  } else {
    console.log(`[ЖДЁТ]   :11434 слушает, но /v1/models ответил HTTP ${probe.status}.`)
  }
  console.log('Адрес для Atomic Chat и телефонных приложений: http://localhost:11434/v1 (для сети — OLLAMA_HOST=0.0.0.0).')
}
