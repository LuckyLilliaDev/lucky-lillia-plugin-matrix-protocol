/** Matrix Client-Server API error payload */
export interface MatrixErrorBody {
  errcode?: string
  error?: string
  retry_after_ms?: number
}

/** GET /_matrix/client/v3/account/whoami */
export interface WhoAmIResponse {
  user_id: string
  device_id?: string
  is_guest?: boolean
}

/** GET /_matrix/client/v3/profile/{userId} */
export interface ProfileResponse {
  displayname?: string
  avatar_url?: string
}

/** Matrix m.mentions content field (MSC3952 / Matrix v1.7+) */
export interface Mentions {
  user_ids?: string[]
  room?: boolean
}

/** Matrix m.relates_to content field */
export interface RelatesTo {
  rel_type?: 'm.replace' | 'm.annotation' | 'm.thread' | 'm.reference' | (string & {})
  event_id?: string
  key?: string
  is_falling_back?: boolean
  'm.in_reply_to'?: {
    event_id: string
  }
}

export interface MediaInfo {
  mimetype?: string
  size?: number
  w?: number
  h?: number
  duration?: number
  thumbnail_url?: string
  thumbnail_info?: {
    mimetype?: string
    size?: number
    w?: number
    h?: number
  }
}

export type MessageType =
  | 'm.text'
  | 'm.emote'
  | 'm.notice'
  | 'm.image'
  | 'm.file'
  | 'm.audio'
  | 'm.video'
  | 'm.location'
  | (string & {})

export interface RoomMessageContent {
  msgtype: MessageType
  body: string
  format?: 'org.matrix.custom.html' | (string & {})
  formatted_body?: string
  url?: string
  filename?: string
  info?: MediaInfo
  geo_uri?: string
  'm.mentions'?: Mentions
  'm.relates_to'?: RelatesTo
  'm.new_content'?: RoomMessageContent
  [key: string]: unknown
}

export interface StickerContent {
  body: string
  url: string
  info?: MediaInfo
  [key: string]: unknown
}

export interface ReactionContent {
  'm.relates_to'?: {
    rel_type: 'm.annotation' | (string & {})
    event_id: string
    key: string
  }
  [key: string]: unknown
}

export interface RedactionContent {
  redacts?: string
  reason?: string
  [key: string]: unknown
}

export interface MemberContent {
  membership: 'invite' | 'join' | 'knock' | 'leave' | 'ban'
  displayname?: string | null
  avatar_url?: string | null
  is_direct?: boolean
  reason?: string
  [key: string]: unknown
}

export interface PowerLevelsContent {
  users?: Record<string, number>
  users_default?: number
  events?: Record<string, number>
  events_default?: number
  state_default?: number
  ban?: number
  kick?: number
  redact?: number
  invite?: number
  [key: string]: unknown
}

export interface RoomNameContent {
  name?: string
}

export interface RoomAvatarContent {
  url?: string
}

export interface UnsignedData {
  age?: number
  redacted_because?: MatrixEvent
  transaction_id?: string
  prev_content?: Record<string, unknown>
  'm.relations'?: Record<string, unknown>
  [key: string]: unknown
}

export interface MatrixEvent<T extends Record<string, unknown> = Record<string, unknown>> {
  event_id: string
  type: string
  sender: string
  origin_server_ts: number
  room_id?: string
  state_key?: string
  content: T
  unsigned?: UnsignedData
  redacts?: string
}

export interface StrippedStateEvent {
  type: string
  state_key: string
  sender: string
  content: Record<string, unknown>
}

export interface AccountDataEvent {
  type: string
  content: Record<string, unknown>
}

/** m.direct account data: peer user_id -> list of DM room_ids */
export type DirectAccountData = Record<string, string[]>

export interface RoomSummary {
  'm.heroes'?: string[]
  'm.joined_member_count'?: number
  'm.invited_member_count'?: number
}

export interface Timeline {
  events: MatrixEvent[]
  limited?: boolean
  prev_batch?: string
}

export interface StateSection {
  events: MatrixEvent[]
}

export interface JoinedRoom {
  summary?: RoomSummary
  state?: StateSection
  timeline?: Timeline
  account_data?: { events: AccountDataEvent[] }
  ephemeral?: { events: Array<{ type: string; content: Record<string, unknown> }> }
}

export interface InvitedRoom {
  invite_state?: {
    events: StrippedStateEvent[]
  }
}

export interface LeftRoom {
  state?: StateSection
  timeline?: Timeline
}

export interface SyncResponse {
  next_batch: string
  account_data?: {
    events: AccountDataEvent[]
  }
  rooms?: {
    join?: Record<string, JoinedRoom>
    invite?: Record<string, InvitedRoom>
    leave?: Record<string, LeftRoom>
  }
}

export interface SendEventResponse {
  event_id: string
}

export interface JoinedRoomsResponse {
  joined_rooms: string[]
}

export interface JoinedMemberInfo {
  display_name?: string | null
  avatar_url?: string | null
}

export interface JoinedMembersResponse {
  joined: Record<string, JoinedMemberInfo>
}

export interface RoomMessagesParams {
  from?: string
  to?: string
  dir: 'b' | 'f'
  limit?: number
  filter?: string
}

export interface RoomMessagesResponse {
  start?: string
  end?: string
  chunk: MatrixEvent[]
  state?: MatrixEvent[]
}

export interface RelationsParams {
  from?: string
  to?: string
  limit?: number
  dir?: 'b' | 'f'
}

export interface EventRelationsResponse {
  chunk: MatrixEvent[]
  next_batch?: string
  prev_batch?: string
}

export interface CreateRoomRequest {
  visibility?: 'public' | 'private'
  room_alias_name?: string
  name?: string
  topic?: string
  invite?: string[]
  preset?: 'private_chat' | 'public_chat' | 'trusted_private_chat'
  is_direct?: boolean
  initial_state?: Array<{ type: string; state_key?: string; content: Record<string, unknown> }>
  creation_content?: Record<string, unknown>
}

export interface CreateRoomResponse {
  room_id: string
}

export interface UploadMediaResponse {
  content_uri: string
}

export interface DownloadedMedia {
  data: ArrayBuffer
  contentType: string
  filename?: string
}

export interface SyncParams {
  since?: string
  timeout?: number
  filter?: string
  full_state?: boolean
  set_presence?: 'offline' | 'online' | 'unavailable'
}
