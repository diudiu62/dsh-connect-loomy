/**
 * Windows sign-in discovery through Chromium's Local Storage.
 *
 * The bug this file pins down: the Windows build of the desktop client
 * (`Loomy.exe` 0.9.39) never writes `auth-session.json`. It keeps the same
 * `{session, userid, phone}` in the renderer's Local Storage, i.e. in the
 * LevelDB at `<userData>\Local Storage\leveldb`, under the key
 * `loomy-auth-session`. With only the JSON candidates, a signed-in Windows user
 * was told "本机没有找到 Loomy 登录态" forever.
 *
 * The fixtures below reproduce the recorded layout in miniature (key, encoding
 * byte, latin1 JSON) without any real credential.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  authSessionCandidates,
  extractLocalStorageRecords,
  LOOMY_LOCAL_STORAGE_KEY,
  readAuthSession,
  readLocalStorageSession,
} from '../../lib/index.js'
import { RAW_PHONE, RAW_USER_ID, SESSION, tempDir } from './helpers.mjs'

const WIN_HOME = 'C:\\Users\\HP'

/** One Local Storage pair as Chromium stores it (latin1 value, `\x01` prefix). */
function localStoragePair(record) {
  const json = JSON.stringify({ maskedPhone: RAW_PHONE.replace(/^(\d{3})\d{4}/u, '$1****'), ...record })
  return `_file://\u0000${LOOMY_LOCAL_STORAGE_KEY}\u0001${json}`
}

/** A LevelDB `.log` file: opaque framing around the pairs that matter. */
function writeLog(dir, pairs, name = '000004.log') {
  mkdirSync(dir, { recursive: true })
  const body = pairs.map((pair) => `\u0000\u0000\u0000\u0000\u0000${pair}\u0000\u0000`).join('')
  const path = join(dir, name)
  writeFileSync(path, Buffer.from(`\u0000\u0000\u0000\u0000${body}`, 'latin1'))
  return path
}

const LOGIN_ISO = '2026-11-30T11:39:27.533Z'
const LOGIN_AT = Date.parse(LOGIN_ISO)

test('a signed-in client is found through its Local Storage database', async (t) => {
  const dir = tempDir(t, 'loomy-ls-')
  const leveldb = join(dir, 'Local Storage', 'leveldb')
  writeLog(leveldb, [
    localStoragePair({ phone: RAW_PHONE, session: SESSION, userid: RAW_USER_ID, loggedInAt: LOGIN_ISO }),
  ])

  const snapshot = await readAuthSession([{ path: leveldb, origin: 'default', kind: 'local-storage' }])

  assert.equal(snapshot.found, true)
  assert.equal(snapshot.sourceOrigin, 'default')
  assert.equal(snapshot.session, SESSION, 'the session is read but never copied to disk')
  assert.equal(snapshot.phone, RAW_PHONE)
  assert.equal(snapshot.userId, RAW_USER_ID)
  assert.equal(snapshot.loginAt, LOGIN_AT, 'loggedInAt is an ISO string, not an epoch number')
  const view = snapshot.candidates.find((entry) => entry.path === leveldb)
  assert.equal(view?.state, 'ok')
  assert.match(view?.reason ?? '', /000004\.log/u, 'the view names the file that parsed')
})

test('the newest record wins when the client switched accounts', async (t) => {
  const dir = tempDir(t, 'loomy-ls-switch-')
  const leveldb = join(dir, 'leveldb')
  writeLog(leveldb, [
    localStoragePair({ phone: RAW_PHONE, session: SESSION, userid: RAW_USER_ID, loggedInAt: LOGIN_ISO }),
  ])
  writeLog(
    leveldb,
    [
      localStoragePair({
        phone: '13900000000',
        session: 'f'.repeat(32),
        userid: '999999999999999999',
        loggedInAt: '2026-12-01T08:00:00.000Z',
      }),
    ],
    '000005.ldb',
  )

  const read = await readLocalStorageSession(leveldb)
  assert.equal(read.kind, 'ok')
  assert.equal(read.document.phone, '13900000000')
  assert.equal(read.document.loginAt, Date.parse('2026-12-01T08:00:00.000Z'))
})

test('a UTF-16LE value is decoded too', () => {
  const json = JSON.stringify({ phone: RAW_PHONE, session: SESSION, userid: RAW_USER_ID, loggedInAt: LOGIN_ISO })
  const text = Buffer.concat([
    Buffer.from(`_file://\u0000${LOOMY_LOCAL_STORAGE_KEY}\u0000`, 'latin1'),
    Buffer.from(json, 'utf16le'),
  ]).toString('latin1')

  const records = extractLocalStorageRecords(text)
  assert.equal(records.length, 1)
  assert.equal(JSON.parse(records[0]).session, SESSION)
})

test('a database without the key is "not signed in", not an error', async (t) => {
  const dir = tempDir(t, 'loomy-ls-empty-')
  const leveldb = join(dir, 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  writeFileSync(join(leveldb, '000003.log'), Buffer.from('other-app-key\u0001{}', 'latin1'))

  const read = await readLocalStorageSession(leveldb)
  assert.equal(read.kind, 'missing')

  const snapshot = await readAuthSession([{ path: leveldb, origin: 'default', kind: 'local-storage' }])
  assert.equal(snapshot.found, false)
})

test('a key that does not parse reports a shape problem, not a crash', async (t) => {
  const dir = tempDir(t, 'loomy-ls-broken-')
  const leveldb = join(dir, 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  writeFileSync(
    join(leveldb, '000004.log'),
    Buffer.from(`_file://\u0000${LOOMY_LOCAL_STORAGE_KEY}\u0001{"session":"short"}`, 'latin1'),
  )

  const read = await readLocalStorageSession(leveldb)
  assert.equal(read.kind, 'invalid_shape')
  assert.match(read.detail, /无法解析|重新登录/u)
})

test('a missing database directory stays a plain "missing"', async (t) => {
  const dir = tempDir(t, 'loomy-ls-absent-')
  const read = await readLocalStorageSession(join(dir, 'nope'))
  assert.equal(read.kind, 'missing')
})

test('windows candidates try JSON first, then the Local Storage database', () => {
  const env = { APPDATA: 'C:\\Users\\HP\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\HP\\AppData\\Local' }
  const candidates = authSessionCandidates('win32', env, WIN_HOME)
  const leveldb = candidates.filter((entry) => entry.kind === 'local-storage')

  assert.ok(leveldb.length >= 2, `expected Local Storage candidates, got ${leveldb.length}`)
  assert.ok(leveldb.some((entry) => entry.path === join(env.APPDATA, 'Loomy', 'Local Storage', 'leveldb')))
  assert.ok(leveldb.every((entry) => entry.origin === 'default'))
  // A JSON file is cheaper to read and is the verified macOS source, so it is
  // always probed first — the LevelDB scan only runs when nothing parsed.
  const firstJson = candidates.findIndex((entry) => entry.kind !== 'local-storage')
  const firstLeveldb = candidates.findIndex((entry) => entry.kind === 'local-storage')
  assert.ok(firstJson !== -1 && firstJson < firstLeveldb)
})
