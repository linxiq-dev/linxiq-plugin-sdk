import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { resourceScope, servePlugin, textResult } from '../src/stdio.js'

const manifest = {
  manifestVersion: 2, id: 'example', version: '1.0.0', resources: true,
  tools: [
    { name: 'example_query', effect: 'read' },
    { name: 'example_write', effect: 'write' },
  ],
  events: ['note.created'],
}

const inputSchema = { type: 'object' }
const account = { id: 'account', label: 'Example', status: 'ready',
  resources: [{ id: 'notebook', label: 'Notebook', kind: 'notebook' }] }

function session(t) {
  const input = new PassThrough()
  const output = new PassThrough()
  const frames = createInterface({ input: output, crlfDelay: Infinity })
  const iterator = frames[Symbol.asyncIterator]()
  const observed = []
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const plugin = servePlugin({
    manifest, input, output,
    resources: () => ({ accounts: [account], diagnostics: ['test'] }),
    bind: bindings => { observed.push(bindings) },
    tools: {
      example_query: { inputSchema, handle(args, { signal, resourceId }) {
        if (!args.wait) return textResult(resourceId)
        entered()
        return new Promise(resolve => signal.addEventListener('abort', () => resolve(textResult('cancelled')), { once: true }))
      } },
      example_write: { inputSchema, handle: (_args, data) => textResult(data.requestId ?? 'no request id') },
    },
  })
  t.after(() => {
    plugin.close()
    input.destroy()
    frames.close()
    output.destroy()
  })
  return {
    ...plugin, observed, started, input,
    write(frame) { input.write(Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')) },
    async next() { return JSON.parse((await iterator.next()).value) },
  }
}

async function initialize(host) {
  const frame = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  host.input.write(frame.slice(0, 18))
  host.input.write(frame.slice(18) + '\n')
  const response = await host.next()
  assert.equal(response.result.protocolVersion, '2025-06-18')
  host.write({ method: 'notifications/initialized' })
}

test('stdio advertises manifest tools, discovers and replaces bindings, and gates write approval', async t => {
  const host = session(t)
  await initialize(host)
  host.write({ id: 1, method: 'tools/list', params: {} })
  assert.deepEqual((await host.next()).result.tools.map(tool => tool.name), ['example_query', 'example_write'])
  host.write({ id: 2, method: 'plugins/resources', params: {} })
  assert.deepEqual((await host.next()).result, { accounts: [account], diagnostics: ['test'] })
  const binding = [{ accountId: 'account', resourceId: 'notebook', receiveEvents: true }]
  host.write({ id: 3, method: 'plugins/bind', params: { resources: binding } })
  assert.deepEqual((await host.next()).result, { ok: true })
  host.write({ id: 4, method: 'plugins/bind', params: { resources: [] } })
  assert.deepEqual((await host.next()).result, { ok: true })
  assert.deepEqual(host.observed, [binding, []])
  const args = { account_id: 'account', chat_id: 'notebook' }
  host.write({ id: 5, method: 'tools/call', params: { name: 'example_write', arguments: { ...args, approved: true } } })
  assert.equal((await host.next()).error.code, -32003)
  host.write({ id: 6, method: 'tools/call', params: {
    name: 'example_write', arguments: args, _meta: { 'linxiq.com/approved': true, 'linxiq.com/requestId': 'stable-id' },
  } })
  assert.deepEqual((await host.next()).result, textResult('stable-id'))
  assert.deepEqual(resourceScope(args), { accountId: 'account', resourceId: 'notebook' })
  assert.throws(() => resourceScope({ ...args, resource_id: 'other' }))
  host.input.end()
  await host.done
})

test('a settings page is served with the context linxiq gives, and a tool without a resource needs none', async t => {
  const input = new PassThrough(), output = new PassThrough(), seen = []
  const frames = createInterface({ input: output })[Symbol.asyncIterator]()
  const options = { manifest: { ...manifest, settings: true, tools: [{ name: 'example_about', effect: 'read' }] }, input, output,
    resources: ({ wake }) => ({ accounts: [{ ...account, resources: [{ ...account.resources[0], readOnly: true }] }], diagnostics: [wake ? 'woken' : 'asleep'] }),
    bind: () => {}, tools: { example_about: { inputSchema, handle: (_args, { resourceId }) => textResult(String(resourceId)) } } }
  assert.throws(() => servePlugin(options), /settings/)
  const page = { title: 'Example', sections: [{ id: 'main', title: 'Main', items: [{ kind: 'toggle', key: 'on', label: 'On', value: true }] }] }
  const plugin = servePlugin({ ...options, settings: {
    get: context => { seen.push(context); return page },
    set: (change, context) => { seen.push(change, context); return change.key === 'bad' ? { title: 'no sections' } : { ...page, sync: { bindings: [] } } } } })
  t.after(() => { plugin.close(); input.destroy(); output.destroy() })
  let id = 0
  const ask = async (method, params) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    return JSON.parse((await frames.next()).value)
  }
  await ask('initialize', { protocolVersion: '2025-06-18' })
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const context = { peers: [{ id: 'agent', name: 'Codex' }], targets: [] }
  assert.deepEqual((await ask('plugins/settings.get', { context })).result, page)
  assert.deepEqual((await ask('plugins/settings.set', { change: { key: 'on', value: false }, context })).result.sync, { bindings: [] })
  assert.deepEqual(seen, [context, { key: 'on', value: false }, context])
  assert.equal((await ask('plugins/settings.set', { change: { key: 'bad' }, context })).error.code, -32603)
  assert.equal((await ask('plugins/settings.set', {})).error.code, -32602)
  assert.equal((await ask('tools/call', { name: 'example_about' })).result.content[0].text, 'undefined')
  const found = (await ask('plugins/resources', { wake: true })).result
  assert.deepEqual([found.diagnostics, found.accounts[0].resources[0].readOnly], [['woken'], true])
})

test('correlates event acknowledgments, rejects invalid events, and cancels a tool', async t => {
  const host = session(t)
  const event = { eventId: 'm1', name: 'note.created', accountId: 'account', chatId: 'notebook', timestamp: '2026-01-01T00:00:00Z' }
  await assert.rejects(host.emit(event), /not ready/)
  await initialize(host)
  await assert.rejects(host.emit({ ...event, name: 'undeclared' }), /undeclared/)
  await assert.rejects(host.emit({ ...event, timestamp: '2026-02-30T00:00:00Z' }), /timestamp/)
  await assert.rejects(host.emit({ ...event, fromSelf: true }), /Invalid event/)
  const accepted = host.emit(event)
  const request = await host.next()
  assert.equal(request.method, 'plugins/emit')
  assert.equal(request.params.resourceId, 'notebook')
  assert.ok(!Object.hasOwn(request.params, 'chatId'))
  host.write({ id: request.id, result: { accepted: true } })
  assert.deepEqual(await accepted, { accepted: true })
  const retry = host.emit(event)
  const frame = await host.next()
  assert.equal(frame.params.eventId, request.params.eventId)
  host.write({ id: frame.id, error: { code: -32000, message: 'sensitive host diagnostic' } })
  await assert.rejects(retry, /Host rejected the plugin event/)
  host.write({ id: 'pending', method: 'tools/call', params: { name: 'example_query',
    arguments: { account_id: 'account', resource_id: 'notebook', wait: true },
  } })
  await host.started
  host.write({ method: 'notifications/cancelled', params: { requestId: 'pending' } })
  assert.deepEqual((await host.next()).result, textResult('cancelled'))
})

test('invalid and oversized UTF-8 frames close the connection', async t => {
  for (const bytes of [Buffer.from([0xFF, 10]), Buffer.alloc(1024 * 1024 + 2, 65)]) {
    const host = session(t)
    const expected = assert.rejects(host.done, /connection failed/)
    host.input.write(bytes)
    await expected
  }
})
