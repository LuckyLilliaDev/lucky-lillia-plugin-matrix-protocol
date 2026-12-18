import type {
  DirectAccountData,
  MatrixEvent,
  MemberContent,
  PowerLevelsContent,
  RoomAvatarContent,
  RoomNameContent,
  RoomSummary,
  StrippedStateEvent,
} from './types.js'

export interface CachedMember {
  displayname?: string
  avatarUrl?: string
}

export interface RoomInfo {
  id: string
  name?: string
  avatarMxc?: string
  prevBatch?: string
  heroes?: string[]
  members: Map<string, CachedMember>
  powerLevels?: PowerLevelsContent
}

export interface TrackedReaction {
  roomId: string
  targetEventId: string
  emoji: string
  userId: string
}

const MAX_TRACKED_REACTIONS = 5000

/**
 * In-memory room metadata, `m.direct` DM mapping, member display names, power levels,
 * and bounded reaction-event lookup table populated from `/sync` and API calls.
 */
export class RoomTracker {
  private readonly rooms = new Map<string, RoomInfo>()
  /** roomId -> peer userId for known direct-message rooms */
  private readonly directByRoom = new Map<string, string>()
  /** peer userId -> ordered list of DM roomIds (from `m.direct` account data) */
  private readonly directByUser = new Map<string, string[]>()
  /** reactionEventId -> details (so redactions map cleanly to `reaction-removed`) */
  private readonly reactionsByEvent = new Map<string, TrackedReaction>()
  /** `${roomId}\0${targetEventId}\0${emoji}\0${userId}` -> reactionEventId */
  private readonly reactionsByKey = new Map<string, string>()

  ensure(roomId: string): RoomInfo {
    let info = this.rooms.get(roomId)
    if (!info) {
      info = { id: roomId, members: new Map() }
      this.rooms.set(roomId, info)
    }
    return info
  }

  get(roomId: string): RoomInfo | undefined {
    return this.rooms.get(roomId)
  }

  deleteRoom(roomId: string) {
    this.rooms.delete(roomId)
  }

  isDirect(roomId: string): boolean {
    return this.directByRoom.has(roomId)
  }

  directPeer(roomId: string): string | undefined {
    return this.directByRoom.get(roomId)
  }

  directRoomsForUser(userId: string): string[] {
    return this.directByUser.get(userId) ?? []
  }

  exportDirectAccountData(): DirectAccountData {
    const out: DirectAccountData = {}
    for (const [userId, roomIds] of this.directByUser) {
      if (roomIds.length) out[userId] = [...roomIds]
    }
    return out
  }

  /** Replaces `m.direct` mappings from account_data while keeping rooms learned from invites. */
  applyDirectAccountData(content: DirectAccountData) {
    for (const [userId, roomIds] of Object.entries(content)) {
      if (!Array.isArray(roomIds)) continue
      const clean = roomIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      if (clean.length) {
        this.directByUser.set(userId, [...new Set(clean)])
        for (const roomId of clean) this.directByRoom.set(roomId, userId)
      }
    }
  }

  markDirect(peerUserId: string, roomId: string) {
    this.directByRoom.set(roomId, peerUserId)
    const list = this.directByUser.get(peerUserId) ?? []
    if (!list.includes(roomId)) {
      this.directByUser.set(peerUserId, [roomId, ...list])
    }
  }

  applySummary(roomId: string, summary?: RoomSummary) {
    if (!summary) return
    const info = this.ensure(roomId)
    if (Array.isArray(summary['m.heroes'])) info.heroes = summary['m.heroes']
  }

  setPrevBatch(roomId: string, prevBatch?: string) {
    if (!prevBatch) return
    this.ensure(roomId).prevBatch = prevBatch
  }

  applyStateEvent(roomId: string, event: Pick<MatrixEvent | StrippedStateEvent, 'type' | 'state_key' | 'sender' | 'content'>, selfId?: string) {
    const info = this.ensure(roomId)
    switch (event.type) {
      case 'm.room.name': {
        const name = (event.content as RoomNameContent).name
        if (typeof name === 'string') info.name = name || undefined
        break
      }
      case 'm.room.avatar': {
        const url = (event.content as RoomAvatarContent).url
        if (typeof url === 'string') info.avatarMxc = url || undefined
        break
      }
      case 'm.room.power_levels': {
        info.powerLevels = event.content as PowerLevelsContent
        break
      }
      case 'm.room.member': {
        const userId = event.state_key
        if (!userId) break
        const content = event.content as MemberContent
        if (content.membership === 'join' || content.membership === 'invite') {
          info.members.set(userId, {
            displayname: typeof content.displayname === 'string' && content.displayname ? content.displayname : undefined,
            avatarUrl: typeof content.avatar_url === 'string' && content.avatar_url ? content.avatar_url : undefined,
          })
        } else if (content.membership === 'leave' || content.membership === 'ban') {
          info.members.delete(userId)
        }
        if (content.is_direct === true && selfId) {
          const peer = userId === selfId ? event.sender : userId
          if (peer && peer !== selfId) this.markDirect(peer, roomId)
        }
        break
      }
    }
  }

  memberOf(roomId: string, userId: string): CachedMember | undefined {
    return this.rooms.get(roomId)?.members.get(userId)
  }

  /** Maps Matrix room power levels to Satori admin role names (`owner`, `admin`, `member`). */
  roleOf(roomId: string, userId: string): 'owner' | 'admin' | 'member' {
    const levels = this.rooms.get(roomId)?.powerLevels
    const power = levels?.users?.[userId] ?? levels?.users_default ?? 0
    if (power >= 100) return 'owner'
    if (power >= 50) return 'admin'
    return 'member'
  }

  trackReaction(reactionEventId: string, info: TrackedReaction) {
    if (this.reactionsByEvent.size >= MAX_TRACKED_REACTIONS) {
      const oldest = this.reactionsByEvent.keys().next()
      if (!oldest.done) this.untrackReaction(oldest.value)
    }
    this.reactionsByEvent.set(reactionEventId, info)
    this.reactionsByKey.set(reactionKey(info.roomId, info.targetEventId, info.emoji, info.userId), reactionEventId)
  }

  untrackReaction(reactionEventId: string): TrackedReaction | undefined {
    const existing = this.reactionsByEvent.get(reactionEventId)
    if (!existing) return undefined
    this.reactionsByEvent.delete(reactionEventId)
    const key = reactionKey(existing.roomId, existing.targetEventId, existing.emoji, existing.userId)
    if (this.reactionsByKey.get(key) === reactionEventId) this.reactionsByKey.delete(key)
    return existing
  }

  findReactionEventId(roomId: string, targetEventId: string, emoji: string, userId: string): string | undefined {
    return this.reactionsByKey.get(reactionKey(roomId, targetEventId, emoji, userId))
  }
}

function reactionKey(roomId: string, targetEventId: string, emoji: string, userId: string): string {
  return `${roomId}\0${targetEventId}\0${emoji}\0${userId}`
}
