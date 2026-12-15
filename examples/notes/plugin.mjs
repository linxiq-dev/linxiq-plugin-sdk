import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { servePlugin, textResult } from './sdk.mjs'

const load = async file => JSON.parse(await readFile(file, 'utf8'))
const manifest = await load(new URL('./plugin.json', import.meta.url))
const accountId = 'local-notes'
const resourceId = 'sample-notebook'
// The signed package is never written to: what changes is kept in the plugin's own folder.
const home = process.env.LINXIQ_PLUGIN_HOME ?? '.'
const file = join(home, 'notebook.json')
let notes = await load(file).catch(() => load(new URL('./notebook.json', import.meta.url)))
let bound = false

async function save(next) {
  await mkdir(home, { recursive: true })
  await writeFile(file + '.next', JSON.stringify(next, null, 2))
  await rename(file + '.next', file)
  notes = next
}
const scope = { account_id: { type: 'string' }, resource_id: { type: 'string' } }
const schema = (properties, required) => ({ type: 'object', additionalProperties: false,
  required: ['account_id', 'resource_id', ...required], properties: { ...scope, ...properties } })
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max ? value.trim() : ''
/** A tool of the notebook the person chose in linxiq. */
const ofNotebook = handle => (args, { accountId: account, resourceId: resource }) =>
  bound && account === accountId && resource === resourceId ? handle(args) : textResult('请先在灵栖的插件设置里允许使用这个笔记本。', { isError: true })

const server = servePlugin({
  manifest,
  resources: () => ({
    accounts: [{
      id: accountId, label: '本地示例', status: 'ready',
      resources: [{ id: resourceId, label: '示例笔记本', kind: 'notebook' }],
    }],
  }),
  async bind(resources) {
    if (resources.some(entry => entry.accountId !== accountId || entry.resourceId !== resourceId || entry.receiveEvents)) return { ok: false }
    bound = resources.length === 1
    return { ok: true }
  },
  tools: {
    notes_search: {
      description: '从设备上的示例笔记本按关键词查找笔记。',
      inputSchema: schema({ query: { type: 'string', minLength: 1, maxLength: 100 } }, ['query']),
      handle: ofNotebook(args => {
        const query = text(args.query, 100).toLowerCase()
        if (!query) return textResult('请输入 1 至 100 个字符的查询词。', { isError: true })
        const matches = notes.filter(note => (note.title + '\n' + note.text).toLowerCase().includes(query))
        return textResult(matches.map(note => note.title + '\n' + note.text).join('\n\n') || '未找到相关笔记。')
      }),
    },
    notes_add: {
      description: '在示例笔记本里新增一条笔记。',
      inputSchema: schema({ title: { type: 'string', minLength: 1, maxLength: 80 }, text: { type: 'string', minLength: 1, maxLength: 2000 } }, ['title', 'text']),
      handle: ofNotebook(async args => {
        const note = { title: text(args.title, 80), text: text(args.text, 2000) }
        if (!note.title || !note.text) return textResult('标题和正文都要填写。', { isError: true })
        if (notes.some(item => item.title === note.title)) return textResult('已经有同名的笔记。', { isError: true })
        await save([...notes, note])
        return textResult(`已新增「${note.title}」。`)
      }),
    },
    notes_delete: {
      description: '按标题删除一条笔记，不能恢复。',
      inputSchema: schema({ title: { type: 'string', minLength: 1, maxLength: 80 } }, ['title']),
      handle: ofNotebook(async args => {
        const title = text(args.title, 80), left = notes.filter(note => note.title !== title)
        if (left.length === notes.length) return textResult('没有这条笔记。', { isError: true })
        await save(left)
        return textResult(`已删除「${title}」。`)
      }),
    },
  },
})
// stderr is the plugin's log on this computer; stdout carries the protocol only.
process.stderr.write(`notes ready, ${notes.length} notes\n`)

await server.done
