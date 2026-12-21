import { randomUUID } from 'node:crypto'
import type { Http } from '@luckylillia-dev/plugin-sdk'
import { parseMxcUri } from './ids.js'

export interface FetchedFile {
  data: ArrayBuffer
  type: string
  filename: string
}

export async function fetchHttpFile(http: Http, url: string, signal?: AbortSignal): Promise<FetchedFile> {
  const response = await http(url, { method: 'GET', signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  const type = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  let filename = ''
  const cd = response.headers.get('content-disposition')
  if (cd) {
    const utf8 = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(cd)
    const plain = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd)
    filename = utf8 ? decodeURIComponent(utf8[1]) : (plain?.[1]?.trim() ?? '')
  }
  if (!filename && !url.startsWith('data:')) {
    try {
      const seg = new URL(url).pathname.split('/').pop() ?? ''
      filename = decodeURIComponent(seg)
    } catch {}
  }
  const data = await response.arrayBuffer()
  return { data, type, filename }
}
import type {
  CreateRoomRequest,
  CreateRoomResponse,
  DownloadedMedia,
  EventRelationsResponse,
  JoinedMembersResponse,
  JoinedRoomsResponse,
  MatrixErrorBody,
  MatrixEvent,
  ProfileResponse,
  RelationsParams,
  RoomMessagesParams,
  RoomMessagesResponse,
  SendEventResponse,
  SyncParams,
  SyncResponse,
  UploadMediaResponse,
  WhoAmIResponse,
} from './types.js'

/** What the Matrix Client-Server API answered on a non-2xx response */
export class MatrixError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly errcode: string,
    readonly error: string,
    readonly retryAfterMs?: number,
  ) {
    super(`Matrix ${method} ${path} 失败 (${status}${errcode ? ` ${errcode}` : ''}): ${error}`)
    this.name = 'MatrixError'
  }

  /** Invalid or revoked access token (safe signal to stop polling) */
  isTokenError(): boolean {
    return this.status === 401 || this.errcode === 'M_UNKNOWN_TOKEN' || this.errcode === 'M_MISSING_TOKEN'
  }

  /** Auth failure during login/whoami (includes 403 Forbidden) */
  isAuthError(): boolean {
    return this.isTokenError() || this.status === 403
  }
}

export interface MatrixApiOptions {
  /** Homeserver base URL without trailing slash, e.g. https://matrix.org */
  homeserver: string
  accessToken: string
}

export interface MatrixRequestOptions {
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  rawBody?: BodyInit
  contentType?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

/** 429 answers up to this many ms away are waited out and retried */
const MAX_RETRY_AFTER_MS = 30_000
const MAX_RATE_LIMIT_RETRIES = 3

const enc = encodeURIComponent

export function redactSecret(message: string, secret: string): string {
  return secret && message.includes(secret) ? message.split(secret).join('<token>') : message
}

export function parseHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

/**
 * Matrix Client-Server API v3 & Authenticated Media v1.11 client over `ctx.http`,
 * so the builtin「代理」plugin applies automatically.
 */
export class MatrixApi {
  readonly homeserver: string
  private readonly accessToken: string
  private txnCounter = 0

  constructor(private readonly http: Http, options: MatrixApiOptions) {
    this.homeserver = options.homeserver.replace(/\/+$/, '')
    this.accessToken = options.accessToken
  }

  nextTxnId(): string {
    return `ll-${Date.now()}-${++this.txnCounter}-${randomUUID().slice(0, 8)}`
  }

  /** Sends an authenticated Matrix HTTP request and parses the JSON response. */
  async request<T = any>(method: string, path: string, options: MatrixRequestOptions = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.requestOnce<T>(method, path, options)
      } catch (e) {
        if (
          e instanceof MatrixError
          && (e.status === 429 || e.errcode === 'M_LIMIT_EXCEEDED')
          && attempt < MAX_RATE_LIMIT_RETRIES
          && !options.signal?.aborted
        ) {
          const wait = e.retryAfterMs !== undefined ? e.retryAfterMs : 1000 * 2 ** attempt
          if (wait <= MAX_RETRY_AFTER_MS) {
            await sleep(Math.max(wait, 100), options.signal)
            continue
          }
        }
        throw e
      }
    }
  }

  private buildUrl(path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const url = new URL(this.homeserver + (path.startsWith('/') ? path : '/' + path))
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value))
      }
    }
    return url.toString()
  }

  private async requestOnce<T>(method: string, path: string, options: MatrixRequestOptions): Promise<T> {
    const url = this.buildUrl(path, options.query)
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.accessToken}`,
      ...options.headers,
    }
    let payload: unknown
    if (options.rawBody !== undefined) {
      if (options.contentType) headers['content-type'] = options.contentType
      payload = options.rawBody
    } else if (options.body !== undefined) {
      headers['content-type'] = options.contentType ?? 'application/json'
      payload = JSON.stringify(withoutUndefined(options.body as Record<string, unknown>))
    }

    let response: Response
    try {
      response = await this.http(url, {
        method,
        headers,
        ...(payload !== undefined ? { data: payload } : {}),
        signal: options.signal,
      })
    } catch (e) {
      throw this.redact(e)
    }

    const text = await response.text().catch(() => '')
    let parsed: unknown
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        if (!response.ok) {
          throw new MatrixError(method, path, response.status, '', response.statusText || '返回的不是 JSON')
        }
        throw new MatrixError(method, path, response.status, '', '返回的不是 JSON')
      }
    }

    if (response.ok) return (parsed ?? {}) as T

    const err = (parsed && typeof parsed === 'object' ? parsed : {}) as MatrixErrorBody
    const retryHeader = response.headers.get('retry-after')
    const retryFromHeader = retryHeader && /^\d+$/.test(retryHeader) ? Number(retryHeader) * 1000 : undefined
    throw new MatrixError(
      method,
      path,
      response.status,
      err.errcode ?? '',
      redactSecret(err.error ?? (response.statusText || '未知错误'), this.accessToken),
      err.retry_after_ms ?? retryFromHeader,
    )
  }

  whoami(signal?: AbortSignal): Promise<WhoAmIResponse> {
    return this.request<WhoAmIResponse>('GET', '/_matrix/client/v3/account/whoami', { signal })
  }

  getProfile(userId: string, signal?: AbortSignal): Promise<ProfileResponse> {
    return this.request<ProfileResponse>('GET', `/_matrix/client/v3/profile/${enc(userId)}`, { signal })
  }

  sync(params: SyncParams = {}, signal?: AbortSignal): Promise<SyncResponse> {
    return this.request<SyncResponse>('GET', '/_matrix/client/v3/sync', {
      query: {
        since: params.since,
        timeout: params.timeout,
        filter: params.filter,
        full_state: params.full_state,
        set_presence: params.set_presence,
      },
      signal,
    })
  }

  sendEvent(
    roomId: string,
    eventType: string,
    content: Record<string, unknown>,
    txnId = this.nextTxnId(),
    signal?: AbortSignal,
  ): Promise<SendEventResponse> {
    return this.request<SendEventResponse>(
      'PUT',
      `/_matrix/client/v3/rooms/${enc(roomId)}/send/${enc(eventType)}/${enc(txnId)}`,
      { body: content, signal },
    )
  }

  redactEvent(
    roomId: string,
    eventId: string,
    reason?: string,
    txnId = this.nextTxnId(),
    signal?: AbortSignal,
  ): Promise<SendEventResponse> {
    return this.request<SendEventResponse>(
      'PUT',
      `/_matrix/client/v3/rooms/${enc(roomId)}/redact/${enc(eventId)}/${enc(txnId)}`,
      { body: reason ? { reason } : {}, signal },
    )
  }

  getEvent(roomId: string, eventId: string, signal?: AbortSignal): Promise<MatrixEvent> {
    return this.request<MatrixEvent>(
      'GET',
      `/_matrix/client/v3/rooms/${enc(roomId)}/event/${enc(eventId)}`,
      { signal },
    )
  }

  getRoomMessages(roomId: string, params: RoomMessagesParams, signal?: AbortSignal): Promise<RoomMessagesResponse> {
    return this.request<RoomMessagesResponse>(
      'GET',
      `/_matrix/client/v3/rooms/${enc(roomId)}/messages`,
      {
        query: {
          from: params.from,
          to: params.to,
          dir: params.dir,
          limit: params.limit,
          filter: params.filter,
        },
        signal,
      },
    )
  }

  getRelations(
    roomId: string,
    eventId: string,
    relType?: string,
    eventType?: string,
    params: RelationsParams = {},
    signal?: AbortSignal,
  ): Promise<EventRelationsResponse> {
    let path = `/_matrix/client/v1/rooms/${enc(roomId)}/relations/${enc(eventId)}`
    if (relType) {
      path += `/${enc(relType)}`
      if (eventType) path += `/${enc(eventType)}`
    }
    return this.request<EventRelationsResponse>('GET', path, {
      query: {
        from: params.from,
        to: params.to,
        limit: params.limit,
        dir: params.dir,
      },
      signal,
    })
  }

  getJoinedRooms(signal?: AbortSignal): Promise<JoinedRoomsResponse> {
    return this.request<JoinedRoomsResponse>('GET', '/_matrix/client/v3/joined_rooms', { signal })
  }

  getRoomState(roomId: string, signal?: AbortSignal): Promise<MatrixEvent[]> {
    return this.request<MatrixEvent[]>('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/state`, { signal })
  }

  getRoomStateEvent<T = Record<string, unknown>>(
    roomId: string,
    eventType: string,
    stateKey = '',
    signal?: AbortSignal,
  ): Promise<T> {
    const suffix = stateKey ? `/${enc(stateKey)}` : ''
    return this.request<T>(
      'GET',
      `/_matrix/client/v3/rooms/${enc(roomId)}/state/${enc(eventType)}${suffix}`,
      { signal },
    )
  }

  getJoinedMembers(roomId: string, signal?: AbortSignal): Promise<JoinedMembersResponse> {
    return this.request<JoinedMembersResponse>(
      'GET',
      `/_matrix/client/v3/rooms/${enc(roomId)}/joined_members`,
      { signal },
    )
  }

  createRoom(body: CreateRoomRequest, signal?: AbortSignal): Promise<CreateRoomResponse> {
    return this.request<CreateRoomResponse>('POST', '/_matrix/client/v3/createRoom', { body, signal })
  }

  joinRoom(roomIdOrAlias: string, signal?: AbortSignal): Promise<{ room_id: string }> {
    return this.request<{ room_id: string }>('POST', `/_matrix/client/v3/join/${enc(roomIdOrAlias)}`, {
      body: {},
      signal,
    })
  }

  leaveRoom(roomId: string, reason?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/leave`, {
      body: reason ? { reason } : {},
      signal,
    })
  }

  inviteUser(roomId: string, userId: string, reason?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/invite`, {
      body: { user_id: userId, reason },
      signal,
    })
  }

  kickUser(roomId: string, userId: string, reason?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/kick`, {
      body: { user_id: userId, reason },
      signal,
    })
  }

  banUser(roomId: string, userId: string, reason?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/ban`, {
      body: { user_id: userId, reason },
      signal,
    })
  }

  unbanUser(roomId: string, userId: string, reason?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/unban`, {
      body: { user_id: userId, reason },
      signal,
    })
  }

  getAccountData<T = Record<string, unknown>>(userId: string, type: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>('GET', `/_matrix/client/v3/user/${enc(userId)}/account_data/${enc(type)}`, { signal })
  }

  setAccountData(
    userId: string,
    type: string,
    content: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      'PUT',
      `/_matrix/client/v3/user/${enc(userId)}/account_data/${enc(type)}`,
      { body: content, signal },
    )
  }

  /** Uploads binary media to the homeserver content repository and returns its `mxc://` URI. */
  uploadMedia(
    data: Uint8Array | ArrayBuffer,
    contentType = 'application/octet-stream',
    filename?: string,
    signal?: AbortSignal,
  ): Promise<UploadMediaResponse> {
    const raw = data instanceof ArrayBuffer ? new Uint8Array(data) : data
    return this.request<UploadMediaResponse>('POST', '/_matrix/media/v3/upload', {
      query: filename ? { filename } : undefined,
      rawBody: raw as BodyInit,
      contentType,
      signal,
    })
  }

  /**
   * Downloads media from an `mxc://` URI via Matrix v1.11 Authenticated Media
   * (`/_matrix/client/v1/media/download/...`), falling back to legacy
   * `/_matrix/media/v3/download/...` on older homeservers.
   */
  async downloadMedia(mxcUri: string, maxBytes?: number, signal?: AbortSignal): Promise<DownloadedMedia> {
    const parsed = parseMxcUri(mxcUri)
    if (!parsed) throw new MatrixError('GET', mxcUri, 400, 'M_INVALID_PARAM', `无效的 mxc URI: ${mxcUri}`)
    const v1Path = `/_matrix/client/v1/media/download/${enc(parsed.serverName)}/${enc(parsed.mediaId)}`
    try {
      return await this.downloadFromPath(v1Path, maxBytes, signal)
    } catch (e) {
      if (e instanceof MatrixError && (e.status === 404 || e.errcode === 'M_UNRECOGNIZED' || e.errcode === 'M_NOT_FOUND')) {
        const v3Path = `/_matrix/media/v3/download/${enc(parsed.serverName)}/${enc(parsed.mediaId)}`
        return this.downloadFromPath(v3Path, maxBytes, signal)
      }
      throw e
    }
  }

  private async downloadFromPath(path: string, maxBytes?: number, signal?: AbortSignal): Promise<DownloadedMedia> {
    const url = this.buildUrl(path)
    let response: Response
    try {
      response = await this.http(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.accessToken}` },
        signal,
      })
    } catch (e) {
      throw this.redact(e)
    }

    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as MatrixErrorBody
      throw new MatrixError(
        'GET',
        path,
        response.status,
        body.errcode ?? '',
        redactSecret(body.error ?? (response.statusText || '下载失败'), this.accessToken),
        body.retry_after_ms,
      )
    }

    const contentLength = Number(response.headers.get('content-length') ?? '')
    if (maxBytes !== undefined && maxBytes > 0 && Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new MatrixError('GET', path, 413, 'M_TOO_LARGE', `媒体大小 (${contentLength} 字节) 超过限制`)
    }

    const data = await response.arrayBuffer()
    if (maxBytes !== undefined && maxBytes > 0 && data.byteLength > maxBytes) {
      throw new MatrixError('GET', path, 413, 'M_TOO_LARGE', `媒体大小 (${data.byteLength} 字节) 超过限制`)
    }

    const contentType = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim()
    const filename = parseContentDispositionFilename(response.headers.get('content-disposition'))
    return { data, contentType, filename }
  }

  private redact(e: unknown): unknown {
    if (!(e instanceof Error)) return e
    e.message = redactSecret(e.message, this.accessToken)
    return e
  }
}

function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header)
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim())
    } catch {
      return utf8Match[1].trim()
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(header)
  if (quotedMatch) return quotedMatch[1]
  const plainMatch = /filename\s*=\s*([^;\s]+)/i.exec(header)
  return plainMatch?.[1]
}

function withoutUndefined(data: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key in data) {
    if (data[key] !== undefined) result[key] = data[key]
  }
  return result
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
  })
}
