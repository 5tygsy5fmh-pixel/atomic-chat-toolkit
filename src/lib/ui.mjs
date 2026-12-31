/** Terminal UI: arrow-key menus with a numbered fallback, prompts, pauses. No dependencies. */
import readline from 'node:readline'

export function clearScreen() {
  if (process.stdout.isTTY) process.stdout.write('\x1B[2J\x1B[H')
}

/** Free-text question with a default answer. */
export function askText(question, def = '') {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(`${question}${def ? ` (${def})` : ''}: `, (answer) => {
      rl.close()
      const value = (answer ?? '').trim()
      resolve(value || def)
    })
  })
}

/** Wait for Enter before returning to the menu. */
export function pause() {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question('\nНажмите Enter, чтобы вернуться в меню…', () => {
      rl.close()
      resolve()
    })
  })
}

/**
 * Pick one option. Arrow keys + Enter work in a real terminal; typing a number
 * always works; `q`/Escape returns -1 (meaning "back").
 */
export function choose(title, options) {
  const items = options.map((o) => (typeof o === 'string' ? { label: o } : o))
  if (!process.stdin.isTTY || !process.stdin.setRawMode) {
    return numberChoice(title, items)
  }
  return new Promise((resolve) => {
    let index = 0
    let drawn = 0
    readline.emitKeypressEvents(process.stdin)
    process.stdin.setRawMode(true)

    const render = () => {
      if (drawn > 0) process.stdout.write(`\x1B[${drawn}A\x1B[0J`)
      process.stdout.write(`${title}\n`)
      items.forEach((it, i) => {
        const sel = i === index
        process.stdout.write(`${sel ? '  ❯ ' : '    '}${i + 1}. ${it.label}${it.hint ? `  — ${it.hint}` : ''}\n`)
      })
      process.stdout.write('\n↑/↓ или цифры, Enter — выбрать, q — назад\n')
      drawn = items.length + 2
    }

    const done = (value) => {
      process.stdin.setRawMode(false)
      process.stdin.removeListener('keypress', onKey)
      resolve(value)
    }

    function onKey(str, key) {
      if (key) {
        if (key.name === 'up') {
          index = (index + items.length - 1) % items.length
          render()
          return
        }
        if (key.name === 'down') {
          index = (index + 1) % items.length
          render()
          return
        }
        if (key.name === 'return' || key.name === 'enter') {
          done(index)
          return
        }
        if (key.name === 'escape') {
          done(-1)
          return
        }
        if (key.ctrl && key.name === 'c') {
          process.stdout.write('\n')
          process.exit(0)
        }
      }
      const n = Number.parseInt(str ?? '', 10)
      if (!Number.isNaN(n) && n >= 1 && n <= items.length) {
        done(n - 1)
        return
      }
      if (str === 'q' || str === 'й' || str === '\x03') done(-1)
    }

    process.stdin.on('keypress', onKey)
    render()
  })
}

/** The same chooser without a live terminal: a plain numbered question. */
function numberChoice(title, items) {
  return new Promise((resolve) => {
    console.log(title)
    items.forEach((it, i) => console.log(`  ${i + 1}. ${it.label}${it.hint ? `  — ${it.hint}` : ''}`))
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question('Номер (или пусто = назад): ', (answer) => {
      rl.close()
      const n = Number.parseInt((answer ?? '').trim(), 10)
      if (Number.isNaN(n)) {
        resolve(-1)
        return
      }
      resolve(n >= 1 && n <= items.length ? n - 1 : -1)
    })
  })
}
