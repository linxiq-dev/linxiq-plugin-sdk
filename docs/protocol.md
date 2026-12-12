# 灵栖插件 V2 stdio 协议

每条消息是一行 UTF-8 JSON-RPC 2.0，以 LF 结尾。请求与响应按 `id` 配对，批处理不可用。
标准输出只写协议，诊断写标准错误并避免记录账号凭据、原始消息或敏感内容。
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
`approved`、`caller`、`requestId`，资源型工具还会收到 `accountId` 和 `resourceId`。
SDK 在 `effect:"write"` 的工具执行前检查宿主提供的 `_meta["linxiq.com/approved"]`。
`approval:"draft"` 表示写工具由宿主批准。预览工具应声明 `effect:"read"` 和 `prepares`，
其值是对应的写工具名。文本预览工具接收 `text`，返回 `structuredContent` 中的 `operation_id`、
`account_id`、`resource_id` 和与请求一致的 `text`。宿主会核对草稿与请求，`text` 必须非空且不超过 4,096 字符。
提交草稿时，写工具接收 `operation_id`、`account_id` 和 `resource_id`。插件执行前仍需校验账号、资源和所引用的草稿，
并通过操作 ID 去重，避免重试造成重复写入。

## 只允许所有者管理的资源

声明 `resources:true` 表示实现这两个由灵栖宿主调用的 RPC。

- `plugins/resources` 返回 `{"accounts":[{"id":"local-notes","label":"本地示例","status":"ready","resources":[{"id":"sample-notebook","label":"示例笔记本","kind":"notebook"}]}]}`。
  顶层可有 `diagnostics` 字符串数组。返回可识别该账号和资源的最少信息。
- `plugins/bind` 接收 `{"resources":[{"accountId":"local-notes","resourceId":"sample-notebook","receiveEvents":false}]}`。
  这是替换整个绑定集合的快照，空数组撤销全部绑定。成功返回 `{"ok":true}`。
  灵栖可在启动和用户修改设置时重发快照，插件处理器应具有幂等性。

SDK 接受 `resources({signal})` 和 `bind(resourceBindings,{signal})` 两个处理器。每次发现最多提供 64 个账号、
合计 512 个资源以及 32 条诊断。
`bind` 同步或异步完成代表成功，也可显式返回 `{ok:true}`。
资源发现由所有者使用，发现结果本身不赋予权限。插件只使用宿主绑定中允许的资源，实际调用和事件路由由宿主按权限过滤。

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
