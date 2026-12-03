/**
 * Reading the desktop client's sign-in out of Chromium's Local Storage.
 *
 * The macOS build writes `auth-session.json` (docs/loomy-upstream.md §1.1), but
 * the Windows build (`Loomy.exe` 0.9.39, Electron + Chromium) never creates that
 * file: the same four fields live in the renderer's Local Storage, i.e. inside
 * the LevelDB at `<userData>\Local Storage\leveldb`, under the key
 * `loomy-auth-session`:
 *
 * ```
 * "_file://\0loomy-auth-session" -> "\x01{"phone":"…","maskedPhone":"…",
 *                                     "session":"<32 hex>","userid":"…",
 *                                     "loggedInAt":"<ISO 8601>"}"
 * ```
 *
 * Writing a LevelDB reader (log records + prefix/snappy-compressed SST blocks)
 * is not worth it here, and pulling in a native dependency for it is worse. So
 * this module does the smallest thing that is still honest: it scans the
 * `*.log` / `*.ldb` files for the key's byte pattern, parses the JSON object
 * that follows it, and takes the record with the newest `loggedInAt`.
 *
 * Limitations, stated rather than hidden:
 *
 * - a record that LevelDB has prefix-compressed inside an `.ldb` block cannot be
 *   recovered by a byte scan; the scan is a best-effort fallback, and the
 *   `LOOMY_AUTH_SESSION_FILE` override plus the plugin's own SMS login remain
 *   the two exact paths;
 * - only the plaintext (non-encrypted) Local Storage format is handled.
 *
 * The session value never leaves this module into anything persisted; the
 * caller treats it exactly like the session parsed from `auth-session.json`.
 *
 * @module dsh-connect-desktop/local-storage
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { asString, isRecord, safeErrorMessage, toEpochMs } from '../../shared/text.js'

/** Local Storage key the Loomy desktop client stores its sign-in under. */
export const LOOMY_LOCAL_STORAGE_KEY = 'loomy-auth-session'

/** LevelDB file names that can carry Local Storage records. */
const LEVELDB_FILE_PATTERN = /\.(?:log|ldb)$/iu

/** Refuse to slurp absurd files; a Local Storage database is a few hundred KB. */
const MAX_FILE_BYTES = 8 * 1024 * 1024

/** A JSON document must not be larger than this; anything bigger is a false hit. */
const MAX_RECORD_BYTES = 4096

/** One sign-in record recovered from Local Storage. */
export interface LocalStorageSession {
  session: string
  phone?: string
  userId?: string
  /** Epoch ms from `loggedInAt`; `0` when the client omitted it. */
  loginAt: number
}

/** Outcome of scanning one Local Storage directory. */
export type LocalStorageRead =
  | { kind: 'ok'; document: LocalStorageSession; sourcePath: string }
  | { kind: 'missing'; detail: string }
  | { kind: 'unreadable'; detail: string }
  | { kind: 'invalid_shape'; detail: string }

/** A session long enough to be a real token and free of whitespace. */
function usableSession(value: unknown): string | undefined {
  const session = asString(value)
  if (session === undefined) return undefined
  if (session.length < 16 || /\s/u.test(session)) return undefined
  return session
}

/** `loggedInAt` is an ISO string in the renderer's store, `updatedAt` epoch ms. */
function parseLoginAt(value: unknown): number {
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return toEpochMs(value)
}

/**
 * Parse one `loomy-auth-session` value.
 *
 * Returns `undefined` for anything that is not a usable record, which keeps the
 * caller in control of "no session here" versus "the client is not signed in".
 */
function parseRecord(text: string): LocalStorageSession | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const session = usableSession(parsed['session'])
  if (session === undefined) return undefined
  const phone = asString(parsed['phone'])
  const userId = asString(parsed['userid'])
  // `loggedInAt` is an ISO string in the renderer's store; `updatedAt` (epoch ms)
  // is the desktop file's spelling. Accept both so a client that writes its own
  // Local Storage shape still parses.
  const loginAt = parseLoginAt(parsed['loggedInAt']) || parseLoginAt(parsed['updatedAt'])
  return {
    session,
    ...(phone === undefined ? {} : { phone }),
    ...(userId === undefined ? {} : { userId }),
    loginAt,
  }
}

/**
 * Extract every `{...}` object that follows a {@link LOOMY_LOCAL_STORAGE_KEY}.
 *
 * Byte-level and deliberately dumb: the key is ASCII, so `latin1` keeps a 1:1
 * mapping between string index and file offset and the JSON that follows stays
 * readable. A UTF-16LE value (the other encoding Chromium uses) is decoded when
 * the brace is interleaved with `\0`.
 */
export function extractLocalStorageRecords(text: string): string[] {
  const records: string[] = []
  let from = 0
  for (;;) {
    const key = text.indexOf(LOOMY_LOCAL_STORAGE_KEY, from)
    if (key === -1) break
    from = key + LOOMY_LOCAL_STORAGE_KEY.length
    const brace = text.indexOf('{', from)
    if (brace === -1) break
    // The value may be prefixed by its encoding byte and, for UTF-16LE, by a NUL
    // between every character. Reject far-away braces: they belong to another key.
    if (brace - from > 8) continue
    const utf16 = text.charCodeAt(brace + 1) === 0
    const record = utf16 ? readUtf16Object(text, brace) : readLatin1Object(text, brace)
    if (record !== undefined) {
      records.push(record)
      from = brace + record.length
    }
  }
  return records
}

/** Balanced-brace slice of a plain (latin1-decoded) JSON object. */
function readLatin1Object(text: string, start: number): string | undefined {
  let depth = 0
  for (let index = start; index < text.length && index - start <= MAX_RECORD_BYTES; index += 1) {
    const char = text[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return undefined
}

/** Balanced-brace slice of a UTF-16LE JSON object, decoded back to UTF-8 text. */
function readUtf16Object(text: string, start: number): string | undefined {
  const bytes = Buffer.from(text.slice(start, start + MAX_RECORD_BYTES * 2), 'latin1')
  const decoded = bytes.toString('utf16le')
  const object = readLatin1Object(decoded, 0)
  return object
}

/**
 * Read the desktop client's sign-in out of `<leveldb>`.
 *
 * A missing directory or a database without the key is a normal "signed out"
 * state, not an error: the caller turns it into an executable message.
 */
export async function readLocalStorageSession(
  leveldbDir: string,
  options: { now?: () => number } = {},
): Promise<LocalStorageRead> {
  let entries: string[]
  try {
    entries = await readdir(leveldbDir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'missing', detail: '目录不存在' }
    }
    return { kind: 'unreadable', detail: safeErrorMessage(error) }
  }

  // Newest file last: `loggedInAt` decides, but the file order is the tiebreak
  // for records that predate the field.
  const files = entries.filter((name) => LEVELDB_FILE_PATTERN.test(name)).sort()
  let best: { document: LocalStorageSession; sourcePath: string } | undefined
  let sawBytes = false
  let sawKey = false
  for (const name of files) {
    const sourcePath = join(leveldbDir, name)
    let buffer: Buffer
    try {
      buffer = await readFile(sourcePath)
    } catch {
      continue
    }
    sawBytes = true
    if (buffer.byteLength > MAX_FILE_BYTES) continue
    const text = buffer.toString('latin1')
    if (text.includes(LOOMY_LOCAL_STORAGE_KEY)) sawKey = true
    for (const record of extractLocalStorageRecords(text)) {
      const document = parseRecord(record)
      if (document === undefined) continue
      if (best === undefined || document.loginAt >= best.document.loginAt) {
        best = { document, sourcePath }
      }
    }
  }

  if (best !== undefined) return { kind: 'ok', document: best.document, sourcePath: best.sourcePath }
  if (!sawBytes) return { kind: 'missing', detail: '本地存储里没有可读的 LevelDB 文件' }
  // No key at all means the client simply is not signed in; a key that yielded
  // no parsable JSON means the record is there but unreadable (a compressed
  // block, or a format change) — a different answer, and a different fix.
  if (!sawKey) return { kind: 'missing', detail: `本地存储里没有 ${LOOMY_LOCAL_STORAGE_KEY} 记录` }
  return {
    kind: 'invalid_shape',
    detail: `本地存储里有 ${LOOMY_LOCAL_STORAGE_KEY} 记录但无法解析（可能被 LevelDB 压缩，或在客户端里重新登录一次即可）`,
  }
}
