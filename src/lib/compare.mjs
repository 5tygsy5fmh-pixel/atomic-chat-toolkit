/**
 * Side-by-side answer comparison: the same prompt goes to two chosen models on
 * the same endpoint, answers print one under the other with duration, token
 * count and length, and the verdict is appended to the benchmark CSV.
 */
import { existsSync } from 'node:fs'
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { choose, askText, pause } from './ui.mjs'
import { pickEndpoint, chatOnce } from './bench.mjs'
import { listModelsOn } from './bench-list.mjs'

const VERDICT_CSV = join(process.cwd(), 'atct-benchmarks.csv')

function cut(text, max = 60) {
  const clean = String(text).replace(/[\r\n,]+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

export async function compareMenu() {
  const endpoint = await pickEndpoint()
  if (!endpoint) return

  console.log(`Читаю модели: ${endpoint.base}/models …`)
  let ids
  try {
    ids = await listModelsOn(endpoint.base)
  } catch (error) {
    console.log(`[ОШИБКА] ${error.message}`)
    await pause()
    return
  }
  if (ids.length < 2) {
    console.log('Для сравнения нужно минимум две модели на endpoint.')
    await pause()
    return
  }

  const first = await choose('Модель A:', ids.map((id) => ({ label: id })))
  if (first < 0) return
  const modelA = ids[first]
  const second = await choose('Модель B:', ids.map((id) => ({ label: id })))
  if (second < 0) return
  const modelB = ids[second]
  if (modelA === modelB) {
    console.log('Выбраны две одинаковые модели — сравнивать нечего.')
    await pause()
    return
  }

  const prompt = await askText('Промпт (одинаковый для обеих)', 'Напиши короткий совет, как быстрее запустить локальную модель.')

  console.log('')
  console.log(`[A] ${modelA} — прогон…`)
  const runA = await chatOnce(endpoint.base, modelA, [{ role: 'user', content: prompt }])
  console.log('')
  console.log(`════ A: ${modelA} — ${runA.duration.toFixed(1)} с, ${runA.tokens} токенов, ${runA.content.length} символов ════`)
  console.log(runA.content.trim() || '(пустой ответ)')

  console.log('')
  console.log(`[B] ${modelB} — прогон…`)
  const runB = await chatOnce(endpoint.base, modelB, [{ role: 'user', content: prompt }])
  console.log('')
  console.log(`════ B: ${modelB} — ${runB.duration.toFixed(1)} с, ${runB.tokens} токенов, ${runB.content.length} символов ════`)
  console.log(runB.content.trim() || '(пустой ответ)')

  console.log('')
  const verdict = await choose('Какую оставить на видеокарте?', [
    { label: `A — ${modelA}` },
    { label: `B — ${modelB}` },
    { label: 'Обе хороши' },
    { label: 'Не решил' },
  ])
  if (verdict < 0) return
  const verdictText = ['A', 'B', 'обе', 'не решил'][verdict]
  const winner = verdict === 0 ? modelA : verdict === 1 ? modelB : 'обе'
  const loser = verdict === 0 ? modelB : verdict === 1 ? modelA : '—'

  if (!existsSync(VERDICT_CSV)) await writeFile(VERDICT_CSV, 'date,endpoint,type,model,winner,loser,prompt\n')
  await appendFile(
    VERDICT_CSV,
    `${new Date().toISOString()},${endpoint.name},verdict,${winner},${loser},${cut(prompt)}\n`
  )
  console.log('')
  console.log(`Вердикт дописан в ${VERDICT_CSV}: оставляем ${winner}${loser !== '—' ? ` (вместо ${loser})` : ''}.`)
  await pause()
}
