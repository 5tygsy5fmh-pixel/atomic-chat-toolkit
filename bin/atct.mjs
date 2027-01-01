#!/usr/bin/env node
/**
 * atct — Atomic Chat Toolkit
 *
 * Without arguments (or with `menu`) it opens the interactive terminal menu:
 * everything — diagnostics, repair, data transfer, the local server, the phone —
 * is done from the menu, one keypress at a time. The commands below still work.
 */
import { choose, clearScreen, pause } from '../src/lib/ui.mjs'
import { resolveDataFolder, dataLayout } from '../src/lib/paths.mjs'
import { runDoctor } from '../src/lib/doctor.mjs'
import { runWizard } from '../src/lib/wizard.mjs'
import { ensureRemindSetup, maybeSilentCheck, setRemind } from '../src/lib/reminder.mjs'
import { toolkitVersionLabel } from '../src/lib/version.mjs'
import {
  actHelp,
  actWhere,
  actDoctor,
  actDoctorMenu,
  actExport,
  actExportMenu,
  actImport,
  actOllama,
  actServer,
  actLan,
  actPhone,
  actBackup,
  actBackupNow,
  actUpdates,
  actQuick,
  actReport,
  actModels,
  actCheckChats,
  actUncensor,
  actOpenWebUI,
  actGpuTransfer,
  actChatPlace,
  actLongMemory,
  actDiskReport,
  actBench,
  actCompare,
  actChains,
  actBenchSchedule,
  actBenchNow,
  actFit,
  actJournal,
  actRollback,
  actBackendFix,
} from './actions.mjs'

const [, , command, ...rest] = process.argv

function parseOptions(argv) {
  const opts = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--fix') opts.fix = true
    else if (arg === '--yes' || arg === '-y') opts.yes = true
    else if (arg === '--copy-models') opts.copyModels = true
    else if (arg === '--force') opts.force = true
    else if (arg === '--out') opts.out = argv[++i] ?? ''
    else if (arg === '--endpoint') opts.endpoint = argv[++i] ?? ''
    else if (arg === '--last') opts.last = true
    else if (arg === '--backup-dir') opts.backupDir = argv[++i] ?? ''
    else if (arg === '--data-folder') opts.dataFolder = argv[++i] ?? ''
    else positional.push(arg)
  }
  opts.positional = positional
  return opts
}

const opts = parseOptions(rest)

/** The interactive menu: every action behind one button. */
async function runMenu() {
  try {
    const remindData = dataLayout(resolveDataFolder(opts?.dataFolder))
    await ensureRemindSetup(remindData)
    await maybeSilentCheck(remindData)
  } catch {
    /* the reminder must never break the menu */
  }
  const items = [
    { label: 'Мастер: всё в один шаг', hint: 'проверка → перенос → сервер, одной кнопкой' },
    { label: 'Быстрые действия', hint: 'фикс загрузки модели · хост и ключ · перенос' },
    { label: 'Проверить компьютер', hint: 'диагностика Atomic Chat' },
    { label: 'Починить найденное', hint: 'безопасный ремонт с бэкапами' },
    { label: 'Сервер: поднять/проверить', hint: 'локальный бэкенд и адреса' },
    { label: 'Перенести всё в Ollama', hint: 'модели + чаты + ключи' },
    { label: 'Модели → на видеокарту', hint: 'одной кнопкой, без перекачки по кругу' },
    { label: 'Экспорт всего в бандл', hint: 'для другого компьютера' },
    { label: 'Импорт бандла', hint: 'восстановить перенос' },
    { label: 'Автобэкап чатов', hint: 'раз в день, хранить 7 копий' },
    { label: 'Место для чатов: диск или телефон', hint: 'перенос + ссылка на старом месте' },
    { label: 'Долгая память: история + саммари', hint: 'ИИ на видеокарте, память — бесплатно' },
    { label: 'Место и чистка: отчёт', hint: 'что занимает диск + безопасные действия' },
    { label: 'Замер скорости видеокарты', hint: 'ток/с и первый токен, сравнение в CSV' },
    { label: 'Сравнить ответы моделей', hint: 'бок о бок, вердикт в CSV' },
    { label: 'Связки моделей', hint: 'цепочки: одна делает одно, другая другое' },
    { label: 'Замер по расписанию', hint: 'ежедневный замер + алерт о просадке' },
    { label: 'Что держать на видеокарте', hint: 'реестр по размерам и замерам' },
    { label: 'Журнал переносов', hint: 'что, когда, куда + откат' },
    { label: 'Проверить обновления', hint: 'движки, Atomic Chat, сама утилита' },
    { label: 'Телефон: память и второй ИИ', hint: 'Redmi по USB или Wi-Fi' },
    { label: 'Модели: таблица и фильтры', hint: 'поиск, «только битые», удаление' },
    { label: 'Проверить чаты после обновления', hint: 'целостность + карантин копий' },
    { label: 'Цензура: снять с модели', hint: 'вариант в Ollama без отказов' },
    { label: 'Отчёт для багрепорта', hint: 'всё для issue одним файлом' },
    { label: 'Где мои данные', hint: 'пути' },
    { label: 'Помощь', hint: 'команды терминала' },
    { label: 'Выход' },
  ]
  for (;;) {
    clearScreen()
    const pick = await choose(`Atomic Chat Toolkit v${toolkitVersionLabel()} — выберите действие:`, items)
    if (pick < 0 || pick === items.length - 1) break
    clearScreen()
    switch (pick) {
      case 0:
        await runWizard(opts)
        break
      case 1:
        await actQuick(opts)
        break
      case 2:
        await actDoctor(opts)
        await actDoctorMenu(opts)
        break
      case 3:
        await runDoctor(dataLayout(resolveDataFolder(opts?.dataFolder)), { fix: true, yes: false })
        break
      case 4:
        await actServer(opts)
        break
      case 5:
        await actOllama(opts)
        break
      case 6:
        await actGpuTransfer(opts)
        break
      case 7:
        await actExportMenu(opts)
        break
      case 8:
        await actImport(opts)
        break
      case 9:
        await actBackup(opts)
        break
      case 10:
        await actChatPlace(opts)
        break
      case 11:
        await actLongMemory(opts)
        break
      case 12:
        await actDiskReport(opts)
        break
      case 13:
        await actBench(opts)
        break
      case 14:
        await actCompare()
        break
      case 15:
        await actChains(opts)
        break
      case 16:
        await actBenchSchedule(opts)
        break
      case 17:
        await actFit(opts)
        break
      case 18:
        await actJournal(opts)
        break
      case 19:
        await actUpdates(opts)
        break
      case 20:
        await actPhone(opts)
        break
      case 21:
        await actModels(opts)
        break
      case 22:
        await actCheckChats(opts)
        break
      case 23:
        await actUncensor()
        break
      case 24:
        await actReport(opts)
        break
      case 25:
        await actWhere(opts)
        break
      case 26:
        await actHelp()
        break
      default:
        break
    }
    await pause()
  }
}

async function main() {
  switch (command ?? 'menu') {
    case 'menu':
      await runMenu()
      return
    case 'help':
    case '--help':
    case '-h':
      await actHelp()
      return
    case 'where':
      await actWhere(opts)
      return
    case 'doctor': {
      process.exitCode = await actDoctor(opts, { fix: opts.fix })
      return
    }
    case 'export':
      await actExport(opts)
      return
    case 'import': {
      process.exitCode = (await actImport(opts)) ?? 0
      return
    }
    case 'ollama':
      await actOllama(opts)
      return
    case 'server':
      await actServer(opts)
      return
    case 'phone':
      await actPhone(opts)
      return
    case 'backup':
      await actBackup(opts)
      return
    case 'backup-now':
      await actBackupNow(opts)
      return
    case 'lan':
      await actLan()
      return
    case 'updates':
      await actUpdates(opts)
      return
    case 'quick':
      await actQuick(opts)
      return
    case 'report':
      await actReport(opts)
      return
    case 'models':
      await actModels(opts)
      return
    case 'check-chats':
      await actCheckChats(opts)
      return
    case 'uncensor':
      await actUncensor()
      return
    case 'openwebui':
      await actOpenWebUI(opts)
      return
    case 'gpu':
      await actGpuTransfer(opts)
      return
    case 'chat-place':
      await actChatPlace(opts)
      return
    case 'memory':
      await actLongMemory(opts)
      return
    case 'disk':
      await actDiskReport(opts)
      return
    case 'bench':
      await actBench(opts)
      return
    case 'compare':
      await actCompare()
      return
    case 'chains':
      await actChains(opts)
      return
    case 'bench-task':
      await actBenchSchedule(opts)
      return
    case 'bench-now': {
      await actBenchNow(opts)
      return
    }
    case 'fit':
      await actFit(opts)
      return
    case 'journal':
      await actJournal(opts)
      return
    case 'rollback':
      await actRollback(opts)
      return
    case 'backend-fix':
      await actBackendFix(opts)
      return
    case 'remind': {
      await setRemind(dataLayout(resolveDataFolder(opts?.dataFolder)), opts.positional[0])
      return
    }
    default:
      console.log(`Неизвестная команда: ${command}. Запустите "node bin/atct.mjs" без аргументов — откроется меню.`)
      process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(`atct: ${error.message}`)
  process.exitCode = 1
})
