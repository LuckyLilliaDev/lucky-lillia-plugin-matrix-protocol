# Matrix 协议

用 Homeserver 与 Access Token 把 Matrix 账号接入 LuckyLillia。它作为中立层协议插件（平台 `matrix`）注册 Bot，零运行时依赖，自动跟随全局「代理」插件：

- 插件指令与 `bot/message` 中间件无需改动即可在 Matrix 房间和私聊中使用；
- Satori 适配器会将其作为 `matrix` 登录提供给外部客户端。

## 开始使用

1. 为机器人注册或准备一个 Matrix 账号（可使用 `https://matrix.org` 或自建 Synapse / Dendrite / Conduit / Continuwuity Homeserver）。
2. 获取该账号的 **Access Token**（例如在 Element 客户端「设置 → 帮助与关于 → 高级 → 访问令牌」查看，或调用 `POST /_matrix/client/v3/login` 登录获取）。
3. 在 LuckyLillia WebUI「插件」页启用「Matrix」，填入 Homeserver 地址与 Access Token，可先点「测试连接」验证，再保存启动。

> **关于端到端加密（E2EE）**：本插件不引入加密 WASM 依赖，仅支持**未开启端到端加密**的房间与私聊。收到加密房间的 `m.room.encrypted` 事件时会安全跳过并记录单次提示日志；建议为机器人创建未加密房间。

## 同步与可靠性

- 启动时通过 `/_matrix/client/v3/account/whoami` 自动发现机器人 MXID（`@user:server`），并拉取 `/profile/:userId` 资料。
- 首次启动执行 `timeout=0` 基线 `/sync`（记录 `m.direct` 私聊映射与房间状态，不重放历史消息），之后将 `next_batch` 持久化到 `ctx.storage` 并通过 `/sync` 长轮询持续接收事件。
- 内置 `UpdateQueue` 顺序处理队列、离线超过 5 分钟旧消息自动跳过（房间邀请不丢弃），以及瞬时网络错误指数退避重连。
- 默认开启 `autoJoin` 自动接受房间邀请；关闭后会发出 `guild-request`（群房间邀请）或 `friend-request`（私聊邀请）事件，由插件通过 `handleGuildRequest` / `handleFriendRequest` 决定。

## ID 约定

| 对象 | ID |
|---|---|
| 私聊会话（`m.direct` / `is_direct`） | `private:<roomId>`（`Channel.Type.DIRECT = 1`） |
| 群房间 | `<roomId>`（同时也是 `guild.id`，`Channel.Type.TEXT = 0`） |
| 消息 | Matrix 事件 ID（`$...`） |
| 房间 / 私聊邀请 | 被邀请的 `<roomId>` |

## 消息与媒体

- **格式与提及**：支持纯文本、`org.matrix.custom.html`（`<b>`、`<i>`、`<u>`、`<del>`、`<span data-mx-spoiler>`、`<code>`、`<pre>`、`<a>`、`<markdown>`）、`@mention`（`m.mentions` 与 `matrix.to` 链接互转，正确识别 `@机器人`）以及回复引用（`m.in_reply_to`，自动去除 Matrix 降级 `> ...` 引用前缀并将 `<quote>` 置顶）。
- **媒体收发**：发送图片/视频/音频/文件通过 `/_matrix/media/v3/upload` 上传为 `mxc://`；接收媒体优先使用 Matrix v1.11 Authenticated Media（`/_matrix/client/v1/media/download/...`，旧服务器自动回退 `/_matrix/media/v3/download/...`）下载到本地 `MediaStore` 并以 `file://` 交给插件，绝不泄露 Access Token。
- **事件**：`message-created`、`message-updated`（`m.replace`）、`message-deleted`（`m.room.redaction`）、`reaction-added`、`reaction-removed`、`guild-added`、`guild-removed`、`guild-member-added`、`guild-member-removed`、`guild-request`、`friend-request`，以及原始 `internal`（`matrix/<event_type>`）。
- **管理方法**：`sendMessage`、`sendPrivateMessage`、`getMessage`、`editMessage`、`deleteMessage`、`getMessageList`、`getUser`、`getGuild`、`getGuildList`、`getChannel`、`getChannelList`、`createDirectChannel`、`deleteChannel`、`getGuildMember`、`getGuildMemberList`、`kickGuildMember`、`createReaction`、`deleteReaction`、`handleGuildRequest`、`handleFriendRequest`。

## `bot.internal`

```ts
import { internalOf } from '@luckylillia-dev/plugin-sdk'
import type {} from '@luckylillia-dev/plugin-matrix-protocol'

const matrix = internalOf(session.bot, 'matrix')
await matrix?.sendEvent('!room:matrix.org', 'm.room.message', { msgtype: 'm.notice', body: 'hello' })
```

## 开发

```sh
npm install
npm run check
npm test
npm run build
```

## 许可

GPL-2.0
