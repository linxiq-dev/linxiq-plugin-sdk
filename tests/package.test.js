import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { appendFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { packPlugin, signPlugin, validateManifest, verifyPlugin } from '../src/index.js'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('..', import.meta.url))
const prepare = join(root, 'examples', 'notes', 'prepare.mjs')
const cli = join(root, 'bin', 'linxiq-plugin.js')
const magic = Buffer.from('LINXIQ-LXP1\n')
const keyId = 'test-release'

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-sdk-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, 'notes')
  await exec(process.execPath, [prepare, source])
  return { directory, source, archive: join(directory, 'notes.lxp') }
}

function archiveWith(header, contents) {
  const index = Buffer.from(JSON.stringify(header), 'utf8')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(index.length)
  return Buffer.concat([magic, length, index, ...contents])
}

test('validates the public manifest and tool approval relationships', async () => {
  const schema = JSON.parse(await readFile(join(root, 'schema', 'plugin-manifest.schema.json')))
  const base = JSON.parse(await readFile(join(root, 'examples', 'notes', 'plugin.json')))
  assert.equal(schema.properties.manifestVersion.const, 2)
  assert.equal(validateManifest(base).id, 'notes')
  for (const invalid of [
    { ...base, manifestVersion: 1 },
    { ...base, platforms: [] },
    { ...base, entry: 'bundle/../plugin.mjs' },
    { ...base, entry: 'bundle/con.mjs' },
    { ...base, tools: [...base.tools, ...base.tools] },
    { ...base, runtime: 'native' },
    { ...base, tools: [{ ...base.tools[0], prepares: 'notes_send' }] },
  ]) assert.throws(() => validateManifest(invalid))
  const native = {
    manifestVersion: 2, id: 'native-sample', version: '1.0.0', runtime: 'native',
    platforms: ['win32-x64'], entry: 'bin/demo.exe', title: 'Native example', resources: true,
    tools: [
      { name: 'native-sample_preview', scope: 'draft', effect: 'read', prepares: 'native-sample_send' },
      { name: 'native-sample_send', scope: 'draft', effect: 'write', approval: 'draft' },
    ], events: ['message.received'],
  }
  assert.equal(validateManifest(native).id, 'native-sample')
  assert.throws(() => validateManifest({ ...native, platforms: ['linux-x64'] }))
  const program = { ...native, entry: 'bin/demo', platforms: ['darwin-arm64', 'linux-x64'], settings: true }
  assert.equal(validateManifest(program).settings, true)
  assert.throws(() => validateManifest({ ...program, platforms: ['darwin-arm64', 'win32-x64'] }))
  assert.throws(() => validateManifest({ ...program, entry: 'bin/demo.mjs' }))
  assert.throws(() => validateManifest({ ...program, settings: 'yes' }))
  const [preview, send] = native.tools
  assert.equal(validateManifest({ ...native, tools: [{ ...send, approval: 'each' }] }).tools[0].approval, 'each')
  assert.throws(() => validateManifest({ ...native, tools: [preview, { ...send, approval: 'each' }] }))
  assert.throws(() => validateManifest({ ...native, tools: [{ ...send, approval: 'never' }] }))
})

test('signs, writes exact .lxp bytes, verifies both formats, and rejects tampering', async t => {
  const { source, archive, directory } = await workspace(t)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  assert.throws(() => packPlugin(source, archive), /signature/)
  assert.equal(signPlugin(source, keyId, privateKey).id, 'notes')
  assert.equal(verifyPlugin(source, keyId, publicKey).id, 'notes')
  assert.equal(packPlugin(source, archive).id, 'notes')
  assert.throws(() => packPlugin(source, archive), { code: 'EEXIST' })
  assert.throws(() => packPlugin(source, join(source, 'inside.lxp')), /outside/)
  assert.equal(verifyPlugin(archive, keyId, publicKey).id, 'notes')
  assert.throws(() => verifyPlugin(archive, 'unexpected-key', publicKey), /key ID/)
  assert.throws(() => verifyPlugin(archive, keyId, generateKeyPairSync('ed25519').publicKey), /signature/)
  const bytes = await readFile(archive)
  assert.deepEqual(bytes.subarray(0, magic.length), magic)
  const headerLength = bytes.readUInt32BE(magic.length)
  const header = JSON.parse(bytes.subarray(magic.length + 4, magic.length + 4 + headerLength))
  const paths = header.files.map(file => file.path)
  assert.deepEqual(paths, ['notebook.json', 'plugin.json', 'plugin.mjs', 'plugin.signature.json', 'sdk.mjs'])
  const damaged = join(directory, 'damaged.lxp')
  const copy = Buffer.from(bytes)
  copy[copy.length - 1] ^= 1
  await writeFile(damaged, copy)
  assert.throws(() => verifyPlugin(damaged, keyId, publicKey), /signed inventory/)
  await appendFile(archive, 'trailing')
  assert.throws(() => verifyPlugin(archive, keyId, publicKey), /Unexpected data/)
  await appendFile(join(source, 'plugin.mjs'), ' ')
  assert.throws(() => packPlugin(source, damaged), /inventory/)
})

test('rejects unsafe paths, unsorted indexes, empty folders, and hardlinked input', async t => {
  const { source, directory } = await workspace(t)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  await mkdir(join(source, 'empty'))
  assert.throws(() => signPlugin(source, keyId, privateKey), /empty directory/)
  await rm(join(source, 'empty'), { recursive: true })
  await link(join(source, 'plugin.mjs'), join(source, 'linked.mjs'))
  assert.throws(() => signPlugin(source, keyId, privateKey), /regular files without links/)
  const bad = join(directory, 'bad.lxp')
  for (const order of [['../x'], ['com1/notes'], ['Folder/a', 'folder/b'], ['a', 'a/b'], ['b', 'a']]) {
    const files = order.map(path => ({ path, size: 0 }))
    await writeFile(bad, archiveWith({ formatVersion: 1, files }, []))
    assert.throws(() => verifyPlugin(bad, keyId, publicKey), /file index|overlapping/)
  }
})

test('CLI generates disposable keys and keeps the private key outside a plugin', async t => {
  const { source, archive, directory } = await workspace(t)
  const privatePath = join(directory, 'private.pem')
  const publicPath = join(directory, 'public.pem')
  const cliCall = (...args) => exec(process.execPath, [cli, ...args])
  await cliCall('keygen', privatePath, publicPath)
  await assert.rejects(cliCall('keygen', privatePath, publicPath), /EEXIST/)
  assert.match(await readFile(privatePath, 'utf8'), /^-----BEGIN PRIVATE KEY-----/)
  assert.match(await readFile(publicPath, 'utf8'), /^-----BEGIN PUBLIC KEY-----/)
  const inside = join(source, 'secret.pem')
  await writeFile(inside, await readFile(privatePath))
  await assert.rejects(cliCall('sign', source, keyId, inside), /outside the package/)
  await rm(inside)
  assert.match((await cliCall('sign', source, keyId, privatePath)).stdout, /Signed notes/)
  assert.match((await cliCall('pack', source, archive)).stdout, /Packed notes/)
  assert.match((await cliCall('verify', archive, keyId, publicPath)).stdout, /Verified notes/)
})

const checkout = process.env.LINXIQ_CHECKOUT
test('real Linxiq store inspects and installs the signed SDK archive and runs the example', { skip: !checkout }, async t => {
  const { createPluginStore, createPluginRunner, packPlugin: runtimePack } = await import(
    pathToFileURL(resolve(checkout, 'products/linxiq-computer/plugins/runner.js')).href
  )
  const { source, archive, directory } = await workspace(t)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  signPlugin(source, keyId, privateKey)
  packPlugin(source, archive)
  const deviceArchive = join(directory, 'device.lxp')
  runtimePack(source, deviceArchive)
  assert.deepEqual(await readFile(deviceArchive), await readFile(archive))
  const pem = publicKey.export({ type: 'spki', format: 'pem' })
  const store = createPluginStore({ directory: join(directory, 'device-store'), trustedKeys: { [keyId]: pem } })
  assert.equal(store.inspect(archive).id, 'notes')
  assert.equal(store.install(archive, { expectedId: 'notes' }).manifestVersion, 2)
  const { entry, manifest } = store.resolve('notes')
  const runner = createPluginRunner({
    entry, manifest, home: join(directory, 'example-home'),
    verifyEntry: () => store.resolve('notes')?.entry === entry,
  })
  try {
    const tools = await runner.start()
    assert.deepEqual(tools.map(tool => tool.name), ['notes_search', 'notes_add', 'notes_delete'])
    const catalog = await runner.resources()
    const [account] = catalog.accounts
    const [notebook] = account.resources
    const args = { account_id: account.id, resource_id: notebook.id, query: '薄荷' }
    assert.equal((await runner.call('notes_search', args)).isError, true)
    assert.deepEqual(await runner.bind([{ accountId: account.id, resourceId: notebook.id, receiveEvents: false }]), { ok: true })
    assert.match((await runner.call('notes_search', args)).content[0].text, /温室观察/)
    const scope = { account_id: account.id, resource_id: notebook.id }
    await assert.rejects(runner.call('notes_add', { ...scope, title: '新笔记', text: '内容' }), { code: 'PLUGIN_APPROVAL_REQUIRED' })
    assert.match((await runner.call('notes_add', { ...scope, title: '新笔记', text: '内容' }, { approved: true })).content[0].text, /已新增/)
    assert.match((await runner.call('notes_search', { ...scope, query: '新笔记' })).content[0].text, /内容/)
    assert.match((await runner.call('notes_delete', { ...scope, title: '新笔记' }, { approved: true })).content[0].text, /已删除/)
    await runner.bind([])
    assert.equal((await runner.call('notes_search', args)).isError, true)
  } finally {
    await runner.close()
  }
  const corrupted = join(directory, 'corrupted.lxp')
  const bytes = await readFile(archive)
  bytes[bytes.length - 1] ^= 1
  await writeFile(corrupted, bytes)
  assert.throws(() => store.inspect(corrupted), /signature/i)
  assert.throws(() => store.install(corrupted), /signature/i)
  if (process.platform === 'win32') {
    const native = join(directory, 'native')
    await mkdir(join(native, 'bin'), { recursive: true })
    await writeFile(join(native, 'plugin.json'), JSON.stringify({
      manifestVersion: 2, id: 'native-fixture', version: '1.0.0', runtime: 'native',
      platforms: ['win32-' + process.arch], entry: 'bin/fixture.exe', tools: [], events: [],
    }))
    await writeFile(join(native, 'bin', 'fixture.exe'), Buffer.from('inert installer test data'))
    const nativeLxp = join(directory, 'native.lxp')
    signPlugin(native, keyId, privateKey)
    packPlugin(native, nativeLxp)
    assert.equal(store.inspect(nativeLxp).runtime, 'native')
    assert.equal(store.install(nativeLxp).entry, 'bin/fixture.exe')
  }
})
