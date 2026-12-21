import type { Context } from '@luckylillia-dev/plugin-sdk'
import { MatrixApi, MatrixError, parseHttpUrl, sleep } from './api.js'
import { MatrixBot, type MatrixInternal } from './bot.js'
import { Config, DEFAULT_HOMESERVER } from './config.js'
import { botStorageKey } from './ids.js'
import { MediaStore } from './media.js'
import { syncLoop, SyncTokenStore, UpdateQueue } from './receive.js'
import { registerTestRoute } from './testRoute.js'

export { Config }
export { MatrixBot, MatrixError, type MatrixInternal }
export type * as Matrix from './types.js'

export const name = 'matrix'
export const inject = ['bots', 'std:http', 'webuiServer']

declare module '@luckylillia-dev/plugin-sdk' {
  interface PlatformInternals {
    matrix: MatrixInternal
  }
}

/** Long enough for media uploads and `/sync` long-polling */
const MIN_HTTP_TIMEOUT = 120_000
const LOGIN_TIMEOUT = 20_000
const CLEANUP_INTERVAL = 12 * 60 * 60 * 1000

/** One Matrix account per plugin entry; add another entry for another account. */
export async function apply(ctx: Context, config: Config) {
  const logger = ctx.logger('matrix')
  registerTestRoute(ctx, () => config)

  const accessToken = config.accessToken.trim()
  // Waits for its settings instead of failing: saving them starts the bot
  if (!accessToken) {
    logger.info('还没有填写 Matrix Access Token，在设置中填好保存后连接')
    return
  }

  const homeserver = config.homeserver.trim() || DEFAULT_HOMESERVER
  if (!parseHttpUrl(homeserver)) {
    throw new Error('Homeserver 地址格式不正确，需要 http:// 或 https:// 开头')
  }

  // Automatically uses the builtin「代理」plugin when enabled
  const http = ctx.std.http.extend({ timeout: Math.max(MIN_HTTP_TIMEOUT, config.syncTimeout + 30_000) })
  const api = new MatrixApi(http, { homeserver, accessToken })

  let initialUserId: string | undefined
  try {
    const who = await api.whoami(AbortSignal.timeout(LOGIN_TIMEOUT))
    if (!who.user_id) throw new Error('Homeserver 返回的 /account/whoami 缺少 user_id')
    initialUserId = who.user_id
  } catch (e) {
    if (e instanceof MatrixError && e.isAuthError()) {
      throw new Error('Matrix Access Token 无效或已过期，请核对 Homeserver 地址与访问令牌')
    }
    logger.warn('连接 Matrix Homeserver 失败: %s，将在后台重试（如需代理请检查「代理」插件是否已启用）', (e as Error).message)
  }

  const controller = new AbortController()
  const { signal } = controller
  let activeBot: MatrixBot | undefined
  let unregisterBot: (() => void) | undefined
  let activeMedia: MediaStore | undefined
  let cleanupTimer: ReturnType<typeof setInterval> | undefined

  const setupBot = async (userId: string) => {
    const storageKey = botStorageKey(userId)
    const dir = () => ctx.storage.dir('bot', storageKey)
    const media = config.mediaMaxSize > 0
      ? new MediaStore(api, dir, config.mediaMaxSize, message => logger.warn(message))
      : undefined
    const bot = new MatrixBot(ctx, api, http, userId, { autoJoin: config.autoJoin, media })
    activeBot = bot
    activeMedia = media
    await bot.loadProfile(AbortSignal.any([signal, AbortSignal.timeout(LOGIN_TIMEOUT)]))
    if (signal.aborted) return undefined
    unregisterBot = ctx.bots.register(bot)
    logger.info('Matrix 机器人 %s (%s) 已登录', bot.user.nick ?? userId, userId)
    return { bot, media, tokenStore: new SyncTokenStore(dir) }
  }

  let initialized: { bot: MatrixBot; media?: MediaStore; tokenStore: SyncTokenStore } | undefined
  if (initialUserId) {
    initialized = await setupBot(initialUserId)
  }

  ctx.effect(() => {
    run(initialized).catch(e => logger.error(e))
    cleanupTimer = setInterval(() => {
      activeMedia?.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理媒体缓存失败: %s', (e as Error).message))
    }, CLEANUP_INTERVAL)
    return () => {
      controller.abort()
      if (cleanupTimer) clearInterval(cleanupTimer)
      unregisterBot?.()
      activeBot?.dispose()
    }
  })

  async function run(ready: { bot: MatrixBot; media?: MediaStore; tokenStore: SyncTokenStore } | undefined) {
    let current = ready
    for (let failures = 1; !current && !signal.aborted; failures++) {
      await sleep(Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5)), signal)
      if (signal.aborted) return
      try {
        const who = await api.whoami(signal)
        if (who.user_id) current = await setupBot(who.user_id)
      } catch (e) {
        if (signal.aborted) return
        if (e instanceof MatrixError && e.isAuthError()) {
          logger.error('Matrix Access Token 无效或已过期，已停止重试')
          return
        }
        logger.warn('重试登录 Matrix 失败: %s', (e as Error).message)
      }
    }
    if (!current || signal.aborted) return

    await current.media?.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理媒体缓存失败: %s', (e as Error).message))
    const queue = new UpdateQueue(current.bot, logger)
    await syncLoop(current.bot, api, queue, { syncTimeout: config.syncTimeout, tokenStore: current.tokenStore }, signal, logger)
  }
}
