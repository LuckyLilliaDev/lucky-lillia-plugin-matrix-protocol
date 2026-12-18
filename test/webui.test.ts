import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FetchHandler, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { MATRIX_API_PREFIX } from '../src/testRoute.js'
import { ACCESS_TOKEN, BOT_USER_ID, FakeHomeserver } from './fakeHomeserver.js'

vi.mock('react', () => ({
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  useEffect: () => {},
  useMemo: (fn: () => unknown) => fn(),
  useState: (initial: unknown) => [initial, () => {}],
}))

vi.mock('@luckylillia-dev/plugin-sdk/webui', () => ({
  Icon: () => null,
  SchemaForm: () => null,
  useBots: () => [],
  usePluginConfig: () => ({
    value: { homeserver: 'https://matrix.org', accessToken: '', autoJoin: true, syncTimeout: 30000, mediaMaxSize: 20971520, mediaCacheDays: 7 },
    setValue: () => {},
    schema: null,
    error: '',
    errors: {},
    saving: false,
    save: async () => true,
    clearSecret: () => {},
  }),
  usePluginContext: () => ({ api: async () => ({}), toast: () => {} }),
  usePlugins: () => [],
  usePluginStatus: () => ({ state: 'active', disabled: false }),
}))

describe('Matrix webui sidebar page module', () => {
  it('exposes a flat object Config schema with all required fields and defaults', () => {
    const json = plugin.Config.toJSON() as {
      type?: string
      dict?: Record<string, unknown>
      uid?: number
      refs?: Record<string, { type?: string; dict?: Record<string, unknown> }>
    }
    const root = json.refs && json.uid !== undefined ? json.refs[json.uid] : json
    expect(root.type).toBe('object')
    expect(Object.keys(root.dict ?? {})).toEqual([
      'homeserver',
      'accessToken',
      'autoJoin',
      'syncTimeout',
      'mediaMaxSize',
      'mediaCacheDays',
    ])
    const defaults = plugin.Config({})
    expect(defaults).toEqual({
      homeserver: 'https://matrix.org',
      accessToken: '',
      autoJoin: true,
      syncTimeout: 30_000,
      mediaMaxSize: 20 * 1024 * 1024,
      mediaCacheDays: 7,
    })
  })

  it('registers sidebar settings page (order 16, globe icon) and custom config editor matching package.json', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.llbot.webui).toBe('webui/index.js')
    expect(pkg.llbot.category).toBe('protocol')
    expect(pkg.llbot.title).toBe('Matrix')
    expect(pkg.files).toContain('webui')
    expect(pkg.dependencies).toBeUndefined()

    const mod = await import('../webui/index.js')
    expect(mod.name).toBe(pkg.name)

    const pages: Record<string, any>[] = []
    const editors: Array<(...args: any[]) => any> = []
    mod.default({
      page(options: Record<string, any>) {
        pages.push(options)
        return () => {}
      },
      config(component: (...args: any[]) => any) {
        editors.push(component)
        return () => {}
      },
    })

    expect(editors).toHaveLength(1)
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({
      id: 'matrix',
      title: 'Matrix',
      icon: 'globe',
      order: 16,
      settings: true,
    })

    // Ensure both components execute cleanly without runtime errors
    const pageTree = pages[0].component()
    expect(pageTree).toBeTruthy()
    const editorTree = editors[0]({ value: plugin.Config({}), onChange: () => {}, schema: plugin.Config.toJSON(), errors: {} })
    expect(editorTree).toBeTruthy()
  })
})

describe('Matrix connection test route (/api/matrix/test)', () => {
  let app: TestApp
  let server: FakeHomeserver
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>
  let mounts: number

  beforeEach(async () => {
    server = new FakeHomeserver()
    await server.start()
    app = await createTestApp()
    routes = new Map()
    mounts = 0
    const webuiServer: WebUIServer = {
      route(prefix, handler, options) {
        mounts++
        routes.set(prefix, { handler, public: options?.public })
        return () => {
          if (routes.get(prefix)?.handler === handler) routes.delete(prefix)
        }
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', webuiServer)
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  async function postTest(body?: unknown, path = `${MATRIX_API_PREFIX}/test`, method = 'POST') {
    const route = routes.get(MATRIX_API_PREFIX)
    expect(route).toBeDefined()
    expect(route!.public).toBe(false)
    const response = await route!.handler.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: response.status, json: await response.json() as any }
  }

  it('mounts before credentials are saved and tests a draft homeserver + accessToken', async () => {
    await app.ctx.plugin(plugin, { homeserver: server.homeserver, accessToken: '' })
    const res = await postTest({ config: { homeserver: server.homeserver, accessToken: ACCESS_TOKEN } })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      success: true,
      data: {
        userId: BOT_USER_ID,
        displayName: 'Lillia Matrix',
        deviceId: 'DEV1',
        homeserver: server.homeserver,
      },
    })
    expect(typeof res.json.data.latency).toBe('number')
  })

  it('reuses masked saved accessToken only when homeserver origin is unchanged', async () => {
    await app.ctx.plugin(plugin, { homeserver: server.homeserver, accessToken: ACCESS_TOKEN, syncTimeout: 1000 })
    await server.waitForSync(1)

    const ok = await postTest({ config: { homeserver: server.homeserver, accessToken: '********' } })
    expect(ok.status).toBe(200)
    expect(ok.json.data.userId).toBe(BOT_USER_ID)

    const okTagged = await postTest({ config: { homeserver: server.homeserver, accessToken: '********#1' } })
    expect(okTagged.status).toBe(200)
    expect(okTagged.json.success).toBe(true)

    const changed = await postTest({ config: { homeserver: 'https://evil.example.org', accessToken: '********' } })
    expect(changed.status).toBe(400)
    expect(changed.json.success).toBe(false)
    expect(changed.json.message).toContain('Homeserver 地址已改变')
  })

  it('validates input, reports auth failures, and redacts accessToken on errors', async () => {
    await app.ctx.plugin(plugin, { homeserver: server.homeserver, accessToken: '' })

    const empty = await postTest({ config: { homeserver: server.homeserver, accessToken: '' } })
    expect(empty.status).toBe(400)
    expect(empty.json.message).toContain('Access Token')

    const badUrl = await postTest({ config: { homeserver: 'ftp://example.org', accessToken: ACCESS_TOKEN } })
    expect(badUrl.status).toBe(400)
    expect(badUrl.json.message).toContain('Homeserver 地址')

    const invalid = await postTest({ config: { homeserver: server.homeserver, accessToken: 'wrong_token' } })
    expect(invalid.status).toBe(400)
    expect(invalid.json.message).toContain('Access Token 无效')

    server.handlers['GET /_matrix/client/v3/account/whoami'] = () => {
      throw { status: 500, errcode: 'M_UNKNOWN', error: `leaked ${ACCESS_TOKEN}` }
    }
    const serverErr = await postTest({ config: { homeserver: server.homeserver, accessToken: ACCESS_TOKEN } })
    expect(serverErr.status).toBe(502)
    expect(serverErr.json.message).not.toContain(ACCESS_TOKEN)

    const unreachable = await postTest({ config: { homeserver: 'http://127.0.0.1:1', accessToken: ACCESS_TOKEN } })
    expect(unreachable.status).toBe(502)
    expect(unreachable.json.message).not.toContain(ACCESS_TOKEN)

    expect((await postTest(undefined, `${MATRIX_API_PREFIX}/unknown`, 'POST')).status).toBe(404)
    expect((await postTest(undefined, `${MATRIX_API_PREFIX}/test`, 'GET')).status).toBe(405)
  })

  it('shares the route across multiple entries and hands off on disposal', async () => {
    const first = app.ctx.plugin(plugin, { homeserver: server.homeserver, accessToken: '' })
    await first
    expect(mounts).toBe(1)

    const second = app.ctx.plugin(plugin, { homeserver: server.homeserver, accessToken: ACCESS_TOKEN, syncTimeout: 1000 })
    await second
    await server.waitForSync(1)
    expect(mounts).toBe(1)

    await first.dispose()
    expect(routes.has(MATRIX_API_PREFIX)).toBe(true)
    const res = await postTest({ config: { homeserver: server.homeserver, accessToken: '********' } })
    expect(res.status).toBe(200)
    expect(res.json.data.userId).toBe(BOT_USER_ID)

    await second.dispose()
    expect(routes.has(MATRIX_API_PREFIX)).toBe(false)
  })

  it('unmounts the route when startup fails on invalid token', async () => {
    await expect(app.ctx.plugin(plugin, {
      homeserver: server.homeserver,
      accessToken: 'invalid_token',
    })).rejects.toThrow('Access Token 无效')
    expect(routes.has(MATRIX_API_PREFIX)).toBe(false)
  })
})
