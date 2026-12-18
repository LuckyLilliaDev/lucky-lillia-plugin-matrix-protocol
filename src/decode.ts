import { h } from '@luckylillia-dev/plugin-sdk'
import type { NeutralEvent, NeutralResource, NeutralUser } from '@luckylillia-dev/plugin-sdk'
import { localpartOf, parseMatrixToHref, privateChannel } from './ids.js'
import type { MediaStore } from './media.js'
import type { RoomTracker, TrackedReaction } from './rooms.js'
import type {
  MatrixEvent,
  MemberContent,
  ReactionContent,
  RedactionContent,
  RoomMessageContent,
  StickerContent,
  StrippedStateEvent,
} from './types.js'

/** What decoding needs to know of the bot and room state */
export interface DecodeContext {
  selfId: string
  displayName?: string
  rooms: RoomTracker
  media?: MediaStore
}

/** An event before the bot stamps it with sn, self_id, platform and login */
export type EventData = Partial<NeutralEvent> & { type: string }

/** Satori channel types */
export const CHANNEL_TEXT = 0
export const CHANNEL_DIRECT = 1

/** Builds a Satori NeutralUser from a Matrix user ID + optional cached displayname/avatar. */
export async function decodeUser(
  userId: string,
  roomId: string | undefined,
  ctx: DecodeContext,
  override?: { displayname?: string | null; avatarUrl?: string | null },
): Promise<NeutralUser> {
  const cached = roomId ? ctx.rooms.memberOf(roomId, userId) : undefined
  const local = localpartOf(userId)
  const nick = (override?.displayname ?? cached?.displayname) || local
  const mxc = override?.avatarUrl ?? cached?.avatarUrl
  const avatar = mxc ? await ctx.media?.url({ mxcUri: mxc }) : undefined
  return {
    id: userId,
    name: local,
    nick,
    ...(avatar ? { avatar } : {}),
    ...(userId === ctx.selfId ? { is_bot: true } : {}),
  }
}

/** Resolves Satori channel (and guild for non-DM rooms) from a Matrix room ID. */
export function placeOf(
  roomId: string,
  ctx: DecodeContext,
): { channel: NonNullable<NeutralEvent['channel']>; guild?: NonNullable<NeutralEvent['guild']> } {
  const info = ctx.rooms.get(roomId)
  if (ctx.rooms.isDirect(roomId)) {
    return {
      channel: {
        id: privateChannel(roomId),
        type: CHANNEL_DIRECT,
        ...(info?.name ? { name: info.name } : {}),
      },
    }
  }
  return {
    channel: {
      id: roomId,
      type: CHANNEL_TEXT,
      ...(info?.name ? { name: info.name } : {}),
    },
    guild: {
      id: roomId,
      ...(info?.name ? { name: info.name } : {}),
    },
  }
}

/** Strips Matrix rich-reply fallback lines (`> ...` followed by a blank line) from plain `body`. */
export function stripReplyFallback(body: string): string {
  const normalized = body.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (!lines.length || !lines[0].startsWith('>')) return body
  let i = 0
  while (i < lines.length && lines[i].startsWith('>')) i++
  // Per Matrix spec, a single empty line separates the fallback block from the actual reply
  if (i < lines.length && lines[i] === '') i++
  return lines.slice(i).join('\n')
}

/** Strips `<mx-reply>...</mx-reply>` from Matrix HTML `formatted_body`. */
export function stripMxReply(html: string): string {
  return html.replace(/<mx-reply\b[^>]*>[\s\S]*?<\/mx-reply>/gi, '')
}

export function unescapeHtml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower === 'amp') return '&'
    if (lower === 'lt') return '<'
    if (lower === 'gt') return '>'
    if (lower === 'quot') return '"'
    if (lower === 'apos') return "'"
    if (lower === 'nbsp') return ' '
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : full
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : full
    }
    return full
  })
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let match: RegExpExecArray | null
  while ((match = re.exec(raw))) {
    const key = match[1].toLowerCase()
    const val = match[2] ?? match[3] ?? match[4] ?? ''
    attrs[key] = unescapeHtml(val)
  }
  return attrs
}

interface HtmlFrame {
  tag: string
  attrs: Record<string, string>
  children: h[]
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'wbr', 'meta', 'link', 'input'])
const BLOCK_TAGS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr'])

/** Parses Matrix `org.matrix.custom.html` into Satori elements. */
export function decodeMatrixHtml(rawHtml: string, ctx: DecodeContext): h[] {
  const html = stripMxReply(rawHtml)
  const root: HtmlFrame = { tag: '#root', attrs: {}, children: [] }
  const stack: HtmlFrame[] = [root]

  const pushChild = (node: h) => {
    stack[stack.length - 1].children.push(node)
  }

  const closeFrame = (frame: HtmlFrame): h[] => {
    const { tag, attrs, children } = frame
    switch (tag) {
      case 'b': case 'strong':
        return children.length ? [h('b', {}, children)] : []
      case 'i': case 'em':
        return children.length ? [h('i', {}, children)] : []
      case 'u': case 'ins':
        return children.length ? [h('u', {}, children)] : []
      case 'del': case 's': case 'strike':
        return children.length ? [h('s', {}, children)] : []
      case 'span':
        if ('data-mx-spoiler' in attrs) {
          return children.length ? [h('spl', {}, children)] : []
        }
        return children
      case 'code': {
        // Inside <pre>, avoid double-wrapping if parent is <pre>
        if (stack[stack.length - 1]?.tag === 'pre') return children
        return children.length ? [h('code', {}, children)] : []
      }
      case 'pre':
        return children.length ? [h('pre', {}, children)] : []
      case 'blockquote':
        return children.length ? [h('quote', {}, children)] : []
      case 'a': {
        const href = attrs.href ?? ''
        const link = href ? parseMatrixToHref(href) : undefined
        const label = extractPlainText(children).trim()
        if (link?.kind === 'user') {
          const name = label.replace(/^@/, '') || localpartOf(link.target)
          return [h('at', { id: link.target, name })]
        }
        if (link?.kind === 'room') {
          return [h('sharp', { id: link.target, ...(label ? { name: label } : {}) })]
        }
        if (!href) return children
        return [h('a', { href }, children.length ? children : [h.text(href)])]
      }
      case 'p': case 'div': case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
      case 'li': case 'tr': {
        const out = [...children]
        if (out.length) out.push(h.text('\n'))
        return out
      }
      case 'mx-reply':
        return []
      default:
        return children
    }
  }

  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)(\s[^<>]*?)?(\/)?>|([^<]+)/g
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(html))) {
    const [, closeName, openName, rawAttrs, selfClose, text] = match
    if (text !== undefined) {
      const decoded = unescapeHtml(text)
      if (decoded) pushChild(h.text(decoded))
      continue
    }
    if (openName) {
      const tag = openName.toLowerCase()
      const attrs = rawAttrs ? parseAttributes(rawAttrs) : {}
      if (tag === 'br') {
        pushChild(h.text('\n'))
        continue
      }
      if (tag === 'hr') {
        pushChild(h.text('\n---\n'))
        continue
      }
      if (selfClose || VOID_TAGS.has(tag)) continue
      stack.push({ tag, attrs, children: [] })
      continue
    }
    if (closeName) {
      const tag = closeName.toLowerCase()
      let idx = -1
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tag) {
          idx = i
          break
        }
      }
      if (idx < 0) continue
      while (stack.length - 1 >= idx) {
        const frame = stack.pop()!
        const built = closeFrame(frame)
        for (const el of built) pushChild(el)
      }
    }
  }

  while (stack.length > 1) {
    const frame = stack.pop()!
    const built = closeFrame(frame)
    for (const el of built) pushChild(el)
  }

  // Trim trailing newline added by closing block tags
  const result = mergeAdjacentText(root.children)
  if (result.length) {
    const last = result[result.length - 1]
    if (last.type === 'text') {
      const trimmed = String(last.attrs.content ?? '').replace(/\n+$/, '')
      if (trimmed) result[result.length - 1] = h.text(trimmed)
      else result.pop()
    }
  }
  // Remove leading newline if block tags created one before content
  if (result.length && BLOCK_TAGS.size) {
    const first = result[0]
    if (first.type === 'text') {
      const trimmed = String(first.attrs.content ?? '').replace(/^\n+/, '')
      if (trimmed) result[0] = h.text(trimmed)
      else result.shift()
    }
  }

  return normalizeLeadingSelfMention(result, ctx)
}

/**
 * Element inserts `: ` right after a leading mention pill (`Bot: /cmd`), which would otherwise
 * prevent Satori's `Session.stripped` from stripping the bot mention cleanly.
 */
function normalizeLeadingSelfMention(elements: h[], ctx: DecodeContext): h[] {
  if (elements.length < 2) return elements
  const first = elements[0]
  const second = elements[1]
  if (first.type === 'at' && first.attrs.id === ctx.selfId && second.type === 'text') {
    const text = String(second.attrs.content ?? '')
    const stripped = text.replace(/^\s*[:：]\s*/, ' ')
    if (stripped !== text) {
      const next = elements.slice()
      next[1] = h.text(stripped)
      return next
    }
  }
  return elements
}

/** Decodes plain-text Matrix body + `m.mentions` into Satori elements. */
export function decodePlainText(
  rawBody: string,
  mentions: RoomMessageContent['m.mentions'] | undefined,
  ctx: DecodeContext,
): h[] {
  if (!rawBody) return []
  const mentionedUsers = new Set<string>(mentions?.user_ids ?? [])
  const mentionRoom = mentions?.room === true

  let body = rawBody
  const elements: h[] = []

  // Handle leading bot mention in plain text (e.g. "BotName: ping", "@bot:server ping", "@bot ping")
  if (mentionedUsers.has(ctx.selfId) || body.startsWith(ctx.selfId)) {
    const selfLocal = localpartOf(ctx.selfId)
    const names = [ctx.selfId, ctx.displayName, `@${selfLocal}`, selfLocal]
      .filter((v): v is string => Boolean(v && v.length > 0))
      .sort((a, b) => b.length - a.length)

    for (const candidate of names) {
      const re = new RegExp(`^${escapeRegExp(candidate)}(?:\\s*[:：,]?\\s+|\\s*$)`)
      const m = re.exec(body)
      if (m) {
        elements.push(h('at', { id: ctx.selfId, name: ctx.displayName || selfLocal }))
        body = body.slice(m[0].length)
        if (body) elements.push(h.text(' '))
        break
      }
    }
  }

  // Tokenize remaining body for verbatim MXIDs or `@room`
  const tokenTargets = new Set<string>(mentionedUsers)
  tokenTargets.add(ctx.selfId)
  const patterns = [...tokenTargets].map(escapeRegExp)
  if (mentionRoom) patterns.push(escapeRegExp('@room'))

  if (body && patterns.length) {
    const re = new RegExp(`(${patterns.join('|')})`, 'g')
    let last = 0
    for (const m of body.matchAll(re)) {
      const idx = m.index!
      if (idx > last) elements.push(h.text(body.slice(last, idx)))
      const token = m[1]
      if (token === '@room' && mentionRoom) {
        elements.push(h('at', { type: 'all' }))
      } else {
        const name = token === ctx.selfId ? (ctx.displayName || localpartOf(token)) : localpartOf(token)
        elements.push(h('at', { id: token, name }))
      }
      last = idx + token.length
    }
    if (last < body.length) elements.push(h.text(body.slice(last)))
  } else if (body) {
    elements.push(h.text(body))
  }

  // If m.mentions explicitly targeted selfId but text didn't contain the bot's name/MXID, still prepend <at>
  if (mentionedUsers.has(ctx.selfId) && !containsSelfMention(elements, ctx.selfId)) {
    elements.unshift(
      h('at', { id: ctx.selfId, name: ctx.displayName || localpartOf(ctx.selfId) }),
      ...(elements.length ? [h.text(' ')] : []),
    )
  }

  return mergeAdjacentText(elements)
}

function containsSelfMention(elements: h[], selfId: string): boolean {
  for (const el of elements) {
    if (el.type === 'at' && el.attrs.id === selfId) return true
    if (el.children.length && containsSelfMention(el.children, selfId)) return true
  }
  return false
}

function mergeAdjacentText(elements: h[]): h[] {
  const out: h[] = []
  for (const el of elements) {
    const prev = out[out.length - 1]
    if (el.type === 'text' && prev?.type === 'text') {
      out[out.length - 1] = h.text(String(prev.attrs.content ?? '') + String(el.attrs.content ?? ''))
    } else {
      out.push(el)
    }
  }
  return out
}

function extractPlainText(elements: h[]): string {
  return elements.map(e => e.type === 'text' ? String(e.attrs.content ?? '') : extractPlainText(e.children)).join('')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function decodeMediaElement(
  type: 'img' | 'video' | 'audio' | 'file',
  label: string,
  mxcUri: string | undefined,
  filename: string | undefined,
  info: { mimetype?: string; size?: number } | undefined,
  ctx: DecodeContext,
): Promise<h> {
  if (!mxcUri) return h.text(`[${label}${filename ? ' ' + filename : ''}]`)
  const src = await ctx.media?.url({
    mxcUri,
    filename,
    mimetype: info?.mimetype,
    size: info?.size,
  })
  if (!src) return h.text(`[${label}${filename ? ' ' + filename : ''}]`)
  return h(type, {
    src,
    matrixMxc: mxcUri,
    ...(filename ? { title: filename } : {}),
    ...(info?.mimetype ? { mime: info.mimetype } : {}),
  })
}

/** Decodes an `m.room.message` or `m.sticker` content payload into Satori elements. */
export async function decodeContentElements(
  eventType: string,
  content: RoomMessageContent | StickerContent,
  ctx: DecodeContext,
  replyToEventId?: string,
): Promise<h[]> {
  const elements: h[] = []

  // Quote MUST come first so Satori's Session.stripped recognizes <quote> followed by <at id="selfId"/>
  if (replyToEventId) {
    elements.push(h('quote', { id: replyToEventId }))
  }

  if (eventType === 'm.sticker') {
    const sticker = content as StickerContent
    elements.push(await decodeMediaElement('img', '贴纸', sticker.url, sticker.body || 'sticker', sticker.info, ctx))
    return elements
  }

  const msg = content as RoomMessageContent
  const msgtype = msg.msgtype
  const mentions = msg['m.mentions']

  const mediaMap: Record<string, readonly ['img' | 'video' | 'audio' | 'file', string]> = {
    'm.image': ['img', '图片'],
    'm.video': ['video', '视频'],
    'm.audio': ['audio', '音频'],
    'm.file': ['file', '文件'],
  }
  const mediaSpec = mediaMap[msgtype]
  if (mediaSpec) {
    const [elType, label] = mediaSpec
    const filename = typeof msg.filename === 'string' && msg.filename ? msg.filename : msg.body
    // MSC2530 media caption: body differs from filename
    const hasCaption = typeof msg.filename === 'string' && msg.filename.length > 0 && msg.body && msg.body !== msg.filename
    if (hasCaption) {
      const captionEls = msg.format === 'org.matrix.custom.html' && typeof msg.formatted_body === 'string'
        ? decodeMatrixHtml(msg.formatted_body, ctx)
        : decodePlainText(replyToEventId ? stripReplyFallback(msg.body) : msg.body, mentions, ctx)
      elements.push(...captionEls)
      if (captionEls.length) elements.push(h.text(' '))
    }
    elements.push(await decodeMediaElement(elType, label, msg.url, filename, msg.info, ctx))
    return elements
  }

  if (msgtype === 'm.location') {
    const desc = msg.body || msg.geo_uri || ''
    elements.push(h.text(`[位置${desc ? ' ' + desc : ''}]`))
    return elements
  }

  let bodyElements: h[]
  if (msg.format === 'org.matrix.custom.html' && typeof msg.formatted_body === 'string') {
    bodyElements = decodeMatrixHtml(msg.formatted_body, ctx)
    // Ensure explicit m.mentions for bot are preserved even if HTML lacked a matrix.to link
    if (mentions?.user_ids?.includes(ctx.selfId) && !containsSelfMention(bodyElements, ctx.selfId)) {
      bodyElements.unshift(
        h('at', { id: ctx.selfId, name: ctx.displayName || localpartOf(ctx.selfId) }),
        ...(bodyElements.length ? [h.text(' ')] : []),
      )
    }
    if (mentions?.room && !bodyElements.some(e => e.type === 'at' && e.attrs.type === 'all')) {
      bodyElements = replaceRoomMentionInHtmlElements(bodyElements)
    }
  } else {
    const rawBody = typeof msg.body === 'string' ? msg.body : ''
    const plain = replyToEventId ? stripReplyFallback(rawBody) : rawBody
    bodyElements = decodePlainText(plain, mentions, ctx)
  }

  elements.push(...bodyElements)
  return elements
}

function replaceRoomMentionInHtmlElements(elements: h[]): h[] {
  const out: h[] = []
  for (const el of elements) {
    if (el.type === 'text') {
      const text = String(el.attrs.content ?? '')
      if (text.includes('@room')) {
        const parts = text.split('@room')
        parts.forEach((part, idx) => {
          if (part) out.push(h.text(part))
          if (idx < parts.length - 1) out.push(h('at', { type: 'all' }))
        })
        continue
      }
    }
    out.push(el)
  }
  return out
}

/** Decodes a Matrix timeline event (`m.room.message` or `m.sticker`) into a NeutralResource. */
export async function decodeMessageResource(
  roomId: string,
  event: MatrixEvent,
  ctx: DecodeContext,
): Promise<{ resource: NeutralResource; isEdit: boolean; targetId: string }> {
  const content = event.content as RoomMessageContent
  const rel = content['m.relates_to']
  const isEdit = event.type === 'm.room.message' && rel?.rel_type === 'm.replace' && Boolean(rel.event_id)
  const targetId = isEdit ? rel!.event_id! : event.event_id
  const effective = (isEdit && content['m.new_content'] ? content['m.new_content'] : content) as RoomMessageContent
  const replyEventId = !isEdit ? rel?.['m.in_reply_to']?.event_id : effective['m.relates_to']?.['m.in_reply_to']?.event_id

  const elements = await decodeContentElements(event.type, effective, ctx, replyEventId)
  const user = await decodeUser(event.sender, roomId, ctx)
  const where = placeOf(roomId, ctx)

  const resource: NeutralResource = {
    id: targetId,
    content: elements.join(''),
    created_at: event.origin_server_ts,
    user,
    channel: where.channel,
    ...(where.guild ? { guild: where.guild } : {}),
    ...(replyEventId ? { quote: { id: replyEventId } } : {}),
  }

  return { resource, isEdit, targetId }
}

/** Decodes `m.room.message` / `m.sticker` into `message-created` or `message-updated`. */
export async function decodeMessageEvent(
  roomId: string,
  event: MatrixEvent,
  ctx: DecodeContext,
): Promise<EventData | undefined> {
  // Redacted messages carry empty content
  if (!event.content || Object.keys(event.content).length === 0) return undefined
  const { resource, isEdit } = await decodeMessageResource(roomId, event, ctx)
  const where = placeOf(roomId, ctx)
  const user = resource.user as NeutralUser
  const role = where.guild ? ctx.rooms.roleOf(roomId, event.sender) : undefined

  return {
    type: isEdit ? 'message-updated' : 'message-created',
    ...where,
    user,
    ...(where.guild ? { member: { user, nick: user.nick, roles: [{ id: role!, name: role! }] } } : {}),
    message: {
      id: resource.id,
      content: resource.content,
      created_at: resource.created_at,
      ...(resource.quote ? { quote: resource.quote } : {}),
    },
    timestamp: event.origin_server_ts,
  }
}

/** Decodes `m.reaction` into `reaction-added` and records it in `RoomTracker`. */
export async function decodeReactionEvent(
  roomId: string,
  event: MatrixEvent,
  ctx: DecodeContext,
): Promise<EventData | undefined> {
  const rel = (event.content as ReactionContent)?.['m.relates_to']
  if (!rel || rel.rel_type !== 'm.annotation' || !rel.event_id || !rel.key) return undefined
  ctx.rooms.trackReaction(event.event_id, {
    roomId,
    targetEventId: rel.event_id,
    emoji: rel.key,
    userId: event.sender,
  })
  const where = placeOf(roomId, ctx)
  const user = await decodeUser(event.sender, roomId, ctx)
  return {
    type: 'reaction-added',
    ...where,
    user,
    message: { id: rel.event_id },
    emoji: { id: rel.key, name: rel.key },
    timestamp: event.origin_server_ts,
  }
}

/** Decodes `m.room.redaction` into `reaction-removed` (if known reaction) or `message-deleted`. */
export async function decodeRedactionEvent(
  roomId: string,
  event: MatrixEvent,
  ctx: DecodeContext,
): Promise<EventData | undefined> {
  const redacts = event.redacts ?? (event.content as RedactionContent)?.redacts
  if (!redacts) return undefined
  const where = placeOf(roomId, ctx)
  const operator = await decodeUser(event.sender, roomId, ctx)
  const tracked: TrackedReaction | undefined = ctx.rooms.untrackReaction(redacts)
  if (tracked) {
    const reactor = tracked.userId === event.sender
      ? operator
      : await decodeUser(tracked.userId, roomId, ctx)
    return {
      type: 'reaction-removed',
      ...where,
      user: reactor,
      operator,
      message: { id: tracked.targetEventId },
      emoji: { id: tracked.emoji, name: tracked.emoji },
      timestamp: event.origin_server_ts,
    }
  }
  return {
    type: 'message-deleted',
    ...where,
    user: operator,
    operator,
    message: { id: redacts },
    timestamp: event.origin_server_ts,
  }
}

/** Decodes `m.room.member` timeline events into guild / member join & leave events. */
export async function decodeMemberEvent(
  roomId: string,
  event: MatrixEvent,
  ctx: DecodeContext,
): Promise<EventData | undefined> {
  const targetId = event.state_key
  if (!targetId) return undefined
  const content = event.content as MemberContent
  const prev = (event.unsigned?.prev_content as Partial<MemberContent> | undefined)?.membership
  const curr = content.membership

  // Direct rooms don't map to guilds
  if (ctx.rooms.isDirect(roomId)) return undefined
  const where = placeOf(roomId, ctx)
  const operator = await decodeUser(event.sender, roomId, ctx)

  if (targetId === ctx.selfId) {
    if (curr === 'join' && prev !== 'join') {
      return { type: 'guild-added', ...where, operator, timestamp: event.origin_server_ts }
    }
    if ((curr === 'leave' || curr === 'ban') && prev === 'join') {
      return { type: 'guild-removed', ...where, operator, timestamp: event.origin_server_ts }
    }
    return undefined
  }

  const user = await decodeUser(targetId, roomId, ctx, {
    displayname: content.displayname,
    avatarUrl: content.avatar_url,
  })
  const role = ctx.rooms.roleOf(roomId, targetId)
  const member = { user, nick: user.nick, roles: [{ id: role, name: role }] }

  if (curr === 'join' && prev !== 'join') {
    return {
      type: 'guild-member-added',
      ...where,
      user,
      member,
      ...(event.sender !== targetId ? { operator } : {}),
      timestamp: event.origin_server_ts,
    }
  }
  if ((curr === 'leave' || curr === 'ban') && (prev === 'join' || prev === undefined)) {
    return {
      type: 'guild-member-removed',
      ...where,
      user,
      member,
      ...(event.sender !== targetId ? { operator } : {}),
      timestamp: event.origin_server_ts,
    }
  }
  return undefined
}

export interface ParsedInvite {
  roomId: string
  inviterId?: string
  roomName?: string
  isDirect: boolean
}

export function parseInviteState(roomId: string, events: StrippedStateEvent[], selfId: string): ParsedInvite {
  let inviterId: string | undefined
  let roomName: string | undefined
  let isDirect = false

  for (const ev of events) {
    if (ev.type === 'm.room.name' && typeof ev.content?.name === 'string' && ev.content.name) {
      roomName = ev.content.name
    } else if (ev.type === 'm.room.member' && ev.state_key === selfId) {
      inviterId = ev.sender
      if (ev.content?.is_direct === true) isDirect = true
    }
  }
  return { roomId, inviterId, roomName, isDirect }
}

/** Decodes an unaccepted room invite into `friend-request` (DM) or `guild-request` (group room). */
export async function decodeInviteEvent(invite: ParsedInvite, ctx: DecodeContext): Promise<EventData> {
  const user = invite.inviterId
    ? await decodeUser(invite.inviterId, invite.roomId, ctx)
    : undefined

  if (invite.isDirect) {
    return {
      type: 'friend-request',
      channel: { id: privateChannel(invite.roomId), type: CHANNEL_DIRECT },
      ...(user ? { user } : {}),
      message: { id: invite.roomId, content: '' },
      timestamp: Date.now(),
    }
  }

  return {
    type: 'guild-request',
    guild: { id: invite.roomId, ...(invite.roomName ? { name: invite.roomName } : {}) },
    channel: { id: invite.roomId, type: CHANNEL_TEXT, ...(invite.roomName ? { name: invite.roomName } : {}) },
    ...(user ? { user } : {}),
    message: { id: invite.roomId, content: '' },
    timestamp: Date.now(),
  }
}
