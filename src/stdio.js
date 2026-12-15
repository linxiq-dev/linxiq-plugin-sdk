import { randomUUID } from 'node:crypto'

const PROTOCOLS = ['2025-06-18', '2025-11-25', '2025-03-26']
const MAX_PENDING = 64
const MAX_LINE = 1024 * 1024
const MAX_EVENT_TEXT = 16 * 1024
const MAX_ACCOUNTS = 64
const MAX_RESOURCES = 512
const MAX_DIAGNOSTICS = 32
const EVENT_FIELDS = new Set(['eventId', 'name', 'timestamp', 'accountId', 'resourceId', 'chatId', 'text', 'senderId'])
const DATE_TIME = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
const NON_ID = /[\s\p{C}]/u

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !NON_ID.test(value)
const label = value => typeof value === 'string' && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)
const rpcId = value => typeof value === 'string' && value.length > 0 && value.length <= 256 || Number.isSafeInteger(value)

class ProtocolError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const invalid = message => new ProtocolError(-32602, message)
const busy = () => new ProtocolError(-32000, 'Plugin is busy')

/** Resolve a tool's account and resource IDs. chat_id is an accepted legacy alias. */
export function resourceScope(args) {
  const { account_id: accountId, resource_id: resourceId, chat_id: chatId } = args ?? {}
  const resolved = resourceId === undefined ? chatId : resourceId
  if (!identifier(accountId) || !identifier(resolved) || (chatId !== undefined && chatId !== resolved)) {
    throw invalid('An account ID and exactly one matching resource ID are required')
  }
  return { accountId, resourceId: resolved }
}

/** Build the MCP result for one text block. */
export function textResult(text, { isError = false } = {}) {
  if (typeof text !== 'string') throw new TypeError('A text string is required')
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

function checkResources(value) {
  if (!record(value) || !Array.isArray(value.accounts) || value.accounts.length > MAX_ACCOUNTS ||
      (value.diagnostics !== undefined && (!Array.isArray(value.diagnostics) || value.diagnostics.length > MAX_DIAGNOSTICS ||
       value.diagnostics.some(message => !label(message))))) throw new Error('Invalid plugin resource discovery result')
  const accountIds = new Set()
  let resourceCount = 0
  const accounts = value.accounts.map(account => {
    if (!record(account) || !identifier(account.id) || !label(account.label) || !label(account.status) ||
        accountIds.has(account.id) || !Array.isArray(account.resources) || resourceCount + account.resources.length > MAX_RESOURCES) {
      throw new Error('Invalid plugin account discovery result')
    }
    resourceCount += account.resources.length
    accountIds.add(account.id)
    const resourceIds = new Set()
    const resources = account.resources.map(resource => {
      if (!record(resource) || !identifier(resource.id) || !label(resource.label) ||
          !label(resource.kind) || resourceIds.has(resource.id)) throw new Error('Invalid plugin resource')
      resourceIds.add(resource.id)
      return { id: resource.id, label: resource.label, kind: resource.kind, ...(resource.readOnly === true ? { readOnly: true } : {}) }
    })
    return { id: account.id, label: account.label, status: account.status, resources }
  })
  return { accounts, ...(value.diagnostics === undefined ? {} : { diagnostics: value.diagnostics }) }
}

function settingsPage(value) {
  if (!record(value) || typeof value.title !== 'string' || (value.actions !== undefined && !Array.isArray(value.actions)) ||
      !Array.isArray(value.sections) || value.sections.some(section => !record(section) || !Array.isArray(section.items)) ||
      (value.sync !== undefined && !record(value.sync))) throw new Error('Invalid plugin settings page')
  return value
}

function bindings(params) {
  if (!Array.isArray(params?.resources) || params.resources.length > MAX_RESOURCES) throw invalid('Invalid resource bindings')
  const scopes = new Set()
  return params.resources.map(value => {
    if (!record(value) || !identifier(value.accountId) || !identifier(value.resourceId) ||
        typeof value.receiveEvents !== 'boolean') throw invalid('Invalid resource binding')
    const scope = JSON.stringify([value.accountId, value.resourceId])
    if (scopes.has(scope)) throw invalid('Duplicate resource binding')
    scopes.add(scope)
    return { accountId: value.accountId, resourceId: value.resourceId, receiveEvents: value.receiveEvents }
  })
}

function eventPayload(event, eventNames) {
  if (!record(event) || Object.keys(event).some(key => !EVENT_FIELDS.has(key))) throw invalid('Invalid event')
  const { eventId, name, timestamp, accountId, resourceId, chatId, text, senderId } = event
  const resource = resourceId === undefined ? chatId : resourceId
  if (![eventId, accountId, resource].every(identifier) || (chatId !== undefined && chatId !== resource) ||
      !eventNames.has(name) || typeof timestamp !== 'string' || !DATE_TIME.test(timestamp) || !Number.isFinite(Date.parse(timestamp)) ||
      (text !== undefined && (typeof text !== 'string' || Buffer.byteLength(text) > MAX_EVENT_TEXT)) ||
      (senderId !== undefined && !identifier(senderId))) throw invalid('Invalid or undeclared event')
  const day = new Date(timestamp.slice(0, 10) + 'T00:00:00Z').getUTCDate()
  if (day !== Number(timestamp.slice(8, 10))) throw invalid('Invalid event timestamp')
  return {
    eventId, name, accountId, resourceId: resource, timestamp,
    ...(text === undefined ? {} : { text }), ...(senderId === undefined ? {} : { senderId }),
  }
}

function toolDefinitions(declared, implementations) {
  if (!record(implementations)) throw new TypeError('Tools must be an object keyed by tool name')
  const definitions = new Map()
  for (const tool of declared) {
    const implementation = Object.hasOwn(implementations, tool.name) ? implementations[tool.name] : undefined
    if (definitions.has(tool.name) || !record(implementation) || typeof implementation.handle !== 'function' ||
        !record(implementation.inputSchema) || implementation.inputSchema.type !== 'object' ||
        (implementation.description !== undefined && typeof implementation.description !== 'string')) {
      throw new TypeError('Every manifest tool needs a valid implementation')
    }
    const { description, inputSchema, handle } = implementation
    const { properties = {}, required = [] } = inputSchema
    const scoped = ['account_id', 'resource_id', 'chat_id'].some(name => Object.hasOwn(properties, name) || required.includes(name))
    definitions.set(tool.name, { info: { name: tool.name, description, inputSchema }, handle, effect: tool.effect, scoped })
  }
  if (definitions.size !== Object.keys(implementations).length) throw new TypeError('An implementation is missing from the manifest')
  return definitions
}

/**
 * Run the local plugin RPC endpoint over newline-delimited JSON-RPC.
 * This standalone module can be copied next to a JavaScript plugin entry.
 */
export function servePlugin({
  manifest, tools = {}, resources, bind, settings, onReady,
  input = process.stdin, output = process.stdout, eventTimeoutMs = 15_000,
}) {
  if (!record(manifest) || manifest.manifestVersion !== 2 || !identifier(manifest.id) || !identifier(manifest.version) ||
      !Array.isArray(manifest.events) || !Array.isArray(manifest.tools) ||
      !Number.isSafeInteger(eventTimeoutMs) || eventTimeoutMs < 1 || eventTimeoutMs > 120_000) {
    throw new TypeError('Invalid plugin server options')
  }
  const withResources = manifest.resources === true
  if (withResources && (typeof resources !== 'function' || typeof bind !== 'function')) {
    throw new TypeError('A resource-capable plugin must provide discovery and binding handlers')
  }
  const withSettings = manifest.settings === true
  if (withSettings && (typeof settings?.get !== 'function' || typeof settings.set !== 'function')) {
    throw new TypeError('A plugin with a settings page must provide settings.get and settings.set')
  }
  const definitions = toolDefinitions(manifest.tools, tools)
  const eventNames = new Set(manifest.events)
  const outgoing = new Map()
  const incoming = new Map()
  const lifetime = new AbortController()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let phase = 'new'
  let settle
  let rejectDone
  let fragment
  let used = 0
  const done = new Promise((resolve, reject) => { settle = resolve; rejectDone = reject })

  function send(value) {
    if (phase === 'closed') throw new Error('Plugin RPC is closed')
    const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n', 'utf8')
    if (frame.length > MAX_LINE + 1 || output.writableLength + frame.length > MAX_LINE * 4) throw busy()
    output.write(frame)
  }

  function sendFailure(id, error) {
    if (phase === 'closed') return
    const safe = error instanceof ProtocolError ? error : new ProtocolError(-32603, 'Plugin operation failed')
    try { send({ id, error: { code: safe.code, message: safe.message } }) } catch { failed() }
  }

  function close(error) {
    if (phase === 'closed') return
    phase = 'closed'
    lifetime.abort()
    input.off('data', receiveChunk)
    input.off('end', end)
    input.off('error', failed)
    output.off('error', failed)
    input.pause?.()
    for (const item of incoming.values()) item.abort()
    for (const finish of outgoing.values()) finish(new Error('Plugin RPC closed'))
    if (error) rejectDone(error)
    else settle()
  }

  function failed() { close(new Error('Plugin RPC connection failed')) }
  function end() {
    if (used) failed()
    else close()
  }

  async function emit(value) {
    if (phase !== 'ready') throw new Error('The plugin is not ready to emit events')
    if (outgoing.size >= MAX_PENDING) throw busy()
    const params = eventPayload(value, eventNames)
    const id = 'emit-' + randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Host did not acknowledge the event')), eventTimeoutMs)
      timer.unref()
      function finish(error, response) {
        clearTimeout(timer)
        outgoing.delete(id)
        if (error) reject(error)
        else if (response?.accepted === true) resolve(response)
        else reject(new Error('Host did not accept the event'))
      }
      outgoing.set(id, finish)
      try { send({ id, method: 'plugins/emit', params }) } catch (error) { finish(error) }
    })
  }

  async function call(method, params, signal) {
    if (method === 'initialize') {
      if (phase !== 'new' || !record(params)) throw invalid('Invalid initialization')
      phase = 'initialized'
      const protocolVersion = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0]
      return {
        protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: manifest.id, version: manifest.version },
      }
    }
    if (method === 'ping') return {}
    if (phase !== 'ready') throw new ProtocolError(-32002, 'Plugin is not initialized')
    if (method === 'tools/list') return { tools: [...definitions.values()].map(tool => tool.info) }
    if (method === 'tools/call') {
      const tool = definitions.get(params?.name)
      const args = params?.arguments ?? {}
      if (!tool || !record(args)) throw invalid('Invalid tool or arguments')
      const meta = record(params._meta) ? params._meta : {}
      const approved = meta['linxiq.com/approved'] === true
      if (tool.effect === 'write' && !approved) throw new ProtocolError(-32003, 'This tool requires host approval')
      const result = await tool.handle(args, {
        ...(withResources && tool.scoped ? resourceScope(args) : {}),
        signal, approved,
        caller: identifier(meta['linxiq.com/caller']) ? meta['linxiq.com/caller'] : undefined,
        requestId: identifier(meta['linxiq.com/requestId']) ? meta['linxiq.com/requestId'] : undefined,
      })
      if (!record(result) || (!Array.isArray(result.content) && !record(result.structuredContent))) {
        throw new Error('Invalid tool result')
      }
      return result
    }
    if (withResources && method === 'plugins/resources') return checkResources(await resources({ signal, wake: params?.wake === true }))
    if (withSettings && method === 'plugins/settings.get') return settingsPage(await settings.get(record(params?.context) ? params.context : {}, { signal }))
    if (withSettings && method === 'plugins/settings.set') {
      if (!record(params?.change)) throw invalid('Invalid settings change')
      return settingsPage(await settings.set(params.change, record(params.context) ? params.context : {}, { signal }))
    }
    if (withResources && method === 'plugins/bind') {
      const result = await bind(bindings(params), { signal })
      if (result !== undefined && result?.ok !== true) throw new Error('The plugin did not accept the resource bindings')
      return { ok: true }
    }
    throw new ProtocolError(-32601, 'Method not found')
  }

  function notification(method, params) {
    if (method === 'notifications/initialized' && phase === 'initialized') {
      phase = 'ready'
      if (onReady) void Promise.resolve().then(() => onReady({ emit, signal: lifetime.signal })).catch(failed)
    }
    if (method === 'notifications/cancelled' && rpcId(params?.requestId)) {
      incoming.get(params.requestId)?.abort()
    }
  }

  function receive(message) {
    if (!record(message) || message.jsonrpc !== '2.0') throw new Error('Invalid JSON-RPC message')
    const ID = Object.hasOwn(message, 'id')
    const hasResult = Object.hasOwn(message, 'result')
    const hasError = Object.hasOwn(message, 'error')
    if (ID && !rpcId(message.id)) throw new Error('Invalid JSON-RPC ID')
    if (!Object.hasOwn(message, 'method')) {
      if (!ID || hasResult === hasError) throw new Error('Invalid JSON-RPC response')
      outgoing.get(message.id)?.(hasError ? new Error('Host rejected the plugin event') : undefined, message.result)
      return
    }
    if (typeof message.method !== 'string' || hasResult || hasError) throw new Error('Invalid JSON-RPC request')
    if (!ID) {
      notification(message.method, message.params)
      return
    }
    const { id, method, params } = message
    if (incoming.has(id)) throw new Error('The host reused a pending JSON-RPC ID')
    if (incoming.size >= MAX_PENDING) {
      sendFailure(id, busy())
      return
    }
    const controller = new AbortController()
    incoming.set(id, controller)
    void call(method, params, controller.signal).then(result => {
      if (phase !== 'closed') send({ id, result })
    }).catch(error => sendFailure(id, error)).finally(() => incoming.delete(id))
  }

  function receiveChunk(value) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
    try {
      let offset = 0
      while (offset < chunk.length && phase !== 'closed') {
        const delimiter = chunk.indexOf(10, offset)
        const end = delimiter < 0 ? chunk.length : delimiter
        let line = chunk.subarray(offset, end)
        if (used + line.length > MAX_LINE) throw busy()
        if (used || delimiter < 0) {
          fragment ??= Buffer.allocUnsafe(MAX_LINE)
          line.copy(fragment, used)
          used += line.length
          if (delimiter < 0) break
          line = fragment.subarray(0, used)
          used = 0
        }
        offset = delimiter + 1
        receive(JSON.parse(decoder.decode(line)))
      }
    } catch { failed() }
  }

  input.on('data', receiveChunk)
  input.once('end', end)
  input.once('error', failed)
  output.once('error', failed)
  return { emit, done, close: () => close() }
}
