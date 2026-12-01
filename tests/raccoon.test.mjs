/**
 * Raccoon vendor + route-namespace tests.
 *
 * The catalog fixture is a **trimmed copy of a real 2026-11-17 response**
 * (`/api/web/llm/v2/model_catalog`): the hidden `raccoon-090dd3` rows, the
 * `visible:false` filter, `billing_effective_multiplier`, and the
 * `params.context_window` / `params.max_tokens` names all appear exactly as the
 * gateway sent them.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  applyVisionOverrides,
  authCandidates,
  bundlesOf,
  decodeJwtPayload,
  detectCoexistence,
  parseAuthDocument,
  parseBalance,
  parseCatalog,
  parseModel,
  raccoonHeaders,
  createRaccoonChatDriver,
  raccoonHeaderPreview,
  originOf,
  raccoonClientPlatform,
  readRaccoonAppVersion,
  DEFAULT_RACCOON_CLIENT_VERSION,
} from '../lib/index.js'

const CATALOG = {
  code: 0,
  message: 'success',
  data: {
    categories: [
      {
        type: 'chat',
        default_model: 'raccoon-090dd3',
        models: [
          {
            name: 'raccoon-090dd3',
            description: 'Raccoon-Work',
            visible: false,
            model_name: 'raccoon-090dd3',
            tags: ['general', 'office', 'vision'],
            params: { context_window: 1000000, max_tokens: 100000 },
            billing_multiplier: 1,
            billing_effective_multiplier: 1,
          },
          {
            name: 'sn-glm-5-3-flash',
            description: 'GLM-5-3-Flash',
            visible: true,
            model_name: 'sn-glm-5-3-flash',
            tags: ['general', 'chat', 'vision', 'auto'],
            params: {
              raccoon_thinking: {
                managed: true,
                supported: true,
                can_disable: false,
                display_levels: [
                  { value: 'level_1', label: 'Minimal' },
                  { value: 'level_3', label: 'Medium' },
                ],
                default_level: 'level_1',
              },
              context_window: 1000000,
              max_tokens: 100000,
            },
            billing_multiplier: 0.2,
            billing_effective_multiplier: 0.2,
            billing_status: 'normal',
          },
          {
            name: 'sn-glm-5-3',
            description: 'GLM-5-3',
            visible: true,
            model_name: 'sn-glm-5-3',
            tags: ['general', 'office'],
            params: { context_window: 1000000, max_tokens: 100000 },
            billing_multiplier: 0.75,
            billing_effective_multiplier: 0.75,
          },
        ],
      },
      {
        type: 'image',
        models: [{ name: 'sn-image-gen', visible: true }],
      },
    ],
  },
}

test('catalog: hidden internal routes are dropped, chat category only', () => {
  const models = parseCatalog(CATALOG)
  assert.deepEqual(
    models.map((model) => model.id),
    ['sn-glm-5-3-flash', 'sn-glm-5-3'],
  )
})

test('catalog: upstream field names map onto CatalogModel', () => {
  const [flash] = parseCatalog(CATALOG)
  assert.equal(flash.name, 'GLM-5-3-Flash')
  assert.equal(flash.multiplier, 0.2)
  assert.equal(flash.contextWindow, 1_000_000)
  assert.equal(flash.maxOutput, 100_000)
  assert.equal(flash.vision, true)
  // `reasoning_effort` is not validated upstream (banana → 200), so no levels
  // are ever advertised.
  assert.deepEqual(flash.efforts, [])
})

test('catalog: missing params fall back instead of producing NaN', () => {
  const model = parseModel({ name: 'x', visible: true, tags: [] })
  assert.equal(model.contextWindow, 128_000)
  assert.equal(model.maxOutput, 8_192)
  assert.equal(model.multiplier, 1)
  assert.equal(model.vision, false)
})

test('catalog: vision overrides win, textOnly wins over vision', () => {
  const models = parseCatalog(CATALOG)
  const overridden = applyVisionOverrides(models, { visionModelIds: ['sn-glm-5-3'] })
  assert.equal(overridden.find((model) => model.id === 'sn-glm-5-3').vision, true)
  const both = applyVisionOverrides(models, {
    visionModelIds: ['sn-glm-5-3'],
    textOnlyModelIds: ['sn-glm-5-3'],
  })
  assert.equal(both.find((model) => model.id === 'sn-glm-5-3').vision, false)
})

test('catalog: empty or malformed bodies yield an empty list, never a throw', () => {
  assert.deepEqual(parseCatalog(undefined), [])
  assert.deepEqual(parseCatalog({ code: 0, data: {} }), [])
  assert.deepEqual(parseCatalog({ code: 200003, data: { categories: [{ type: 'chat', models: [] }] } }), [])
})

test('headers: bearer + client identity, org code only when set', () => {
  const base = raccoonHeaders('tok')
  assert.equal(base['Authorization'], 'Bearer tok')
  /*
   * 平台值对齐桌面端主进程的映射（asar desktopDeviceIdentity.js），不再发兜底 `desktop`。
   * 这里必须比对**无参**调用的结果：`raccoonHeaders` 用的是 `process.platform`，
   * 拿 `raccoonClientPlatform('darwin')` 去比，等于断言"跑测试的机器必须是 macOS"
   * ——CI 在 Linux 上就红在这一行（映射本身在下面那条测试里逐平台钉死）。
   */
  assert.equal(base['X-Client-Platform'], raccoonClientPlatform())
  assert.equal(base['X-Client-Name'], 'raccoon-work')
  assert.equal(base['X-Client-Page'], 'background')
  assert.equal(base['X-Org-Code'], undefined)
  assert.equal(raccoonHeaders('tok', { orgCode: 'org1' })['X-Org-Code'], 'org1')
  assert.equal(raccoonHeaders('tok', { deviceId: 'dev' })['X-Client-Device-ID'], 'dev')
})

test('client platform mirrors the desktop mapping; version detection degrades to the constant', () => {
  assert.equal(raccoonClientPlatform('darwin'), 'desktop-macos')
  assert.equal(raccoonClientPlatform('win32'), 'desktop-windows')
  assert.equal(raccoonClientPlatform('linux'), 'desktop-linux')
  assert.equal(raccoonClientPlatform('sunos'), 'desktop')
  // 本机装了客户端时能读到真实版本；读不到就落回兜底（两者都必须是数字开头）。
  const version = readRaccoonAppVersion() ?? DEFAULT_RACCOON_CLIENT_VERSION
  assert.match(version, /^\d+\.\d+/u)
})

test('auth: JWT exp is decoded, token aliases are accepted', () => {
  const exp = 1_800_000_000
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url')
  const token = `h.${payload}.s`
  const snapshot = parseAuthDocument(
    JSON.stringify({ access_token: token, office_identity: 'personal' }),
    (exp - 60) * 1000,
  )
  assert.equal(snapshot.found, true)
  assert.equal(snapshot.expiresAt, exp * 1000)
  assert.equal(snapshot.expired, false)
  assert.equal(snapshot.identity, 'personal')
  assert.equal(decodeJwtPayload('not-a-jwt'), undefined)

  const expired = parseAuthDocument(JSON.stringify({ token }), (exp + 60) * 1000)
  assert.equal(expired.expired, true)
})

test('auth: malformed documents degrade to signed-out with a reason', () => {
  assert.equal(parseAuthDocument('{').found, false)
  assert.equal(parseAuthDocument('{}').found, false)
  assert.match(parseAuthDocument('{}').problem, /access_token/u)
})

test('auth: RACCOON_AUTH_FILE is an exclusive replacement', () => {
  const candidates = authCandidates({ RACCOON_AUTH_FILE: '/tmp/pinned.json' }, '/home/u')
  assert.deepEqual(candidates, [{ path: '/tmp/pinned.json', origin: 'env' }])
  assert.ok(authCandidates({}, '/home/u').length >= 1)
})

test('profiles: bundles come from dependencies and dsh.profile.bundles', () => {
  const names = bundlesOf({
    dependencies: { 'dsh-connect-loomy': 'link:.' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-connect-desktop'] } },
  })
  assert.deepEqual(names, ['@deepseek-ai/dsh-base', 'dsh-connect-desktop', 'dsh-connect-loomy'])
  assert.deepEqual(bundlesOf(null), [])
})

test('profiles: coexistence blocks only when both names are mounted together', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-profiles-'))
  try {
    const profile = (name, document) => {
      mkdirSync(join(root, 'profiles', name), { recursive: true })
      writeFileSync(join(root, 'profiles', name, 'package.json'), JSON.stringify(document))
    }
    profile('web', { dsh: { profile: { bundles: ['dsh-connect-desktop'] } } })
    const rule = { selfName: 'dsh-connect-desktop', legacyNames: ['dsh-connect-loomy'] }

    const clear = detectCoexistence(rule, { dshHome: root, profiles: [
      { profile: 'web', packagePath: join(root, 'profiles/web/package.json'), entries: ['dsh-connect-desktop'] },
    ], unreadable: false })
    assert.equal(clear.kind, 'clear')

    profile('desktop', { dsh: { profile: { bundles: ['dsh-connect-desktop', 'dsh-connect-loomy'] } } })
    const blocked = detectCoexistence(rule, { dshHome: root, profiles: [
      { profile: 'desktop', packagePath: join(root, 'profiles/desktop/package.json'), entries: ['dsh-connect-desktop', 'dsh-connect-loomy'] },
    ], unreadable: false })
    assert.equal(blocked.kind, 'blocked')
    assert.equal(blocked.legacyName, 'dsh-connect-loomy')
    assert.equal(blocked.profile, 'desktop')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ── Raccoon auth flow + account store ──────────────────────────────────────

test('auth-flow: logout posts to the iam endpoint and reads the OK envelope', async () => {
  const { raccoonLogout: logout } = await import('../lib/index.js')
  const calls = []
  const result = await logout('tok', {
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), auth: init.headers.Authorization, body: init.body })
      return new Response(JSON.stringify({ code: 'OK', message: 'success' }), { status: 200 })
    },
  })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.match(calls[0].url, /\/api\/iam\/v1\/auth\/logout$/u)
  assert.equal(calls[0].auth, 'Bearer tok')
})

test('auth-flow: logout surfaces a business error verbatim', async () => {
  const { raccoonLogout: logout } = await import('../lib/index.js')
  const result = await logout('tok', {
    fetchImpl: async () => new Response(JSON.stringify({ code: 200003, message: 'authorization_verify_error' }), { status: 200 }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.message, 'authorization_verify_error')
})

test('auth-flow: sms login sends the encrypted phone from the injected encryptor', async () => {
  const { loginWithSms } = await import('../lib/index.js')
  let seen
  const result = await loginWithSms('86', '13812345678', '123456', (phone) => `enc(${phone})`, {
    fetchImpl: async (_url, init) => {
      seen = JSON.parse(init.body)
      return new Response(JSON.stringify({ code: 0, data: { access_token: 'a', refresh_token: 'r' } }), { status: 200 })
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.accessToken, 'a')
  assert.equal(seen.phone, 'enc(13812345678)')
  assert.equal(seen.sms_code, '123456')
  assert.equal(seen.nation_code, '86')
})

test('phone encryption matches the client: AES-128-CFB, key senseraccoon2023, IV-prefixed base64', async () => {
  const { encryptRaccoonPhone, decryptRaccoonPhone } = await import('../lib/index.js')
  const encrypted = encryptRaccoonPhone('13812345678')
  // 16-byte IV + 11-byte ciphertext → 36 base64 chars, which is what the main
  // process accepts via /^[A-Za-z0-9+/]+={0,2}$/.
  assert.match(encrypted, /^[A-Za-z0-9+/]+={0,2}$/u)
  assert.equal(encrypted.length, 36)
  assert.equal(decryptRaccoonPhone(encrypted), '13812345678')
  // A fresh IV every call: two encryptions of the same number must differ.
  assert.notEqual(encryptRaccoonPhone('13812345678'), encryptRaccoonPhone('13812345678'))
})

test('encryptor: nation code is NOT treated as the passphrase (regression: Invalid key length)', async () => {
  const { encryptRaccoonPhone, decryptRaccoonPhone } = await import('../lib/index.js')
  // The route passes (phone, nationCode); treating nationCode as the AES key
  // produced a 2-byte key and threw "Invalid key length" before any request.
  const encrypted = encryptRaccoonPhone('13812345678', '86')
  assert.equal(encrypted.length, 36)
  assert.equal(decryptRaccoonPhone(encrypted), '13812345678')
  // Same number, different nation code → still valid ciphertext.
  assert.equal(decryptRaccoonPhone(encryptRaccoonPhone('13812345678', '1')), '13812345678')
})

test('password login encrypts the password, not just the phone', async () => {
  const { loginWithPassword } = await import('../lib/index.js')
  let seen
  await loginWithPassword('86', '13812345678', 'hunter2', (p) => `enc(${p})`, {
    fetchImpl: async (_url, init) => {
      seen = JSON.parse(init.body)
      return new Response(JSON.stringify({ code: 0, data: { access_token: 'a' } }), { status: 200 })
    },
  })
  assert.equal(seen.phone, 'enc(13812345678)')
  assert.equal(seen.password, 'enc(hunter2)', 'the client sends the password encrypted too')
})

// ── Raccoon account pool ───────────────────────────────────────────────────


test('chat driver sends the desktop identity set, per-account device id included', () => {
  const driver = createRaccoonChatDriver({
    clientVersion: () => '1.2.0',
    clientName: () => 'raccoon-work',
    deviceId: (context) => context?.deviceId ?? 'desktop-fallback',
  })
  const request = { provider: 'raccoon', model: 'sn-glm-5-3-flash', baseURL: 'https://raccoon.test/api/web/llm/v2' }
  const headers = driver.prepareHeaders(request, new Headers(), { accountId: 'acc-1', deviceId: 'acc-1-device' })
  assert.equal(headers.get('x-client-platform'), raccoonClientPlatform())
  assert.equal(headers.get('x-client-name'), 'raccoon-work')
  assert.equal(headers.get('x-client-page'), 'background')
  assert.equal(headers.get('x-client-version'), '1.2.0')
  assert.equal(headers.get('x-client-device-id'), 'acc-1-device')

  // 没有账号上下文（聚合读取）才退回桌面端那份。
  const aggregate = driver.prepareHeaders(request, new Headers())
  assert.equal(aggregate.get('x-client-device-id'), 'desktop-fallback')

  // 别的路由一概不碰。
  const foreign = driver.prepareHeaders({ provider: 'loomy', model: 'x', baseURL: 'https://other.test' }, new Headers())
  assert.equal(foreign.get('x-client-name'), null)
})

/**
 * 浏览器上下文头：官方对话请求来自 `xiaohuanxiong.com` 自己的网页运行时，浏览器
 * 会自动带 Origin / Referer / Sec-Fetch-* / Accept-Language；插件从 Node 里发
 * 请求一个都不带——这是 200109「非官方客户端访问」最直接的可修差异。
 */
test('the chat driver carries the browser context the official web runtime sends', () => {
  const driver = createRaccoonChatDriver({
    clientVersion: () => '1.2.0',
    origin: () => 'https://xiaohuanxiong.com',
    browserContext: () => true,
    deviceId: () => 'device-1',
  })
  const request = { provider: 'raccoon', model: 'm', baseURL: 'https://xiaohuanxiong.com/api/web/llm/v2' }
  const headers = driver.prepareHeaders(request, new Headers())
  assert.equal(headers.get('origin'), 'https://xiaohuanxiong.com')
  assert.equal(headers.get('referer'), 'https://xiaohuanxiong.com/')
  assert.equal(headers.get('accept-language'), 'zh-CN,zh;q=0.9,en;q=0.8')
  assert.equal(headers.get('sec-fetch-site'), 'same-origin')
  assert.equal(headers.get('sec-fetch-mode'), 'cors')
  assert.equal(headers.get('sec-fetch-dest'), 'empty')
  // 客户端身份头仍然在。
  assert.equal(headers.get('x-client-name'), 'raccoon-work')
  assert.equal(headers.get('x-client-device-id'), 'device-1')

  // 关掉开关就一个都不发（用户有权不模仿浏览器指纹）。
  const off = createRaccoonChatDriver({
    clientVersion: () => '1.2.0',
    origin: () => 'https://xiaohuanxiong.com',
    browserContext: () => false,
    deviceId: () => 'device-1',
  })
  const plain = off.prepareHeaders(request, new Headers())
  assert.equal(plain.get('origin'), null)
  assert.equal(plain.get('sec-fetch-site'), null)
  assert.equal(plain.get('x-client-name'), 'raccoon-work', '客户端身份头不受开关影响')
})

/**
 * 诊断面板的"指纹自述"：判断是不是被判定非官方客户端时，用户需要看到我们
 * **实际发了什么**，而不是从代码里推断。预览不含 Authorization，可以安全渲染。
 */
test('the header preview reports exactly what will be sent, without the token', () => {
  const rows = raccoonHeaderPreview({
    clientVersion: '1.2.0',
    deviceId: 'uuid-abc',
    origin: 'https://xiaohuanxiong.com',
    browserContext: true,
  })
  const names = rows.map((row) => row.name)
  assert.ok(names.includes('x-client-name'))
  assert.ok(names.includes('x-client-device-id'))
  assert.ok(names.includes('origin'))
  assert.ok(names.includes('sec-fetch-site'))
  assert.ok(!names.includes('authorization'), '预览里绝不能出现凭据')
  assert.equal(rows.find((row) => row.name === 'x-client-device-id').value, 'uuid-abc')

  // 关掉浏览器上下文 → 那批头一个都不出现。
  const minimal = raccoonHeaderPreview({ clientVersion: '1.2.0', origin: 'https://x.test', browserContext: false })
  assert.ok(!minimal.some((row) => row.name === 'origin'))
  assert.ok(minimal.some((row) => row.name === 'x-client-platform'), '客户端身份头不受开关影响')
})

/**
 * `Origin` 必须跟着**本次请求的主机**走。
 *
 * 余额接口有"裸域 403 就换 `www.` 再试"的候选链。若 Origin 用配置里的裸域写死，
 * 第二条请求就是向 `www` 主机声称自己是裸域——网关按 Origin/Host 不一致判 403
 * 完全可能，而用户看到的是"余额读不到"。
 */
test('the browser-context Origin follows the host actually being called', () => {
  const bare = 'https://xiaohuanxiong.com/api/web/points/v1/balance'
  const www = 'https://www.xiaohuanxiong.com/api/web/points/v1/balance'
  assert.equal(originOf(bare), 'https://xiaohuanxiong.com')
  assert.equal(originOf(www), 'https://www.xiaohuanxiong.com')
  assert.equal(raccoonHeaders('tok', { origin: originOf(bare), browserContext: true })['Origin'], 'https://xiaohuanxiong.com')
  assert.equal(raccoonHeaders('tok', { origin: originOf(www), browserContext: true })['Origin'], 'https://www.xiaohuanxiong.com')
  // 非 URL 输入不炸，只是不补头。
  assert.equal(originOf('not a url'), undefined)
  assert.equal(raccoonHeaders('tok', { browserContext: true })['Origin'], undefined)
})

test('the chat driver derives Origin from the request baseURL, not a fixed value', () => {
  const driver = createRaccoonChatDriver({ clientVersion: () => '1.2.0', browserContext: () => true, deviceId: () => 'd' })
  const bare = driver.prepareHeaders({ provider: 'raccoon', model: 'm', baseURL: 'https://xiaohuanxiong.com/api/web/llm/v2' }, new Headers())
  assert.equal(bare.get('origin'), 'https://xiaohuanxiong.com')
  const other = driver.prepareHeaders({ provider: 'raccoon', model: 'm', baseURL: 'https://www.xiaohuanxiong.com/api/web/llm/v2' }, new Headers())
  assert.equal(other.get('origin'), 'https://www.xiaohuanxiong.com', 'Origin 跟着 baseURL 走')
})
