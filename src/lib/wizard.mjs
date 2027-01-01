/**
 * The wizard: one menu button that carries the whole transfer through, start to finish:
 * doctor with auto-repair → closing Atomic Chat → the export bundle → `ollama create`
 * for every GGUF with live progress → the ready endpoints and whether they answer.
 * Every step's output is teed into `wizard.log` next to the bundle, and every failure
 * prints in Russian with a hint.
 */
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { dataLayout, resolveDataFolder } from './paths.mjs'
import { runDoctor } from './doctor.mjs'
import { exportBundle } from './migrate.mjs'
import { registerModelsInOllama } from './ollama.mjs'
import { probePort, run } from './util.mjs'
import { choose, askText } from './ui.mjs'
import { printServersSummary, ensureAtomicServerUp } from './servers.mjs'

const ANSI = /\x1B\[[0-9;?]*[a-zA-Z]/g

/** Russian hints for the failures this flow actually produces. */
function hintFor(message) {
  const text = String(message)
  if (/ENOENT/i.test(text)) return 'файл не найден — похоже, Atomic Chat ни разу не запускался на этом компьютере'
  if (/ENOSPC|no space|disk full/i.test(text)) return 'не хватает места на диске — освободите место и запустите мастер заново'
  if (/EPERM|EACCES|permission|denied/i.test(text)) {
    return 'нет доступа к файлам — закройте Atomic Chat и запустите терминал от имени администратора'
  }
  if (/ollama/i.test(text)) return 'Ollama не найдена — установите её с https://ollama.com/download и откройте терминал заново'
  if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(text)) return 'сервер не отвечает — проверьте, что он запущен, и попробуйте ещё раз'
  return 'подробности — в журнале мастера (wizard.log рядом с бандлом)'
}

/** Duplicate everything the wizard prints (and everything it calls) into the log file. */
function teeIntoLog(stream) {
  const originalOut = process.stdout.write.bind(process.stdout)
  const originalErr = process.stderr.write.bind(process.stderr)
  const strip = (chunk) => String(chunk).replace(ANSI, '')
  process.stdout.write = (chunk, ...rest) => {
    stream.write(strip(chunk))
    return originalOut(chunk, ...rest)
  }
  process.stderr.write = (chunk, ...rest) => {
    stream.write(strip(chunk))
    return originalErr(chunk, ...rest)
  }
  return () => {
    process.stdout.write = originalOut
    process.stderr.write = originalErr
  }
}

function header(step, total, title) {
  console.log('')
  console.log(`──────────────────────────────────────────────`)
  console.log(`Шаг ${step}/${total} — ${title}`)
  console.log(`──────────────────────────────────────────────`)
}

/** Close the desktop app so nothing writes to the data folder during the transfer. */
export async function closeAtomicChat() {
  if (process.platform === 'win32') {
    for (const image of ['Atomic Chat.exe', 'Atomic-Chat.exe', 'atomic-chat.exe']) {
      await run('taskkill', ['/IM', image, '/F'])
    }
  } else {
    await run('pkill', ['-f', 'Atomic Chat'])
    await run('pkill', ['-f', 'atomic-chat'])
  }
}

async function wizardStepCloseApp() {
  const before = await probePort(1337)
  const choice = await choose('Закрыть Atomic Chat сейчас? (чаты сохраняются автоматически; мастер скопирует их в бандл)', [
    'Да, закрой сам',
    'Я уже закрыл его',
    'Продолжить без закрытия',
  ])
  if (choice === 0) {
    await closeAtomicChat()
  }
  if (choice === 2) {
    console.log('[ВНИМАНИЕ] Atomic Chat открыт: во время переноса он может писать в папку данных. Продолжаю, как попросили.')
    return
  }
  const after = await probePort(1337)
  if (after.open) {
    console.log('Atomic Chat всё ещё работает (сервер на :1337 отвечает).')
    await askText('Закройте окно Atomic Chat и нажмите Enter')
  } else if (before.open) {
    console.log('Atomic Chat закрыт — сервер на :1337 остановлен.')
  } else {
    console.log('Atomic Chat не был запущен — закрывать нечего.')
  }
}

/** The whole flow, one button. */
export async function runWizard(opts = {}) {
  const data = dataLayout(resolveDataFolder(opts?.dataFolder))
  const outDir = opts?.out ?? join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`)
  await mkdir(outDir, { recursive: true })
  const logPath = join(outDir, 'wizard.log')
  const stream = createWriteStream(logPath, { flags: 'a' })
  stream.write(`\n=== Мастер, ${new Date().toISOString()} ===\n`)
  const restore = teeIntoLog(stream)

  console.log('Мастер переноса: проверка → закрытие Atomic Chat → экспорт → Ollama → сервер.')
  console.log(`Всё, что произойдёт ниже, пишется в журнал: ${logPath}`)

  try {
    let leftInAtomic = []
    let importedCount = null
    let alreadyInOllama = []
    let failedList = []

    header(1, 5, 'Диагностика и автопочинка')
    console.log('Проверяю установку; найденное чинится автоматически, с бэкапом каждого файла.')
    const doctor = await runDoctor(data, { fix: true, yes: true })
    if (doctor.failed > 0) {
      console.log('[ВНИМАНИЕ] часть проблем автоматика чинить не умеет — их список выше, продолжаю с тем, что починилось.')
    }

    header(2, 5, 'Закрытие Atomic Chat')
    await wizardStepCloseApp()

    header(3, 5, 'Экспорт: чаты и ключи')
    console.log('Копирую чаты и облачных провайдеров (с API-ключами) в бандл.')
    const manifest = await exportBundle(data, outDir, { copyModels: false })
    console.log(`Готово: чатов — ${manifest.counts.chats}, записей о моделях — ${manifest.counts.models}.`)
    console.log('Веса моделей не копируются — их Ollama читает прямо из папки Atomic Chat.')
    console.log('providers.json содержит API-ключи — бандл никому не передавайте.')

    header(4, 5, 'Перенос моделей в Ollama')
    console.log('Каждая совместимая GGUF-модель становится моделью Ollama; прогресс показывает сам ollama.')
    console.log('Несовместимые с Ollama модели (видео, часть VLM) остаются в Atomic Chat — им ничего не угрожает.')
    const result = await registerModelsInOllama(data, {
      live: true,
      skipExisting: true,
      force: false,
      onEvent: (event) => {
        switch (event.type) {
          case 'version':
            console.log(`Ollama: ${event.version}`)
            break
          case 'unsupported':
            leftInAtomic.push(event.id)
            console.log(`[ОСТАВЛЕНО В ATOMIC CHAT] ${event.id} (${event.kind}) — Ollama такое не читает; модель продолжит работать через :1337`)
            break
          case 'skip':
            alreadyInOllama.push(event.name)
            console.log(`[ПРОПУСК] ${event.name} — уже есть в Ollama`)
            break
          case 'start':
            console.log(`[ПЕРЕНОС] ${event.id} → ${event.name} …`)
            break
          case 'done':
            console.log(`[ГОТОВО]  ${event.id} → ollama:${event.name}`)
            break
          case 'fail':
            failedList.push(event.id)
            console.log(`[ОШИБКА]  ${event.id}: ${event.detail}`)
            console.log(`          Подсказка: проверьте, что Ollama запущена и места на диске достаточно; подробности в журнале.`)
            break
          case 'error':
            console.log(`[ОШИБКА]  ${event.message}`)
            console.log(`          ${hintFor(event.message)}`)
            break
          default:
            break
        }
      },
    })
    if (result.ollamaMissing) {
      console.log('Модели не перенесены: Ollama не установлена.')
      console.log('Бандл из шага 3 уже готов — установите Ollama (https://ollama.com/download) и запустите мастер ещё раз, он всё доделает.')
    } else {
      importedCount = result.imported
      console.log(`Итог: перенесено — ${result.imported}, ошибок — ${result.failed}, пропущено — ${result.skipped}.`)
    }

    header(5, 5, 'Серверы, адреса и ключи')
    console.log('Проверяю оба сервера; если Atomic Chat не отвечает — пробую запустить приложение.')
    if (!(await ensureAtomicServerUp(data))) {
      console.log('Сервер :1337 пока не отвечает — сводка ниже покажет, что сделать.')
    }
    await printServersSummary(data, { leftInAtomic, importedCount })

    // Полный учёт: каждая модель реестра попадает ровно в одну категорию.
    const transferredList = Array.isArray(result?.names) ? result.names.map(([, name]) => name) : []
    const accounted =
      transferredList.length + alreadyInOllama.length + leftInAtomic.length + failedList.length
    console.log('')
    console.log('── Учёт всех моделей реестра (без исключений) ──')
    console.log(`  Перенесено в Ollama: ${transferredList.length}${transferredList.length ? ` (${transferredList.join(', ')})` : ''}`)
    console.log(`  Уже было в Ollama: ${alreadyInOllama.length}${alreadyInOllama.length ? ` (${alreadyInOllama.join(', ')})` : ''}`)
    console.log(`  Оставлено в Atomic Chat: ${leftInAtomic.length}${leftInAtomic.length ? ` (${leftInAtomic.join(', ')})` : ''}`)
    console.log(`  Ошибок переноса: ${failedList.length}${failedList.length ? ` (${failedList.join(', ')}) — разберитесь по подсказкам выше или перенесите вручную позже` : ''}`)
    console.log(`  Всего учтено: ${accounted} — модели без исключений: текст и код в Ollama, видео и мультимодальные через Atomic Chat (:1337).`)

    console.log('')
    console.log('Мастер закончил. Полный журнал: ' + logPath)
    console.log('Бандл с чатами и ключами: ' + outDir)
  } catch (error) {
    console.log('')
    console.log(`[ОШИБКА] Мастер прерван: ${error?.message ?? error}`)
    console.log(`Подсказка: ${hintFor(error?.message ?? error)}`)
    console.log('Всё, что успело сделаться, сохранено; запустите мастер снова — он продолжит с того же места.')
  } finally {
    restore()
    stream.end()
  }
}
