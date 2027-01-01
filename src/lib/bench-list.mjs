/** The model list helper shared by the benchmark, comparison and chains. */
export async function listModelsOn(base) {
  const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(6000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = await res.json()
  const ids = (body?.data ?? []).map((m) => m?.id).filter((id) => typeof id === 'string' && id !== '')
  if (ids.length === 0) throw new Error('сервер ответил, но списка моделей нет')
  return ids
}
