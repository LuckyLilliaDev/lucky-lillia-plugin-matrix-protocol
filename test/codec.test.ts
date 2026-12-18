import { describe, expect, it } from 'vitest'
import { h } from '@luckylillia-dev/plugin-sdk'
import {
  decodeContentElements,
  decodeMatrixHtml,
  decodeMemberEvent,
  decodeMessageEvent,
  decodePlainText,
  decodeReactionEvent,
  decodeRedactionEvent,
  stripMxReply,
  stripReplyFallback,
  type DecodeContext,
} from '../src/decode.js'
import { escapeHtml, MessageEncoder, renderMarkdownToHtml, splitPlainText } from '../src/encode.js'
import { localpartOf, parseChannel, parseMatrixToHref, parseMxcUri, privateChannel } from '../src/ids.js'
import { RoomTracker } from '../src/rooms.js'
import type { MatrixEvent } from '../src/types.js'

const BOT_ID = '@llbot:example.org'
const ALICE = '@alice:example.org'
const GROUP = '!room1:example.org'
const DM = '!dm1:example.org'

function makeDecodeCtx(): DecodeContext {
  const rooms = new RoomTracker()
  rooms.ensure(GROUP).name = '测试群'
  rooms.ensure(GROUP).powerLevels = { users: { [ALICE]: 100 }, users_default: 0 }
  rooms.applyDirectAccountData({ [ALICE]: [DM] })
  return { selfId: BOT_ID, displayName: 'Lillia', rooms }
}

describe('ids & URI helpers', () => {
  it('parses channel IDs and localparts', () => {
    expect(privateChannel(DM)).toBe(`private:${DM}`)
    expect(parseChannel(`private:${DM}`)).toEqual({ roomId: DM, isDirect: true })
    expect(parseChannel(GROUP)).toEqual({ roomId: GROUP, isDirect: false })
    expect(localpartOf('@alice:matrix.org')).toBe('alice')
  })

  it('parses valid mxc:// URIs and rejects malformed/traversal inputs', () => {
    expect(parseMxcUri('mxc://matrix.org/AbCd1234')).toEqual({ serverName: 'matrix.org', mediaId: 'AbCd1234' })
    expect(parseMxcUri('mxc://example.org:8448/xyz')).toEqual({ serverName: 'example.org:8448', mediaId: 'xyz' })
    expect(parseMxcUri('https://matrix.org/a/b')).toBeUndefined()
    expect(parseMxcUri('mxc://matrix.org/..')).toBeUndefined()
    expect(parseMxcUri('mxc://../abc')).toBeUndefined()
    expect(parseMxcUri('mxc://matrix.org/a/b')).toBeUndefined()
  })

  it('parses matrix.to user and room links while keeping event permalinks as links', () => {
    expect(parseMatrixToHref('https://matrix.to/#/@alice:example.org')).toEqual({ kind: 'user', target: ALICE })
    expect(parseMatrixToHref('https://matrix.to/#/%40alice%3Aexample.org?via=example.org')).toEqual({ kind: 'user', target: ALICE })
    expect(parseMatrixToHref('https://matrix.to/#/#general:example.org')).toEqual({ kind: 'room', target: '#general:example.org' })
    expect(parseMatrixToHref('https://matrix.to/#/!room1:example.org/$event1')).toBeUndefined()
  })
})

describe('Matrix -> Satori decoding', () => {
  it('strips Matrix rich-reply fallback lines and <mx-reply> blocks', () => {
    const plain = '> <@alice:example.org> hello\n> second line\n\nactual reply'
    expect(stripReplyFallback(plain)).toBe('actual reply')
    expect(stripReplyFallback('normal message')).toBe('normal message')
    expect(stripMxReply('<mx-reply><blockquote>quoted</blockquote></mx-reply><b>reply</b>')).toBe('<b>reply</b>')
  })

  it('decodes org.matrix.custom.html formatting, spoilers, links, and matrix.to mentions', () => {
    const ctx = makeDecodeCtx()
    const html = `<a href="https://matrix.to/#/${BOT_ID}">Lillia</a>: <b>bold</b> <i>italic</i> <u>under</u> <del>strike</del> <span data-mx-spoiler>secret</span> <code>x=1</code> <a href="https://example.com">site</a>`
    const elements = decodeMatrixHtml(html, ctx)
    expect(elements.join('')).toBe(
      `<at id="${BOT_ID}" name="Lillia"/> <b>bold</b> <i>italic</i> <u>under</u> <s>strike</s> <spl>secret</spl> <code>x=1</code> <a href="https://example.com">site</a>`,
    )
  })

  it('places <quote> first and strips reply fallback before decoding bot @mention', async () => {
    const ctx = makeDecodeCtx()
    const elements = await decodeContentElements(
      'm.room.message',
      {
        msgtype: 'm.text',
        body: '> <@alice:example.org> original\n\nLillia: ping',
        format: 'org.matrix.custom.html',
        formatted_body: `<mx-reply><blockquote>original</blockquote></mx-reply><a href="https://matrix.to/#/${BOT_ID}">Lillia</a>: ping`,
        'm.mentions': { user_ids: [BOT_ID] },
        'm.relates_to': { 'm.in_reply_to': { event_id: '$orig1' } },
      },
      ctx,
      '$orig1',
    )
    expect(elements.join('')).toBe(`<quote id="$orig1"/><at id="${BOT_ID}" name="Lillia"/> ping`)
  })

  it('decodes plain-text m.mentions for bot and @room', () => {
    const ctx = makeDecodeCtx()
    expect(decodePlainText('Lillia: help', { user_ids: [BOT_ID] }, ctx).join('')).toBe(
      `<at id="${BOT_ID}" name="Lillia"/> help`,
    )
    expect(decodePlainText('hello everyone', { user_ids: [BOT_ID] }, ctx).join('')).toBe(
      `<at id="${BOT_ID}" name="Lillia"/> hello everyone`,
    )
    expect(decodePlainText('attention @room!', { room: true }, ctx).join('')).toBe(
      'attention <at type="all"/>!',
    )
  })

  it('decodes m.replace edits as message-updated with target event ID', async () => {
    const ctx = makeDecodeCtx()
    const event: MatrixEvent = {
      event_id: '$edit1',
      type: 'm.room.message',
      sender: ALICE,
      origin_server_ts: Date.now(),
      content: {
        msgtype: 'm.text',
        body: '* updated text',
        'm.new_content': {
          msgtype: 'm.text',
          body: 'updated text',
          format: 'org.matrix.custom.html',
          formatted_body: '<b>updated</b> text',
        },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$orig2' },
      },
    }
    const decoded = await decodeMessageEvent(GROUP, event, ctx)
    expect(decoded).toMatchObject({
      type: 'message-updated',
      channel: { id: GROUP, type: 0 },
      guild: { id: GROUP, name: '测试群' },
      message: { id: '$orig2', content: '<b>updated</b> text' },
    })
  })

  it('decodes reactions and redactions (distinguishing reaction-removed vs message-deleted)', async () => {
    const ctx = makeDecodeCtx()
    const reactionEv: MatrixEvent = {
      event_id: '$react1',
      type: 'm.reaction',
      sender: ALICE,
      origin_server_ts: Date.now(),
      content: {
        'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg1', key: '👍' },
      },
    }
    const added = await decodeReactionEvent(GROUP, reactionEv, ctx)
    expect(added).toMatchObject({
      type: 'reaction-added',
      message: { id: '$msg1' },
      emoji: { id: '👍', name: '👍' },
    })

    const redactReaction: MatrixEvent = {
      event_id: '$red1',
      type: 'm.room.redaction',
      sender: ALICE,
      origin_server_ts: Date.now(),
      redacts: '$react1',
      content: {},
    }
    const removed = await decodeRedactionEvent(GROUP, redactReaction, ctx)
    expect(removed).toMatchObject({
      type: 'reaction-removed',
      message: { id: '$msg1' },
      emoji: { id: '👍', name: '👍' },
    })

    const redactMsg: MatrixEvent = {
      event_id: '$red2',
      type: 'm.room.redaction',
      sender: ALICE,
      origin_server_ts: Date.now(),
      redacts: '$msg1',
      content: {},
    }
    const deleted = await decodeRedactionEvent(GROUP, redactMsg, ctx)
    expect(deleted).toMatchObject({
      type: 'message-deleted',
      message: { id: '$msg1' },
    })
  })

  it('decodes member join/leave in groups and ignores member changes in DMs', async () => {
    const ctx = makeDecodeCtx()
    const joinEv: MatrixEvent = {
      event_id: '$mem1',
      type: 'm.room.member',
      sender: '@bob:example.org',
      state_key: '@bob:example.org',
      origin_server_ts: Date.now(),
      content: { membership: 'join', displayname: 'Bob' },
      unsigned: { prev_content: { membership: 'invite' } },
    }
    expect(await decodeMemberEvent(GROUP, joinEv, ctx)).toMatchObject({
      type: 'guild-member-added',
      guild: { id: GROUP },
      user: { id: '@bob:example.org', nick: 'Bob' },
    })
    expect(await decodeMemberEvent(DM, joinEv, ctx)).toBeUndefined()
  })

  it('shows media placeholders when MediaStore is disabled', async () => {
    const ctx = makeDecodeCtx()
    const els = await decodeContentElements('m.room.message', {
      msgtype: 'm.image',
      body: 'photo caption',
      filename: 'cat.png',
      url: 'mxc://example.org/cat1',
    }, ctx)
    expect(els.join('')).toBe('photo caption [图片 cat.png]')
  })
})

describe('Satori -> Matrix encoding helpers', () => {
  it('escapes HTML, renders Markdown to Matrix HTML, and splits long text at line breaks', () => {
    expect(escapeHtml('<b>&"')).toBe('&lt;b&gt;&amp;&quot;')
    const html = renderMarkdownToHtml('# Title\n**bold** *em* ~~del~~ `code` [link](https://example.com)')
    expect(html).toContain('<h1>Title</h1>')
    expect(html).toContain('<b>bold</b>')
    expect(html).toContain('<i>em</i>')
    expect(html).toContain('<del>del</del>')
    expect(html).toContain('<code>code</code>')
    expect(html).toContain('<a href="https://example.com">link</a>')
    expect(splitPlainText('aaaaaa\nbbbbbb', 10)).toEqual(['aaaaaa', 'bbbbbb'])
  })

  it('encodes formatted elements, spoilers, mentions, quotes, and markdown via MessageEncoder', async () => {
    const sent: Array<{ roomId: string; type: string; content: Record<string, unknown> }> = []
    const host = {
      api: {
        async sendEvent(roomId: string, type: string, content: Record<string, unknown>) {
          sent.push({ roomId, type, content })
          return { event_id: `$e${sent.length}` }
        },
      } as any,
      http: {} as any,
      selfId: BOT_ID,
      warn: () => {},
    }

    const encoder = new MessageEncoder(host, GROUP, GROUP)
    const elements = h.normalize([
      h('quote', { id: '$q1' }),
      h('at', { id: ALICE, name: 'Alice' }),
      ' ',
      h('b', {}, 'bold'),
      ' ',
      h('del', {}, 'old'),
      ' ',
      h('spl', {}, 'hidden'),
      ' ',
      h('code', {}, 'x'),
    ])
    const res = await encoder.send(elements)
    expect(res).toHaveLength(1)
    expect(sent[0].content).toMatchObject({
      msgtype: 'm.text',
      format: 'org.matrix.custom.html',
      'm.mentions': { user_ids: [ALICE] },
      'm.relates_to': { 'm.in_reply_to': { event_id: '$q1' } },
    })
    expect(sent[0].content.formatted_body).toBe(
      `<a href="https://matrix.to/#/${ALICE}">Alice</a> <b>bold</b> <del>old</del> <span data-mx-spoiler>hidden</span> <code>x</code>`,
    )
  })
})
