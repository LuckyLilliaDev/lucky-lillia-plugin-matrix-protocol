import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MatrixApi } from './api.js'
import { parseMxcUri } from './ids.js'

const DAY_MS = 24 * 60 * 60 * 1000

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/webm': '.weba',
  'audio/flac': '.flac',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'text/plain': '.txt',
  'application/json': '.json',
}

export interface MediaDownloadHint {
  mxcUri: string
  filename?: string
  mimetype?: string
  size?: number
}

/**
 * Downloads Matrix authenticated media (`mxc://`) into the bot's local data directory
 * so plugins receive clean `file://` URLs without exposing the homeserver access token.
 */
export class MediaStore {
  /** hash stem -> filename on disk */
  private known?: Map<string, string>
  private readonly pending = new Map<string, Promise<string | undefined>>()

  constructor(
    private readonly api: MatrixApi,
    private readonly directory: () => Promise<string>,
    private readonly maxSizeBytes: number,
    private readonly warn: (message: string) => void,
  ) {}

  private async dir(): Promise<string> {
    const dir = path.join(await this.directory(), 'media')
    if (!this.known) {
      await mkdir(dir, { recursive: true })
      this.known = new Map()
      for (const name of await readdir(dir)) this.known.set(stemOf(name), name)
    }
    return dir
  }

  /** Returns a `file://` URL for an `mxc://` URI, or undefined when too large / failed. */
  async url(hint: MediaDownloadHint): Promise<string | undefined> {
    if (this.maxSizeBytes <= 0) return undefined
    if (!parseMxcUri(hint.mxcUri)) return undefined
    if (hint.size !== undefined && hint.size > this.maxSizeBytes) return undefined

    const key = keyOf(hint.mxcUri)
    let task = this.pending.get(key)
    if (!task) {
      task = this.download(key, hint).finally(() => this.pending.delete(key))
      this.pending.set(key, task)
    }
    return task
  }

  private async download(key: string, hint: MediaDownloadHint): Promise<string | undefined> {
    try {
      const dir = await this.dir()
      const cached = this.known!.get(key)
      if (cached) return pathToFileURL(path.join(dir, cached)).href

      const downloaded = await this.api.downloadMedia(hint.mxcUri, this.maxSizeBytes)
      if (downloaded.data.byteLength > this.maxSizeBytes) return undefined
      const ext = extOf(hint.filename)
        || extOf(downloaded.filename)
        || MIME_TO_EXT[downloaded.contentType.toLowerCase()]
        || MIME_TO_EXT[(hint.mimetype ?? '').toLowerCase()]
        || ''
      const fileName = key + ext
      const fullPath = path.join(dir, fileName)
      await writeFile(fullPath, Buffer.from(downloaded.data))
      this.known!.set(key, fileName)
      return pathToFileURL(fullPath).href
    } catch (e) {
      this.warn(`下载 Matrix 媒体 ${hint.filename ?? hint.mxcUri} 失败: ${(e as Error).message}`)
      return undefined
    }
  }

  /** Deletes cached media files older than `days` days. */
  async cleanup(days: number) {
    const dir = await this.dir()
    const cutoff = Date.now() - days * DAY_MS
    for (const name of await readdir(dir)) {
      const full = path.join(dir, name)
      const info = await stat(full).catch(() => undefined)
      if (!info?.isFile() || info.mtimeMs >= cutoff) continue
      await rm(full, { force: true })
      this.known!.delete(stemOf(name))
    }
  }
}

function keyOf(mxcUri: string): string {
  return createHash('sha256').update(mxcUri).digest('hex').slice(0, 32)
}

function stemOf(name: string): string {
  const ext = path.extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

function extOf(name?: string): string {
  if (!name) return ''
  const ext = path.extname(name).replace(/[^.\w]/g, '')
  return ext.length <= 10 ? ext : ''
}
