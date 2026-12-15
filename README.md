# 灵栖插件 SDK

在本机编写灵栖 V2 插件，生成可验签的单文件 `.lxp`。SDK 使用 Node.js 22.19 或更新版本的内置模块，
可以独立测试和打包。插件经设备所有者安装和授权后，由灵栖启动并按已绑定的资源分配调用权限。

## 打包一个笔记检索插件

在 SDK 根目录执行以下命令。示例使用随包的几条笔记，不需要服务账号或访问外部网络。

```sh
node examples/notes/prepare.mjs build/notes
node bin/linxiq-plugin.js keygen build/notes-private.pem build/notes-public.pem
node bin/linxiq-plugin.js sign build/notes notes-dev build/notes-private.pem
node bin/linxiq-plugin.js pack build/notes build/notes.lxp
node bin/linxiq-plugin.js verify build/notes.lxp notes-dev build/notes-public.pem
```

在灵栖设备上试用：

1. 让设备的主人核对并信任 `notes-dev` 对应的公钥。把公钥写进 `{"trustedKeys":{"notes-dev":"<公钥 PEM>"}}`，再执行
   `linxiq plugin configure <这个文件>`。这条命令会替换这台设备上现有的插件设置，只在开发机上用。
2. 在 设置 → 插件中心 →「本地安装」选择 `build/notes.lxp`，点「启用」。
3. 点「设置」，打开「示例笔记本」。
4. 让 Agent 调用 `link_notes_search`，参数是 `{"account_id":"local-notes","resource_id":"sample-notebook","query":"薄荷"}`。

`notes_add` 第一次使用时会问本人一次，`notes_delete` 每次都问。

公钥要通过可信渠道分发。私钥留在签名方，用发布专用密钥替代示例开发密钥；
`sign` 要求私钥位于包目录之外，`pack` 拒绝覆盖已存在的 `.lxp` 文件。

## 自己开发插件

- 用 [manifest schema](schema/plugin-manifest.schema.json) 编写 `plugin.json`。工具名使用
  `<插件 ID>_` 前缀。SDK 的 `validateManifest` 还检查平台、工具名唯一性和批准关系。
- JavaScript 插件可以使用 [stdio helper](src/stdio.js) 处理初始化、工具调用、资源选择、设置页和事件回执。
  像示例一样将这个模块复制到待签名目录，插件运行时便可直接导入随包代码。
- 原生插件可用任意语言实现同一 [stdio 协议](docs/protocol.md)。把自包含的程序及所需运行资产放入待签名目录，
  设置匹配的 `platforms`，再用同一个 CLI 签名打包。Windows 的入口是 `.exe`，Mac 和 Linux 的入口是其他名字的可执行文件，
  安装时由灵栖加上执行权限。一个包只放一个系统的程序。
- 插件启动时只有 `LINXIQ_PLUGIN_HOME` 和 `LINXIQ_PLUGIN_CONFIG` 两个环境变量（Windows 另有 `SystemRoot`），
  没有 `PATH`，不要依赖它查找其他程序。
- 详见 [.lxp 文件与签名格式](docs/lxp.md)。

SDK 可作为 Node ESM 模块使用。根入口导出 `servePlugin`、`textResult`、`resourceScope`、
`validateManifest`、`signPlugin`、`packPlugin`、`verifyPlugin`，没有第三方运行时依赖。

## 测试

```sh
npm test
```

测试包含独立签名验签、打包、拒绝篡改和 stdio 协议交互。设置可选环境变量
`LINXIQ_CHECKOUT` 后，兼容测试还会导入对应开发检出的真实插件安装器，执行 `inspect`、`install`
和示例工具调用。无需登录灵栖或连接外部服务。

[Apache License 2.0](LICENSE)
