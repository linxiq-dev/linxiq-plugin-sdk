import { readFile } from 'node:fs/promises'
import { servePlugin, textResult } from './sdk.mjs'

const load = async file => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'))
const manifest = await load('./plugin.json')
const notes = await load('./notebook.json')
const accountId = 'local-notes'
const resourceId = 'sample-notebook'
let bound = false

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
      inputSchema: {
        type: 'object', required: ['account_id', 'resource_id', 'query'], additionalProperties: false,
        properties: {
          account_id: { type: 'string' },
          resource_id: { type: 'string' },
          query: { type: 'string', minLength: 1, maxLength: 100 },
        },
      },
      handle(args, scope) {
        if (!bound || scope.accountId !== accountId || scope.resourceId !== resourceId) {
          return textResult('请先在灵栖绑定这个笔记本。', { isError: true })
        }
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
        if (!query || query.length > 100) return textResult('请输入 1 至 100 个字符的查询词。', { isError: true })
        const matches = notes.filter(note => (note.title + '\n' + note.text).toLowerCase().includes(query))
        return textResult(matches.map(note => note.title + '\n' + note.text).join('\n\n') || '未找到相关笔记。')
      },
    },
  },
})

await server.done
