import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import { MatrixError, sleep, type MatrixApi } from './api.js'
import { Status, type MatrixBot } from './bot.js'
import type { DirectAccountData, MatrixEvent, StrippedStateEvent, SyncResponse } from './types.js'

type Logger = ReturnType<Context['logger']>

/** Messages older than 5 minutes before plugin startup are skipped to avoid answering stale commands. */
export const STALE_AFTER_MS = 5 * 60 * 1000

const STALE_SKIP_TYPES = new Set([
  'm.room.message',
  'm.sticker',
  'm.reaction',
  'm.room.redaction',
  'm.room.encrypted',
])

const BASELINE_FILTER = JSON.stringify({
  room: {
    timeline: { limit: 0 },
    ephemeral: { types: [] },
  },
})

export type SyncTask =
  | { kind: 'event'; roomId: string; event: MatrixEvent }
  | { kind: 'invite'; roomId: string; events: StrippedStateEvent[] }
  | { kind: 'leave'; roomId: string; events: MatrixEvent[] }

/** Persists the `/sync` `next_batch` token per bot under `ctx.storage`. */
export class SyncTokenStore {
  constructor(private readonly directory: () => Promise<string>) {}

  private async filePath(): Promise<string> {
    const dir = await this.directory()
    await mkdir(dir, { recursive: true })
    return path.join(dir, 'sync-token.json')
  }

  async load(): Promise<string | undefined> {
    try {
      const raw = await readFile(await this.filePath(), 'utf8')
      const data = JSON.parse(raw) as { next_batch?: unknown }
      return typeof data.next_batch === 'string' && data.next_batch ? data.next_batch : undefined
    } catch {
      return undefined
    }
  }

  async save(nextBatch: string): Promise<void> {
    const file = await this.filePath()
    await writeFile(file, JSON.stringify({ next_batch: nextBatch, updated_at: Date.now() }), 'utf8')
  }

  async clear(): Promise<void> {
    try {
      await rm(await this.filePath(), { force: true })
    } catch {
      // ignore
    }
  }
}

/**
 * Serializes incoming Matrix sync events so plugins process them in order,
 * dropping offline backlog messages older than `STALE_AFTER_MS` while keeping invites and state updates.
 */
export class UpdateQueue {
  private tail: Promise<void> = Promise.resolve()
  private readonly sinceMs: number
  private skipped = 0

  constructor(private readonly bot: MatrixBot, private readonly logger: Logger, startedAt = Date.now()) {
    this.sinceMs = startedAt - STALE_AFTER_MS
  }

  push(task: SyncTask) {
    if (task.kind === 'event') {
      const ts = task.event.origin_server_ts
      if (STALE_SKIP_TYPES.has(task.event.type) && typeof ts === 'number' && ts > 0 && ts < this.sinceMs) {
        if (!this.skipped++) {
          this.logger.info('跳过机器人离线期间超过 %d 分钟的旧消息', STALE_AFTER_MS / 60_000)
        }
        return
      }
    }

    this.tail = this.tail.then(async () => {
      switch (task.kind) {
        case 'event':
          await this.bot.handleTimelineEvent(task.roomId, task.event)
          break
        case 'invite':
          await this.bot.handleInvite(task.roomId, task.events)
          break
        case 'leave':
          await this.bot.handleLeftRoom(task.roomId, task.events)
          break
      }
    }).catch((e) => {
      const label = task.kind === 'event' ? task.event.event_id : task.roomId
      this.logger.warn('处理 Matrix 同步事件 %s 失败: %s', label, (e as Error).message)
    })
  }

  /** Resolves once everything pushed so far has been processed. */
  idle(): Promise<void> {
    return this.tail
  }
}

function backoffMs(failures: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5))
}

function applyAccountData(bot: MatrixBot, response: SyncResponse) {
  for (const ev of response.account_data?.events ?? []) {
    if (ev.type === 'm.direct' && ev.content && typeof ev.content === 'object') {
      bot.rooms.applyDirectAccountData(ev.content as DirectAccountData)
    }
  }
}

function applyRoomMetadata(bot: MatrixBot, response: SyncResponse) {
  for (const [roomId, room] of Object.entries(response.rooms?.join ?? {})) {
    bot.rooms.ensure(roomId)
    bot.rooms.applySummary(roomId, room.summary)
    bot.rooms.setPrevBatch(roomId, room.timeline?.prev_batch)
    for (const ev of room.state?.events ?? []) {
      bot.rooms.applyStateEvent(roomId, ev, bot.selfId)
    }
  }
}

export interface SyncLoopOptions {
  syncTimeout: number
  tokenStore?: SyncTokenStore
}

/**
 * Runs Matrix `/sync` long-polling until `signal` aborts:
 * - Resumes from persisted `next_batch` (refreshing `m.direct`) when available,
 * - Otherwise performs an initial `timeout=0` baseline sync (ingesting `m.direct`, room state,
 *   and pending invites without replaying historical messages),
 * - Then long-polls with `timeout=syncTimeout` and exponential backoff on transient failures.
 */
export async function syncLoop(
  bot: MatrixBot,
  api: MatrixApi,
  queue: UpdateQueue,
  options: SyncLoopOptions,
  signal: AbortSignal,
  logger: Logger,
) {
  let nextBatch = await options.tokenStore?.load()
  let resumedFromDisk = Boolean(nextBatch)
  if (nextBatch) {
    bot.setSyncToken(nextBatch)
    await bot.refreshDirectRooms(signal)
  }

  let failures = 0
  while (!signal.aborted) {
    try {
      const isBaseline = !nextBatch
      const response = await api.sync(
        isBaseline
          ? { timeout: 0, filter: BASELINE_FILTER }
          : { since: nextBatch, timeout: options.syncTimeout },
        signal,
      )
      if (signal.aborted) return

      if (failures) logger.info('已重新连上 Matrix Homeserver')
      failures = 0
      resumedFromDisk = false

      applyAccountData(bot, response)
      applyRoomMetadata(bot, response)

      if (response.next_batch) {
        nextBatch = response.next_batch
        bot.setSyncToken(nextBatch)
        await options.tokenStore?.save(nextBatch).catch(e =>
          logger.debug('保存 Matrix sync token 失败: %s', (e as Error).message),
        )
      }

      bot.setStatus(Status.ONLINE)

      // Baseline sync seeds m.direct + room metadata and still handles pending invites, without replaying old timeline
      if (!isBaseline) {
        for (const [roomId, room] of Object.entries(response.rooms?.join ?? {})) {
          for (const event of room.timeline?.events ?? []) {
            queue.push({ kind: 'event', roomId, event })
          }
        }
        for (const [roomId, room] of Object.entries(response.rooms?.leave ?? {})) {
          queue.push({ kind: 'leave', roomId, events: room.timeline?.events ?? [] })
        }
      }

      for (const [roomId, room] of Object.entries(response.rooms?.invite ?? {})) {
        queue.push({ kind: 'invite', roomId, events: room.invite_state?.events ?? [] })
      }
    } catch (e) {
      if (signal.aborted) return

      if (e instanceof MatrixError && e.isTokenError()) {
        logger.error('Matrix Access Token 无效或已过期，已停止同步: %s', e.error || e.message)
        bot.setStatus(Status.OFFLINE)
        return
      }

      // Expired or rejected persisted sync token: reset cleanly to a fresh baseline sync
      if (resumedFromDisk && e instanceof MatrixError && e.status === 400) {
        logger.warn('已保存的 Matrix 同步游标已失效，将重新建立基线同步')
        resumedFromDisk = false
        nextBatch = undefined
        bot.setSyncToken(undefined)
        await options.tokenStore?.clear()
        continue
      }

      failures++
      bot.setStatus(Status.RECONNECT)
      const delay = backoffMs(failures)
      logger.warn('Matrix /sync 失败: %s，%d 秒后重试', (e as Error).message, Math.round(delay / 1000))
      await sleep(delay, signal)
    }
  }
}
