import { copyFile, mkdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const output = process.argv[2]
if (!output || process.argv.length !== 3) throw new Error('Usage: node examples/notes/prepare.mjs <new-package-directory>')
const target = resolve(output)
await mkdir(dirname(target), { recursive: true })
await mkdir(target, { mode: 0o700 })
const files = [
  ['plugin.json', './plugin.json'],
  ['plugin.mjs', './plugin.mjs'],
  ['notebook.json', './notebook.json'],
  ['sdk.mjs', '../../src/stdio.js'],
]
for (const [name, source] of files) {
  await copyFile(new URL(source, import.meta.url), join(target, name), constants.COPYFILE_EXCL)
}
process.stdout.write('Prepared the notes package\n')
