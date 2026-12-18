import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { h, internalOf, type FetchHandler, type Session, type WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import type { MatrixBot } from '../src/bot.js'
import { STALE_AFTER_MS } from '../src/receive.js'
import {
  ACCESS_TOKEN,
  ALICE_USER_ID,
  BOB_USER_ID,
  BOT_USER_ID,
  DM_ROOM_ID,
  FakeHomeserver,
  GROUP_ROOM_ID,
} from './fakeHomeserver.js'

describe('Matrix protocol plugin integration', () => {
  let app: TestApp
  let server: FakeHomeserver
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>

  beforeEach(async () => {
    server = new FakeHomeserver()
    await server.start()
    app = await createTestApp()
    routes = new Map()
    const webuiServer: WebUIServer = {
      route(prefix, handler, options) {
        routes.set(prefix, { handler, public: options?.public })
        return () => routes.delete(prefix)
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', webuiServer)
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  async function load(config: Record<string, unknown> = {}): Promise<MatrixBot> {
    const before = server.syncCalls.length
    await app.ctx.plugin(plugin, {
      homeserver: server.homeserver,
      accessToken: ACCESS_TOKEN,
      autoJoin: true,
      syncTimeout: 1000,
      mediaMaxSize: 20 * 1024 * 1024,
      ...config,
    })
    // Wait for initial baseline sync + at least one incremental sync poll
    await server.waitForSync(before + 2)
    const bot = [...app.ctx.bots].find(b => b.platform === 'matrix') as MatrixBot | undefined
    expect(bot).toBeDefined()
    return bot!
  }

  function nextSession(kind: 'bot/message' | 'bot/event' = 'bot/message', filter?: (s: Session) => boolean) {
    return new Promise<Session>((resolve) => {
      if (kind === 'bot/message') {
        app.ctx.on('bot/message', (session, nextFn) => {
          if (!filter || filter(session)) resolve(session)
          return nextFn()
        })
      } else {
        app.ctx.on('bot/event', (session) => {
          if (session.type !== 'internal' && (!filter || filter(session))) resolve(session)
        })
      }
    })
  }

  it('discovers identity via /account/whoami + /profile and skips history on baseline sync', async () => {
    // Inject an old message in baseline sync timeline; baseline must NOT replay it
    server.baselineExtra = {
      rooms: {
        join: {
          [GROUP_ROOM_ID]: {
            timeline: {
              events: [{
                event_id: '$old_baseline',
                type: 'm.room.message',
                sender: ALICE_USER_ID,
                origin_server_ts: Date.now(),
                content: { msgtype: 'm.text', body: 'historical' },
              }],
            },
          },
        },
      },
    }

    const received: Session[] = []
    app.ctx.on('bot/message', (s, next) => { received.push(s); return next() })

    const bot = await load()
    expect(bot.selfId).toBe(BOT_USER_ID)
    expect(bot.sid).toBe(`matrix:${BOT_USER_ID}`)
    expect(bot.user.nick).toBe('Lillia Matrix')
    expect(bot.status).toBe(1)
    expect(server.syncCalls[0].since).toBeUndefined()
    expect(server.syncCalls[0].timeout).toBe('0')
    expect(server.syncCalls[1].since).toBeTruthy()
    expect(received).toHaveLength(0)
  })

  it('distinguishes m.direct DMs from group rooms and strips @mention + quote fallback', async () => {
    const bot = await load()
    expect(bot.features).toContain('message.markdown')
    expect(bot.features).toContain('guild.plain')

    // 1. DM message
    const dmPromise = nextSession('bot/message')
    server.pushTimelineEvent(DM_ROOM_ID, {
      event_id: '$dm_msg1',
      type: 'm.room.message',
      sender: ALICE_USER_ID,
      content: { msgtype: 'm.text', body: 'hi in dm' },
    })
    const dm = await dmPromise
    expect(dm.channelId).toBe(`private:${DM_ROOM_ID}`)
    expect(dm.isDirect).toBe(true)
    expect(dm.guildId).toBeUndefined()
    expect(dm.content).toBe('hi in dm')

    // 2. Group reply mentioning bot, triggering command reply in HTML
    app.ctx.on('bot/message', async (session, nextFn) => {
      if (session.stripped.atSelf && session.stripped.content === 'ping') {
        await session.reply([h('b', {}, 'pong'), ' ', h('spl', {}, 'secret')])
        return
      }
      return nextFn()
    })

    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$grp_msg1',
      type: 'm.room.message',
      sender: ALICE_USER_ID,
      content: {
        msgtype: 'm.text',
        body: '> <@llbot:example.org> hi\n\nLillia Matrix: ping',
        format: 'org.matrix.custom.html',
        formatted_body: `<mx-reply><blockquote>hi</blockquote></mx-reply><a href="https://matrix.to/#/${BOT_USER_ID}">Lillia Matrix</a>: ping`,
        'm.mentions': { user_ids: [BOT_USER_ID] },
        'm.relates_to': { 'm.in_reply_to': { event_id: '$prev_msg' } },
      },
    })

    const [sent] = await server.waitForCall(c => c.method === 'PUT' && c.path.includes('/send/m.room.message/'))
    expect(sent.body).toMatchObject({
      msgtype: 'm.text',
      format: 'org.matrix.custom.html',
      formatted_body: '<b>pong</b> <span data-mx-spoiler>secret</span>',
      'm.relates_to': { 'm.in_reply_to': { event_id: '$grp_msg1' } },
    })
  })

  it('auto-joins invited rooms when autoJoin is true and emits guild-request / friend-request when false', async () => {
    await load({ autoJoin: true })
    server.pushInvite('!invited_auto:example.org', [
      { type: 'm.room.name', state_key: '', sender: ALICE_USER_ID, content: { name: 'Auto Room' } },
      { type: 'm.room.member', state_key: BOT_USER_ID, sender: ALICE_USER_ID, content: { membership: 'invite', is_direct: true } },
    ])
    const [joinCall] = await server.waitForCall(c => c.method === 'POST' && c.path.includes(encodeURIComponent('!invited_auto:example.org')))
    expect(joinCall).toBeDefined()
    // Should persist m.direct for direct invite
    await server.waitForCall(c => c.method === 'PUT' && c.path.includes('/account_data/m.direct'))
    expect(server.directData[ALICE_USER_ID]).toContain('!invited_auto:example.org')

    // Re-create app with autoJoin: false
    await app.dispose()
    app = await createTestApp()
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', { route: () => () => {} })
    const bot = await load({ autoJoin: false })

    const guildReqP = nextSession('bot/event', s => s.type === 'guild-request')
    server.pushInvite('!invited_grp:example.org', [
      { type: 'm.room.name', state_key: '', sender: ALICE_USER_ID, content: { name: 'Invite Group' } },
      { type: 'm.room.member', state_key: BOT_USER_ID, sender: ALICE_USER_ID, content: { membership: 'invite' } },
    ])
    const guildReq = await guildReqP
    expect(guildReq.guildId).toBe('!invited_grp:example.org')
    expect(guildReq.messageId).toBe('!invited_grp:example.org')
    await bot.handleGuildRequest(guildReq.messageId!, true)
    await server.waitForCall(c => c.method === 'POST' && c.path.includes(encodeURIComponent('!invited_grp:example.org')))

    const friendReqP = nextSession('bot/event', s => s.type === 'friend-request')
    server.pushInvite('!invited_dm:example.org', [
      { type: 'm.room.member', state_key: BOT_USER_ID, sender: BOB_USER_ID, content: { membership: 'invite', is_direct: true } },
    ])
    const friendReq = await friendReqP
    expect(friendReq.userId).toBe(BOB_USER_ID)
    await bot.handleFriendRequest(friendReq.messageId!, false, 'declined')
    await server.waitForCall(c => c.method === 'POST' && c.path.includes(`/rooms/${encodeURIComponent('!invited_dm:example.org')}/leave`))
  })

  it('safely skips m.room.encrypted events and drops stale messages older than 5 minutes', async () => {
    await load()
    const messages: Session[] = []
    const internals: Session[] = []
    app.ctx.on('bot/message', (s, next) => { messages.push(s); return next() })
    app.ctx.on('bot/event', (s) => { if (s.type === 'internal') internals.push(s) })

    // 1. Encrypted events (twice in same room -> skipped safely, non-spammy)
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$enc1',
      type: 'm.room.encrypted',
      sender: ALICE_USER_ID,
      content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'xxx' },
    })
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$enc2',
      type: 'm.room.encrypted',
      sender: ALICE_USER_ID,
      content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'yyy' },
    })
    // 2. Stale message (> 5 min old)
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$stale1',
      type: 'm.room.message',
      sender: ALICE_USER_ID,
      origin_server_ts: Date.now() - STALE_AFTER_MS - 60_000,
      content: { msgtype: 'm.text', body: 'too old' },
    })
    // 3. Fresh message arrives after them
    const freshP = nextSession('bot/message')
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$fresh1',
      type: 'm.room.message',
      sender: ALICE_USER_ID,
      content: { msgtype: 'm.text', body: 'fresh' },
    })
    const fresh = await freshP
    expect(fresh.content).toBe('fresh')
    expect(messages.map(m => m.content)).toEqual(['fresh'])
    expect(internals.some(i => i.event._type === 'matrix/m.room.encrypted')).toBe(true)
  })

  it('downloads authenticated media v1.11 into MediaStore without leaking token, falls back to v3, and uploads outbound media', async () => {
    const imgBytes = Buffer.from('89504e470d0a1a0a0000000d', 'hex')
    server.media.set('mxc://example.org/pic1', { data: imgBytes, contentType: 'image/png', filename: 'hello.png' })
    server.media.set('mxc://example.org/pic2', { data: imgBytes, contentType: 'image/png', filename: 'legacy.png' })

    const bot = await load()

    // 1. Inbound v1.11 authenticated media
    const p1 = nextSession('bot/message')
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$img1',
      type: 'm.room.message',
      sender: ALICE_USER_ID,
      content: {
        msgtype: 'm.image',
        body: 'hello.png',
        url: 'mxc://example.org/pic1',
        info: { mimetype: 'image/png', size: imgBytes.byteLength },
      },
    })
    const s1 = await p1
    const [imgEl] = s1.elements
    expect(imgEl.type).toBe('img')
    const src1 = String(imgEl.attrs.src)
    expect(src1).toMatch(/^file:\/\//)
    expect(src1).not.toContain(ACCESS_TOKEN)
    expect(imgEl.attrs.matrixMxc).toBe('mxc://example.org/pic1')
    const diskBytes = await readFile(fileURLToPath(src1))
    expect(diskBytes.equals(imgBytes)).toBe(true)

    // Verify v1.11 endpoint received Authorization header
    const v1Call = server.calls.find(c => c.path === '/_matrix/client/v1/media/download/example.org/pic1')
    expect(v1Call?.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`)

    // 2. Fallback to /_matrix/media/v3/download when v1 returns 404/M_UNRECOGNIZED
    server.disableV1Media = true
    const p2 = nextSession('bot/message')
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$img2',
      type: 'm.room.message',
      sender: ALICE_USER_ID,
      content: {
        msgtype: 'm.image',
        body: 'legacy.png',
        url: 'mxc://example.org/pic2',
        info: { mimetype: 'image/png', size: imgBytes.byteLength },
      },
    })
    const s2 = await p2
    expect(String(s2.elements[0].attrs.src)).toMatch(/^file:\/\//)
    expect(server.calls.some(c => c.path === '/_matrix/media/v3/download/example.org/pic2')).toBe(true)

    // 3. Re-sending received image reuses matrixMxc without re-uploading
    const uploadsBefore = server.calls.filter(c => c.path === '/_matrix/media/v3/upload').length
    await bot.sendMessage(GROUP_ROOM_ID, s1.elements)
    const uploadsAfterReuse = server.calls.filter(c => c.path === '/_matrix/media/v3/upload').length
    expect(uploadsAfterReuse).toBe(uploadsBefore)

    // 4. Sending base64 image uploads to /_matrix/media/v3/upload
    await bot.sendMessage(GROUP_ROOM_ID, [
      h('markdown', {}, '**看图**'),
      h.image('base64://' + imgBytes.toString('base64'), { title: 'upload.png' }),
    ])
    const uploadsAfterNew = server.calls.filter(c => c.path === '/_matrix/media/v3/upload')
    expect(uploadsAfterNew).toHaveLength(1)
    expect(uploadsAfterNew[0].query.filename).toBe('upload.png')
    const sentMsgs = server.calls.filter(c => c.method === 'PUT' && c.path.includes('/send/m.room.message/'))
    expect(sentMsgs.some(c => c.body.formatted_body?.includes('<b>看图</b>'))).toBe(true)
    expect(sentMsgs.some(c => c.body.msgtype === 'm.image' && String(c.body.url).startsWith('mxc://'))).toBe(true)
  })

  it('implements Satori methods (DM create/send, edit, delete, history, guild/channel/members, kick/ban, reactions) & bot.internal', async () => {
    const bot = await load()

    // sendPrivateMessage to Alice reuses existing DM_ROOM_ID
    await bot.sendPrivateMessage(ALICE_USER_ID, 'hello alice')
    expect(server.calls.some(c => c.path.includes(encodeURIComponent(DM_ROOM_ID)))).toBe(true)

    // sendPrivateMessage to Bob creates a new is_direct room and updates m.direct
    await bot.sendPrivateMessage(BOB_USER_ID, 'hello bob')
    const createCall = server.calls.find(c => c.method === 'POST' && c.path === '/_matrix/client/v3/createRoom')
    expect(createCall?.body).toMatchObject({ is_direct: true, invite: [BOB_USER_ID] })

    // createDirectChannel
    const dmChan = await bot.createDirectChannel(BOB_USER_ID)
    expect(dmChan.type).toBe(1)
    expect(dmChan.id).toMatch(/^private:!created_/)

    // sendMessage + getMessage + editMessage + deleteMessage + getMessageList
    const [sent] = await bot.sendMessage(GROUP_ROOM_ID, 'initial')
    const fetched = await bot.getMessage(GROUP_ROOM_ID, sent.id)
    expect(fetched.content).toBe('initial')

    await bot.editMessage(GROUP_ROOM_ID, sent.id, h('b', {}, 'edited'))
    const editCall = server.calls.find(c => c.body?.['m.relates_to']?.rel_type === 'm.replace')
    expect(editCall?.body).toMatchObject({
      'm.relates_to': { rel_type: 'm.replace', event_id: sent.id },
      'm.new_content': { msgtype: 'm.text', body: 'edited', formatted_body: '<b>edited</b>' },
    })

    const list = await bot.getMessageList(GROUP_ROOM_ID, undefined, 'before', 10, 'asc')
    expect(list.data.length).toBeGreaterThanOrEqual(1)
    expect(list.next).toBe('end_tok')

    await bot.deleteMessage(GROUP_ROOM_ID, sent.id)
    expect(server.calls.some(c => c.method === 'PUT' && c.path.includes(`/redact/${encodeURIComponent(sent.id)}/`))).toBe(true)

    // getUser, getGuild, getGuildList, getChannel, getChannelList
    const user = await bot.getUser(ALICE_USER_ID)
    expect(user).toMatchObject({ id: ALICE_USER_ID, name: 'alice', nick: 'Alice' })

    const guild = await bot.getGuild(GROUP_ROOM_ID)
    expect(guild).toMatchObject({ id: GROUP_ROOM_ID, name: '测试房间' })

    const guilds = await bot.getGuildList()
    expect(guilds.data.map(g => g.id)).toContain(GROUP_ROOM_ID)
    expect(guilds.data.map(g => g.id)).not.toContain(DM_ROOM_ID)

    const ch = await bot.getChannel(GROUP_ROOM_ID)
    expect(ch).toMatchObject({ id: GROUP_ROOM_ID, type: 0, name: '测试房间' })
    const dmCh = await bot.getChannel(`private:${DM_ROOM_ID}`)
    expect(dmCh).toMatchObject({ id: `private:${DM_ROOM_ID}`, type: 1 })
    expect((await bot.getChannelList(GROUP_ROOM_ID)).data).toHaveLength(1)

    // getGuildMember, getGuildMemberList (with power-level roles), kickGuildMember (kick & ban)
    const owner = await bot.getGuildMember(GROUP_ROOM_ID, ALICE_USER_ID)
    expect(owner.roles).toEqual([{ id: 'owner', name: 'owner' }])
    const admin = await bot.getGuildMember(GROUP_ROOM_ID, BOB_USER_ID)
    expect(admin.roles).toEqual([{ id: 'admin', name: 'admin' }])

    const members = await bot.getGuildMemberList(GROUP_ROOM_ID)
    expect(members.data.length).toBe(3)

    await bot.kickGuildMember(GROUP_ROOM_ID, BOB_USER_ID, false)
    expect(server.calls.some(c => c.path.endsWith('/kick') && c.body?.user_id === BOB_USER_ID)).toBe(true)
    await bot.kickGuildMember(GROUP_ROOM_ID, BOB_USER_ID, true)
    expect(server.calls.some(c => c.path.endsWith('/ban') && c.body?.user_id === BOB_USER_ID)).toBe(true)

    // createReaction & deleteReaction (both tracked and via /relations fallback)
    await bot.createReaction(GROUP_ROOM_ID, sent.id, '🚀')
    const reactCall = server.calls.find(c => c.path.includes('/send/m.reaction/'))
    expect(reactCall?.body).toEqual({
      'm.relates_to': { rel_type: 'm.annotation', event_id: sent.id, key: '🚀' },
    })
    await bot.deleteReaction(GROUP_ROOM_ID, sent.id, '🚀')
    expect(server.calls.some(c => c.method === 'PUT' && c.path.includes('/redact/'))).toBe(true)

    // Simulate reaction not in local cache -> falls back to /relations
    server.eventsByRoom.get(GROUP_ROOM_ID)!.push({
      event_id: '$remote_react',
      type: 'm.reaction',
      sender: BOT_USER_ID,
      origin_server_ts: Date.now(),
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: sent.id, key: '🔥' } },
    })
    await bot.deleteReaction(GROUP_ROOM_ID, sent.id, '🔥')
    expect(server.calls.some(c => c.path.includes('/relations/'))).toBe(true)
    expect(server.calls.some(c => c.path.includes(`/redact/${encodeURIComponent('$remote_react')}/`))).toBe(true)

    // bot.internal via internalOf
    const internal = internalOf(bot, 'matrix')
    expect(internal).toBeDefined()
    const who = await internal!.whoami()
    expect(who.user_id).toBe(BOT_USER_ID)
  })

  it('dispatches message-updated, message-deleted, reaction-added, and guild-member-added/removed events', async () => {
    await load()
    const events: Session[] = []
    app.ctx.on('bot/event', (s) => { if (s.type !== 'internal') events.push(s) })

    const updatedP = nextSession('bot/event', s => s.type === 'message-updated')
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$ed_ev',
      type: 'm.room.message',
      sender: ALICE_USER_ID,
      content: {
        msgtype: 'm.text',
        body: '* new',
        'm.new_content': { msgtype: 'm.text', body: 'new' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$target1' },
      },
    })
    expect((await updatedP).messageId).toBe('$target1')

    const reactedP = nextSession('bot/event', s => s.type === 'reaction-added')
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$r_ev',
      type: 'm.reaction',
      sender: ALICE_USER_ID,
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$target1', key: '🎉' } },
    })
    expect((await reactedP).event.emoji).toEqual({ id: '🎉', name: '🎉' })

    const deletedP = nextSession('bot/event', s => s.type === 'message-deleted')
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$del_ev',
      type: 'm.room.redaction',
      sender: ALICE_USER_ID,
      redacts: '$target1',
      content: {},
    })
    expect((await deletedP).messageId).toBe('$target1')

    const joinedP = nextSession('bot/event', s => s.type === 'guild-member-added')
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$m_join',
      type: 'm.room.member',
      sender: '@charlie:example.org',
      state_key: '@charlie:example.org',
      content: { membership: 'join', displayname: 'Charlie' },
      unsigned: { prev_content: { membership: 'invite' } },
    })
    expect((await joinedP).userId).toBe('@charlie:example.org')

    const leftP = nextSession('bot/event', s => s.type === 'guild-member-removed')
    server.pushTimelineEvent(GROUP_ROOM_ID, {
      event_id: '$m_leave',
      type: 'm.room.member',
      sender: '@charlie:example.org',
      state_key: '@charlie:example.org',
      content: { membership: 'leave' },
      unsigned: { prev_content: { membership: 'join' } },
    })
    expect((await leftP).userId).toBe('@charlie:example.org')
  })

  it('waits when accessToken is empty, fails cleanly on invalid token/URL, and retries 429 rate limits', async () => {
    // Empty token -> no error, no bot registered
    await app.ctx.plugin(plugin, { homeserver: server.homeserver, accessToken: '' })
    expect(app.ctx.bots.size).toBe(0)

    // Invalid homeserver URL
    await expect(app.ctx.plugin(plugin, {
      homeserver: 'ftp://invalid.example',
      accessToken: ACCESS_TOKEN,
    })).rejects.toThrow('Homeserver 地址格式不正确')

    // Invalid token (401 M_UNKNOWN_TOKEN)
    await expect(app.ctx.plugin(plugin, {
      homeserver: server.homeserver,
      accessToken: 'bad_token',
    })).rejects.toThrow('Access Token 无效')

    // 429 retry_after_ms automatically retried
    let attempts = 0
    server.handlers['GET /_matrix/client/v3/joined_rooms'] = () => {
      if (++attempts === 1) throw { status: 429, errcode: 'M_LIMIT_EXCEEDED', error: 'Too fast', retry_after_ms: 50 }
      return { joined_rooms: [GROUP_ROOM_ID] }
    }
    const bot = await load()
    const rooms = await bot.getGuildList()
    expect(attempts).toBe(2)
    expect(rooms.data.map(r => r.id)).toEqual([GROUP_ROOM_ID])
  })
})
