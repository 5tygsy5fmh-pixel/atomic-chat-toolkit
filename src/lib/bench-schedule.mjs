/**
 * Scheduled speed benchmark: one chosen model measured every day by a task this
 * module creates (schtasks on Windows, a crontab line elsewhere), results appended
 * to the shared benchmark CSV. When the speed drops between days for that model,
 * the menus print «стало медленнее после X — вероятно, драйвер или движок».
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { run } from './util.mjs'
import { benchOnce, saveCsv, DEFAULT_PROMPT } from './bench.mjs'
import { listModelsOn } from './bench-list.mjs'
import { choose, askText, pause } from './ui.mjs'
import { readConfig, saveConfig } from './reminder.mjs'

const TASK_NAME = 'AtomicChatToolkitBench'
/** A drop below 85% of the previous day is a slowdown worth reporting. */
const DROP_THRESHOLD = 0.85

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'atct.mjs')

/** The last two speed numbers recorded for one model in the CSV. */
async function lastTwoSpeeds(csvFile, model) {
  if (!existsSync(csvFile)) return null
  const { readFile } = await import('node:fs/promises')
  const rows = (await readFile(csvFile, 'utf8')).split(/\r?\n/).slice(1)
  const speeds = []
  for (const line of rows) {
    const columns = line.split(',')
    if (columns.length < 6) continue
    if (columns[2] !== model) continue
    const tokensPerSecond = Number(columns[5])
    if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) continue
    speeds.push({ date: columns[0], tokensPerSecond })
  }
  if (speeds.length < 2) return null
  return { previous: speeds[speeds.length - 2], last: speeds[speeds.length - 1] }
}

/** Verdict for the menus: is the scheduled model slower than yesterday? */
export async function slowdownVerdict(csvFile, model) {
  if (!model) return null
  const pair = await lastTwoSpeeds(csvFile, model)
  if (!pair) return null
  if (pair.last.tokensPerSecond < pair.previous.tokensPerSecond * DROP_THRESHOLD) {
    return {
      message: `⚠ Замер по расписанию: «${model}» стала медленнее — ${pair.last.tokensPerSecond.toFixed(1)} ток/с против ${pair.previous.tokensPerSecond.toFixed(1)} (${pair.previous.date.slice(0, 10)}). Стало медленнее после ${pair.previous.date.slice(0, 10)} — вероятно, драйвер или движок.`,
    }
  }
  return null
}

/** The non-interactive run the scheduled task executes. */
export async function benchScheduledRun({ model, base, csvFile, prompt = DEFAULT_PROMPT, maxTokens = 200 }) {
  console.log(`Замер по расписанию: ${model} на ${base} → ${csvFile}`)
  try {
    const result = await benchOnce(base, model, prompt, maxTokens)
    await saveCsv(csvFile, 'schedule', [{ model, ok: true, ...result }])
    console.log(`Готово: ${result.tokensPerSec.toFixed(1)} ток/с, первый токен ${result.ttft.toFixed(2)} с, ${result.tokens} токенов.`)
    const verdict = await slowdownVerdict(csvFile, model)
    if (verdict) console.log(verdict.message)
    return 0
  } catch (error) {
    console.log(`[ОШИБКА] ${error.message}`)
    console.log('Подсказка: сервер должен быть запущен (ollama serve или llama-server), модель — доступна.')
    await saveCsv(csvFile, 'schedule', [{ model, ok: false, error: error.message }])
    return 1
  }
}

async function scheduleWindows({ model, base, csvDir, time }) {
  const batPath = join(csvDir, 'atct-bench-task.bat')
  const csvFile = join(csvDir, 'atct-benchmarks.csv')
  const bat = [
    '@echo off',
    `cd /d "${csvDir}"`,
    `"${process.execPath}" "${scriptPath}" bench-now "${model}" --endpoint "${base}" --out "${csvFile}" >> "${join(csvDir, 'bench-task.log')}" 2>&1`,
  ].join('\r\n')
  await mkdirWrap(csvDir)
  await writeFile(batPath, `${bat}\r\n`)
  const res = await run('schtasks', ['/Create', '/TN', TASK_NAME, '/SC', 'DAILY', '/ST', time, '/TR', `"${batPath}"`, '/F'])
  return { res, batPath }
}

async function mkdirWrap(dir) {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
}

async function scheduleFlow(data) {
  const endpoint = await (async () => {
    const { pickEndpoint } = await import('./bench.mjs')
    return pickEndpoint()
  })()
  if (!endpoint) return
  let ids
  try {
    ids = await listModelsOn(endpoint.base)
  } catch (error) {
    console.log(`[ОШИБКА] ${error.message} — сервер должен быть запущен на время настройки.`)
    await pause()
    return
  }
  const pick = await choose('Какую модель мерять каждый день?', ids.map((id) => ({ label: id })))
  if (pick < 0) return
  const model = ids[pick]
  const csvDir = await askText('Где держать CSV и журнал замеров', process.cwd())
  if (process.platform === 'win32') {
    const time = await askText('Во сколько каждый день (ЧЧ:ММ)', '09:00')
    const { res, batPath } = await scheduleWindows({ model, base: endpoint.base, csvDir, time })
    if (res.code === 0) {
      console.log(`Задача «${TASK_NAME}» создана: каждый день в ${time} (${batPath}).`)
      console.log('Результаты дописываются в тот же atct-benchmarks.csv; падение скорости — предупреждение в меню.')
    } else {
      console.log(`[ОШИБКА] Планировщик не принял задачу: ${res.stderr.trim() || res.stdout.trim()}`)
    }
  } else {
    console.log('Здесь нет Планировщика Windows — добавьте в crontab строку (crontab -e):')
    console.log(`  0 9 * * * "${process.execPath}" "${scriptPath}" bench-now "${model}" --endpoint "${endpoint.base}" --out "${join(csvDir, 'atct-benchmarks.csv')}"`)
  }

  const config = await readConfig(data)
  config.bench_schedule = { model, endpoint: endpoint.base, csv_dir: csvDir, created_at: new Date().toISOString() }
  await saveConfig(data, config)
}

async function taskStatusFlow() {
  if (process.platform !== 'win32') {
    console.log('Проверка задачи работает в Windows (schtasks); на этой системе смотрите crontab.')
    return
  }
  const res = await run('schtasks', ['/Query', '/TN', TASK_NAME, '/FO', 'LIST'])
  console.log(res.code === 0 ? res.stdout.trim() : `Задача «${TASK_NAME}» не настроена.`)
}

async function taskDeleteFlow(data) {
  if (process.platform !== 'win32') {
    console.log('Удаление задачи работает в Windows (schtasks); на этой системе уберите строку из crontab.')
    return
  }
  const res = await run('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'])
  if (res.code === 0) {
    const config = await readConfig(data)
    delete config.bench_schedule
    await saveConfig(data, config)
    console.log(`Задача «${TASK_NAME}» удалена, настройка очищена.`)
  } else {
    console.log(`Не удалось удалить: ${res.stderr.trim()}`)
  }
}

/** The scheduled-benchmark menu. */
export async function benchScheduleMenu(data) {
  for (;;) {
    const config = await readConfig(data)
    const record = config.bench_schedule ?? null
    console.log('')
    if (record) {
      console.log(`Расписание: «${record.model}» на ${record.endpoint}, CSV: ${join(record.csv_dir, 'atct-benchmarks.csv')}`)
      const verdict = await slowdownVerdict(join(record.csv_dir, 'atct-benchmarks.csv'), record.model)
      if (verdict) console.log(verdict.message)
    } else {
      console.log('Расписание не настроено.')
    }

    const choice = await choose('Замер по расписанию:', [
      'Настроить ежедневный замер',
      'Проверить задачу планировщика',
      'Удалить задачу планировщика',
      'Назад',
    ])
    if (choice === 0) await scheduleFlow(data)
    else if (choice === 1) await taskStatusFlow()
    else if (choice === 2) await taskDeleteFlow(data)
    else return
    console.log('')
    const again = await choose('', ['Ещё что-то по расписанию', 'Назад в меню'])
    if (again !== 0) return
  }
}
