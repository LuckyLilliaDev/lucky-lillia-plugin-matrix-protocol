import { utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Session, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { MatrixApi } from '../src/api.js'
import { botStorageKey } from '../src/ids.js'
import * as plugin from '../src/index.js'
import { MediaStore } from '../src/media.js'
import { SyncTokenStore } from '../src/receive.js'
import {
  ACCESS_TOKEN,
  ALICE_USER_ID,
  BOT_USER_ID,
  FakeHomeserver,
  GROUP_ROOM_ID,
} from './fakeHomeserver.js'

describe('Matrix protocol edge cases & resilience', () => {
  let app: TestApp
  let server: FakeHomeserver

  beforeEach(async () => {
    server = new FakeHomeserver()
    await server.start()
    app = await createTestApp()
    const webuiServer: WebUIServer = {
      route: () => () => {},
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', webuiServer)
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  it('persists next_batch sync token in ctx.storage and resumes without re-running baseline sync', async () => {
    const first = app.ctx.plugin(plugin, {
      homeserver: server.homeserver,
      accessToken: ACCESS_TOKEN,
      syncTimeout: 1000,
    })
    await first
    await server.waitForSync(2)
    const savedBatch = server.syncCalls[1].since
    expect(savedBatch).toBeTruthy()
    await first.dispose()

    const prevSyncCount = server.syncCalls.length
    const second = app.ctx.plugin(plugin, {
      homeserver: server.homeserver,
      accessToken: ACCESS_TOKEN,
      syncTimeout: 1000,
    })
    await second
    await server.waitForSync(prevSyncCount + 1)
    // First /sync of the resumed session uses the persisted `since` token directly
    expect(server.syncCalls[prevSyncCount].since).toBeTruthy()
    expect(server.syncCalls[prevSyncCount].timeout).toBe('1000')
    await second.dispose()
  })

  it('falls back to a fresh baseline sync if a persisted sync token is rejected with 400', async () => {
    const store = new SyncTokenStore(() => app.ctx.storage.dir('bot', botStorageKey(BOT_USER_ID)))
    await store.save('expired_batch_token')

    let rejected = false
    server.handlers['GET /_matrix/client/v3/sync'] = (call) => {
      if (call.query.since === 'expired_batch_token') {
        rejected = true
        throw { status: 400, errcode: 'M_UNKNOWN', error: 'Unknown since token' }
      }
      if (!call.query.since) {
        return { next_batch: 'fresh_baseline_1', rooms: { join: {} } }
      }
      return { next_batch: 'fresh_inc_2', rooms: { join: {} } }
    }

    await app.ctx.plugin(plugin, {
      homeserver: server.homeserver,
      accessToken: ACCESS_TOKEN,
      syncTimeout: 1000,
    })
    await server.waitForSync(2)
    expect(rejected).toBe(true)
    expect(server.syncCalls[0].since).toBe('expired_batch_token')
    expect(server.syncCalls[1].since).toBeUndefined()
    expect(server.syncCalls[1].timeout).toBe('0')
  })

  it('retries transient /account/whoami failures in background without crashing plugin entry', async () => {
    let calls = 0
    server.handlers['GET /_matrix/client/v3/account/whoami'] = () => {
      if (++calls === 1) throw { status: 503, errcode: 'M_UNKNOWN', error: 'Homeserver restarting' }
      return { user_id: BOT_USER_ID, device_id: 'DEV1' }
    }

    await app.ctx.plugin(plugin, {
      homeserver: server.homeserver,
      accessToken: ACCESS_TOKEN,
      syncTimeout: 1000,
    })
    // Initial startup tolerated transient 503 and kept retrying in background
    await server.waitForSync(1, 5000)
    const bot = [...app.ctx.bots].find(b => b.platform === 'matrix')
    expect(bot?.selfId).toBe(BOT_USER_ID)
    expect(bot?.status).toBe(1)
  })

  it('emits guild-removed when a room moves to sync.rooms.leave', async () => {
    await app.ctx.plugin(plugin, {
      homeserver: server.homeserver,
      accessToken: ACCESS_TOKEN,
      syncTimeout: 1000,
    })
    await server.waitForSync(2)

    const removedP = new Promise<Session>((resolve) => {
      app.ctx.on('bot/event', (s) => { if (s.type === 'guild-removed') resolve(s) })
    })
    server.pushSync({
      rooms: {
        leave: {
          [GROUP_ROOM_ID]: {
            timeline: {
              events: [{
                event_id: '$kicked1',
                type: 'm.room.member',
                sender: ALICE_USER_ID,
                state_key: BOT_USER_ID,
                origin_server_ts: Date.now(),
                content: { membership: 'leave' },
              }],
            },
          },
        },
      },
    })
    const removed = await removedP
    expect(removed.guildId).toBe(GROUP_ROOM_ID)
    expect(removed.event.operator?.id).toBe(ALICE_USER_ID)
  })

  it('enforces MediaStore size cap and cleans up expired cached files', async () => {
    const big = Buffer.alloc(64, 0xab)
    const small = Buffer.from('small-ok')
    server.media.set('mxc://example.org/big', { data: big, contentType: 'application/octet-stream', filename: 'big.bin' })
    server.media.set('mxc://example.org/small', { data: small, contentType: 'text/plain', filename: 'ok.txt' })

    const api = new MatrixApi(app.ctx.std.http, { homeserver: server.homeserver, accessToken: ACCESS_TOKEN })
    const warnings: string[] = []
    const dirFn = () => app.ctx.storage.dir('bot', botStorageKey(BOT_USER_ID))
    const store = new MediaStore(api, dirFn, 32, m => warnings.push(m))

    // Too large by hint
    expect(await store.url({ mxcUri: 'mxc://example.org/big', size: 64 })).toBeUndefined()
    // Too large by actual response Content-Length/body
    expect(await store.url({ mxcUri: 'mxc://example.org/big' })).toBeUndefined()
    expect(warnings.length).toBeGreaterThanOrEqual(1)

    // Within cap
    const url = await store.url({ mxcUri: 'mxc://example.org/small', filename: 'ok.txt' })
    expect(url).toMatch(/^file:\/\/.*\.txt$/)

    // Expired file gets deleted by cleanup()
    const mediaDir = path.join(await dirFn(), 'media')
    const staleFile = path.join(mediaDir, 'stale_old_file.txt')
    await writeFile(staleFile, 'old')
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await utimes(staleFile, oldTime, oldTime)
    await store.cleanup(7)
    const { readdir } = await import('node:fs/promises')
    const remaining = await readdir(mediaDir)
    expect(remaining).not.toContain('stale_old_file.txt')
    expect(remaining.some(f => f.endsWith('.txt'))).toBe(true)
  })
})
