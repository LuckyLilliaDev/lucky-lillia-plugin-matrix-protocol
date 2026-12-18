import { Schema } from '@luckylillia-dev/plugin-sdk'

export interface Config {
  /** Matrix Homeserver URL, e.g. https://matrix.org */
  homeserver: string
  /** Matrix account Access Token */
  accessToken: string
  /** Automatically join rooms upon receiving an invite */
  autoJoin: boolean
  /** Milliseconds the homeserver holds /sync long-polling open */
  syncTimeout: number
  /** Maximum inbound media download size in bytes (0 disables downloads) */
  mediaMaxSize: number
  /** Number of days to retain cached inbound media files */
  mediaCacheDays: number
}

export const DEFAULT_HOMESERVER = 'https://matrix.org'
export const DEFAULT_SYNC_TIMEOUT = 30_000
export const DEFAULT_MEDIA_MAX_SIZE = 20 * 1024 * 1024

// Root Schema.object so WebUI SchemaForm renders native inputs instead of falling back to raw JSON.
export const Config: Schema<Config> = Schema.object({
  homeserver: Schema.string().role('link').default(DEFAULT_HOMESERVER)
    .description('Homeserver 地址：Matrix 服务器地址，例如 https://matrix.org 或自建 Synapse / Conduit 地址'),
  accessToken: Schema.string().role('secret').default('')
    .description('Access Token：Matrix 机器人账号的访问令牌（可在 Element 设置 → 帮助与关于中获取，或通过登录接口获取）'),
  autoJoin: Schema.boolean().default(true)
    .description('自动接受房间邀请：收到房间或私聊邀请时自动加入；关闭后将触发 guild-request / friend-request 事件供插件决定'),
  syncTimeout: Schema.natural().min(1000).max(120_000).default(DEFAULT_SYNC_TIMEOUT)
    .description('同步长轮询超时（毫秒）：每次 /sync 等待新事件的毫秒数（1000–120000，默认 30000）'),
  mediaMaxSize: Schema.natural().min(0).max(100 * 1024 * 1024).default(DEFAULT_MEDIA_MAX_SIZE)
    .description('媒体下载上限（字节）：收到的图片、语音、视频和文件不超过此大小时下载到本地供插件使用（默认 20971520 即 20 MB，0 为不下载）'),
  mediaCacheDays: Schema.natural().min(1).default(7)
    .description('媒体缓存保留天数：下载到本地的媒体文件保留天数'),
}) as Schema<Config>
