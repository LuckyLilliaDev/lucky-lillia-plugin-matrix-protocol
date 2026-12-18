import { h } from '@luckylillia-dev/plugin-sdk'
import type {
  Bot, Context, Feature, Http, NeutralEvent, NeutralList, NeutralResource, SendOptions, Universal,
} from '@luckylillia-dev/plugin-sdk'
import { MatrixError, type MatrixApi, type MatrixRequestOptions } from './api.js'
import {
  CHANNEL_DIRECT, CHANNEL_TEXT, decodeInviteEvent, decodeMemberEvent, decodeMessageEvent,
  decodeMessageResource, decodeReactionEvent, decodeRedactionEvent, decodeUser, parseInviteState,
  type DecodeContext, type EventData,
} from './decode.js'
import { MessageEncoder, type EncoderHost } from './encode.js'
import { localpartOf, parseChannel, privateChannel } from './ids.js'
import type { MediaStore } from './media.js'
import { RoomTracker } from './rooms.js'
import type {
  CreateRoomRequest,
  CreateRoomResponse,
  DirectAccountData,
  DownloadedMedia,
  EventRelationsResponse,
  JoinedMembersResponse,
  JoinedRoomsResponse,
  MatrixEvent,
  MemberContent,
  PowerLevelsContent,
  ProfileResponse,
  ReactionContent,
  RelationsParams,
  RoomAvatarContent,
  RoomMessageContent,
  RoomMessagesParams,
  RoomMessagesResponse,
  RoomNameContent,
  SendEventResponse,
  StrippedStateEvent,
  UploadMediaResponse,
  WhoAmIResponse,
} from './types.js'

/** Satori's Status, which the SDK exports as a type only */
export const Status = {
  OFFLINE: 0,
  ONLINE: 1,
  CONNECT: 2,
  DISCONNECT: 3,
  RECONNECT: 4,
} as const satisfies Record<string, Universal.Status>

/**
 * Typed Matrix Client-Server API helper exposed as `bot.internal`
 * (`internalOf(bot, 'matrix')?.sendEvent(...)`).
 */
export type MatrixInternal = {
  request<T = any>(method: string, path: string, options?: MatrixRequestOptions): Promise<T>
  whoami(): Promise<WhoAmIResponse>
  getProfile(userId: string): Promise<ProfileResponse>
  sendEvent(roomId: string, eventType: string, content: Record<string, unknown>): Promise<SendEventResponse>
  redactEvent(roomId: string, eventId: string, reason?: string): Promise<SendEventResponse>
  getEvent(roomId: string, eventId: string): Promise<MatrixEvent>
  getRoomMessages(roomId: string, params: RoomMessagesParams): Promise<RoomMessagesResponse>
  getRelations(
    roomId: string,
    eventId: string,
    relType?: string,
    eventType?: string,
    params?: RelationsParams,
  ): Promise<EventRelationsResponse>
  getJoinedRooms(): Promise<JoinedRoomsResponse>
  getRoomState(roomId: string): Promise<MatrixEvent[]>
  getRoomStateEvent<T = Record<string, unknown>>(roomId: string, eventType: string, stateKey?: string): Promise<T>
  getJoinedMembers(roomId: string): Promise<JoinedMembersResponse>
  createRoom(body: CreateRoomRequest): Promise<CreateRoomResponse>
  joinRoom(roomIdOrAlias: string): Promise<{ room_id: string }>
  leaveRoom(roomId: string, reason?: string): Promise<Record<string, unknown>>
  inviteUser(roomId: string, userId: string, reason?: string): Promise<Record<string, unknown>>
  kickUser(roomId: string, userId: string, reason?: string): Promise<Record<string, unknown>>
  banUser(roomId: string, userId: string, reason?: string): Promise<Record<string, unknown>>
  unbanUser(roomId: string, userId: string, reason?: string): Promise<Record<string, unknown>>
  getAccountData<T = Record<string, unknown>>(userId: string, type: string): Promise<T>
  setAccountData(userId: string, type: string, content: Record<string, unknown>): Promise<Record<string, unknown>>
  uploadMedia(data: Uint8Array | ArrayBuffer, contentType?: string, filename?: string): Promise<UploadMediaResponse>
  downloadMedia(mxcUri: string): Promise<DownloadedMedia>
}

export interface MatrixBotOptions {
  autoJoin: boolean
  media?: MediaStore
}

/** One Matrix account (`@user:homeserver`): group rooms and direct message rooms. */
export class MatrixBot implements Bot, EncoderHost {
  readonly platform = 'matrix'
  readonly selfId: string
  readonly sid: string
  status: Universal.Status = Status.CONNECT
  readonly features: readonly Feature[] = ['message.markdown', 'message.proactive', 'guild.plain']
  user: NeutralResource
  readonly internal: MatrixInternal
  readonly rooms = new RoomTracker()
  displayName?: string
  private sn = 0
  private syncToken?: string
  private readonly warnedEncryptedRooms = new Set<string>()
  private directLoaded = false

  constructor(
    readonly ctx: Context,
    readonly api: MatrixApi,
    readonly http: Http,
    selfId: string,
    private readonly options: MatrixBotOptions,
  ) {
    this.selfId = selfId
    this.sid = `${this.platform}:${selfId}`
    const local = localpartOf(selfId)
    this.user = { id: selfId, name: local, nick: local, is_bot: true }
    this.internal = createInternal(api)
  }

  get decodeContext(): DecodeContext {
    return {
      selfId: this.selfId,
      displayName: this.displayName,
      rooms: this.rooms,
      media: this.options.media,
    }
  }

  warn(message: string) {
    this.ctx.logger('matrix').warn(message)
  }

  setStatus(status: Universal.Status) {
    if (this.status === status) return
    this.status = status
    this.ctx.parallel('bot/status', this).catch(e => this.warn(String(e)))
  }

  setSyncToken(token?: string) {
    this.syncToken = token
  }

  /** Loads the bot's own displayname and avatar from `/profile/:userId` (best-effort). */
  async loadProfile(signal?: AbortSignal): Promise<ProfileResponse | undefined> {
    try {
      const profile = await this.api.getProfile(this.selfId, signal)
      const local = localpartOf(this.selfId)
      this.displayName = profile.displayname || undefined
      const avatar = profile.avatar_url
        ? await this.options.media?.url({ mxcUri: profile.avatar_url })
        : undefined
      this.user = {
        id: this.selfId,
        name: local,
        nick: profile.displayname || local,
        ...(avatar ? { avatar } : {}),
        is_bot: true,
      }
      return profile
    } catch (e) {
      this.ctx.logger('matrix').debug('获取机器人资料失败: %s', (e as Error).message)
      return undefined
    }
  }

  /** Refreshes `m.direct` account data from the homeserver (ignores 404 when absent). */
  async refreshDirectRooms(signal?: AbortSignal): Promise<void> {
    try {
      const direct = await this.api.getAccountData<DirectAccountData>(this.selfId, 'm.direct', signal)
      if (direct && typeof direct === 'object') {
        this.rooms.applyDirectAccountData(direct)
      }
      this.directLoaded = true
    } catch (e) {
      if (e instanceof MatrixError && (e.status === 404 || e.errcode === 'M_NOT_FOUND')) {
        this.directLoaded = true
        return
      }
      this.ctx.logger('matrix').debug('获取 m.direct 账号数据失败: %s', (e as Error).message)
    }
  }

  event(data: EventData): NeutralEvent {
    return {
      sn: ++this.sn,
      self_id: this.selfId,
      platform: this.platform,
      timestamp: Date.now(),
      login: { sn: 1, user: this.user, platform: this.platform, status: this.status },
      referrer: undefined,
      ...data,
    } as NeutralEvent
  }

  private async dispatch(events: Array<EventData | undefined>) {
    for (const data of events) {
      if (data) await this.ctx.bots.dispatch(this, this.event(data))
    }
  }

  /** Handles one joined-room timeline event from `/sync`. */
  async handleTimelineEvent(roomId: string, event: MatrixEvent) {
    await this.dispatch([{
      type: 'internal',
      _type: `matrix/${event.type}`,
      _data: { ...event, room_id: event.room_id ?? roomId },
      timestamp: event.origin_server_ts || Date.now(),
    }])

    if (event.type === 'm.room.encrypted') {
      if (!this.warnedEncryptedRooms.has(roomId)) {
        this.warnedEncryptedRooms.add(roomId)
        this.warn(`房间 ${roomId} 启用了端到端加密（E2EE），当前插件不支持解密 m.room.encrypted 事件，已安全跳过。请使用未加密房间。`)
      } else {
        this.ctx.logger('matrix').debug('跳过加密房间 %s 的加密事件 %s', roomId, event.event_id)
      }
      return
    }

    if (event.state_key !== undefined) {
      this.rooms.applyStateEvent(roomId, event, this.selfId)
    }

    const ctx = this.decodeContext
    switch (event.type) {
      case 'm.room.message':
      case 'm.sticker':
        await this.dispatch([await decodeMessageEvent(roomId, event, ctx)])
        return
      case 'm.reaction':
        await this.dispatch([await decodeReactionEvent(roomId, event, ctx)])
        return
      case 'm.room.redaction':
        await this.dispatch([await decodeRedactionEvent(roomId, event, ctx)])
        return
      case 'm.room.member':
        await this.dispatch([await decodeMemberEvent(roomId, event, ctx)])
        return
    }
  }

  /** Handles a room invitation delivered in `sync.rooms.invite`. */
  async handleInvite(roomId: string, events: StrippedStateEvent[]) {
    for (const ev of events) this.rooms.applyStateEvent(roomId, ev, this.selfId)
    await this.dispatch([{
      type: 'internal',
      _type: 'matrix/m.room.invite',
      _data: { room_id: roomId, events },
    }])

    const invite = parseInviteState(roomId, events, this.selfId)
    if (invite.isDirect && invite.inviterId) {
      this.rooms.markDirect(invite.inviterId, roomId)
    }

    if (this.options.autoJoin) {
      try {
        await this.api.joinRoom(roomId)
        this.ctx.logger('matrix').info('已自动接受 Matrix 房间邀请: %s', roomId)
        if (invite.isDirect && invite.inviterId) {
          await this.persistDirectRoom(invite.inviterId, roomId)
        }
      } catch (e) {
        this.warn(`自动加入房间 ${roomId} 失败: ${(e as Error).message}`)
      }
      return
    }

    await this.dispatch([await decodeInviteEvent(invite, this.decodeContext)])
  }

  /** Handles rooms moved into `sync.rooms.leave`. */
  async handleLeftRoom(roomId: string, events: MatrixEvent[]) {
    const wasTracked = Boolean(this.rooms.get(roomId))
    const wasDirect = this.rooms.isDirect(roomId)
    let emitted = false
    for (const ev of events) {
      if (ev.type === 'm.room.member' && ev.state_key === this.selfId) {
        const content = ev.content as MemberContent
        if (content.membership === 'leave' || content.membership === 'ban') {
          if (!wasDirect) {
            const operator = await decodeUser(ev.sender, roomId, this.decodeContext)
            const info = this.rooms.get(roomId)
            await this.dispatch([{
              type: 'guild-removed',
              guild: { id: roomId, ...(info?.name ? { name: info.name } : {}) },
              channel: { id: roomId, type: CHANNEL_TEXT, ...(info?.name ? { name: info.name } : {}) },
              operator,
              timestamp: ev.origin_server_ts || Date.now(),
            }])
            emitted = true
          }
        }
      }
    }
    if (!emitted && wasTracked && !wasDirect) {
      const info = this.rooms.get(roomId)
      await this.dispatch([{
        type: 'guild-removed',
        guild: { id: roomId, ...(info?.name ? { name: info.name } : {}) },
        channel: { id: roomId, type: CHANNEL_TEXT, ...(info?.name ? { name: info.name } : {}) },
      }])
    }
    this.rooms.deleteRoom(roomId)
  }

  dispose() {
    this.warnedEncryptedRooms.clear()
  }

  /** Finds an existing direct room for `userId` or creates one via `POST /createRoom`. */
  async ensureDirectRoom(userId: string): Promise<string> {
    if (!this.directLoaded) await this.refreshDirectRooms()
    const existing = this.rooms.directRoomsForUser(userId)
    if (existing.length) {
      // Prefer a room we are currently joined to if known
      const active = existing.find(id => this.rooms.get(id))
      return active ?? existing[0]
    }
    const created = await this.api.createRoom({
      is_direct: true,
      preset: 'trusted_private_chat',
      invite: [userId],
    })
    this.rooms.ensure(created.room_id)
    this.rooms.markDirect(userId, created.room_id)
    await this.persistDirectRoom(userId, created.room_id)
    return created.room_id
  }

  private async persistDirectRoom(peerUserId: string, roomId: string) {
    this.rooms.markDirect(peerUserId, roomId)
    try {
      await this.api.setAccountData(this.selfId, 'm.direct', this.rooms.exportDirectAccountData())
    } catch (e) {
      this.ctx.logger('matrix').debug('更新 m.direct 账号数据失败: %s', (e as Error).message)
    }
  }

  private async resolveTargetRoom(channelId: string): Promise<{ roomId: string; channelId: string }> {
    const parsed = parseChannel(channelId)
    // Convenience: if caller passed `private:@user:server`, resolve/create DM room automatically
    if (parsed.isDirect && parsed.roomId.startsWith('@')) {
      const roomId = await this.ensureDirectRoom(parsed.roomId)
      return { roomId, channelId: privateChannel(roomId) }
    }
    return { roomId: parsed.roomId, channelId }
  }

  async sendMessage(channelId: string, content: h.Fragment, options: SendOptions = {}): Promise<NeutralResource[]> {
    const elements = h.normalize(content)
    if (options.quote) elements.unshift(h('quote', { id: options.quote }))
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements, options)
    if (!outgoing.length) return []
    const target = await this.resolveTargetRoom(channelId)
    return new MessageEncoder(this, target.roomId, target.channelId).send(outgoing)
  }

  async sendPrivateMessage(userId: string, content: h.Fragment, options?: SendOptions): Promise<NeutralResource[]> {
    const roomId = await this.ensureDirectRoom(userId)
    return this.sendMessage(privateChannel(roomId), content, options)
  }

  async getMessage(channelId: string, messageId: string): Promise<NeutralResource> {
    const { roomId } = parseChannel(channelId)
    const event = await this.api.getEvent(roomId, messageId)
    const { resource } = await decodeMessageResource(roomId, event, this.decodeContext)
    return resource
  }

  /** Edits an existing message using Matrix `m.replace` (`m.new_content`). */
  async editMessage(channelId: string, messageId: string, content: h.Fragment): Promise<void> {
    const elements = h.normalize(content)
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements)
    if (!outgoing.length) return
    const target = await this.resolveTargetRoom(channelId)
    const rendered = await new MessageEncoder(this, target.roomId, target.channelId).renderTextPayload(outgoing)
    const newContent: RoomMessageContent = {
      msgtype: 'm.text',
      body: rendered.body,
      ...(rendered.format ? { format: rendered.format, formatted_body: rendered.formatted_body } : {}),
      ...(rendered.mentions ? { 'm.mentions': rendered.mentions } : {}),
    }
    const payload: RoomMessageContent = {
      msgtype: 'm.text',
      body: `* ${rendered.body}`,
      ...(rendered.format ? { format: rendered.format, formatted_body: `* ${rendered.formatted_body}` } : {}),
      'm.new_content': newContent,
      'm.relates_to': {
        rel_type: 'm.replace',
        event_id: messageId,
      },
    }
    await this.api.sendEvent(target.roomId, 'm.room.message', payload)
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    const { roomId } = parseChannel(channelId)
    await this.api.redactEvent(roomId, messageId)
  }

  async getMessageList(
    channelId: string,
    next?: string,
    direction?: string,
    limit = 50,
    order?: 'asc' | 'desc',
  ): Promise<NeutralList> {
    const { roomId } = parseChannel(channelId)
    const dir: 'b' | 'f' = direction === 'after' ? 'f' : 'b'
    const from = next ?? this.rooms.get(roomId)?.prevBatch ?? this.syncToken
    const res = await this.api.getRoomMessages(roomId, {
      from,
      dir,
      limit,
      filter: JSON.stringify({ types: ['m.room.message'] }),
    })

    const messages: NeutralResource[] = []
    for (const ev of res.chunk ?? []) {
      if (ev.type !== 'm.room.message') continue
      if (!ev.content || Object.keys(ev.content).length === 0) continue
      const content = ev.content as RoomMessageContent
      if (content['m.relates_to']?.rel_type === 'm.replace') continue
      const { resource } = await decodeMessageResource(roomId, ev, this.decodeContext)
      messages.push(resource)
    }

    // Matrix dir='b' returns newest-first (desc); dir='f' returns oldest-first (asc)
    const currentOrder = dir === 'b' ? 'desc' : 'asc'
    if (order && order !== currentOrder) messages.reverse()

    return {
      data: messages,
      ...(res.end ? { next: res.end } : {}),
    }
  }

  async getUser(userId: string): Promise<NeutralResource> {
    const profile = await this.api.getProfile(userId)
    return decodeUser(userId, undefined, this.decodeContext, {
      displayname: profile.displayname,
      avatarUrl: profile.avatar_url,
    })
  }

  private async resolveRoomSummary(roomId: string): Promise<{ name?: string; avatar?: string }> {
    const cached = this.rooms.get(roomId)
    let name = cached?.name
    let avatarMxc = cached?.avatarMxc
    if (name === undefined) {
      const state = await this.api.getRoomStateEvent<RoomNameContent>(roomId, 'm.room.name').catch(() => undefined)
      if (state?.name) {
        name = state.name
        this.rooms.ensure(roomId).name = name
      }
    }
    if (avatarMxc === undefined) {
      const state = await this.api.getRoomStateEvent<RoomAvatarContent>(roomId, 'm.room.avatar').catch(() => undefined)
      if (state?.url) {
        avatarMxc = state.url
        this.rooms.ensure(roomId).avatarMxc = avatarMxc
      }
    }
    const avatar = avatarMxc ? await this.options.media?.url({ mxcUri: avatarMxc }) : undefined
    return { name, avatar }
  }

  async getGuild(guildId: string): Promise<NeutralResource> {
    const { name, avatar } = await this.resolveRoomSummary(guildId)
    return {
      id: guildId,
      ...(name ? { name } : {}),
      ...(avatar ? { avatar } : {}),
    }
  }

  async getGuildList(): Promise<NeutralList> {
    if (!this.directLoaded) await this.refreshDirectRooms()
    const { joined_rooms } = await this.api.getJoinedRooms()
    const guildIds = joined_rooms.filter(id => !this.rooms.isDirect(id))
    const data = await Promise.all(guildIds.map(id => this.getGuild(id)))
    return { data }
  }

  async getChannel(channelId: string): Promise<NeutralResource> {
    const { roomId, isDirect } = parseChannel(channelId)
    const direct = isDirect || this.rooms.isDirect(roomId)
    const { name } = await this.resolveRoomSummary(roomId)
    return {
      id: direct ? privateChannel(roomId) : roomId,
      type: direct ? CHANNEL_DIRECT : CHANNEL_TEXT,
      ...(name ? { name } : {}),
    }
  }

  async getChannelList(guildId: string): Promise<NeutralList> {
    return { data: [await this.getChannel(guildId)] }
  }

  async createDirectChannel(userId: string): Promise<NeutralResource> {
    const roomId = await this.ensureDirectRoom(userId)
    return { id: privateChannel(roomId), type: CHANNEL_DIRECT }
  }

  /** Leaves the room. */
  async deleteChannel(channelId: string): Promise<void> {
    const { roomId } = parseChannel(channelId)
    await this.api.leaveRoom(roomId)
    this.rooms.deleteRoom(roomId)
  }

  private async ensurePowerLevels(roomId: string) {
    if (this.rooms.get(roomId)?.powerLevels) return
    const levels = await this.api.getRoomStateEvent<PowerLevelsContent>(roomId, 'm.room.power_levels').catch(() => undefined)
    if (levels) this.rooms.ensure(roomId).powerLevels = levels
  }

  async getGuildMember(guildId: string, userId: string): Promise<NeutralResource> {
    await this.ensurePowerLevels(guildId)
    let memberInfo = this.rooms.memberOf(guildId, userId)
    if (!memberInfo) {
      const state = await this.api.getRoomStateEvent<MemberContent>(guildId, 'm.room.member', userId).catch(() => undefined)
      if (state) {
        memberInfo = {
          displayname: state.displayname ?? undefined,
          avatarUrl: state.avatar_url ?? undefined,
        }
      }
    }
    const user = await decodeUser(userId, guildId, this.decodeContext, memberInfo)
    const role = this.rooms.roleOf(guildId, userId)
    return {
      user,
      nick: user.nick,
      ...(user.avatar ? { avatar: user.avatar } : {}),
      roles: [{ id: role, name: role }],
    }
  }

  async getGuildMemberList(guildId: string): Promise<NeutralList> {
    await this.ensurePowerLevels(guildId)
    const { joined } = await this.api.getJoinedMembers(guildId)
    const data: NeutralResource[] = []
    for (const [userId, info] of Object.entries(joined ?? {})) {
      const user = await decodeUser(userId, guildId, this.decodeContext, {
        displayname: info.display_name,
        avatarUrl: info.avatar_url,
      })
      const role = this.rooms.roleOf(guildId, userId)
      data.push({
        user,
        nick: user.nick,
        ...(user.avatar ? { avatar: user.avatar } : {}),
        roles: [{ id: role, name: role }],
      })
    }
    return { data }
  }

  async kickGuildMember(guildId: string, userId: string, permanent?: boolean): Promise<void> {
    if (permanent) {
      await this.api.banUser(guildId, userId)
    } else {
      await this.api.kickUser(guildId, userId)
    }
  }

  async createReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    const { roomId } = parseChannel(channelId)
    const content: ReactionContent = {
      'm.relates_to': {
        rel_type: 'm.annotation',
        event_id: messageId,
        key: emoji,
      },
    }
    const res = await this.api.sendEvent(roomId, 'm.reaction', content)
    if (res.event_id) {
      this.rooms.trackReaction(res.event_id, {
        roomId,
        targetEventId: messageId,
        emoji,
        userId: this.selfId,
      })
    }
  }

  async deleteReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    const { roomId } = parseChannel(channelId)
    let reactionEventId = this.rooms.findReactionEventId(roomId, messageId, emoji, this.selfId)
    if (!reactionEventId) {
      const relations = await this.api.getRelations(roomId, messageId, 'm.annotation', 'm.reaction')
      const match = (relations.chunk ?? []).find((ev) => {
        if (ev.sender !== this.selfId) return false
        const rel = (ev.content as ReactionContent)?.['m.relates_to']
        return rel?.key === emoji
      })
      reactionEventId = match?.event_id
    }
    if (!reactionEventId) return
    await this.api.redactEvent(roomId, reactionEventId)
    this.rooms.untrackReaction(reactionEventId)
  }

  /** Accepts or declines a room invitation (`messageId` is the invited room ID). */
  async handleGuildRequest(messageId: string, approve: boolean, comment?: string): Promise<void> {
    if (approve) {
      await this.api.joinRoom(messageId)
    } else {
      await this.api.leaveRoom(messageId, comment)
    }
  }

  /** Accepts or declines a direct-room invitation (`messageId` is the invited room ID). */
  async handleFriendRequest(messageId: string, approve: boolean, comment?: string): Promise<void> {
    if (approve) {
      await this.api.joinRoom(messageId)
      const peer = this.rooms.directPeer(messageId)
      if (peer) await this.persistDirectRoom(peer, messageId)
    } else {
      await this.api.leaveRoom(messageId, comment)
    }
  }
}

function createInternal(api: MatrixApi): MatrixInternal {
  return {
    request: (method, path, options) => api.request(method, path, options),
    whoami: () => api.whoami(),
    getProfile: userId => api.getProfile(userId),
    sendEvent: (roomId, eventType, content) => api.sendEvent(roomId, eventType, content),
    redactEvent: (roomId, eventId, reason) => api.redactEvent(roomId, eventId, reason),
    getEvent: (roomId, eventId) => api.getEvent(roomId, eventId),
    getRoomMessages: (roomId, params) => api.getRoomMessages(roomId, params),
    getRelations: (roomId, eventId, relType, eventType, params) =>
      api.getRelations(roomId, eventId, relType, eventType, params),
    getJoinedRooms: () => api.getJoinedRooms(),
    getRoomState: roomId => api.getRoomState(roomId),
    getRoomStateEvent: (roomId, eventType, stateKey) => api.getRoomStateEvent(roomId, eventType, stateKey),
    getJoinedMembers: roomId => api.getJoinedMembers(roomId),
    createRoom: body => api.createRoom(body),
    joinRoom: roomIdOrAlias => api.joinRoom(roomIdOrAlias),
    leaveRoom: (roomId, reason) => api.leaveRoom(roomId, reason),
    inviteUser: (roomId, userId, reason) => api.inviteUser(roomId, userId, reason),
    kickUser: (roomId, userId, reason) => api.kickUser(roomId, userId, reason),
    banUser: (roomId, userId, reason) => api.banUser(roomId, userId, reason),
    unbanUser: (roomId, userId, reason) => api.unbanUser(roomId, userId, reason),
    getAccountData: (userId, type) => api.getAccountData(userId, type),
    setAccountData: (userId, type, content) => api.setAccountData(userId, type, content),
    uploadMedia: (data, contentType, filename) => api.uploadMedia(data, contentType, filename),
    downloadMedia: mxcUri => api.downloadMedia(mxcUri),
  }
}
