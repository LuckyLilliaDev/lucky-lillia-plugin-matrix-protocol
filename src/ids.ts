import { createHash } from 'node:crypto'

/**
 * Channel and Matrix identifier helpers.
 *
 * Channel ID conventions:
 * - Direct message room: `private:<roomId>` (`Channel.Type.DIRECT = 1`, no guild)
 * - Group room: `<roomId>` (`Channel.Type.TEXT = 0`, `guild.id = <roomId>`)
 *
 * Message IDs are Matrix event IDs (`$...`).
 */

export const PRIVATE_PREFIX = 'private:'

export interface ChannelTarget {
  roomId: string
  isDirect: boolean
}

export function privateChannel(roomId: string): string {
  return roomId.startsWith(PRIVATE_PREFIX) ? roomId : PRIVATE_PREFIX + roomId
}

export function isPrivateChannel(channelId: string): boolean {
  return channelId.startsWith(PRIVATE_PREFIX)
}

export function parseChannel(channelId: string): ChannelTarget {
  if (channelId.startsWith(PRIVATE_PREFIX)) {
    return { roomId: channelId.slice(PRIVATE_PREFIX.length), isDirect: true }
  }
  return { roomId: channelId, isDirect: false }
}

export function localpartOf(userId: string): string {
  if (!userId.startsWith('@')) return userId
  const colon = userId.indexOf(':')
  return colon > 1 ? userId.slice(1, colon) : userId.slice(1)
}

export interface ParsedMxcUri {
  serverName: string
  mediaId: string
}

/** Parses `mxc://<serverName>/<mediaId>`, rejecting malformed or path-traversal URIs. */
export function parseMxcUri(uri: string): ParsedMxcUri | undefined {
  if (typeof uri !== 'string' || !uri.startsWith('mxc://')) return undefined
  const rest = uri.slice('mxc://'.length)
  const slash = rest.indexOf('/')
  if (slash <= 0 || slash === rest.length - 1) return undefined
  const serverName = rest.slice(0, slash)
  const mediaId = rest.slice(slash + 1).split(/[?#]/)[0]
  if (!serverName || !mediaId || mediaId.includes('/')) return undefined
  if (serverName === '.' || serverName === '..' || mediaId === '.' || mediaId === '..') return undefined
  return { serverName, mediaId }
}

export function matrixToUserUrl(userId: string): string {
  return `https://matrix.to/#/${userId}`
}

export interface MatrixToLink {
  kind: 'user' | 'room'
  target: string
}

/**
 * Returns a filesystem-safe bot storage key (`matrix:<safe>-<hash>`).
 * Needed on Windows because Matrix user IDs contain `:` and `ctx.storage.dir('bot', sid)`
 * only replaces the first `:`.
 */
export function botStorageKey(userId: string): string {
  const safe = userId.replace(/[^a-zA-Z0-9._@-]/g, '_')
  const hash = createHash('sha256').update(userId).digest('hex').slice(0, 8)
  return `matrix:${safe}-${hash}`
}

/** Parses `https://matrix.to/#/@user:server` or `https://matrix.to/#/#alias:server` / `!room:server`. */
export function parseMatrixToHref(href: string): MatrixToLink | undefined {
  const match = /^https?:\/\/matrix\.to\/#\/([^?]+)/i.exec(href.trim())
  if (!match) return undefined
  let target: string
  try {
    target = decodeURIComponent(match[1])
  } catch {
    target = match[1]
  }
  // Event permalink like !room:server/$event is a regular link, not a bare room/user mention
  if (target.includes('/')) return undefined
  if (target.startsWith('@') && target.includes(':')) {
    return { kind: 'user', target }
  }
  if ((target.startsWith('#') || target.startsWith('!')) && target.includes(':')) {
    return { kind: 'room', target }
  }
  return undefined
}
