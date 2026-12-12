#!/usr/bin/env node
import { generateKeyPairSync } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { packPlugin, signPlugin, verifyPlugin } from '../src/package.js'

const help = [
  'Usage:',
  '  linxiq-plugin keygen <private.pem> <public.pem>',
  '  linxiq-plugin sign <package-directory> <key-id> <private.pem>',
  '  linxiq-plugin pack <signed-directory> <output.lxp>',
  '  linxiq-plugin verify <signed-directory-or-lxp> <key-id> <public.pem>',
].join('\n')

function externalPrivateKey(directory, path) {
  const relation = relative(realpathSync(directory), realpathSync(path))
  if (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep)) {
    throw new Error('Keep the private signing key outside the package directory')
  }
  return keyFile(path)
}

function keyFile(path) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024) throw new Error('Expected a regular PEM file without links')
  return readFileSync(path)
}

function keygen(privatePath, publicPath) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  writeFileSync(privatePath, privateKey, { flag: 'wx', mode: 0o600, flush: true })
  try {
    writeFileSync(publicPath, publicKey, { flag: 'wx', mode: 0o644, flush: true })
  } catch (error) {
    try { unlinkSync(privatePath) } catch {}
    throw error
  }
}

function main(args) {
  const [command, source, argument, key, ...extra] = args
  if (!command || command === '--help' || command === '-h') return help
  if (command === 'keygen' && source && argument && !key) {
    keygen(source, argument)
    return 'Created an Ed25519 key pair'
  }
  if (command === 'sign' && source && argument && key && !extra.length) {
    const manifest = signPlugin(source, argument, externalPrivateKey(source, key))
    return 'Signed ' + manifest.id + ' ' + manifest.version
  }
  if (command === 'pack' && source && argument && !key) {
    const manifest = packPlugin(source, argument)
    return 'Packed ' + manifest.id + ' ' + manifest.version
  }
  if (command === 'verify' && source && argument && key && !extra.length) {
    const manifest = verifyPlugin(source, argument, keyFile(key))
    return 'Verified ' + manifest.id + ' ' + manifest.version
  }
  throw new Error(help)
}

try {
  process.stdout.write(main(process.argv.slice(2)) + '\n')
} catch (error) {
  process.stderr.write(error.message + '\n')
  process.exitCode = 1
}
