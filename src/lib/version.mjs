/** The toolkit's own version, read from package.json next to the sources. */
import { join, dirname } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function toolkitVersionLabel() {
  try {
    const path = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json')
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return typeof parsed?.version === 'string' ? parsed.version : '?'
  } catch {
    return '?'
  }
}
