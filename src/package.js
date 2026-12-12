import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { packagePath, validateManifest } from './manifest.js'

const MAGIC = Buffer.from('LINXIQ-LXP1\n', 'ascii')
const SIGNATURE = 'plugin.signature.json'
const MANIFEST = 'plugin.json'
const MAX_PAYLOAD = 128 * 1024 * 1024
const MAX_METADATA = 256 * 1024
const MAX_PATHS = 1024
const KEY_ID = /^[A-Za-z0-9_-]{1,128}$/
const SIGNATURE_BASE64 = /^[A-Za-z0-9+/]{86}==$/
const decoder = new TextDecoder('utf-8', { fatal: true })

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const json = bytes => JSON.parse(decoder.decode(bytes))
const sha256 = data => createHash('sha256').update(data).digest('hex')
const signingPayload = (keyId, files) => Buffer.from(JSON.stringify({ formatVersion: 1, keyId, files }), 'utf8')

function checkedKeyId(keyId) {
  if (typeof keyId !== 'string' || !KEY_ID.test(keyId)) throw new TypeError('Invalid signing key ID')
  return keyId
}

function directory(path) {
  if (!lstatSync(path).isDirectory()) throw new Error('Expected a directory without links')
  return realpathSync(path)
}

function readFile(path, maxSize, before = lstatSync(path)) {
  if (!before.isFile() || before.nlink !== 1 || before.size > maxSize) throw new Error('Plugin package requires bounded regular files without links')
  const handle = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const current = fstatSync(handle)
    if (!current.isFile() || current.nlink !== 1 || current.dev !== before.dev ||
        current.ino !== before.ino || current.size !== before.size) throw new Error('Plugin file changed while opening')
    const buffer = Buffer.allocUnsafe(current.size + 1)
    let length = 0
    while (length < buffer.length) {
      const received = readSync(handle, buffer, length, buffer.length - length, null)
      if (!received) break
      length += received
    }
    if (length !== current.size) throw new Error('Plugin file changed while reading')
    return buffer.subarray(0, length)
  } finally {
    closeSync(handle)
  }
}

function byteLimit(path, remaining) {
  if (path === SIGNATURE) return MAX_METADATA
  if (path === MANIFEST) return Math.min(MAX_METADATA, remaining)
  return remaining
}

function readDirectory(sourceDir) {
  const root = directory(resolve(sourceDir))
  const files = new Map()
  const visited = new Set()
  let remaining = MAX_PAYLOAD
  function walk(parent, prefix = '') {
    const before = files.size
    const children = opendirSync(parent)
    try {
      for (let item = children.readSync(); item; item = children.readSync()) {
        const path = prefix + item.name
        const folded = path.toLowerCase()
        if (!packagePath(path) || visited.has(folded) || visited.size >= MAX_PATHS) {
          throw new Error('Plugin package has invalid, overlapping, or too many paths')
        }
        visited.add(folded)
        const full = join(parent, item.name)
        const stat = lstatSync(full)
        if (stat.isDirectory() && folded !== SIGNATURE && folded !== MANIFEST) {
          walk(full, path + '/')
          continue
        }
        if ((folded === SIGNATURE || folded === MANIFEST) && path !== folded) throw new Error('Plugin metadata uses lowercase filenames')
        const data = readFile(full, byteLimit(path, remaining), stat)
        files.set(path, data)
        if (path !== SIGNATURE) remaining -= data.length
      }
    } finally {
      children.closeSync()
    }
    if (prefix && before === files.size) throw new Error('Plugin package contains an empty directory')
  }
  walk(root)
  return { root, files, pathCount: visited.size }
}

function entriesOf(files) {
  return [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
}

function inventory(files) {
  return entriesOf(files).filter(([path]) => path !== SIGNATURE).map(([path, content]) => ({ path, sha256: sha256(content) }))
}

function pluginManifest(files) {
  const raw = files.get(MANIFEST)
  if (!raw) throw new Error('Plugin package requires plugin.json')
  const manifest = validateManifest(json(raw))
  if (!files.has(manifest.entry)) throw new Error('Plugin entry is missing from the package')
  return manifest
}

function parseSignature(files) {
  const raw = files.get(SIGNATURE)
  if (!raw) throw new Error('Plugin package does not have a signature')
  const envelope = json(raw)
  if (!record(envelope) || envelope.formatVersion !== 1 || !Array.isArray(envelope.files) ||
      !record(envelope.files[0]) || typeof envelope.signature !== 'string' || !SIGNATURE_BASE64.test(envelope.signature)) {
    throw new Error('Invalid plugin signature envelope')
  }
  checkedKeyId(envelope.keyId)
  const exact = inventory(files)
  if (JSON.stringify(envelope.files) !== JSON.stringify(exact)) throw new Error('Plugin files do not match the signed inventory')
  return { envelope, exact }
}

function writeNew(path, blocks) {
  const handle = openSync(path, 'wx', 0o600)
  try {
    try {
      for (const block of blocks) writeFileSync(handle, block)
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
  } catch (error) {
    try { unlinkSync(path) } catch {}
    throw error
  }
}

function inside(parent, target) {
  const path = relative(parent, target)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

/** Make the caller's private release key sign the exact package contents. */
export function signPlugin(sourceDir, keyId, keyInput) {
  checkedKeyId(keyId)
  const key = keyInput?.type === 'private' ? keyInput : createPrivateKey(keyInput)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 private key is required')
  const { root, files, pathCount } = readDirectory(sourceDir)
  if (pathCount >= MAX_PATHS && !files.has(SIGNATURE)) throw new Error('Plugin package has too many paths')
  const manifest = pluginManifest(files)
  const checksums = inventory(files)
  const signature = sign(null, signingPayload(keyId, checksums), key).toString('base64')
  const envelope = Buffer.from(JSON.stringify({ formatVersion: 1, keyId, files: checksums, signature }) + '\n', 'utf8')
  if (envelope.length > MAX_METADATA) throw new Error('Plugin signature inventory exceeds the metadata limit')
  const temp = join(root, '.sign-' + randomBytes(12).toString('hex'))
  writeNew(temp, [envelope])
  try {
    renameSync(temp, join(root, SIGNATURE))
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    throw error
  }
  return manifest
}

/** Write the exact signed directory to a new .lxp archive. */
export function packPlugin(sourceDir, outputFile) {
  const { root, files } = readDirectory(sourceDir)
  const manifest = pluginManifest(files)
  parseSignature(files)
  const target = join(directory(dirname(resolve(outputFile))), basename(outputFile))
  if (inside(root, target)) throw new Error('Write the .lxp outside the source directory')
  if (extname(target).toLowerCase() !== '.lxp') throw new Error('Archive output requires a .lxp extension')
  const entries = entriesOf(files)
  const header = Buffer.from(JSON.stringify({ formatVersion: 1, files: entries.map(([path, content]) => ({ path, size: content.length })) }), 'utf8')
  if (header.length > MAX_METADATA) throw new Error('Plugin archive header exceeds the metadata limit')
  const size = Buffer.alloc(4)
  size.writeUInt32BE(header.length)
  writeNew(target, [MAGIC, size, header, ...entries.map(([, data]) => data)])
  return manifest
}

function appendPath(known, path) {
  const parts = path.split('/')
  let prefix = ''
  for (const part of parts) {
    prefix = prefix ? prefix + '/' + part : part
    const folded = prefix.toLowerCase()
    const matched = known.get(folded)
    const leaf = prefix === path
    if (matched ? matched.leaf || matched.prefix !== prefix || leaf : known.size >= MAX_PATHS) {
      throw new Error('Plugin archive has overlapping or too many paths')
    }
    if (!matched) known.set(folded, { prefix, leaf })
  }
}

function readArchive(file) {
  const bytes = readFile(file, MAX_PAYLOAD + 2 * MAX_METADATA + MAGIC.length + 4)
  const start = MAGIC.length + 4
  if (bytes.length < start || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid .lxp file signature')
  const length = bytes.readUInt32BE(MAGIC.length)
  let offset = start + length
  if (!length || length > MAX_METADATA || offset > bytes.length) throw new Error('Invalid .lxp header length')
  const header = json(bytes.subarray(start, offset))
  if (!record(header) || Object.keys(header).length !== 2 || header.formatVersion !== 1 || !Array.isArray(header.files) ||
      !header.files.length || header.files.length > MAX_PATHS) throw new Error('Invalid .lxp index')
  const files = new Map()
  const known = new Map()
  let previous = ''
  let remaining = MAX_PAYLOAD
  for (const item of header.files) {
    if (!record(item) || Object.keys(item).length !== 2 || !packagePath(item.path) || item.path <= previous ||
        !Number.isSafeInteger(item.size) || item.size < 0 || item.size > byteLimit(item.path, remaining) ||
        offset + item.size > bytes.length) throw new Error('Invalid .lxp file index')
    appendPath(known, item.path)
    files.set(item.path, bytes.subarray(offset, offset + item.size))
    offset += item.size
    if (item.path !== SIGNATURE) remaining -= item.size
    previous = item.path
  }
  if (offset !== bytes.length) throw new Error('Unexpected data after the .lxp payload')
  return files
}

/** Verify the exact contents using a separately trusted Ed25519 public key. */
export function verifyPlugin(source, keyId, keyInput) {
  checkedKeyId(keyId)
  const key = keyInput?.type === 'public' ? keyInput : createPublicKey(keyInput)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 public key is required')
  const files = lstatSync(source).isDirectory() ? readDirectory(source).files : readArchive(source)
  const manifest = pluginManifest(files)
  const { envelope, exact } = parseSignature(files)
  if (envelope.keyId !== keyId || !verify(null, signingPayload(keyId, exact), key, Buffer.from(envelope.signature, 'base64'))) {
    throw new Error('Invalid plugin signature or trusted key ID')
  }
  return manifest
}
