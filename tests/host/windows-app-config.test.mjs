/**
 * Windows 上的应用配置发现（`.env.prod`）。
 *
 * 被钉住的 bug：`loomyAppEnvCandidates()` 早先只列了 macOS 的两个
 * `.app/Contents/Resources/.env.prod` 路径，Windows 上一个候选都没有，于是
 * 「发送验证码」在 Windows 上必然报「没有找到可用的 Loomy 应用配置（需要本机
 * 安装 Loomy 桌面端）」——即使客户端就装在 `%LOCALAPPDATA%\Programs\Loomy`。
 *
 * 修复分两部分，各自覆盖在下面：
 *
 * 1. 按平台列候选（Windows 的 electron-builder 布局 + per-machine 的
 *    `%ProgramFiles%` 布局），产品名 `loomy` / `Loomy` 两种拼写都试；
 * 2. `LOOMY_APP_ENV_FILE` 作为排他替换，覆盖便携版 / 自定义安装目录，
 *    语义与登录态的 `LOOMY_AUTH_SESSION_FILE` 一致。
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  LOOMY_APP_ENV_FILE_ENV,
  loomyAppEnvCandidates,
  resetXfyunConfigCache,
  resolveXfyunConfig,
} from '../../lib/index.js'
import { tempDir } from './helpers.mjs'

const WIN_HOME = 'C:\\Users\\HP'

/** A plain-text (unencrypted) app config, the shape `decryptLoomyEnv` also accepts. */
const PLAIN_ENV = [
  'LOOMY_XFYUN_BASE_URL=https://account.example.test',
  'LOOMY_XFYUN_ACCESS_KEY_ID=test-key-id',
  'LOOMY_XFYUN_ACCESS_KEY_SECRET=test-key-secret',
  'LOOMY_XFYUN_APP_ID=test-app-id',
  '',
].join('\n')

test('windows candidates cover the electron-builder layouts, both product spellings', () => {
  const env = {
    LOCALAPPDATA: 'C:\\Users\\HP\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files',
  }
  const paths = loomyAppEnvCandidates(env, WIN_HOME, 'win32')
  const local = env.LOCALAPPDATA

  // Per-user install (NSIS default) and the flat `%LOCALAPPDATA%\<name>` layout.
  assert.ok(paths.includes(join(local, 'Programs', 'Loomy', 'resources', '.env.prod')))
  assert.ok(paths.includes(join(local, 'Programs', 'loomy', 'resources', '.env.prod')))
  assert.ok(paths.includes(join(local, 'Loomy', 'resources', '.env.prod')))
  // Per-machine install.
  assert.ok(paths.includes(join(env.ProgramFiles, 'Loomy', 'resources', '.env.prod')))
  // Per-user paths win: they are the layout the installer actually produces.
  assert.ok(paths.indexOf(join(local, 'Programs', 'Loomy', 'resources', '.env.prod')) < paths.indexOf(join(env.ProgramFiles, 'Loomy', 'resources', '.env.prod')))
})

test('a Windows host without LOCALAPPDATA still gets home-derived candidates', () => {
  const paths = loomyAppEnvCandidates({}, WIN_HOME, 'win32')
  assert.ok(paths.includes(join(WIN_HOME, 'AppData', 'Local', 'Programs', 'Loomy', 'resources', '.env.prod')))
})

test('macOS candidates are untouched (the one layout that was measured)', () => {
  // `join` is host-platform specific; build the second expectation the same way
  // the module does so this test also passes when the suite runs on Windows.
  assert.deepEqual(loomyAppEnvCandidates({}, '/Users/hp', 'darwin'), [
    '/Applications/Loomy.app/Contents/Resources/.env.prod',
    join('/Users/hp', 'Applications', 'Loomy.app', 'Contents', 'Resources', '.env.prod'),
  ])
})

test('LOOMY_APP_ENV_FILE replaces every platform candidate', () => {
  const pinned = join('D:', 'Portable', 'Loomy', 'resources', '.env.prod')
  const paths = loomyAppEnvCandidates({ [LOOMY_APP_ENV_FILE_ENV]: pinned }, WIN_HOME, 'win32')
  assert.deepEqual(paths, [resolve(pinned)])
  // It is an exclusive replacement, not a hint: macOS defaults disappear too.
  assert.deepEqual(loomyAppEnvCandidates({ [LOOMY_APP_ENV_FILE_ENV]: pinned }, '/Users/hp', 'darwin'), [resolve(pinned)])
})

test('resolveXfyunConfig reads the pinned file and reports where it came from', (t) => {
  const dir = tempDir(t, 'loomy-app-env-')
  const path = join(dir, '.env.prod')
  writeFileSync(path, PLAIN_ENV)
  resetXfyunConfigCache()
  t.after(() => resetXfyunConfigCache())

  const resolved = resolveXfyunConfig({ env: { [LOOMY_APP_ENV_FILE_ENV]: path }, home: WIN_HOME, platform: 'win32' })

  assert.equal(resolved.kind, 'ok')
  assert.equal(resolved.sourcePath, resolve(path))
  assert.equal(resolved.config.appId, 'test-app-id')
  assert.equal(resolved.config.baseURL, 'https://account.example.test')
})

test('the cache is keyed by the candidate list, so a new pin re-resolves', (t) => {
  const dir = tempDir(t, 'loomy-app-env-two-')
  const first = join(dir, 'first.env')
  const second = join(dir, 'second.env')
  writeFileSync(first, PLAIN_ENV)
  writeFileSync(second, PLAIN_ENV.replace('test-app-id', 'second-app-id'))
  resetXfyunConfigCache()
  t.after(() => resetXfyunConfigCache())

  const a = resolveXfyunConfig({ env: { [LOOMY_APP_ENV_FILE_ENV]: first }, home: WIN_HOME, platform: 'win32' })
  const b = resolveXfyunConfig({ env: { [LOOMY_APP_ENV_FILE_ENV]: second }, home: WIN_HOME, platform: 'win32' })

  assert.equal(a.kind, 'ok')
  assert.equal(b.kind, 'ok')
  assert.equal(a.config.appId, 'test-app-id')
  assert.equal(b.config.appId, 'second-app-id')
})

test('a missing config names the escape hatch instead of guessing', (t) => {
  const dir = tempDir(t, 'loomy-app-env-missing-')
  resetXfyunConfigCache()
  t.after(() => resetXfyunConfigCache())

  const resolved = resolveXfyunConfig({
    env: { [LOOMY_APP_ENV_FILE_ENV]: join(dir, 'absent', '.env.prod') },
    home: WIN_HOME,
    platform: 'win32',
  })

  assert.equal(resolved.kind, 'missing')
  assert.match(resolved.problem, /Loomy 桌面端/u)
  assert.match(resolved.problem, /LOOMY_APP_ENV_FILE/u)
  assert.match(resolved.problem, /重新检测/u)
})
