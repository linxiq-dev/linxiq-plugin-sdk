const PLUGIN_ID = /^[a-z][a-z0-9-]{0,63}$/
const RESERVED_IDS = new Set(['events', 'computer', 'browser', 'command', 'files', 'services', 'devices', 'assist',
  'conventions', 'preview', 'feedback', 'show'])
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const EVENT = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const PLATFORM = /^(?:(?:win32|darwin|linux)-(?:x64|arm64)|win32-ia32)$/
const RESERVED_PATH = /^(?:aux|con|com[0-9]|lpt[0-9]|nul|prn)(?:\.|$)/i
const CONTROL = /[\x00-\x1f\x7f]/

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value)

export function packagePath(path) {
  return typeof path === 'string' && path.length <= 240 && path.split('/').every(part =>
    /^[A-Za-z0-9_.-]{1,128}$/.test(part) && !part.endsWith('.') && !RESERVED_PATH.test(part))
}

function requireNames(values, max, pattern, what) {
  if (!Array.isArray(values) || values.length > max || values.some(value => !matches(value, pattern)) ||
      new Set(values).size !== values.length) throw new TypeError('Invalid ' + what)
}

/** Check the documented V2 format and return the supplied manifest. */
export function validateManifest(manifest) {
  if (!record(manifest) || manifest.manifestVersion !== 2) throw new TypeError('Expected a version 2 plugin manifest')
  if (!matches(manifest.id, PLUGIN_ID) || !packagePath(manifest.id) || RESERVED_IDS.has(manifest.id)) throw new TypeError('Invalid plugin id')
  if (!matches(manifest.version, VERSION) || manifest.version.length > 100) throw new TypeError('Invalid plugin version')
  const { title, runtime, platforms, entry, resources, settings, tools, events } = manifest
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 128 || CONTROL.test(title))) {
    throw new TypeError('Invalid plugin title')
  }
  if (!['native', 'node', 'mcp'].includes(runtime) || !packagePath(entry) ||
      entry === 'plugin.json' || entry.toLowerCase() === 'plugin.signature.json') throw new TypeError('Invalid plugin runtime or entry')
  requireNames(platforms, 7, PLATFORM, 'plugin platform list')
  const executable = entry.endsWith('.exe')
  const script = /\.(?:cjs|mjs|js)$/.test(entry)
  // A program is built for its system: an .exe for Windows, a file of any other name for a Mac or Linux.
  if (!platforms.length || (!script && platforms.some(platform => platform.startsWith('win32-') !== executable))) {
    throw new TypeError('A program lists only systems it was built for: .exe for win32, any other name for darwin and linux')
  }
  if (runtime === 'native' && script || runtime === 'node' && !script) {
    throw new TypeError('Entry extension is not supported by the selected runtime')
  }
  if (resources !== undefined && typeof resources !== 'boolean') throw new TypeError('Invalid plugin resource capability')
  if (settings !== undefined && typeof settings !== 'boolean') throw new TypeError('Invalid plugin settings capability')
  requireNames(events, 128, EVENT, 'plugin event declarations')
  if (!Array.isArray(tools) || tools.length > 128) throw new TypeError('Invalid plugin tool declarations')
  const names = new Map()
  for (const tool of tools) {
    if (!record(tool) || !matches(tool.name, NAME) || !matches(tool.scope, NAME) ||
        !tool.name.startsWith(manifest.id + '_') || names.has(tool.name) || !['read', 'write'].includes(tool.effect) ||
        (tool.prepares !== undefined && (tool.effect !== 'read' || !matches(tool.prepares, NAME))) ||
        (tool.approval !== undefined && (tool.effect !== 'write' || !['draft', 'each'].includes(tool.approval)))) {
      throw new TypeError('Invalid plugin tool declaration')
    }
    names.set(tool.name, tool)
  }
  for (const tool of tools) {
    if (tool.prepares !== undefined && names.get(tool.prepares)?.approval !== 'draft') {
      throw new TypeError('The prepared tool must declare draft approval')
    }
  }
  return manifest
}
