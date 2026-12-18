import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { MatrixEvent, StrippedStateEvent, SyncResponse } from '../src/types.js'

export const ACCESS_TOKEN = 'syt_bWF0cml4X2JvdA_secretAccessTokenValue12345'
export const BOT_USER_ID = '@llbot:example.org'
export const ALICE_USER_ID = '@alice:example.org'
export const BOB_USER_ID = '@bob:example.org'
export const GROUP_ROOM_ID = '!group1:example.org'
export const DM_ROOM_ID = '!dm1:example.org'

export interface RecordedCall {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string | string[] | undefined>
  body: any
  rawBody: Buffer
}

export interface StoredMedia {
  data: Buffer
  contentType: string
  filename?: string
}

/**
 * Local fake Matrix Client-Server API v3 + Authenticated Media v1.11 homeserver on `127.0.0.1:0`.
 * Supports `/account/whoami`, `/profile`, `/sync` (baseline + incremental long-poll),
 * room send/redact/event/messages/relations/state/joined_rooms/joined_members/createRoom/join/leave/kick/ban,
 * account_data (`m.direct`), and media upload + v1/v3 download.
 */
export class FakeHomeserver {
  calls: RecordedCall[] = []
  syncCalls: Array<{ since?: string; timeout?: string; filter?: string }> = []
  handlers: Record<string, (call: RecordedCall) => unknown> = {}

  /** Toggle to simulate legacy homeserver without v1.11 authenticated media */
  disableV1Media = false
  /** Reject tokens not matching ACCESS_TOKEN */
  validToken = ACCESS_TOKEN
  /** Room state & metadata */
  profiles: Record<string, { displayname?: string; avatar_url?: string }> = {
    [BOT_USER_ID]: { displayname: 'Lillia Matrix' },
    [ALICE_USER_ID]: { displayname: 'Alice' },
    [BOB_USER_ID]: { displayname: 'Bob' },
  }
  directData: Record<string, string[]> = {
    [ALICE_USER_ID]: [DM_ROOM_ID],
  }
  joinedRooms: Set<string> = new Set([GROUP_ROOM_ID, DM_ROOM_ID])
  roomNames: Record<string, string> = {
    [GROUP_ROOM_ID]: '测试房间',
  }
  roomPowerLevels: Record<string, { users?: Record<string, number>; users_default?: number }> = {
    [GROUP_ROOM_ID]: {
      users: { [ALICE_USER_ID]: 100, [BOB_USER_ID]: 50 },
      users_default: 0,
    },
  }
  roomMembers: Record<string, Record<string, { display_name?: string; avatar_url?: string }>> = {
    [GROUP_ROOM_ID]: {
      [BOT_USER_ID]: { display_name: 'Lillia Matrix' },
      [ALICE_USER_ID]: { display_name: 'Alice' },
      [BOB_USER_ID]: { display_name: 'Bob' },
    },
  }
  eventsByRoom = new Map<string, MatrixEvent[]>()
  media = new Map<string, StoredMedia>()
  /** Baseline sync payload extras (e.g., pending invites or old history) */
  baselineExtra: Partial<SyncResponse> = {}

  private pendingSyncQueue: Array<Partial<SyncResponse>> = []
  private waitingSync?: () => void
  private batchCounter = 1
  private eventCounter = 100
  private roomCounter = 10
  private mediaCounter = 1
  private server!: Server
  homeserver = ''

  async start() {
    this.server = createServer(async (req, res) => {
      try {
        await this.handleRequest(req, res)
      } catch (e: any) {
        const status = typeof e?.status === 'number' ? e.status : 500
        const errcode = typeof e?.errcode === 'string' ? e.errcode : 'M_UNKNOWN'
        const error = typeof e?.error === 'string' ? e.error : (e?.message ?? 'Internal Error')
        const body: Record<string, unknown> = { errcode, error }
        if (typeof e?.retry_after_ms === 'number') body.retry_after_ms = e.retry_after_ms
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
    })
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.homeserver = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop() {
    this.waitingSync?.()
    this.server.closeAllConnections()
    await new Promise(resolve => this.server.close(resolve))
  }

  pushSync(chunk: Partial<SyncResponse>) {
    this.pendingSyncQueue.push(chunk)
    this.waitingSync?.()
  }

  pushTimelineEvent(roomId: string, event: Partial<MatrixEvent> & { type: string; content: Record<string, unknown> }) {
    const full: MatrixEvent = {
      event_id: event.event_id ?? `$ev_${++this.eventCounter}`,
      sender: event.sender ?? ALICE_USER_ID,
      origin_server_ts: event.origin_server_ts ?? Date.now(),
      room_id: roomId,
      ...event,
    }
    const list = this.eventsByRoom.get(roomId) ?? []
    list.push(full)
    this.eventsByRoom.set(roomId, list)
    this.pushSync({
      rooms: {
        join: {
          [roomId]: {
            timeline: { events: [full] },
          },
        },
      },
    })
    return full
  }

  pushInvite(roomId: string, events: StrippedStateEvent[]) {
    this.pushSync({
      rooms: {
        invite: {
          [roomId]: {
            invite_state: { events },
          },
        },
      },
    })
  }

  async waitForCall(predicate: (call: RecordedCall) => boolean, count = 1, timeout = 3000): Promise<RecordedCall[]> {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const found = this.calls.filter(predicate)
      if (found.length >= count) return found
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    throw new Error(`Expected ${count} matching call(s); got: ${this.calls.map(c => `${c.method} ${c.path}`).join(', ')}`)
  }

  async waitForSync(count = 1, timeout = 3000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (this.syncCalls.length >= count) return
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    throw new Error(`Expected ${count} /sync call(s); got ${this.syncCalls.length}`)
  }

  private async handleRequest(req: IncomingMessage, res: import('node:http').ServerResponse) {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const rawBody = Buffer.concat(chunks)
    const url = new URL(req.url!, 'http://localhost')
    const query = Object.fromEntries(url.searchParams.entries())
    const contentType = String(req.headers['content-type'] ?? '')
    let body: any = undefined
    if (rawBody.length && contentType.includes('application/json')) {
      body = JSON.parse(rawBody.toString('utf8'))
    }

    const call: RecordedCall = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query,
      headers: req.headers,
      body,
      rawBody,
    }

    // Custom test handler override by "METHOD /path" or "/path"
    const override = this.handlers[`${call.method} ${call.path}`] ?? this.handlers[call.path]

    // Auth check (for client & upload/v1 download endpoints)
    const authHeader = String(req.headers.authorization ?? '')
    const isLegacyDownload = call.path.startsWith('/_matrix/media/v3/download/')
    if (!isLegacyDownload && authHeader !== `Bearer ${this.validToken}`) {
      if (override) {
        const result = await override(call)
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify(result))
      }
      throw { status: 401, errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token passed.' }
    }

    if (call.path === '/_matrix/client/v3/sync') {
      this.syncCalls.push({ since: query.since, timeout: query.timeout, filter: query.filter })
    } else {
      this.calls.push(call)
    }

    if (override) {
      const result = await override(call)
      if (Buffer.isBuffer(result)) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        return res.end(result)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(result))
    }

    // Media download (v1.11 authenticated & v3 legacy)
    const v1Media = /^\/_matrix\/client\/v1\/media\/download\/([^/]+)\/([^/]+)$/.exec(call.path)
    if (v1Media) {
      if (this.disableV1Media) {
        throw { status: 404, errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' }
      }
      return this.serveMedia(decodeURIComponent(v1Media[1]), decodeURIComponent(v1Media[2]), res)
    }
    const v3Media = /^\/_matrix\/media\/v3\/download\/([^/]+)\/([^/]+)$/.exec(call.path)
    if (v3Media) {
      return this.serveMedia(decodeURIComponent(v3Media[1]), decodeURIComponent(v3Media[2]), res)
    }

    // Media upload
    if (call.method === 'POST' && call.path === '/_matrix/media/v3/upload') {
      const mediaId = `media_${++this.mediaCounter}`
      const mxc = `mxc://example.org/${mediaId}`
      this.media.set(mxc, {
        data: rawBody,
        contentType: contentType || 'application/octet-stream',
        filename: query.filename,
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ content_uri: mxc }))
    }

    const result = await this.routeClientApi(call, res)
    if (res.destroyed || res.writableEnded) return
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result))
  }

  private serveMedia(serverName: string, mediaId: string, res: import('node:http').ServerResponse) {
    const mxc = `mxc://${serverName}/${mediaId}`
    const item = this.media.get(mxc)
    if (!item) throw { status: 404, errcode: 'M_NOT_FOUND', error: 'Not found' }
    const headers: Record<string, string> = {
      'content-type': item.contentType,
      'content-length': String(item.data.byteLength),
    }
    if (item.filename) headers['content-disposition'] = `inline; filename="${item.filename}"`
    res.writeHead(200, headers)
    res.end(item.data)
  }

  private async routeClientApi(call: RecordedCall, res: import('node:http').ServerResponse): Promise<unknown> {
    const { method, path, query, body } = call

    if (method === 'GET' && path === '/_matrix/client/v3/account/whoami') {
      return { user_id: BOT_USER_ID, device_id: 'DEV1' }
    }

    const profileMatch = /^\/_matrix\/client\/v3\/profile\/([^/]+)$/.exec(path)
    if (method === 'GET' && profileMatch) {
      const uid = decodeURIComponent(profileMatch[1])
      return this.profiles[uid] ?? {}
    }

    if (method === 'GET' && path === '/_matrix/client/v3/sync') {
      if (!query.since) {
        // Initial baseline sync
        const base: SyncResponse = {
          next_batch: `s${++this.batchCounter}`,
          account_data: {
            events: [{ type: 'm.direct', content: { ...this.directData } }],
          },
          rooms: {
            join: {
              [GROUP_ROOM_ID]: {
                state: {
                  events: [
                    {
                      event_id: '$st_name',
                      type: 'm.room.name',
                      sender: ALICE_USER_ID,
                      state_key: '',
                      origin_server_ts: Date.now() - 60_000,
                      content: { name: this.roomNames[GROUP_ROOM_ID] },
                    },
                    {
                      event_id: '$st_pl',
                      type: 'm.room.power_levels',
                      sender: ALICE_USER_ID,
                      state_key: '',
                      origin_server_ts: Date.now() - 60_000,
                      content: this.roomPowerLevels[GROUP_ROOM_ID],
                    },
                  ],
                },
                timeline: {
                  prev_batch: 'pb_group1',
                  events: this.baselineExtra.rooms?.join?.[GROUP_ROOM_ID]?.timeline?.events ?? [],
                },
              },
              [DM_ROOM_ID]: {
                state: { events: [] },
                timeline: { prev_batch: 'pb_dm1', events: [] },
              },
            },
            ...(this.baselineExtra.rooms?.invite ? { invite: this.baselineExtra.rooms.invite } : {}),
          },
        }
        return base
      }

      if (!this.pendingSyncQueue.length) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer)
            res.off('close', done)
            if (this.waitingSync === done) this.waitingSync = undefined
            resolve()
          }
          const timer = setTimeout(done, 150)
          res.once('close', done)
          this.waitingSync = done
        })
      }
      if (res.destroyed || res.writableEnded) return { next_batch: `s${this.batchCounter}` }

      const next = this.pendingSyncQueue.shift() ?? {}
      return {
        next_batch: `s${++this.batchCounter}`,
        ...next,
      } satisfies SyncResponse
    }

    const sendMatch = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/send\/([^/]+)\/([^/]+)$/.exec(path)
    if (method === 'PUT' && sendMatch) {
      const roomId = decodeURIComponent(sendMatch[1])
      const eventType = decodeURIComponent(sendMatch[2])
      const eventId = `$sent_${++this.eventCounter}`
      const ev: MatrixEvent = {
        event_id: eventId,
        type: eventType,
        sender: BOT_USER_ID,
        origin_server_ts: Date.now(),
        room_id: roomId,
        content: body ?? {},
      }
      const list = this.eventsByRoom.get(roomId) ?? []
      list.push(ev)
      this.eventsByRoom.set(roomId, list)
      return { event_id: eventId }
    }

    const redactMatch = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/redact\/([^/]+)\/([^/]+)$/.exec(path)
    if (method === 'PUT' && redactMatch) {
      return { event_id: `$redact_${++this.eventCounter}` }
    }

    const eventMatch = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/event\/([^/]+)$/.exec(path)
    if (method === 'GET' && eventMatch) {
      const roomId = decodeURIComponent(eventMatch[1])
      const eventId = decodeURIComponent(eventMatch[2])
      const ev = (this.eventsByRoom.get(roomId) ?? []).find(e => e.event_id === eventId)
      if (!ev) throw { status: 404, errcode: 'M_NOT_FOUND', error: 'Event not found' }
      return ev
    }

    const messagesMatch = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/messages$/.exec(path)
    if (method === 'GET' && messagesMatch) {
      const roomId = decodeURIComponent(messagesMatch[1])
      const all = (this.eventsByRoom.get(roomId) ?? []).filter(e => e.type === 'm.room.message')
      const chunk = query.dir === 'b' ? [...all].reverse() : [...all]
      const limit = Number(query.limit ?? 50)
      return { start: query.from ?? 's0', end: 'end_tok', chunk: chunk.slice(0, limit) }
    }

    const relationsMatch = /^\/_matrix\/client\/v1\/rooms\/([^/]+)\/relations\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(path)
    if (method === 'GET' && relationsMatch) {
      const roomId = decodeURIComponent(relationsMatch[1])
      const targetId = decodeURIComponent(relationsMatch[2])
      const relType = relationsMatch[3] ? decodeURIComponent(relationsMatch[3]) : undefined
      const evType = relationsMatch[4] ? decodeURIComponent(relationsMatch[4]) : undefined
      const chunk = (this.eventsByRoom.get(roomId) ?? []).filter((e) => {
        if (evType && e.type !== evType) return false
        const rel = (e.content as any)['m.relates_to']
        if (rel?.event_id !== targetId) return false
        if (relType && rel?.rel_type !== relType) return false
        return true
      })
      return { chunk }
    }

    if (method === 'GET' && path === '/_matrix/client/v3/joined_rooms') {
      return { joined_rooms: [...this.joinedRooms] }
    }

    const stateEvMatch = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state\/([^/]+)(?:\/([^/]*))?$/.exec(path)
    if (method === 'GET' && stateEvMatch) {
      const roomId = decodeURIComponent(stateEvMatch[1])
      const evType = decodeURIComponent(stateEvMatch[2])
      const stateKey = stateEvMatch[3] ? decodeURIComponent(stateEvMatch[3]) : ''
      if (evType === 'm.room.name') {
        if (this.roomNames[roomId]) return { name: this.roomNames[roomId] }
        throw { status: 404, errcode: 'M_NOT_FOUND', error: 'No room name' }
      }
      if (evType === 'm.room.power_levels') {
        return this.roomPowerLevels[roomId] ?? { users: {}, users_default: 0 }
      }
      if (evType === 'm.room.member' && stateKey) {
        const m = this.roomMembers[roomId]?.[stateKey]
        if (m) return { membership: 'join', displayname: m.display_name, avatar_url: m.avatar_url }
      }
      throw { status: 404, errcode: 'M_NOT_FOUND', error: 'State not found' }
    }

    const membersMatch = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/joined_members$/.exec(path)
    if (method === 'GET' && membersMatch) {
      const roomId = decodeURIComponent(membersMatch[1])
      return { joined: this.roomMembers[roomId] ?? {} }
    }

    if (method === 'POST' && path === '/_matrix/client/v3/createRoom') {
      const roomId = `!created_${++this.roomCounter}:example.org`
      this.joinedRooms.add(roomId)
      if (body?.name) this.roomNames[roomId] = body.name
      return { room_id: roomId }
    }

    const joinMatch = /^\/_matrix\/client\/v3\/join\/([^/]+)$/.exec(path)
    if (method === 'POST' && joinMatch) {
      const roomId = decodeURIComponent(joinMatch[1])
      this.joinedRooms.add(roomId)
      return { room_id: roomId }
    }

    const leaveMatch = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/leave$/.exec(path)
    if (method === 'POST' && leaveMatch) {
      const roomId = decodeURIComponent(leaveMatch[1])
      this.joinedRooms.delete(roomId)
      return {}
    }

    if (method === 'POST' && /^\/_matrix\/client\/v3\/rooms\/[^/]+\/(kick|ban|unban|invite)$/.test(path)) {
      return {}
    }

    const accountDataMatch = /^\/_matrix\/client\/v3\/user\/([^/]+)\/account_data\/([^/]+)$/.exec(path)
    if (accountDataMatch) {
      const type = decodeURIComponent(accountDataMatch[2])
      if (method === 'GET' && type === 'm.direct') return this.directData
      if (method === 'PUT' && type === 'm.direct') {
        this.directData = body ?? {}
        return {}
      }
      throw { status: 404, errcode: 'M_NOT_FOUND', error: 'Not found' }
    }

    throw { status: 404, errcode: 'M_UNRECOGNIZED', error: `Unhandled ${method} ${path}` }
  }
}
