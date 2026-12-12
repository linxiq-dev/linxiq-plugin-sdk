# .lxp 单文件格式 V1

`.lxp` 把签名后的插件目录封装成单文件。安装端先读取并核验整个包，再安装插件。

## 容器

1. 12 字节 ASCII 魔数 `LINXIQ-LXP1` 加一个 LF，十六进制为 `4c 49 4e 58 49 51 2d 4c 58 50 31 0a`。
2. 4 字节无符号大端整数，表示之后 UTF-8 JSON 包索引的字节数。
3. 包索引 JSON，例如 `{"formatVersion":1,"files":[{"path":"plugin.json","size":123}]}`。
   `files` 按路径的 ASCII 字节序严格递增，记录每个文件的字节长度。
4. 紧接索引，按顺序连接每个文件的原始字节。无压缩、填充或尾部字节。

包须包含根目录的 `plugin.json`、`plugin.signature.json` 及清单指定的入口。
文件使用仅含 ASCII 字母、数字、点、下划线、连字符的相对路径，分隔符为 `/`。
组件最多 128 字符，路径最多 240 字符；Windows 保留名、尾点、空组件、符号链接、硬链接、
大小写冲突、文件与目录冲突、空目录均拒绝打包。
文件和隐含目录合计最多 1,024 项，签名文件外的载荷合计最多 128 MiB，索引和两个 JSON 元数据文件分别最多 256 KiB。

## 发布签名

`plugin.signature.json` 包含以下字段。

```json
{
  "formatVersion": 1,
  "keyId": "notes-dev",
  "files": [{ "path": "plugin.json", "sha256": "<lowercase hex SHA-256>" }],
  "signature": "<standard base64 Ed25519 signature>"
}
```

`files` 列出签名文件之外的全部文件，包含清单及入口。每项固定为 `{path,sha256}`，按路径 ASCII 顺序排列。
Ed25519 签名的消息为无 BOM、无空白和末尾换行的 UTF-8 JSON，字段顺序固定为
`{"formatVersion":1,"keyId":"notes-dev","files":[...]}`。哈希使用文件原始字节。
验签方从自己的信任配置查找 `keyId`，使用同一清单和公钥验证。签名是发布方的身份与完整性凭据，
资源权限由运行插件的设备所有者另行设置。

`linxiq-plugin sign` 创建或更新签名文件，`pack` 检查索引和文件哈希后封装其原字节，
`verify` 使用另行提供的公钥进行完整的签名校验。内容修改后需重新签名，并输出到新的 `.lxp` 文件。
