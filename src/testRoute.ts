import type { Context, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { MatrixApi, MatrixError, parseHttpUrl, redactSecret } from './api.js'
import { DEFAULT_HOMESERVER, type Config } from './config.js'
import { localpartOf } from './ids.js'

export const MATRIX_API_PREFIX = '/api/matrix'

const TEST_TIMEOUT = 15_000
const SECRET_MASK = /^\*{8}(?:#.*)?$/

interface RouteEntry {
  ctx: Context
  storedConfig: () => Config
}

interface RouteRegistry {
  entries: Map<symbol, RouteEntry>
  owner?: symbol
  dispose?: () => void
}

const registries = new WeakMap<WebUIServer, RouteRegistry>()

/**
 * Registers the private `/api/matrix/test` route shared across entries of this plugin on the same WebUI server.
 * Disposing the route owner hands it off to the next live entry until the last one unloads.
 */
export function registerTestRoute(ctx: Context, storedConfig: () => Config) {
  const server = ctx.webuiServer
  let registry = registries.get(server)
  if (!registry) {
    registry = { entries: new Map() }
    registries.set(server, registry)
  }
  const id = Symbol('matrix-entry')
  registry.entries.set(id, { ctx, storedConfig })
  if (!registry.owner) mount(server, registry, id)

  ctx.effect(() => () => {
    registry.entries.delete(id)
    if (registry.owner !== id) return
    registry.dispose?.()
    registry.owner = undefined
    registry.dispose = undefined
    const next = registry.entries.keys().next()
    if (!next.done) mount(server, registry, next.value)
    else registries.delete(server)
  })
}

function mount(server: WebUIServer, registry: RouteRegistry, owner: symbol) {
  registry.owner = owner
  registry.dispose = server.route(MATRIX_API_PREFIX, {
    fetch: request => handleApiRequest(registry, request),
  }, { public: false })
}

async function handleApiRequest(registry: RouteRegistry, request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname
  if (pathname !== `${MATRIX_API_PREFIX}/test`) {
    return Response.json({ success: false, message: 'Not Found' }, { status: 404 })
  }
  if (request.method !== 'POST') {
    return Response.json({ success: false, message: 'Method Not Allowed' }, { status: 405 })
  }

  const primary = registry.entries.values().next().value
  if (!primary) {
    return Response.json({ success: false, message: 'Matrix 插件未就绪' }, { status: 503 })
  }

  const body = await request.json().catch(() => undefined) as { config?: unknown } | undefined
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    return Response.json({ success: false, message: '请求参数格式不正确' }, { status: 400 })
  }

  const saved = primary.storedConfig()
  const raw = (body?.config && typeof body.config === 'object' && !Array.isArray(body.config)
    ? body.config
    : saved) as Record<string, unknown>

  const homeserverInput = typeof raw.homeserver === 'string' && raw.homeserver.trim()
    ? raw.homeserver.trim()
    : DEFAULT_HOMESERVER
  const homeserverUrl = parseHttpUrl(homeserverInput)
  if (!homeserverUrl) {
    return Response.json({ success: false, message: 'Homeserver 地址格式不正确，需要 http:// 或 https:// 开头' }, { status: 400 })
  }

  const draftToken = typeof raw.accessToken === 'string' ? raw.accessToken.trim() : ''
  let accessToken = draftToken
  if (SECRET_MASK.test(draftToken)) {
    const savedToken = saved.accessToken.trim()
    if (!savedToken) {
      return Response.json({ success: false, message: '未找到已保存的 Access Token，请重新填写后再测试' }, { status: 400 })
    }
    const savedHomeserverUrl = parseHttpUrl(saved.homeserver.trim() || DEFAULT_HOMESERVER)
    if (!savedHomeserverUrl || savedHomeserverUrl.origin !== homeserverUrl.origin) {
      return Response.json({ success: false, message: 'Homeserver 地址已改变，请重新填写 Access Token 后再测试' }, { status: 400 })
    }
    accessToken = savedToken
  }

  if (!accessToken) {
    return Response.json({ success: false, message: '请先填写 Access Token' }, { status: 400 })
  }

  // Uses ctx.http directly so the builtin「代理」plugin applies automatically when enabled
  const http = primary.ctx.std.http.extend({ timeout: TEST_TIMEOUT })
  const api = new MatrixApi(http, { homeserver: homeserverInput, accessToken })
  const started = Date.now()
  try {
    const signal = AbortSignal.timeout(TEST_TIMEOUT)
    const who = await api.whoami(signal)
    const profile = await api.getProfile(who.user_id, signal).catch(() => undefined)
    return Response.json({
      success: true,
      data: {
        userId: who.user_id,
        displayName: profile?.displayname || localpartOf(who.user_id),
        deviceId: who.device_id ?? '',
        homeserver: api.homeserver,
        latency: Date.now() - started,
      },
    })
  } catch (e) {
    if (e instanceof MatrixError && e.isAuthError()) {
      return Response.json({ success: false, message: 'Access Token 无效或已过期，请检查 Matrix 账号凭据' }, { status: 400 })
    }
    if (e instanceof MatrixError) {
      return Response.json({ success: false, message: redactSecret(e.message, accessToken) }, { status: 502 })
    }
    const reason = redactSecret(e instanceof Error ? e.message : String(e), accessToken)
    return Response.json({
      success: false,
      message: `连接 Matrix Homeserver 失败：${reason}（如需通过代理访问，请检查「代理」插件是否已启用）`,
    }, { status: 502 })
  }
}
