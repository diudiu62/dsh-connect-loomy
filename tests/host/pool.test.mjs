import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  POOL_COOLING_CODE,
  createAccountPool,
  createDesktopBench,
  createAccountsStore,
  createProviderRuntime,
  NO_POINTS_CODE,
  classifyUnavailable,
  disqualifiesAccount,
  isPermanentFailure,
  DEFAULT_POOL_COOLDOWN_MS,
  DEFAULT_POINTS_COOLDOWN_MS,
  DEFAULT_AUTH_RECHECK_MS,
  describeVendorConfig,
  createLoomyModule,
  AUTH_RECHECK_MAX_MS,
  authRecheckCooldownMs,
  ZERO_POINTS_MESSAGE,
  applyCreditRead,
  RATE_LIMIT_COOLDOWN_MAX_MS,
  rateLimitCooldownMs,
  isRiskControlLimit,
  isNonOfficialClientBlock,
  NON_OFFICIAL_CLIENT_BENCH_MS,
  POOL_ROUTE,
} from '../../lib/index.js'

const S = (letter) => letter.repeat(40)

/** `createAccountsStore` + 一个真实的临时目录账号文档（markUnavailable 会真的落盘）。 */
const storeIn = (dir) => {
  const { createDocument } = accountsModule
  return createAccountsStore({
    document: createDocument({
      path: join(dir, 'accounts.json'),
      parse: (text) => JSON.parse(text),
      serialize: (document) => JSON.stringify(document),
      empty: () => ({ version: 1, accounts: [] }),
    }),
    routeBase: 'demo',
    routeMode: 'single',
    displayName: 'Demo',
    now: () => Date.now(),
  })
}

import * as accountsModule from '../../lib/index.js'

const freshStore = () => {
  const dir = mkdtempSync(join(tmpdir(), 'loomy-pool-'))
  return {
    dir,
    store: createAccountsStore({ storageDir: () => dir, now: () => 1_000_000 }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('only failures that mean "skip this account" disqualify it', () => {
  assert.equal(disqualifiesAccount('100002 缺少 token'), true)
  assert.equal(disqualifiesAccount('MissingCredential: session expired'), true)
  assert.equal(disqualifiesAccount('余额不足'), true)
  assert.equal(disqualifiesAccount('rate limit exceeded'), true)
  // A transient transport failure must not bench a healthy account.
  assert.equal(disqualifiesAccount('socket hang up'), false)
  assert.equal(disqualifiesAccount('timed out after 300000ms'), false)
  assert.equal(disqualifiesAccount(undefined), false)
})


/**
 * 401/密钥无效：一段**很长的复核**窗口，而不是永久。
 *
 * 早先的实现把它当"永不回来"——等十分钟肯定好不了，反复重试只白烧调用。但"永久"
 * 的另一面是：桌面客户端自己换过 token、多设备互踢结束、网关撤销了误判之后，插件
 * 永远不会再试一次，用户只能重新登录一个其实已经好的账号。所以现在：30 分钟起、
 * 六小时封顶，到点后**只在没有干净账号时**才被挑中复核一次。
 *
 * 限流那侧仍是**指数阶梯**（2026-11-23 小浣熊 `200108` 的证据）：窗口在失败那刻
 * 定死并随记录持久化（`unavailableUntil`）。存储层的推导在 accounts 侧钉；这里钉
 * 池子的判断。
 */
test('an auth failure waits out its recheck window and is only retried when nothing clean is left', async () => {
  const HOUR = 60 * 60 * 1000
  const t0 = 1_700_000_000_000
  const rows = [
    { id: 'dead', route: 'acme', material: 'x', origin: 'plugin', unavailableAt: t0, unavailableCode: '401', unavailableMessage: 'authorization_verify_error' },
    // 第四次连续限流：窗口 80 分钟（10→20→40→80）。
    { id: 'limited', route: 'acme', material: 'y', origin: 'plugin', unavailableAt: t0, unavailableUntil: t0 + 80 * 60 * 1000, unavailableCode: 'RATE_LIMIT', unavailableMessage: '429: rate limit exceeded' },
    // 旧记录没有解禁时刻：退回基础窗口（10 分钟）。
    { id: 'legacy', route: 'acme', material: 'w', origin: 'plugin', unavailableAt: t0 - 60 * 60 * 1000, unavailableCode: 'RATE_LIMIT', unavailableMessage: '429' },
    { id: 'ok', route: 'acme', material: 'z', origin: 'plugin' },
  ]
  const accounts = {
    list: async () => rows,
    routeOf: (account) => account.route,
    markUnavailable: async () => {},
    markHealthy: async () => {},
  }

  // 一小时：阶梯窗口（80min）没走完，限流账号不回池；基础窗口的旧记录早已解禁。
  const pool = createAccountPool({ accounts, now: () => t0 + HOUR, random: () => 0 })
  const picked = []
  for (let i = 0; i < 6; i += 1) {
    const pick = await pool.pick()
    assert.equal(pick.kind, 'ok')
    picked.push(pick.account.id)
  }
  assert.equal(picked.every((id) => id === 'ok'), true, `有干净账号时只用它：${picked.join(',')}`)
  const state = await pool.state()
  const dead = state.entries.find((entry) => entry.id === 'dead')
  assert.equal(dead.unavailable, false, '复核窗口（30 分钟）已到：池认为它可以再试')
  assert.equal(state.entries.find((entry) => entry.id === 'limited').unavailable, true)
  assert.equal(state.entries.find((entry) => entry.id === 'legacy').unavailable, false, '旧记录退回基础窗口')

  // 只剩 401 账号：窗口到了就拿来复核一次，而不是直接报"全部不可用"。
  const onlyDead = {
    ...accounts,
    list: async () => [rows[0]],
  }
  const recheck = await createAccountPool({ accounts: onlyDead, now: () => t0 + HOUR, random: () => 0 }).pick()
  assert.equal(recheck.kind, 'ok')
  assert.equal(recheck.account.id, 'dead', '没有干净账号时，401 会作为复核候选')

  // 窗口内：连复核都不做，直接报"登录已失效 + 最早复核时刻"。
  const early = await createAccountPool({ accounts: onlyDead, now: () => t0 + 60_000, random: () => 0 }).pick()
  assert.equal(early.kind, 'none-healthy')
  assert.deepEqual(early.permanent.map((row) => row.id), ['dead'])
  assert.equal(early.recoverAt, t0 + DEFAULT_AUTH_RECHECK_MS)

  // 三小时：限流窗口也早已走完。
  const later = createAccountPool({ accounts, now: () => t0 + 3 * HOUR, random: () => 0 })
  assert.equal((await later.state()).entries.find((entry) => entry.id === 'limited').unavailable, false)
})

test('when nothing is left, only recoverable accounts are offered', async () => {
  const t0 = 1_700_000_000_000
  const rows = [
    { id: 'dead1', route: 'acme', material: 'x', origin: 'plugin', unavailableAt: t0, unavailableCode: '401', unavailableMessage: 'authorization_verify_error' },
    { id: 'dead2', route: 'acme', material: 'y', origin: 'plugin', unavailableAt: t0, unavailableCode: 'MISSING_CREDENTIAL', unavailableMessage: '登录态已过期' },
  ]
  const accounts = {
    list: async () => rows,
    routeOf: (account) => account.route,
    markUnavailable: async () => {},
    markHealthy: async () => {},
  }
  const pool = createAccountPool({ accounts, now: () => t0, random: () => 0 })
  const pick = await pool.pick()
  assert.equal(pick.kind, 'none-healthy')
  assert.deepEqual(pick.permanent.map((row) => row.id), ['dead1', 'dead2'])
  assert.deepEqual(pick.recoverable, [], '没有可恢复的账号，调用方必须报错而不是硬试')
})

/** 纯函数：一个失败该归到哪一类。 */
test('failures are classified into auth / points / temporary', () => {
  assert.equal(classifyUnavailable('401', 'authorization_verify_error'), 'auth')
  // pi-ai 适配器对 401 的 code 就是 `AUTH`：不靠 message 也必须判成永久失效。
  assert.equal(classifyUnavailable('AUTH', ''), 'auth')
  assert.equal(classifyUnavailable('CREDENTIAL_INVALID', ''), 'auth')
  assert.equal(classifyUnavailable('MISSING_CREDENTIAL', ''), 'auth')
  assert.equal(classifyUnavailable('CALL_FAILED', '登录态已过期，请重新登录'), 'auth')
  assert.equal(classifyUnavailable('CALL_FAILED', '余额不足'), 'points')
  assert.equal(classifyUnavailable(NO_POINTS_CODE, ''), 'points')
  assert.equal(classifyUnavailable('RATE_LIMIT', 'rate limit exceeded'), 'temporary')
  assert.equal(classifyUnavailable('TRANSPORT', 'socket hang up'), 'temporary')
  assert.equal(isPermanentFailure('401', 'authorization_verify_error'), true)
  assert.equal(isPermanentFailure('RATE_LIMIT', 'rate limit exceeded'), false)
  // 全池冷却的本地拒绝：不是凭据失效（用户是已登录的），归到 temporary。
  assert.equal(classifyUnavailable(POOL_COOLING_CODE, '全部冷却中'), 'temporary')
  assert.equal(isPermanentFailure(POOL_COOLING_CODE, '全部冷却中'), false)
})

/**
 * 2026-11-23 小浣熊 `200108` 的证据：8 个账号在 90 秒内被账号级风控整体限制。
 * 限流必须走指数阶梯，且窗口要在失败那一刻定死并持久化。
 */
test('rate-limit hits climb the ladder; other failures stay on the base window', () => {
  const base = DEFAULT_POOL_COOLDOWN_MS
  assert.equal(rateLimitCooldownMs(1, base), base)
  assert.equal(rateLimitCooldownMs(2, base), 2 * base)
  assert.equal(rateLimitCooldownMs(3, base), 4 * base)
  assert.equal(rateLimitCooldownMs(4, base), 8 * base)
  assert.equal(rateLimitCooldownMs(5, base), 16 * base)
  // 阶梯封顶：第五级（16×基础窗口）之后再命中也不涨；六小时上限只对更大的
  // 基础窗口生效。
  assert.equal(rateLimitCooldownMs(9, base), 16 * base)
  assert.equal(rateLimitCooldownMs(9, 60 * 60 * 1000), RATE_LIMIT_COOLDOWN_MAX_MS)
})

test('the persisted bench window pins recovery; a healthy call resets it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raccoon-bench-'))
  const store = storeIn(dir)
  try {
    const { id } = await store.add({ kind: 'credentials', material: 'mat-1', label: 'one' })
    // 第一次限流：基础窗口，解禁时刻已定死并落盘。
    const first = await store.markUnavailable(id, 'RATE_LIMIT', '429 200108')
    assert.equal(first.cooldownMs, DEFAULT_POOL_COOLDOWN_MS)
    assert.ok(first.recoverAt > Date.now())
    const benched = await store.find(id)
    assert.equal(benched.unavailableUntil, first.recoverAt)
    // 第二次失败落在第一次的窗口内（连续命中）→ 档位升到第二级、窗口翻倍。
    const second = await store.markUnavailable(id, 'RATE_LIMIT', '429 200108 again')
    assert.equal(second.cooldownMs, 2 * DEFAULT_POOL_COOLDOWN_MS)
    assert.equal((await store.find(id)).unavailableStreak, 2)
    // 等整个窗口过期之后再失败 → 重新从第一级开始。
    const { id: id2 } = await store.add({ kind: 'credentials', material: 'mat-2', label: 'two' })
    await store.markUnavailable(id2, 'RATE_LIMIT', '429')
    await store.markHealthy(id2)
    const fresh = await store.markUnavailable(id2, 'RATE_LIMIT', '429 after recovery')
    assert.equal(fresh.cooldownMs, DEFAULT_POOL_COOLDOWN_MS, '成功之后档位清零')
    // 401 走**复核**窗口：比基础窗口长得多，且同样落盘（重启不忘）。
    const auth = await store.markUnavailable(id, 'AUTH', 'authorization_verify_error')
    assert.equal(auth.cooldownMs, DEFAULT_AUTH_RECHECK_MS, '401 不共用基础窗口')
    assert.equal((await store.find(id)).unavailableUntil, auth.recoverAt, '复核时刻必须落盘')
    assert.equal((await store.find(id)).unavailableStreak, 1)
    // 窗口内再次 401：阶梯升一级（60 分钟），封顶六小时。
    const again = await store.markUnavailable(id, 'AUTH', 'authorization_verify_error')
    assert.equal(again.cooldownMs, 2 * DEFAULT_AUTH_RECHECK_MS)
    assert.equal(authRecheckCooldownMs(99), AUTH_RECHECK_MAX_MS)
    // 成功清空全部失败状态。
    await store.markHealthy(id)
    assert.equal((await store.find(id)).unavailableAt, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('risk-control wording is recognised wherever it appears', () => {
  assert.equal(isRiskControlLimit('429: {"code":200108,"message":"系统检测到当前账号存在异常调用"}'), true)
  assert.equal(isRiskControlLimit('模型调用功能已暂时受限'), true)
  assert.equal(isRiskControlLimit('请稍后再试'), false)
  assert.equal(disqualifiesAccount('429: {"code":200108,"type":"rate_limit_error"}'), true)
})

test('none-healthy reports when the first account recovers instead of a hard retry', async () => {
  const t0 = 1_700_000_000_000
  const rows = [
    { id: 'a', route: 'acme', material: 'x', origin: 'plugin', unavailableAt: t0, unavailableUntil: t0 + 10 * 60 * 1000, unavailableCode: 'RATE_LIMIT', unavailableMessage: '429' },
    { id: 'b', route: 'acme', material: 'y', origin: 'plugin', unavailableAt: t0, unavailableUntil: t0 + 20 * 60 * 1000, unavailableCode: 'RATE_LIMIT', unavailableMessage: '429' },
  ]
  const accounts = {
    list: async () => rows,
    routeOf: (account) => account.route,
    markUnavailable: async () => {},
    markHealthy: async () => {},
  }
  const pool = createAccountPool({ accounts, now: () => t0, random: () => 0 })
  const pick = await pool.pick()
  assert.equal(pick.kind, 'none-healthy')
  assert.equal(pick.recoverAt, t0 + 10 * 60 * 1000, '最早解禁的是 a')
})

/**
 * 桌面端 bench（core 共享）：不能持久化 ≠ 不能记着。
 * 两个供应商（Loomy / 小浣熊）的桌面身份走同一份实现、同一套阶梯。
 */
test('the shared desktop bench pins windows, escalates rate limits and resets on success', async () => {
  const t0 = 1_700_000_000_000
  let clock = t0
  const bench = createDesktopBench({ now: () => clock })

  // 第一次限流：基础窗口。
  const first = bench.markUnavailable('desktop', 'RATE_LIMIT', '429 rate limited')
  assert.equal(first?.cooldownMs, DEFAULT_POOL_COOLDOWN_MS)
  assert.equal(bench.status('desktop').benched, true)
  assert.equal(bench.status('desktop').permanent, false)

  // 仍在窗口内再次命中 → 阶梯升一级。
  clock += 60_000
  const second = bench.markUnavailable('desktop', 'RATE_LIMIT', '429 again')
  assert.equal(second?.cooldownMs, 2 * DEFAULT_POOL_COOLDOWN_MS)

  // 401：一段长复核窗口（30 分钟），照样有"最早几点能再试"。
  clock += 60_000
  const auth = bench.markUnavailable('desktop', 'AUTH', 'authorization_verify_error')
  assert.equal(auth?.cooldownMs, DEFAULT_AUTH_RECHECK_MS, '401 不共用基础窗口')
  assert.equal(bench.status('desktop').permanent, true, '文案仍要引导重新登录')
  assert.equal(bench.status('desktop').benched, true)
  assert.equal(bench.status('desktop').until, clock + DEFAULT_AUTH_RECHECK_MS)

  // 成功清空。
  bench.markHealthy('desktop')
  assert.equal(bench.status('desktop').benched, false)
})

/**
 * 积分不足不再"等十分钟再来一次"。
 *
 * 额度不会因为等待而恢复：一个零余额账号如果共用基础窗口，就会被每十分钟挑中
 * 一次、每次白烧一次必然失败的调用。窗口要比限流/普通失败长，并且同样在失败
 * 那一刻定死落盘——重启不该把一个没钱的账号放回池里。
 */
test('额度用光走独立的平窗，窗口同样落盘且不升档', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'points-bench-'))
  const store = storeIn(dir)
  try {
    const { id } = await store.add({ kind: 'credentials', material: 'mat-p', label: 'p' })
    const first = await store.markUnavailable(id, NO_POINTS_CODE, ZERO_POINTS_MESSAGE)
    assert.ok(DEFAULT_POINTS_COOLDOWN_MS > DEFAULT_POOL_COOLDOWN_MS, '额度窗口必须比基础窗口长')
    assert.equal(first.cooldownMs, DEFAULT_POINTS_COOLDOWN_MS)
    assert.equal((await store.find(id)).unavailableUntil, first.recoverAt, '解禁时刻必须落盘')

    // 上游原话（而不是我们的 code）也必须归到额度类。
    const byMessage = await store.markUnavailable(id, 'CALL_FAILED', '积分不足，请充值')
    assert.equal(byMessage.cooldownMs, DEFAULT_POINTS_COOLDOWN_MS)

    // 额度类不升档：连续命中不会指数增长（等待不会给账号充值）。
    assert.equal((await store.find(id)).unavailableStreak, undefined)
    assert.equal((await store.find(id)).unavailableUntil, byMessage.recoverAt)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('桌面端登录态零余额也暂停，且用额度窗口', () => {
  const t0 = 1_700_000_000_000
  const bench = createDesktopBench({ now: () => t0 })
  const verdict = bench.markUnavailable('desktop', NO_POINTS_CODE, ZERO_POINTS_MESSAGE)
  assert.equal(verdict?.cooldownMs, DEFAULT_POINTS_COOLDOWN_MS)
  assert.equal(bench.status('desktop').benched, true)
  assert.equal(bench.status('desktop').permanent, false)
  // 同一份内存 bench 里，限流仍然是基础窗口——两个窗口不能混。
  assert.equal(bench.markUnavailable('grown', 'RATE_LIMIT', '429 rate limited')?.cooldownMs, DEFAULT_POOL_COOLDOWN_MS)
})

/**
 * 读余额之后的池决策，两边供应商共用一条规则。
 *
 * 三个断言正好是三个踩过的坑：读不到 ≠ 没钱；零余额要暂停；余额回来要立刻解除
 * （被暂停的账号永远不会被挑中，所以除这里之外没有别的 `markHealthy` 调用点）。
 */
test('零余额就暂停，余额回来立刻解除，读不到时不动池', async () => {
  const calls = []
  const driver = {
    markUnavailable: async (id, code, message) => void calls.push({ op: 'bench', id, code, message }),
    markHealthy: async (id) => void calls.push({ op: 'healthy', id }),
  }
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  const now = 1_700_000_000_000
  const benched = {
    id: 'a',
    material: 'x',
    origin: 'plugin',
    unavailableAt: now,
    unavailableCode: NO_POINTS_CODE,
    unavailableMessage: ZERO_POINTS_MESSAGE,
  }

  // 余额桶被限流：`fields` 是空的（`partial: 'balance_unavailable'`），不是 0。
  applyCreditRead(
    { fields: {}, fetchedAt: now, partial: 'balance_unavailable' },
    { id: 'b', material: 'y', origin: 'plugin' },
    driver,
  )
  await flush()
  assert.deepEqual(calls, [], '读不到余额不能当成没钱')

  // 读到 0 → 暂停。
  applyCreditRead({ fields: { available: 0 }, fetchedAt: now }, { id: 'c', material: 'z', origin: 'plugin' }, driver)
  await flush()
  assert.deepEqual(calls, [{ op: 'bench', id: 'c', code: NO_POINTS_CODE, message: ZERO_POINTS_MESSAGE }])
  calls.length = 0

  // 充值 / 每日额度刷新后读到正数 → 立刻解除。
  applyCreditRead({ fields: { available: 12 }, fetchedAt: now }, benched, driver)
  await flush()
  assert.deepEqual(calls, [{ op: 'healthy', id: 'a' }])
  calls.length = 0

  // 本来就健康的账号读到正数：不写账号表（每次读余额都写一次是没必要的落盘）。
  applyCreditRead({ fields: { available: 12 }, fetchedAt: now }, { id: 'd', material: 'w', origin: 'plugin' }, driver)
  await flush()
  assert.deepEqual(calls, [])

  /*
   * 401 的恢复信号：读余额成功 = 这个 token 刚刚通过了鉴权。
   *
   * 即使余额桶被限流（`fields` 为空、只有明细），也证明 token 是活的——所以不看
   * `available`，任何一次成功读取都解除 auth 暂停。这比等复核窗口更早，也是
   * "客户端已经自己换过 token"能自愈的那条路。
   */
  const authBenched = {
    id: 'e',
    material: 'v',
    origin: 'plugin',
    unavailableAt: now,
    unavailableCode: 'AUTH',
    unavailableMessage: 'authorization_verify_error',
  }
  applyCreditRead({ fields: {}, fetchedAt: now, partial: 'balance_unavailable' }, authBenched, driver)
  await flush()
  assert.deepEqual(calls, [{ op: 'healthy', id: 'e' }], '读通一次就解除 401 暂停')
})

test('旧额度记录（没有落盘 until）也按额度窗口推最早恢复时间', async () => {
  const t0 = 1_700_000_000_000
  const rows = [
    {
      id: 'p',
      route: 'acme',
      material: 'x',
      origin: 'plugin',
      unavailableAt: t0,
      unavailableCode: NO_POINTS_CODE,
      unavailableMessage: ZERO_POINTS_MESSAGE,
    },
  ]
  const accounts = {
    list: async () => rows,
    routeOf: (account) => account.route,
    markUnavailable: async () => {},
    markHealthy: async () => {},
  }
  const pool = createAccountPool({ accounts, now: () => t0 + 1, random: () => 0 })
  const pick = await pool.pick()
  assert.equal(pick.kind, 'none-healthy')
  assert.equal(pick.recoverAt, t0 + DEFAULT_POINTS_COOLDOWN_MS)
  assert.deepEqual(pick.recoverable.map((row) => row.id), ['p'], '额度用光是可恢复的，不是永久失效')
})

test('额度暂停真的把账号挡在轮换之外，窗口过后自动回池', async () => {
  const t0 = 1_700_000_000_000
  const rows = [
    {
      id: 'p',
      route: 'acme',
      material: 'x',
      origin: 'plugin',
      unavailableAt: t0,
      unavailableUntil: t0 + DEFAULT_POINTS_COOLDOWN_MS,
      unavailableCode: NO_POINTS_CODE,
      unavailableMessage: ZERO_POINTS_MESSAGE,
    },
  ]
  const accounts = {
    list: async () => rows,
    routeOf: (account) => account.route,
    markUnavailable: async () => {},
    markHealthy: async () => {},
  }
  const inside = createAccountPool({ accounts, now: () => t0 + 60_000, random: () => 0 })
  assert.equal((await inside.pick()).kind, 'none-healthy', '窗口内不挑它')
  const [entry] = (await inside.state()).entries
  assert.equal(entry.unavailable, true)
  assert.equal(entry.kind, 'points', '界面要说"额度不足"，不是"登录已失效"')

  const after = createAccountPool({ accounts, now: () => t0 + DEFAULT_POINTS_COOLDOWN_MS + 1, random: () => 0 })
  const pick = await after.pick()
  assert.equal(pick.kind, 'ok', '窗口结束就回池，用户充值后也不用重启')
  assert.equal(pick.account.id, 'p')
})

/**
 * 窗口可以按配置覆盖：用户能按自己的账号数量/网关严格程度调 401 复核与额度暂停；
 * 误配置（NaN、负数）必须退回共享默认，而不是把窗口变成 0 或永久。
 */
test('the pool windows are configurable and fall back on bad values', async () => {
  const t0 = 1_700_000_000_000
  const row = (code, message) => [
    { id: 'a', route: 'acme', material: 'x', origin: 'plugin', unavailableAt: t0, unavailableCode: code, unavailableMessage: message },
  ]
  const accounts = (rows) => ({
    list: async () => rows,
    routeOf: (account) => account.route,
    markUnavailable: async () => {},
    markHealthy: async () => {},
  })

  // 额度暂停被改成 60 秒：5 分钟时早已到期，可以复核。
  const shortPoints = createAccountPool({
    accounts: accounts(row(NO_POINTS_CODE, ZERO_POINTS_MESSAGE)),
    now: () => t0 + 5 * 60_000,
    pointsCooldownMs: () => 60_000,
    random: () => 0,
  })
  assert.equal((await shortPoints.pick()).kind, 'ok')

  // 非法值（NaN）退回默认 30 分钟：同一个时刻仍在窗口内。
  const badPoints = createAccountPool({
    accounts: accounts(row(NO_POINTS_CODE, ZERO_POINTS_MESSAGE)),
    now: () => t0 + 5 * 60_000,
    pointsCooldownMs: () => Number.NaN,
    random: () => 0,
  })
  assert.equal((await badPoints.pick()).kind, 'none-healthy')

  // 401 复核基准改成 60 秒：61 秒后进入复核候选。
  const shortAuth = createAccountPool({
    accounts: accounts(row('401', 'authorization_verify_error')),
    now: () => t0 + 61_000,
    authRecheckMs: () => 60_000,
    random: () => 0,
  })
  assert.equal((await shortAuth.pick()).kind, 'ok')
})

test('the new pool/credits knobs show up in the settings card', () => {
  const descriptor = createLoomyModule().descriptor
  const fields = describeVendorConfig(descriptor, descriptor.config.defaults, {})
  const byKey = new Map(fields.map((field) => [field.key, field]))
  for (const key of [
    'cooldownMs',
    'pointsCooldownMs',
    'authRecheckMs',
    'creditsFailureTtlMs',
    'creditsConcurrency',
    'creditsSpacingMs',
  ]) {
    assert.equal(byKey.has(key), true, `配置页缺字段：${key}`)
    assert.equal(byKey.get(key).type, 'number', `${key} 应该是数字控件`)
  }
  assert.equal(byKey.get('authRecheckMs').group, 'limits')
  assert.equal(byKey.get('creditsConcurrency').group, 'credits')
})

/**
 * 200109「检测到异常调用或非官方客户端访问」是**客户端指纹**判定，不是频率
 * 判定（200108）。文案自己写着"限制将在几小时后自动解除，期间不支持提前恢复"，
 * 所以窗口必须直接取阶梯上限：走 10 分钟起步的阶梯会到点再撞一次、被重新计时。
 */
test('the non-official-client block is detected and pinned to the longest window', () => {
  const body =
    '429: {"code":200109,"message":"检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除，期间不支持提前恢复 [200109]","type":"rate_limit_error"}'
  assert.equal(isNonOfficialClientBlock('RATE_LIMIT', body), true)
  assert.equal(isNonOfficialClientBlock('200109', ''), true)
  assert.equal(isNonOfficialClientBlock('RATE_LIMIT', '429 rate limited'), false)
  assert.equal(isNonOfficialClientBlock(undefined, undefined), false)
  // 仍然属于"风险控制"类，必须被 bench（不能当成普通 4xx 放过）。
  assert.equal(isRiskControlLimit(body), true)

  const bench = createDesktopBench({ now: () => 1_700_000_000_000 })
  const verdict = bench.markUnavailable('desktop', 'RATE_LIMIT', body)
  assert.equal(verdict.cooldownMs, NON_OFFICIAL_CLIENT_BENCH_MS, '直接跳最长档，不给阶梯机会')
  // 与普通限流的首次窗口明显不同：后者是基础窗口。
  const ordinary = createDesktopBench({ now: () => 1_700_000_000_000 })
  assert.equal(ordinary.markUnavailable('desktop', 'RATE_LIMIT', '429 rate limit').cooldownMs, DEFAULT_POOL_COOLDOWN_MS)
})

/**
 * 200109 的窗口：默认十二小时，可由 `nonOfficialCooldownMs` 覆盖，非法值退回默认。
 *
 * 依据是 2026-12-01 的实测边界——被标记 1 小时的账号仍 429，被标记 23 小时的账号
 * 已恢复 200。原来的六小时（阶梯上限）卡在两条边界之间，很可能到点仍未解除、
 * 重试一次就重新计时。
 */
test('the non-official-client window is twelve hours by default and configurable', () => {
  assert.equal(NON_OFFICIAL_CLIENT_BENCH_MS, 12 * 60 * 60 * 1000)
  const body = '429: {"code":200109,"message":"检测到异常调用或非官方客户端访问"}'

  const fallback = createDesktopBench({ now: () => 1_000_000 })
  assert.equal(fallback.markUnavailable('desktop', 'RATE_LIMIT', body).cooldownMs, NON_OFFICIAL_CLIENT_BENCH_MS)

  const overridden = createDesktopBench({ now: () => 1_000_000, nonOfficialCooldownMs: () => 3 * 3600_000 })
  assert.equal(overridden.markUnavailable('desktop', 'RATE_LIMIT', body).cooldownMs, 3 * 3600_000)

  // 0/负数会让"每次失败都立刻重试"，必须退回默认而不是照单全收。
  const invalid = createDesktopBench({ now: () => 1_000_000, nonOfficialCooldownMs: () => 0 })
  assert.equal(invalid.markUnavailable('desktop', 'RATE_LIMIT', body).cooldownMs, NON_OFFICIAL_CLIENT_BENCH_MS)

  // 普通限流仍然走阶梯（10 分钟起步），不受这个开关影响。
  const ordinary = createDesktopBench({ now: () => 1_000_000, nonOfficialCooldownMs: () => 3 * 3600_000 })
  assert.equal(ordinary.markUnavailable('desktop', 'RATE_LIMIT', '429 rate limit').cooldownMs, DEFAULT_POOL_COOLDOWN_MS)
})
