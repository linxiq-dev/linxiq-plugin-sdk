# 灵栖插件 V2 stdio 协议

每条消息是一行 UTF-8 JSON-RPC 2.0，以 LF 结尾。请求与响应按 `id` 配对，批处理不可用。
标准输出只写协议，诊断写标准错误（见「运行日志」）。
每行上限 1 MiB。灵栖可以重启插件，插件应把确需跨进程保留的状态放在自己的
`LINXIQ_PLUGIN_HOME`，把配置从 `LINXIQ_PLUGIN_CONFIG` 指向的文件读取。
签名目录是发布内容，插件不应在该目录写状态。

## 握手和工具

1. 灵栖调用 `initialize`。插件返回 `protocolVersion`、`capabilities`、`serverInfo`。灵栖通常请求
   `2025-06-18`，SDK 也能协商 `2025-03-26` 和 `2025-11-25`。
2. 灵栖发送 `notifications/initialized`，随后调用 `tools/list`。每个工具返回清单内的 `name`、
   说明 `description` 和对象类型的 `inputSchema`。
3. 工具请求是 `tools/call`，参数包含 `name`、`arguments` 和灵栖提供的可选 `_meta`。
   资源插件使用字符串 `account_id` 和 `resource_id`；聊天插件可以接受相同的旧字段名 `chat_id`。
   在两种字段都提供时，两者必须相同。工具响应遵循 MCP，返回如
   `{"content":[{"type":"text","text":"查询结果"}]}` 的对象。
4. `notifications/cancelled` 携带 `params.requestId`。耗时工作应支持取消，取消之后不应开始副作用。

`servePlugin` 的工具处理器签名为 `handle(arguments, context)`。上下文有 `signal`、
`approved`、`caller`、`requestId`。参数里带账号和资源的工具还会收到 `accountId` 和 `resourceId`。

## 谁能用，什么时候问本人

账号里允许「使用插件」的 Agent 可以调用已启用插件的工具。`effect:"read"` 的工具直接执行。
`effect:"write"` 的工具由灵栖先问本人，问法由清单里的 `approval` 决定。

| `approval` | 什么时候问 | 本人看到什么 |
| --- | --- | --- |
| 不写 | 这个 Agent 第一次用这个插件执行写操作时问一次，之后一直有效，本人随时可以收回。新版本增加的写权限范围会再问 | 插件、Agent、工具和它的说明 |
| `each` | 每次都问 | 加上这次调用的全部参数 |
| `draft` | 每次都问，而且要先有预览 | 加上预览工具返回的正文 |

会改变外部状态的工具都要声明为 `write`。删除、付款、对外发布这类不能撤回的操作用 `each` 或 `draft`。
本人最多有十分钟答复，期间 Agent 的调用一直等着。没有同意的调用不会交给插件。
参数或预览超过 16,000 个字符时，灵栖没法完整显示，会直接拒绝。

灵栖把结果放在 `_meta["linxiq.com/approved"]`，SDK 在执行写工具前检查它。

`draft` 的预览工具声明 `effect:"read"` 和 `prepares`，`prepares` 的值是对应的写工具名。
它返回的 `structuredContent` 要有 `operation_id` 和给本人看的 `text`。写工具的参数带上同一个 `operation_id`。
一份预览只能由生成它的 Agent 提交一次，30 分钟后失效。插件执行前仍要核对操作编号和它引用的内容，并按编号去重。

## 由本人选择的内容

声明 `resources:true` 表示插件的内容分账号和资源，由本人选择 Agent 能用哪些。插件没有自己的设置页时，
灵栖会显示一个页面让本人选择。参数里有 `account_id`、`resource_id` 或 `chat_id` 的工具只能用于选中的内容，
其他工具不受影响。插件要实现这两个由灵栖调用的 RPC。

- `plugins/resources` 返回 `{"accounts":[{"id":"local-notes","label":"本地示例","status":"ready","resources":[{"id":"sample-notebook","label":"示例笔记本","kind":"notebook"}]}]}`。
  顶层可有 `diagnostics` 字符串数组。返回可识别该账号和资源的最少信息。
  `kind` 只用于显示。资源带 `readOnly:true` 时只能查询，不能写，也不能接收事件。
  账号的 `status` 可以是 `online`、`ready`、`offline`、`signed_out`、`busy` 或 `read_only`。
  `diagnostics` 里灵栖认识的 `APP_*` 代码会显示成固定的提示，其他文字不显示。例如 `APP_NOT_VISIBLE`、`APP_HIDDEN`、
  `APP_SIGN_IN`、`APP_MULTIPLE_WINDOWS`、`APP_SIGNATURE_INVALID`、`APP_WINDOW_CHANGED`、`APP_DESKTOP_UNAVAILABLE`。
  返回 `APP_HIDDEN` 后，本人可以点「唤醒窗口并检测」，灵栖会再次调用，参数是 `{"wake":true}`。
- `plugins/bind` 接收 `{"resources":[{"accountId":"local-notes","resourceId":"sample-notebook","receiveEvents":false}]}`。
  这是替换整个绑定集合的快照，空数组撤销全部绑定。成功返回 `{"ok":true}`。
  灵栖可在启动和用户修改设置时重发快照，插件处理器应具有幂等性。

SDK 接受 `resources({signal,wake})` 和 `bind(resourceBindings,{signal})` 两个处理器。每次发现最多提供 64 个账号、
合计 512 个资源以及 32 条诊断。
`bind` 同步或异步完成代表成功，也可显式返回 `{ok:true}`。
资源发现只给本人用，发现结果本身不赋予权限。插件只使用绑定中允许的资源。

## 插件自己的设置页

声明 `settings:true` 的插件自己返回设置页，灵栖负责显示。本人在页面上改动后，灵栖把改动交回插件。

- `plugins/settings.get` 的参数是 `{"context":{"peers":[{"id":"…","name":"…"}],"targets":[{"id":"…","type":"…"}]}}`。
  `peers` 是能接收事件的 Agent，`targets` 是本机配置的其他接收方。
- `plugins/settings.set` 多一个 `change`，内容是 `{"key":"…","value":…}` 或 `{"action":"…","key":"…"}`。返回改动之后的页面。
- 页面是 `{"title","subtitle"?,"notice"?,"warning"?,"actions":[{"id","label","tone"?}],"sections":[{"id","title","description"?,"empty"?,"items":[…]}]}`。
  每项有 `kind`、`key`、`label`，可选 `description`、`badge`、`badgeTone`、`disabled`。

| `kind` | 另外的字段 |
| --- | --- |
| `toggle` | `value` 布尔值 |
| `select` | `value`，`options:[{"value","label"}]` |
| `text`、`number` | `value`，可选 `placeholder` |
| `button` | `action`，按钮文字取 `badge` |
| `status` | 只显示 |

- 返回里可带 `sync`，灵栖照它保存：`bindings` 是完整的绑定快照，`routes` 是事件去向，每条有
  `id`、`name`、`accountId`、`chatId`、`targetId`、`includeText`。`name` 是清单 `events` 里的事件名，不是给人看的名字；
  写错的去向不保存，事件也就没人收到，灵栖会在插件日志里记一条。`targetId` 是 `peer:<Agent 的 id>`、`targets` 里的 id，
  或 `drop`（不交给任何人）。`accountId` 和 `chatId` 可以用 `*`，`fallback:true` 的规则只在没有更具体的规则时生效。
- 有设置页的插件自己决定 Agent 能用哪些内容，灵栖不再按绑定限制调用。写操作仍按上面的规则问本人。
- `bindings` 和 `routes` 各最多 512 条，所以不要给每个账号登记一条。内容可能很多时，清单里不写 `resources`，`bindings` 给空数组，
  每条规则只给一条 `accountId:"*"` 的去向，哪些账号适用由插件自己判断。
- 一节最多显示 128 项，一个下拉最多 256 个选项，更长的要自己分页或让本人输入。
- `linxiq:` 开头的 `id`、`key` 和 `action` 留给灵栖。页面最后会由灵栖加上「可以执行写操作的 Agent」一节。

SDK 里传 `settings:{get(context,{signal}),set(change,context,{signal})}`。

## 运行日志

标准错误会写进这台电脑上的插件日志，灵栖也会在里面记录启动、退出和重试。本人在插件中心的「更多管理 → 运行日志」或用
`linxiq plugin logs <插件 ID>` 查看。日志不发给 Agent 和服务器，但仍不要写入凭据和正文。

## 插件发送事件

在握手和相关绑定生效后，插件以一个带请求 ID 的 `plugins/emit` 调用发送事件。

```json
{
  "jsonrpc": "2.0",
  "id": "emit-1",
  "method": "plugins/emit",
  "params": {
    "eventId": "source-message-42",
    "name": "message.received",
    "accountId": "example-account",
    "resourceId": "example-resource",
    "timestamp": "2026-01-02T03:04:05.120Z"
  }
}
```

- `name` 要在清单的 `events` 中声明，`eventId` 要在同一账号、资源和类型内稳定且唯一。
  重试同一事件时沿用 ID，不要给插件自身发起的写操作回显生成入站事件。
- `timestamp` 使用带时区的 ISO 8601 时间。可选 `text` 最大 16 KiB UTF-8，`senderId` 为可选字符串。
  聊天兼容字段 `chatId` 可替代 `resourceId`。当两者都出现时，两者必须相等。
- `emit(event)` 只有收到 `{"accepted":true}` 才成功。被拒绝、超时或断线时抛出错误，
  插件可根据自己的事件源游标重试。宿主接收成功表示已按本机规则处理事件，目标任务完成有独立结果。
- `onReady({emit,signal})` 在初始化通知之后运行。绑定处理器返回之前，宿主尚未确认新的绑定；
  在这一阶段应等待绑定生效再发相关资源的事件。

`servePlugin` 返回 `{emit,done,close}`，`done` 在输入结束或插件关闭时解决。插件协议损坏时，
`done` 带错误拒绝。可以用 `await server.done` 保持插件按这个生命周期运行。
