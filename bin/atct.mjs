#!/usr/bin/env node
/**
 * atct — Atomic Chat Toolkit
 *
 *   node bin/atct.mjs <command> [options]
 *
 * Commands:
 *   where                  show the located data folder and what lives in it
 *   doctor [--fix] [--yes] diagnose the Atomic Chat installation; --fix performs the safe repairs
 *   export [--out DIR] [--copy-models]
 *                          write a portable bundle: chats, model list, cloud provider keys
 *   import <bundle> [--yes]
 *                          restore an export bundle into this Atomic Chat's data folder
 *   ollama [--out DIR] [--force]
 *                          migrate local GGUF models into Ollama; chats and keys go to the bundle
 *   lan                    print the URLs phone apps can use on the same Wi-Fi
 *   help                   this text
 */
import { resolveDataFolder, dataLayout } from '../src/lib/paths.mjs'
import { runDoctor } from '../src/lib/doctor.mjs'
import { exportBundle, importBundle, describeBundle } from '../src/lib/migrate.mjs'
import { migrateToOllama } from '../src/lib/ollama.mjs'
import { lanAddresses } from '../src/lib/util.mjs'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'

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
    else if (arg === '--data-folder') opts.dataFolder = argv[++i] ?? ''
    else positional.push(arg)
  }
  opts.positional = positional
  return opts
}

function data() {
  const opts = parseOptions(rest)
  return { layout: dataLayout(resolveDataFolder(opts.dataFolder)), opts }
}

async function main() {
  const opts = parseOptions(rest)
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h': {
      console.log((await readFile(new URL('./help.txt', import.meta.url), 'utf8')))
      return
    }
    case 'where': {
      const { layout } = data()
      console.log(`App config : ${layout.appConfigFile}`)
      console.log(`Data folder: ${layout.root}`)
      console.log(`Models     : ${layout.modelsDir}`)
      console.log(`Core       : ${layout.coreDir}`)
      console.log(`API keys   : ${layout.credentialsFile}`)
      return
    }
    case 'doctor': {
      const { layout } = data()
      const result = await runDoctor(layout, { fix: opts.fix, yes: opts.yes })
      process.exitCode = result.failed > 0 ? 1 : 0
      return
    }
    case 'export': {
      const { layout } = data()
      const out = opts.out ?? join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`)
      console.log(`Exporting to ${out} …`)
      const manifest = await exportBundle(layout, out, { copyModels: opts.copyModels })
      console.log(`Done: ${manifest.counts.chats} chat file(s), ${manifest.counts.models} model(s)${opts.copyModels ? ', weights copied' : ' (weights not copied; pass --copy-models to include them)'}.`)
      console.log('providers.json holds your API keys — keep the bundle private.')
      return
    }
    case 'import': {
      const { layout } = data()
      const bundle = opts.positional[0]
      if (!bundle) {
        console.log('Usage: atct import <bundle-folder> [--yes]')
        process.exitCode = 1
        return
      }
      console.log(`Bundle: ${await describeBundle(bundle)}`)
      const notes = await importBundle(layout, bundle, { yes: opts.yes })
      for (const note of notes) console.log(`- ${note}`)
      console.log('Start Atomic Chat again to see the imported data.')
      return
    }
    case 'ollama': {
      const { layout } = data()
      const out = opts.out ?? join(process.cwd(), `atomic-chat-export-${new Date().toISOString().slice(0, 10)}`)
      await migrateToOllama(layout, { outDir: out, skipExisting: !opts.force, force: opts.force })
      return
    }
    case 'lan': {
      console.log('Atomic Chat serves an OpenAI-compatible API at http://localhost:1337/v1.')
      console.log('To expose it: Settings → server host 0.0.0.0 (same network only).')
      console.log('')
      const addresses = lanAddresses()
      if (addresses.length === 0) {
        console.log('No LAN IPv4 address found — connect this computer to Wi-Fi first.')
      } else {
        console.log('On the same Wi-Fi, point a phone app (Serval, Happier, FreeMilk, …) at:')
        for (const ip of addresses) {
          console.log(`  Atomic Chat → http://${ip}:1337/v1`)
          console.log(`  Ollama      → http://${ip}:11434/v1   (start it with OLLAMA_HOST=0.0.0.0)`)
        }
      }
      return
    }
    default:
      console.log(`Unknown command: ${command}. Run "atct help".`)
      process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(`atct: ${error.message}`)
  process.exitCode = 1
})
