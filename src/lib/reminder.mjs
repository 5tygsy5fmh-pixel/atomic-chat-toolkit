/**
 * The update reminder: ask once, remember the answer in the toolkit's config next
 * to the Atomic Chat data folder, and on every menu open check GitHub silently —
 * at most once a day — printing one line when a newer toolkit version exists.
 */
import { dirname, join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { remoteToolkitVersion, isNewer } from './updates.mjs'
import { toolkitVersionLabel } from './version.mjs'
import { choose } from './ui.mjs'

const DAY_MS = 24 * 60 * 60 * 1000
const TOOLKIT_ZIP = 'https://github.com/5tygsy5fmh-pixel/atomic-chat-toolkit/releases/latest/download/atomic-chat-toolkit.zip'

/** The config lives next to the data folder, not inside it. */
export function configPath(data) {
  return join(dirname(data.root), 'atomic-chat-toolkit.json')
}

export async function readConfig(data) {
  try {
    const parsed = JSON.parse(await readFile(configPath(data), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export async function saveConfig(data, config) {
  await mkdir(dirname(configPath(data)), { recursive: true })
  await writeFile(configPath(data), `${JSON.stringify(config, null, 2)}\n`)
}

/** The one-time question; only asked in a live terminal, only when not answered before. */
export async function ensureRemindSetup(data) {
  const config = await readConfig(data)
  if (config.update_check?.asked || !process.stdin.isTTY || !process.stdin.setRawMode) return
  const answer = await choose(
    'Проверять обновления этой утилиты при запуске? (тихо, не чаще раза в день, одна строка при находке)',
    ['Да, проверять', 'Нет, не проверять'],
  )
  config.update_check = { asked: true, enabled: answer === 0, last_check: new Date().toISOString() }
  await saveConfig(data, config)
}

/** The silent menu-open check. Never fails the menu: every error is swallowed. */
export async function maybeSilentCheck(data) {
  try {
    const config = await readConfig(data)
    const check = config.update_check
    if (!check?.enabled) return
    const last = check.last_check ? Date.parse(check.last_check) : 0
    if (Number.isFinite(last) && Date.now() - last < DAY_MS) return
    config.update_check = { ...check, last_check: new Date().toISOString() }
    await saveConfig(data, config)

    const local = toolkitVersionLabel()
    const remote = await remoteToolkitVersion()
    if (remote && isNewer(remote, local)) {
      console.log(`🔔 Доступна новая версия утилиты: v${remote} (у вас v${local}) — скачайте ZIP: ${TOOLKIT_ZIP}`)
    }
  } catch {
    /* the reminder must never break the menu */
  }
}

/** `remind on|off` — change the answer without deleting the config. */
export async function setRemind(data, value) {
  const config = await readConfig(data)
  const check = config.update_check && typeof config.update_check === 'object' ? config.update_check : {}
  if (value === 'on' || value === 'off') {
    config.update_check = { ...check, asked: true, enabled: value === 'on' }
  } else {
    // Re-ask the one-time question next time the menu opens.
    delete config.update_check
  }
  await saveConfig(data, config)
  const after = (await readConfig(data)).update_check
  if (after) {
    console.log(`Напоминание об обновлениях: ${after.enabled ? 'включено' : 'выключено'} (конфиг: ${configPath(data)})`)
  } else {
    console.log(`Настройка сброшена — при следующем запуске меню спрошу заново (конфиг: ${configPath(data)})`)
  }
}
