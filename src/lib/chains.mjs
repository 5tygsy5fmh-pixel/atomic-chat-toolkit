/**
 * Model chains: compose pipelines where one model does one part of the job and
 * the next model does another (draft → critique → polish, translate → explain…).
 * Chains are saved in the toolkit config, run sequentially — each step receives
 * the original task plus the previous step's output — and can be deleted.
 */
import { choose, askText, pause } from './ui.mjs'
import { pickEndpoint, chatOnce } from './bench.mjs'
import { listModelsOn } from './bench-list.mjs'
import { readConfig, saveConfig } from './reminder.mjs'

async function chainsOf(data) {
  const config = await readConfig(data)
  const chains = config.chains && typeof config.chains === 'object' && !Array.isArray(config.chains) ? config.chains : {}
  return { config, chains }
}

/** Compose a chain step by step: model + what it is responsible for. */
async function createChain(data) {
  const endpoint = await pickEndpoint()
  if (!endpoint) return
  let ids
  try {
    ids = await listModelsOn(endpoint.base)
  } catch (error) {
    console.log(`[ОШИБКА] ${error.message}`)
    await pause()
    return
  }

  const steps = []
  for (;;) {
    const pick = await choose(`Шаг ${steps.length + 1} — какая модель:`, ids.map((id) => ({ label: id })))
    if (pick < 0) break
    const model = ids[pick]
    const task = await askText(`Что делает «${model}» на этом шаге (инструкция для неё)`, 'Выполни свою часть задания качественно и кратко.')
    steps.push({ model, task })
    const more = await choose(`Шагов: ${steps.length}. Добавить ещё?`, ['Да, ещё шаг', 'Нет, сохранить связку'])
    if (more !== 0) break
  }
  if (steps.length < 2) {
    console.log('В связке должно быть хотя бы два шага — иначе это просто одна модель.')
    await pause()
    return
  }

  const name = (await askText('Имя связки', `связка-${steps.length}-шагов`)).trim()
  if (!name) return
  const { config } = await chainsOf(data)
  config.chains = config.chains ?? {}
  config.chains[name] = {
    endpoint: endpoint.base,
    endpointName: endpoint.name,
    steps,
    created_at: new Date().toISOString(),
  }
  await saveConfig(data, config)
  console.log('')
  console.log(`Связка «${name}» сохранена:`)
  steps.forEach((step, i) => console.log(`  ${i + 1}. ${step.model} — ${step.task}`))
  console.log('Запуск: пункт «Запустить связку» или команда chains.')
  await pause()
}

/** Run a chain: every step gets the original task plus the previous output. */
async function runChain(data) {
  const { chains } = await chainsOf(data)
  const names = Object.keys(chains)
  if (names.length === 0) {
    console.log('Связок пока нет — сначала создайте одну.')
    await pause()
    return
  }
  const pick = await choose('Какую связку запустить?', names.map((name) => ({
    label: name,
    hint: chains[name].steps.map((s) => s.model).join(' → '),
  })))
  if (pick < 0) return
  const name = names[pick]
  const chain = chains[name]
  const input = await askText('Задание для связки (его получит первый шаг)')
  if (!input) return

  let previous = null
  for (let i = 0; i < chain.steps.length; i += 1) {
    const step = chain.steps[i]
    console.log('')
    console.log(`── Шаг ${i + 1}/${chain.steps.length}: ${step.model} (${cut(step.task, 60)}) ──`)
    const userContent =
      i === 0
        ? input
        : `Исходное задание:\n${input}\n\nРезультат предыдущего шага:\n${previous}\n\nТеперь выполни свою часть задания.`
    try {
      const result = await chatOnce(chain.endpoint, step.model, [
        { role: 'system', content: step.task },
        { role: 'user', content: userContent },
      ])
      console.log(result.content.trim() || '(пустой ответ)')
      previous = result.content
    } catch (error) {
      console.log(`[ОШИБКА] шаг ${i + 1}: ${error.message}`)
      console.log('Связка остановлена. Подсказка: проверьте, что модель доступна на endpoint и влезает в VRAM.')
      await pause()
      return
    }
  }
  console.log('')
  console.log(`Связка «${name}» прошла все шаги. Финальный результат — последний ответ выше.`)
  await pause()
}

async function deleteChain(data) {
  const { chains } = await chainsOf(data)
  const names = Object.keys(chains)
  if (names.length === 0) {
    console.log('Связок пока нет.')
    await pause()
    return
  }
  const pick = await choose('Какую связку удалить?', names.map((name) => ({ label: name })))
  if (pick < 0) return
  const name = names[pick]
  const go = await choose(`Удалить связку «${name}»?`, ['Удалить', 'Отмена'])
  if (go !== 0) return
  const { config } = await chainsOf(data)
  delete config.chains[name]
  await saveConfig(data, config)
  console.log(`Удалено: ${name}`)
  await pause()
}

function cut(text, max = 60) {
  const clean = String(text).replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

/** The chains menu: compose, run, delete. */
export async function chainsMenu(data) {
  for (;;) {
    const { chains } = await chainsOf(data)
    const count = Object.keys(chains).length
    const choice = await choose(`Связки моделей (сохранено: ${count}) — одна делает одно, другая другое:`, [
      'Составить связку',
      'Запустить связку',
      'Удалить связку',
      'Назад',
    ])
    if (choice === 0) await createChain(data)
    else if (choice === 1) await runChain(data)
    else if (choice === 2) await deleteChain(data)
    else return
  }
}
