import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { h } from '@luckylillia-dev/plugin-sdk'
import type { Http, NeutralResource } from '@luckylillia-dev/plugin-sdk'
import { fetchHttpFile, type MatrixApi } from './api.js'
import { localpartOf, matrixToUserUrl, parseMxcUri } from './ids.js'
import type { Mentions, RoomMessageContent } from './types.js'

export interface EncoderHost {
  api: MatrixApi
  http: Http
  selfId: string
  warn(message: string): void
}

/** Conservative per-event character limit to stay well under Matrix's 64 KB PDU limit */
const MAX_TEXT_CHARS = 16_000

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.txt': 'text/plain',
  '.json': 'application/json',
}

interface OutboundMedia {
  msgtype: 'm.image' | 'm.video' | 'm.audio' | 'm.file'
  element: h
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function plainText(elements: h[]): string {
  return elements.map(e => e.type === 'text' ? String(e.attrs.content ?? '') : plainText(e.children)).join('')
}

/**
 * Lightweight zero-dependency Markdown -> Matrix `org.matrix.custom.html` renderer
 * for `<markdown>` elements (used because the bot declares `'message.markdown'`).
 */
export function renderMarkdownToHtml(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let paragraph: string[] = []

  const flushParagraph = () => {
    if (paragraph.length) {
      out.push(paragraph.join('<br/>'))
      paragraph = []
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line)
    if (fence) {
      flushParagraph()
      const lang = fence[2]
      const codeLines: string[] = []
      while (++i < lines.length && !lines[i].trimStart().startsWith(fence[1])) {
        codeLines.push(lines[i])
      }
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : ''
      out.push(`<pre><code${cls}>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
      continue
    }
    if (!line.trim()) {
      flushParagraph()
      continue
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line)
    if (heading) {
      flushParagraph()
      const level = heading[1].length
      out.push(`<h${level}>${renderMarkdownInline(heading[2])}</h${level}>`)
      continue
    }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line)
    if (quote) {
      flushParagraph()
      const quoted = [renderMarkdownInline(quote[1])]
      while (i + 1 < lines.length) {
        const nextQuote = /^\s{0,3}>\s?(.*)$/.exec(lines[i + 1])
        if (!nextQuote) break
        i++
        quoted.push(renderMarkdownInline(nextQuote[1]))
      }
      out.push(`<blockquote>${quoted.join('<br/>')}</blockquote>`)
      continue
    }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line)
    if (ul) {
      flushParagraph()
      const items = [`<li>${renderMarkdownInline(ul[1])}</li>`]
      while (i + 1 < lines.length) {
        const nextItem = /^\s*[-*+]\s+(.*)$/.exec(lines[i + 1])
        if (!nextItem) break
        i++
        items.push(`<li>${renderMarkdownInline(nextItem[1])}</li>`)
      }
      out.push(`<ul>${items.join('')}</ul>`)
      continue
    }
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (ol) {
      flushParagraph()
      const items = [`<li>${renderMarkdownInline(ol[1])}</li>`]
      while (i + 1 < lines.length) {
        const nextItem = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i + 1])
        if (!nextItem) break
        i++
        items.push(`<li>${renderMarkdownInline(nextItem[1])}</li>`)
      }
      out.push(`<ol>${items.join('')}</ol>`)
      continue
    }
    paragraph.push(renderMarkdownInline(line))
  }
  flushParagraph()
  return out.join('\n')
}

const MD_INLINE = /\\([\\`*_{}[\]()#+\-.!~|<>])|`([^`]+)`|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*(?!\s)(.+?)\*|(?<![\w\\])_(?!\s)(.+?)_(?!\w)/g

function renderMarkdownInline(text: string): string {
  let out = ''
  let last = 0
  for (const m of text.matchAll(MD_INLINE)) {
    const idx = m.index!
    if (idx > last) out += escapeHtml(text.slice(last, idx))
    last = idx + m[0].length
    const [, escaped, code, imgAlt, imgHref, linkLabel, linkHref, bold1, bold2, del, italic1, italic2] = m
    if (escaped !== undefined) out += escapeHtml(escaped)
    else if (code !== undefined) out += `<code>${escapeHtml(code)}</code>`
    else if (imgHref !== undefined) out += `<a href="${escapeHtml(imgHref)}">${escapeHtml(imgAlt || imgHref)}</a>`
    else if (linkHref !== undefined) out += `<a href="${escapeHtml(linkHref)}">${renderMarkdownInline(linkLabel)}</a>`
    else if ((bold1 ?? bold2) !== undefined) out += `<b>${renderMarkdownInline(bold1 ?? bold2)}</b>`
    else if (del !== undefined) out += `<del>${renderMarkdownInline(del)}</del>`
    else out += `<i>${renderMarkdownInline(italic1 ?? italic2)}</i>`
  }
  if (last < text.length) out += escapeHtml(text.slice(last))
  return out
}

export interface EncodedTextPayload {
  body: string
  format?: 'org.matrix.custom.html'
  formatted_body?: string
  mentions?: Mentions
  replyTo?: string
}

/**
 * Encodes Satori elements into Matrix `m.room.message` events (`m.text` with optional
 * `org.matrix.custom.html`, `m.mentions`, `m.in_reply_to`, and media uploads).
 */
export class MessageEncoder {
  private plain = ''
  private html = ''
  private formatted = false
  private media: OutboundMedia[] = []
  private replyTo?: string
  private mentionUsers = new Set<string>()
  private mentionRoom = false
  private readonly results: NeutralResource[] = []

  constructor(
    private readonly host: EncoderHost,
    private readonly roomId: string,
    private readonly channelId: string,
  ) {}

  async send(elements: h[]): Promise<NeutralResource[]> {
    await this.render(elements)
    await this.flush()
    return this.results
  }

  /** Renders text-only elements for `editMessage` (`m.replace`) without sending. */
  async renderTextPayload(elements: h[]): Promise<EncodedTextPayload> {
    await this.render(elements)
    const body = this.plain.trim()
    const html = this.html.trim()
    const mentions = this.buildMentions()
    return {
      body,
      ...(this.formatted && html ? { format: 'org.matrix.custom.html', formatted_body: html } : {}),
      ...(mentions ? { mentions } : {}),
      ...(this.replyTo ? { replyTo: this.replyTo } : {}),
    }
  }

  private async render(elements: h[]) {
    for (const el of elements) await this.visit(el)
  }

  private async wrap(open: string, close: string, children: h[]) {
    this.formatted = true
    this.html += open
    await this.render(children)
    this.html += close
  }

  private async visit(element: h) {
    const { type, attrs, children } = element
    switch (type) {
      case 'text': {
        const text = String(attrs.content ?? '')
        this.plain += text
        this.html += escapeHtml(text).replace(/\n/g, '<br/>')
        return
      }
      case 'br':
        this.plain += '\n'
        this.html += '<br/>'
        this.formatted = true
        return
      case 'p':
        if (this.plain && !this.plain.endsWith('\n')) {
          this.plain += '\n'
          this.html += '<br/>'
          this.formatted = true
        }
        await this.render(children)
        this.plain += '\n'
        this.html += '<br/>'
        this.formatted = true
        return
      case 'b': case 'strong':
        return this.wrap('<b>', '</b>', children)
      case 'i': case 'em':
        return this.wrap('<i>', '</i>', children)
      case 'u': case 'ins':
        return this.wrap('<u>', '</u>', children)
      case 's': case 'del':
        return this.wrap('<del>', '</del>', children)
      case 'spl':
        return this.wrap('<span data-mx-spoiler>', '</span>', children)
      case 'code': {
        this.formatted = true
        if (attrs.content !== undefined) {
          const text = String(attrs.content)
          this.plain += text
          this.html += `<code>${escapeHtml(text)}</code>`
        } else {
          await this.wrap('<code>', '</code>', children)
        }
        return
      }
      case 'pre': {
        this.formatted = true
        const lang = typeof attrs.lang === 'string' && attrs.lang ? ` class="language-${escapeHtml(attrs.lang)}"` : ''
        const text = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        this.plain += text
        this.html += `<pre><code${lang}>${escapeHtml(text)}</code></pre>`
        return
      }
      case 'a': {
        const href = String(attrs.href ?? '')
        if (!href) return this.render(children)
        this.formatted = true
        const label = plainText(children)
        this.plain += label && label !== href ? `${label} (${href})` : href
        this.html += `<a href="${escapeHtml(href)}">`
        if (children.length) await this.renderHtmlOnly(children)
        else this.html += escapeHtml(href)
        this.html += '</a>'
        return
      }
      case 'at': {
        if (attrs.type === 'all' || attrs.type === 'here') {
          this.mentionRoom = true
          this.plain += '@room'
          this.html += '@room'
          return
        }
        const id = attrs.id ? String(attrs.id) : ''
        const name = attrs.name ? String(attrs.name) : ''
        if (id && id.startsWith('@') && id.includes(':')) {
          const display = name || localpartOf(id)
          this.mentionUsers.add(id)
          this.formatted = true
          this.plain += display
          this.html += `<a href="${escapeHtml(matrixToUserUrl(id))}">${escapeHtml(display)}</a>`
        } else if (name || id) {
          const text = `@${name || id}`
          this.plain += text
          this.html += escapeHtml(text)
        }
        return
      }
      case 'sharp': {
        const id = attrs.id ? String(attrs.id) : ''
        const name = attrs.name ? String(attrs.name) : ''
        const display = name || id
        if (id && (id.startsWith('#') || id.startsWith('!')) && id.includes(':')) {
          this.formatted = true
          this.plain += display
          this.html += `<a href="${escapeHtml(`https://matrix.to/#/${id}`)}">${escapeHtml(display)}</a>`
        } else if (display) {
          const text = display.startsWith('#') ? display : `#${display}`
          this.plain += text
          this.html += escapeHtml(text)
        }
        return
      }
      case 'quote': {
        if (attrs.id !== undefined && String(attrs.id).length > 0) {
          this.replyTo = String(attrs.id)
          return
        }
        this.formatted = true
        this.html += '<blockquote>'
        const before = this.plain.length
        await this.render(children)
        const added = this.plain.slice(before)
        this.plain = this.plain.slice(0, before) + added.split('\n').map(l => `> ${l}`).join('\n')
        this.html += '</blockquote>'
        return
      }
      case 'markdown': {
        const source = typeof attrs.content === 'string' ? attrs.content : plainText(children)
        if (!source) return
        this.formatted = true
        this.plain += source
        this.html += renderMarkdownToHtml(source)
        return
      }
      case 'img': case 'image':
        this.media.push({ msgtype: 'm.image', element })
        return
      case 'video':
        this.media.push({ msgtype: 'm.video', element })
        return
      case 'audio':
        this.media.push({ msgtype: 'm.audio', element })
        return
      case 'file':
        this.media.push({ msgtype: 'm.file', element })
        return
      case 'message':
        await this.flush()
        await this.render(children)
        await this.flush()
        return
      case 'author':
        return
      default:
        return this.render(children)
    }
  }

  /** Renders child elements into `this.html` only (used inside `<a>` where `this.plain` was already written). */
  private async renderHtmlOnly(elements: h[]) {
    const savedPlain = this.plain
    await this.render(elements)
    this.plain = savedPlain
  }

  private buildMentions(): Mentions | undefined {
    const userIds = [...this.mentionUsers]
    if (!userIds.length && !this.mentionRoom) return undefined
    return {
      ...(userIds.length ? { user_ids: userIds } : {}),
      ...(this.mentionRoom ? { room: true } : {}),
    }
  }

  private takeRelatesTo(): RoomMessageContent['m.relates_to'] | undefined {
    if (!this.replyTo) return undefined
    const eventId = this.replyTo
    this.replyTo = undefined
    return { 'm.in_reply_to': { event_id: eventId } }
  }

  private async flush() {
    const plain = this.plain.trim()
    const html = this.html.replace(/^(?:<br\/>)+|(?:<br\/>)+$/g, '').trim()
    const formatted = this.formatted
    const media = this.media
    const mentions = this.buildMentions()

    this.plain = ''
    this.html = ''
    this.formatted = false
    this.media = []
    this.mentionUsers.clear()
    this.mentionRoom = false

    if (!plain && !media.length) return

    if (plain) {
      await this.sendText(plain, formatted ? html : undefined, mentions)
    }

    for (const item of media) {
      await this.sendMedia(item)
    }
  }

  private async sendText(plain: string, html: string | undefined, mentions: Mentions | undefined) {
    const chunks = splitPlainText(plain, MAX_TEXT_CHARS)
    for (let i = 0; i < chunks.length; i++) {
      const relates = i === 0 ? this.takeRelatesTo() : undefined
      const content: RoomMessageContent = {
        msgtype: 'm.text',
        body: chunks[i],
        ...(chunks.length === 1 && html ? { format: 'org.matrix.custom.html', formatted_body: html } : {}),
        ...(mentions && i === 0 ? { 'm.mentions': mentions } : {}),
        ...(relates ? { 'm.relates_to': relates } : {}),
      }
      const res = await this.host.api.sendEvent(this.roomId, 'm.room.message', content)
      this.results.push({
        id: res.event_id,
        content: chunks[i],
        created_at: Date.now(),
        channel: { id: this.channelId },
      })
    }
  }

  private async sendMedia(item: OutboundMedia) {
    const { element, msgtype } = item
    const existingMxc = existingMxcOf(element)
    let mxcUri: string
    let filename: string
    let mimetype: string
    let size: number | undefined

    if (existingMxc) {
      mxcUri = existingMxc
      filename = String(element.attrs.title ?? element.attrs.filename ?? defaultFilename(msgtype))
      mimetype = String(element.attrs.mime ?? inferMime(filename, msgtype))
    } else {
      const loaded = await this.loadMedia(element, msgtype)
      const uploaded = await this.host.api.uploadMedia(loaded.data, loaded.mimetype, loaded.filename)
      mxcUri = uploaded.content_uri
      filename = loaded.filename
      mimetype = loaded.mimetype
      size = loaded.data.byteLength
    }

    const relates = this.takeRelatesTo()
    const content: RoomMessageContent = {
      msgtype,
      body: filename,
      filename,
      url: mxcUri,
      info: {
        mimetype,
        ...(size !== undefined ? { size } : {}),
      },
      ...(relates ? { 'm.relates_to': relates } : {}),
    }

    const res = await this.host.api.sendEvent(this.roomId, 'm.room.message', content)
    this.results.push({
      id: res.event_id,
      content: element.toString(),
      created_at: Date.now(),
      channel: { id: this.channelId },
    })
  }

  private async loadMedia(
    element: h,
    msgtype: OutboundMedia['msgtype'],
  ): Promise<{ data: Uint8Array; filename: string; mimetype: string }> {
    const src = String(element.attrs.src ?? element.attrs.url ?? '')
    const explicitName = String(element.attrs.title ?? element.attrs.filename ?? '')
    const explicitMime = typeof element.attrs.mime === 'string' ? element.attrs.mime : ''
    if (!src) throw new Error(`${element.type} 元素缺少 src`)

    if (src.startsWith('base64://')) {
      const data = new Uint8Array(Buffer.from(src.slice('base64://'.length), 'base64'))
      const filename = explicitName || defaultFilename(msgtype)
      return { data, filename, mimetype: explicitMime || inferMime(filename, msgtype) }
    }

    if (/^(https?|data):/i.test(src)) {
      const file = await fetchHttpFile(this.host.http, src)
      const filename = explicitName || file.filename || defaultFilename(msgtype)
      const mimetype = explicitMime || file.type || inferMime(filename, msgtype)
      return { data: new Uint8Array(file.data), filename, mimetype }
    }

    const local = src.startsWith('file:') ? fileURLToPath(src) : src
    const data = new Uint8Array(await readFile(local))
    const filename = explicitName || path.basename(local) || defaultFilename(msgtype)
    const mimetype = explicitMime || inferMime(filename, msgtype)
    return { data, filename, mimetype }
  }
}

/** Splits long plain text at line boundaries without exceeding `limit`. */
export function splitPlainText(text: string, limit = MAX_TEXT_CHARS): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut <= 0) cut = limit
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut === limit ? cut : cut + 1)
  }
  if (rest) chunks.push(rest)
  return chunks
}

function existingMxcOf(element: h): string | undefined {
  const fromAttr = element.attrs.matrixMxc
  if (typeof fromAttr === 'string' && parseMxcUri(fromAttr)) return fromAttr
  const src = element.attrs.src ?? element.attrs.url
  if (typeof src === 'string' && parseMxcUri(src)) return src
  return undefined
}

function defaultFilename(msgtype: OutboundMedia['msgtype']): string {
  switch (msgtype) {
    case 'm.image': return 'image.png'
    case 'm.video': return 'video.mp4'
    case 'm.audio': return 'audio.ogg'
    default: return 'file'
  }
}

function inferMime(filename: string, msgtype: OutboundMedia['msgtype']): string {
  const ext = path.extname(filename).toLowerCase()
  if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext]
  switch (msgtype) {
    case 'm.image': return 'image/png'
    case 'm.video': return 'video/mp4'
    case 'm.audio': return 'audio/ogg'
    default: return 'application/octet-stream'
  }
}
