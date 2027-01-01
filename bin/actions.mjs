/**
 * The actions behind both the CLI commands and the interactive menu:
 * where · doctor · fix · export · import · ollama · server · phone · lan.
 */
import { resolveDataFolder, dataLayout } from '../src/lib/paths.mjs'
import { runDoctor } from '../src/lib/doctor.mjs'
import { exportBundle, importBundle, describeBundle } from '../src/lib/migrate.mjs'
import { migrateToOllama } from '../src/lib/ollama.mjs'
import { lanAddresses, probePort, readJsonSafe } from '../src/lib/util.mjs'
import { runPhone } from '../src/lib/phone.mjs'
import { backupMenu, runBackupNow, defaultBackupDir } from '../src/lib/backup.mjs'
import { runUpdates } from '../src/lib/updates.mjs'
import { quickMenu } from '../src/lib/quick.mjs'
import { runReport } from '../src/lib/report.mjs'
import { modelsTableMenu } from '../src/lib/models-table.mjs'
import { checkChats } from '../src/lib/chat-check.mjs'
import { uncensorMenu } from '../src/lib/uncensor.mjs'
import { openWebUIMenu } from '../src/lib/openwebui.mjs'
import { gpuTransferMenu } from '../src/lib/gpu-transfer.mjs'
import { chatLocationMenu } from '../src/lib/chat-location.mjs'
import { longMemoryMenu } from '../src/lib/long-memory.mjs'
import { diskReportMenu } from '../src/lib/disk-report.mjs'
import { benchMenu } from '../src/lib/bench.mjs'
import { compareMenu } from '../src/lib/compare.mjs'
import { chainsMenu } from '../src/lib/chains.mjs'
import { benchScheduleMenu } from '../src/lib/bench-schedule.mjs'
import { recommendMenu } from '../src/lib/recommend.mjs'
import { journalMenu, performUndo, markRolledBack } from '../src/lib/journal.mjs'
import { readConfig, saveConfig } from '../src/lib/reminder.mjs'
import { toolkitVersionLabel } from '../src/lib/version.mjs'
import { askText } from '../src/lib/ui.mjs'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
export function getData(opts) {
  return dataLayout(resolveDataFolder(opts?.dataFolder))
}

export async function actHelp() {
  console.log(`Atomic Chat Toolkit v${toolkitVersionLabel()}`)
  console.log('')
  console.log(await readFile(new URL('./help.txt', import.meta.url), 'utf8'))
}

export async function actWhere(opts) {
  const data = getData(opts)
  console.log(`App config : ${data.appConfigFile}`)
  console.log(`Data folder: ${data.root}`)
  console.log(`Models     : ${data.modelsDir}`)
  console.log(`Core       : ${data.coreDir}`)
  console.log(`API keys   : ${data.credentialsFile}`)
}

export async function actDoctor(opts, { fix = false } = {}) {
  const data = getData(opts)
  const result = await runDoctor(data, { fix, yes: opts?.yes })
  return result.failed > 0 ? 1 : 0
}

/** Menu flow: diagnose, then offer the fix on the spot. */
export async function actDoctorMenu(opts) {
  const code = await actDoctor(opts)
  if (code !== 0) {
    const { choose } = await import('../src/lib/ui.mjs')
    const go = await choose('Найдены проблемы. Починить сейчас? (каждый шаг с бэкапом и подтверждением)', [
      'Да, починить',
      'Нет, посмотрю сам',
    ])
    if (go === 0) await runDoctor(getData(opts), { fix: true, yes: false })
  }
}

export async function actExport(opts) {
  const data = getData(opts)
  const out = opts?.out ?? join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`)
  console.log(`Экспорт в ${out} …`)
  const manifest = await exportBundle(data, out, { copyModels: opts?.copyModels })
  console.log(`Готово: чатов — ${manifest.counts.chats}, моделей — ${manifest.counts.models}${opts?.copyModels ? ', веса скопированы' : ' (без весов; --copy-models добавит их)'}.`)
  console.log('providers.json содержит API-ключи — не публикуйте бандл.')
}

/** Menu flow: export, asking whether to copy the weights (they are large). */
export async function actExportMenu(opts) {
  const { choose } = await import('../src/lib/ui.mjs')
  const kind = await choose('Что экспортировать:', [
    { label: 'Бандл для другого Atomic Chat', hint: 'чаты + модели + ключи' },
    { label: 'Чаты для Open WebUI', hint: 'веб-интерфейс Ollama, импорт одним файлом' },
  ])
  if (kind === 1) {
    const out = opts?.out ?? join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`)
    const { exportToOpenWebUI } = await import('../src/lib/openwebui.mjs')
    await exportToOpenWebUI(getData(opts), out)
    return
  }
  const withWeights = await choose('Копировать сами файлы моделей в бандл?', [
    'Только список моделей и данные (быстро, мало места)',
    'Вместе с весами (много гигабайт)',
  ])
  await actExport({ ...opts, copyModels: withWeights === 1 })
}

/** Open WebUI export/import menu, also the `openwebui` command. */
export async function actOpenWebUI(opts) {
  await openWebUIMenu(getData(opts), opts?.out)
}

export async function actImport(opts) {
  const data = getData(opts)
  let bundle = opts?.positional?.[0]
  if (!bundle) bundle = await askText('Путь к папке бандла (например, atomic-chat-export-2026-01-01)')
  if (!bundle) {
    console.log('Путь к бандлу не указан.')
    return 1
  }
  console.log(`Бандл: ${await describeBundle(bundle)}`)
  const notes = await importBundle(data, bundle, { yes: opts?.yes })
  for (const note of notes) console.log(`- ${note}`)
  console.log('Перезапустите Atomic Chat, чтобы увидеть импортированные данные.')
}

export async function actOllama(opts) {
  const data = getData(opts)
  const out = opts?.out ?? join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`)
  await migrateToOllama(data, { outDir: out, skipExisting: !opts?.force, force: opts?.force })
}

/** Check and explain the local OpenAI-compatible server(s). */
export async function actServer() {
  const probe = await probePort(1337)
  if (probe.healthy) {
    console.log('[OK]   Atomic Chat: http://localhost:1337/v1 отвечает — бэкенд поднят.')
  } else if (probe.open) {
    console.log(`[WARN] На :1337 кто-то слушает, но /v1/models ответил HTTP ${probe.status}.`)
  } else {
    console.log('[—]    Atomic Chat: на :1337 никто не слушает.')
    console.log('       Запустите Atomic Chat и загрузите любую модель — сервер поднимется сам,')
    console.log('       адрес для клиентов: http://localhost:1337/v1')
  }
  const ollama = await probePort(11434)
  if (ollama.healthy) console.log('[OK]   Ollama: http://localhost:11434/v1 отвечает.')
  else if (ollama.open) console.log(`[WARN] Ollama: слушает :11434, но /v1/models ответил HTTP ${ollama.status}.`)
  else console.log('[—]    Ollama: не запущен (команда: ollama serve)')

  const credentials = await readJsonSafe((await getData({})).credentialsFile)
  if (credentials.ok) console.log('[OK]   API-ключи хранятся и читаются.')
  else console.log('[—]    API-ключей нет (это нормально, если пользуетесь только локальными моделями).')

  const addresses = lanAddresses()
  if (addresses.length > 0) {
    console.log('')
    console.log('Для приложений на телефоне (та же Wi-Fi-сеть):')
    for (const ip of addresses) {
      console.log(`  http://${ip}:1337/v1  (Atomic Chat; в настройках поставьте host 0.0.0.0)`)
      console.log(`  http://${ip}:11434/v1 (Ollama; запуск: OLLAMA_HOST=0.0.0.0 ollama serve)`)
    }
  }
}

export async function actLan() {
  console.log('Atomic Chat: OpenAI-совместимый API на http://localhost:1337/v1.')
  console.log('Чтобы открыть его в сеть: Settings → сервер → host 0.0.0.0.')
  console.log('')
  const addresses = lanAddresses()
  if (addresses.length === 0) {
    console.log('LAN IPv4-адресов нет — подключите компьютер к Wi-Fi.')
    return
  }
  console.log('Приложениям на телефоне (Serval, Happier, FreeMilk и любым OpenAI-совместимым):')
  for (const ip of addresses) {
    console.log(`  Atomic Chat → http://${ip}:1337/v1`)
    console.log(`  Ollama      → http://${ip}:11434/v1  (запуск: OLLAMA_HOST=0.0.0.0)`)
  }
}

export async function actPhone(opts) {
  await runPhone(getData(opts))
}

/** The auto-backup menu. */
export async function actBackup(opts) {
  await backupMenu(getData(opts), opts?.backupDir)
}

/** Non-interactive backup run, also used by the scheduled task. */
export async function actBackupNow(opts) {
  const data = getData(opts)
  await runBackupNow(data, opts?.backupDir ?? defaultBackupDir(data))
}

/** Engine, app and toolkit update checks against GitHub releases. */
export async function actUpdates(opts) {
  await runUpdates(getData(opts))
}

/** The one-button quick actions. */
export async function actQuick(opts) {
  await quickMenu(getData(opts))
}

/** The bug-report file on the Desktop. */
export async function actReport(opts) {
  await runReport(getData(opts))
}

/** The model registry as a filterable table. */
export async function actModels(opts) {
  await modelsTableMenu(getData(opts))
}

/** Chat integrity check after an app update. */
export async function actCheckChats(opts) {
  await checkChats(getData(opts))
}

/** The censorship button (Ollama model variants with a no-refusal system prompt). */
export async function actUncensor() {
  await uncensorMenu()
}

/** One button: registry models onto the GPU through Ollama. */
export async function actGpuTransfer(opts) {
  await gpuTransferMenu(getData(opts))
}

/** Choose where chat files live: this disk, another disk, or the connected phone. */
export async function actChatPlace(opts) {
  await chatLocationMenu(getData(opts))
}

/** Long memory: history archive + memory file + real context-growth recipes. */
export async function actLongMemory(opts) {
  await longMemoryMenu(getData(opts))
}

/** Disk usage report and cleanup. */
export async function actDiskReport(opts) {
  await diskReportMenu(getData(opts))
}

/** GPU speed benchmark on the user's own models. */
export async function actBench(opts) {
  await benchMenu(opts ? getData(opts) : null)
}

/** Scheduled daily benchmark: setup, status and the slowdown warning. */
export async function actBenchSchedule(opts) {
  await benchScheduleMenu(getData(opts))
}

/** Non-interactive scheduled benchmark run. */
export async function actBenchNow(opts) {
  const { benchScheduledRun } = await import('../src/lib/bench-schedule.mjs')
  const model = opts?.positional?.[0]
  if (!model) {
    console.log('Использование: atct bench-now "<модель>" --endpoint <base-url> --out <csv-файл>')
    process.exitCode = 1
    return
  }
  process.exitCode = await benchScheduledRun({
    model,
    base: opts?.endpoint ?? 'http://localhost:11434/v1',
    csvFile: opts?.out ?? join(process.cwd(), 'atct-benchmarks.csv'),
  })
}

/** What to keep on the GPU: registry sorted into VRAM / offload / phone buckets. */
export async function actFit(opts) {
  await recommendMenu(getData(opts))
}

/** The transfer journal with safe rollbacks. */
export async function actJournal(opts) {
  await journalMenu(getData(opts))
}

/** Rollback from the command line: --last or an explicit record id. */
export async function actRollback(opts) {
  const data = getData(opts)
  const config = await readConfig(data)
  const transfers = config.transfers ?? []
  let record = null
  if (opts?.last) {
    record = [...transfers].reverse().find((t) => t.undo && !t.undone) ?? null
    if (!record) {
      console.log('Нет незавершённых откатываемых переносов.')
      return
    }
  } else if (opts?.positional?.[0]) {
    record = transfers.find((t) => t.id === opts.positional[0]) ?? null
    if (!record) {
      console.log(`Запись с id ${opts.positional[0]} не найдена — список: atct journal.`)
      return
    }
  } else {
    console.log('Использование: atct rollback --last   |   atct rollback <id>')
    return
  }
  console.log(`Откат: ${record.summary} (${record.at})`)
  const done = await performUndo(data, record)
  if (done) {
    const fresh = await readConfig(data)
    const found = (fresh.transfers ?? []).find((t) => t.id === record.id)
    if (found) {
      found.undone = true
      await saveConfig(data, fresh)
    }
    await markRolledBack(data, record.id, 'rolled back via CLI')
    console.log('Перенос откачан.')
  }
}

/** Side-by-side answer comparison of two models. */
export async function actCompare() {
  await compareMenu()
}

/** Model chains: compose and run multi-model pipelines. */
export async function actChains(opts) {
  await chainsMenu(getData(opts))
}
