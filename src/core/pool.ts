/**
 * The account pool: pick a usable account per call, at random, and remember
 * which ones refused so the next call skips them.
 *
 * Why opt-in: routing a call to an account the user did not pick makes billing
 * unpredictable, so rotation is an explicit choice. Per-account routes (when the
 * vendor has them) stay exactly as they were.
 *
 * Selection rules:
 * - candidates are the accounts **not** in cooldown;
 * - the choice is uniform random among them (not round-robin: concurrent calls
 *   must not all land on the same account just because it was "next");
 * - when every account is benched the least-recently-failed one is reported as
 *   `none-healthy` and the caller decides, instead of silently spending an
 *   account the user was told is unusable.
 *
 * Cooldown policy (why `markUnavailable` can raise the window): a plain rate
 * limit recovers in minutes, but the upstream account-level risk control
 * (Raccoon `429 code 200108` 「异常调用」) persists — hitting a restricted
 * account again only re-confirms the restriction. `rateLimitCooldownMs`
 * therefore grows **exponentially with consecutive RATE_LIMIT hits** and is
 * persisted by the account store alongside the failure record, so a DSH
 * restart does not forget how restricted an account is.
 *
 * @module dsh-connect-desktop/core/pool
 */

import type { AccountBenchVerdict, AccountDriver, StoredAccount } from '../vendor-sdk/contracts.js'

/** Failure code used when an account has no spendable points left. */
export const NO_POINTS_CODE = 'no_points'

/** How long an account stays out of rotation after an ordinary failure. */
export const DEFAULT_POOL_COOLDOWN_MS = 10 * 60 * 1000

/**
 * 额度用光（积分不足）的冷却窗口。
 *
 * 为什么和限流分开：限流等十分钟会自己好，**额度不会**——它要等到充值或上游的
 * 每日额度刷新。共用基础窗口意味着一个零余额账号每十分钟被挑中一次、每次白烧
 * 一次必然失败的调用（用户看到的是"轮换又挑到了没钱的号"）；永久禁用又会让
 * "我刚充了钱"无路可走。
 *
 * 恢复的主路径其实不是等：两家供应商读到余额后，只要 `available > 0` 就会
 * `markHealthy`（`core/credits.ts#applyCreditRead`），所以充值/每日刷新之后
 * 下一次读余额就会把账号放回池里。这个窗口只是"用户完全不看界面"时的兜底。
 */
export const DEFAULT_POINTS_COOLDOWN_MS = 30 * 60 * 1000

/**
 * The bench window for "out of points".
 *
 * Flat, not stepped: hitting a zero-balance account again proves nothing about a
 * risk control, and waiting never tops the account up.
 */
export function pointsCooldownMs(): number {
  return DEFAULT_POINTS_COOLDOWN_MS
}

/**
 * Rate-limit cooldown ladder: consecutive hits multiply the base window.
 *
 * The consecutive count is persisted by the account store
 * (`unavailableStreak`): a hit that lands while the previous bench is still
 * running means the limit did not lift, so it is one rung higher; a hit after
 * the bench expired (or after any healthy call) restarts at 1.
 */
export const RATE_LIMIT_COOLDOWN_STEPS = [1, 2, 4, 8, 16] as const

/** Upper bound for the exponential rate-limit cooldown (six hours). */
export const RATE_LIMIT_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000

/**
 * 401 / 密钥失效的**复核**窗口（第一级 30 分钟）。
 *
 * 为什么不是"永久"：把账号钉死在"登录已失效"上，意味着即使桌面客户端自己已经把
 * token 轮换过、多设备互踢结束了、网关的误判撤销了，插件也永远不会再试一次——
 * 用户能做的只剩"重新登录"这一条，而他看到的账号其实已经好了。反之，每次调用都
 * 去试一个真死的账号同样是浪费。折中是**长退避 + 只在没有干净账号时才复核**：
 * 30 分钟 → 1h → 2h → 4h → 6h，窗口内照旧跳过。
 *
 * 复核失败不会重置用户的体验：窗口按连续命中数升档，真正死掉的账号最多每六小时
 * 被撞一次，且只在其它账号都不可用时才会发生（见 `pick()`）。
 */
export const DEFAULT_AUTH_RECHECK_MS = 30 * 60 * 1000

/** Upper bound for the auth recheck window (six hours). */
export const AUTH_RECHECK_MAX_MS = 6 * 60 * 60 * 1000

/** How long an account waits after its Nth consecutive 401 before being retried. */
export function authRecheckCooldownMs(consecutiveHits: number, baseMs: number = DEFAULT_AUTH_RECHECK_MS): number {
  const step = RATE_LIMIT_COOLDOWN_STEPS[Math.min(Math.max(consecutiveHits - 1, 0), RATE_LIMIT_COOLDOWN_STEPS.length - 1)]
  return Math.min(baseMs * (step ?? 1), AUTH_RECHECK_MAX_MS)
}

/**
 * How long an account stays out of rotation after its Nth consecutive
 * rate-limit hit.
 *
 * The consecutive count is persisted by the account store
 * (`unavailableStreak`): a hit that lands while the previous bench is still
 * running means the limit did not lift, so it is one rung higher; a hit after
 * the bench expired (or after any healthy call) restarts at 1.
 */
export function rateLimitCooldownMs(consecutiveHits: number, baseMs: number = DEFAULT_POOL_COOLDOWN_MS): number {
  const step = RATE_LIMIT_COOLDOWN_STEPS[Math.min(Math.max(consecutiveHits - 1, 0), RATE_LIMIT_COOLDOWN_STEPS.length - 1)]
  return Math.min(baseMs * (step ?? 1), RATE_LIMIT_COOLDOWN_MAX_MS)
}

/**
 * Does this failure message read as the account-level risk control rather than
 * an ordinary QPS throttle?
 *
 * Raccoon's shape is `429 {"code":200108,"type":"rate_limit_error","message":
 * "系统检测到当前账号存在异常调用…模型调用功能已暂时受限…"}`. Matching on
 * `200108` / 「异常调用」 keeps the vendor-neutral pool free of vendor ids while
 * still recognising the class of failure that must not be retried soon.
 */
export function isRiskControlLimit(message?: string): boolean {
  if (message === undefined) return false
  return /\b(200108|200109)\b|异常调用|非官方客户端|暂时受限|abnormal call|non-official client/iu.test(message)
}

/**
 * 上游判定"这是非官方客户端"（小浣熊 `429 code 200109`）。
 *
 * 与 {@link isRiskControlLimit} 分开：200108「异常调用」是**行为**画像（并发、
 * 频率、设备共用），调整用法还能改善；200109 明确写着"检测到异常调用或非官方
 * 客户端访问"，是**客户端指纹**判定——请求头、UA、SDK 痕迹这些插件侧改不动的
 * 东西。后果也不同：200109 的文案自带"限制将在几小时后自动解除，期间不支持
 * 提前恢复"，所以冷却窗口必须直接取阶梯上限，反复试探只会被重新计时。
 */
export function isNonOfficialClientBlock(code?: string, message?: string): boolean {
  if (code !== undefined && code.trim() === '200109') return true
  if (message === undefined) return false
  return /\b200109\b|非官方客户端|non-official client/iu.test(message)
}

/**
 * 200109 的默认冷却窗口：**十二小时**。
 *
 * 文案说"几小时后自动解除"，而 2026-12-01 的实测把区间收窄到：
 * 被标记 1 小时内的账号仍然 429 200109，被标记 23 小时的账号已经恢复 200。
 * 所以六小时（原值）偏短——很可能到点仍未解除，重试一次就重新计时，账号
 * 永远回不来；十二小时在两条已知边界之内，且留给真正恢复的账号一个不长的等待。
 *
 * 这是**猜测加实测边界**，不是精确值：供应商没给出确切时长，所以做成配置项
 * （`nonOfficialCooldownMs`），用户被误伤时可以自己调。
 */
export const NON_OFFICIAL_CLIENT_BENCH_MS = 12 * 60 * 60 * 1000

/**
 * Failures that mean "this login is dead **right now**".
 *
 * A 401 / `authorization_verify_error` / expired token is not a rate limit: waiting
 * ten minutes will not fix it, so it must not share the rate-limit ladder. It is
 * also not the last word — the desktop client rotates its own token, a multi-device
 * kick ends, and a gateway can withdraw a false 401 — so the account sits out for a
 * **long** window ({@link authRecheckCooldownMs}) and is then retried once, only
 * when no clean account is left (see `pick()`).
 *
 * Kept as a separate pattern from {@link disqualifiesAccount} on purpose: that one
 * answers "skip it for now", this one answers "skip it for a long time".
 */
const AUTH_FAILURE =
  /MISSING[_\s]?CREDENTIAL|authorization_verify_error|invalid[_\s-]?api[_\s-]?key|unauthori[sz]ed|\b(401|200003)\b|登录已失效|登录态已过期|令牌.*过期|token.*(?:expired|invalid)/iu

/** Failures that mean "no money right now" — recoverable by topping up. */
const POINTS_FAILURE = /余额不足|积分不足|no[_ ]?points|quota|insufficient/iu

/** Failure code `markUnavailable` stores for a rate-limited account. */
export const RATE_LIMIT_CODE = 'RATE_LIMIT'

/**
 * Failure code for "the login is fine, but every account in the pool is
 * cooling down from a rate/points bench, so this call is refused locally".
 *
 * Deliberately NOT `MISSING_CREDENTIAL`: the caller is signed in — the picker
 * keeps showing the group and the card keeps showing the login — only the
 * call-side refuses. Also deliberately NOT in any retryable list: a retry
 * would just re-read the same cooling state without touching the network.
 */
export const POOL_COOLING_CODE = 'POOL_COOLING'
/**
 * Why an account is out of rotation.
 *
 * - `auth`: 登录态/密钥失效，等下去也不会好；
 * - `points`: 额度用光，充值后可恢复；
 * - `temporary`: 限流/网络抖动之类，冷却结束就会回到池里。
 */
export type UnavailableKind = 'auth' | 'points' | 'temporary'

/**
 * Classify a recorded failure.
 *
 * The UI renders a different badge per kind, because "轮换已跳过" tells a user
 * nothing when the real problem is "这个账号的密钥已经无效了，去重新登录".
 */
export function classifyUnavailable(code?: string, message?: string): UnavailableKind {
  const text = `${code ?? ''} ${message ?? ''}`
  if (AUTH_CODES.has(code ?? '') || AUTH_FAILURE.test(text)) return 'auth'
  if (POINTS_CODES.has(code ?? '') || POINTS_FAILURE.test(text)) return 'points'
  return 'temporary'
}

/**
 * Codes that already say "this account cannot work" without any message parsing.
 *
 * `AUTH` is what the pi-ai adapter carries for a 401; the others are ours. Listing
 * them explicitly means a future adapter wording cannot silently downgrade a dead
 * account into "wait ten minutes".
 */
const AUTH_CODES = new Set(['MISSING_CREDENTIAL', 'AUTH', 'AUTH_INVALID', 'CREDENTIAL_INVALID', 'UNAUTHORIZED'])

/** Codes that mean "out of points". */
const POINTS_CODES = new Set([NO_POINTS_CODE, 'NO_POINTS', 'QUOTA_EXCEEDED', 'INSUFFICIENT_QUOTA'])

/** Does this failure survive the cooldown? */
export function isPermanentFailure(code?: string, message?: string): boolean {
  return classifyUnavailable(code, message) === 'auth'
}

/**
 * Failure classes that disqualify an account for the cooldown window.
 *
 * One list for every vendor. Vendors may append their own patterns through
 * `extraPatterns`; the shared part must never be duplicated, because the two
 * copies had already drifted (the second one had learned about
 * `authorization_verify_error` and the first had not).
 */
const DISQUALIFYING =
  /MISSING[_\s]?CREDENTIAL|authorization_verify_error|UNSUPPORTED[_\s]?CONTENT|\b(200003|1000007|100002|100004|200108)\b|登录已失效|令牌.*过期|余额不足|积分不足|quota|insufficient|rate[\s_-]?limit|异常调用|暂时受限/iu

/**
 * Codes that already mean "skip that account for now", **without** reading the
 * message.
 *
 * Why it matters: the harness classifies a bare `429 status code (no body)`
 * as `RATE_LIMIT` and the wording carries no `rate limit` substring, so a
 * message-only rule would never bench the account — the next call picks it
 * again and the upstream sees a hammer. Both vendors share this path.
 */
const DISQUALIFYING_CODES = new Set<string>([RATE_LIMIT_CODE, 'RATE_LIMITED', 'TOO_MANY_REQUESTS', ...POINTS_CODES])

/** Does this failure code mean "skip that account next time"? */
export function disqualifiesFailureCode(code: string | undefined): boolean {
  return code !== undefined && DISQUALIFYING_CODES.has(code)
}

/** Does this failure mean "skip that account next time"? */
export function disqualifiesAccount(text: string | undefined, extra?: RegExp): boolean {
  if (text === undefined) return false
  if (DISQUALIFYING.test(text)) return true
  /*
   * 与 `classifyUnavailable` 共用一条判定。
   *
   * 两份正则曾经漂移过：`classifyUnavailable` 认得 `no points`（`POINTS_FAILURE`），
   * 而这里只认 `quota|insufficient`——于是上游回一句 "no points" 时，账号被正确地
   * 归成"额度用完"，却**没有**被暂停，界面上的徽标自然也不会出现。
   */
  if (classifyUnavailable(undefined, text) !== 'temporary') return true
  return extra?.test(text) === true
}

/**
 * 限流类失败（看 code 也看文案）。
 *
 * 为什么单独一个判据：阶梯冷却只该对"上游在限流"升级；额度用光（`QUOTA_*`）
 * 升多久都没用，充值一次就恢复。文案那边只有 429/风险控制关键词，因为不同
 * 供应商的措辞完全不同。
 */
export function isRateLimitFailure(code?: string, message?: string): boolean {
  if (code !== undefined && (code === RATE_LIMIT_CODE || code === 'RATE_LIMITED' || code === 'TOO_MANY_REQUESTS')) {
    return true
  }
  if (message !== undefined && /\b429\b|rate[\s_-]?limit|too many requests/iu.test(message)) return true
  return isRiskControlLimit(message)
}

/** One benched identity's state. */
export interface DesktopBenchStatus {
  benched: boolean
  /**
   * 上次失败是 auth 类（登录态/密钥）。
   *
   * 不再等于"永不回来"：它也会在 {@link authRecheckCooldownMs} 之后被复核一次。
   * 保留这个字段是因为**错误文案**要据此分叉——auth 类该引导重新登录，限流类该
   * 引导等一会儿，两者共用一句话等于让用户去修一个没坏的东西。
   */
  permanent: boolean
  /** 解禁（或可复核）时刻，epoch ms。 */
  until?: number
}

/**
 * 桌面端登录态的内存 bench。
 *
 * 为什么需要：桌面令牌属于客户端，插件**永不写**它，所以池的持久化禁用在这里
 * 没有落点（`core/accounts.ts` 明确忽略 `desktop` 的 mark*）。但"不能持久化"
 * 不等于"不能记着"——一个被限流/失效的桌面令牌如果每次调用都重试，就是在拿
 * 用户的账号去反复确认同一个限制。窗口在失败那一刻定死，进程重启清零（重装/
 * 重登后本来也该重新判断）。
 *
 * 与小浣熊和 Loomy 共用：两个供应商的桌面身份行为必须一致，否则同一台机器上
 * 两家的表现会莫名其妙地不同。
 */
export interface DesktopBench {
  /** 记一次失败；返回实际窗口（auth 类也有窗口：到点复核一次）。 */
  markUnavailable(id: string, code: string, message: string): AccountBenchVerdict | undefined
  /** 一次成功调用清空全部失败状态。 */
  markHealthy(id: string): void
  /** 这个身份现在能不能用。 */
  status(id: string): DesktopBenchStatus
}

export interface DesktopBenchOptions {
  now?: () => number
  /** 普通失败/限流的基础窗口（配置项 `cooldownMs`）。 */
  cooldownMs?: () => number
  /** 额度用光的窗口（配置项 `pointsCooldownMs`）。 */
  pointsCooldownMs?: () => number
  /** 401 首次复核的基准窗口（配置项 `authRecheckMs`）。 */
  authRecheckMs?: () => number
  /** 200109「非官方客户端」的窗口（配置项 `nonOfficialCooldownMs`）。 */
  nonOfficialCooldownMs?: () => number
}

export function createDesktopBench(options: DesktopBenchOptions = {}): DesktopBench {
  const now = options.now ?? (() => Date.now())
  const base = (): number => {
    const value = options.cooldownMs?.()
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_POOL_COOLDOWN_MS
  }
  /** 配置值优先；非法/非正值退回共享默认（0 会让池变成"每次失败都立刻重试"）。 */
  const configured = (value: number | undefined, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
  const pointsWindow = (): number => configured(options.pointsCooldownMs?.(), pointsCooldownMs())
  const nonOfficialWindow = (): number => configured(options.nonOfficialCooldownMs?.(), NON_OFFICIAL_CLIENT_BENCH_MS)
  const authWindow = (): number => configured(options.authRecheckMs?.(), DEFAULT_AUTH_RECHECK_MS)
  const entries = new Map<
    string,
    { at: number; until?: number; streak?: number; code: string; kind: UnavailableKind }
  >()

  return {
    markUnavailable(id, code, message) {
      const previous = entries.get(id)
      const at = now()
      const kind = classifyUnavailable(code, message)
      /*
       * 三条不同的曲线，别混：
       *
       * - **限流**：阶梯（10 → 160 分钟），连续命中说明限制没解除；
       * - **auth**：阶梯但基准是 30 分钟（30 分钟 → 6 小时）——等下去不会好，
       *   但客户端可能已经换过 token，所以要复核；
       * - **额度**：**平窗**。零余额每次重试都是同一句"积分不足"，阶梯只会把
       *   刚充完钱的人挡在门外。
       */
      /*
       * 出厂判定（200109「非官方客户端访问」）直接跳最长档。
       *
       * 上游文案自己写着"限制将在几小时后自动解除，期间不支持提前恢复"，所以
       * 限流那条 10 分钟起步的阶梯对它是错的：到点时限制必然还在，撞一次就
       * 重新计时，账号等于永远回不来。这里不给阶梯机会。
       */
      const nonOfficial = isNonOfficialClientBlock(code, message)
      const stillBenched = previous?.until !== undefined && at < previous.until
      const sameKind = previous?.kind === kind
      const stepped = kind === 'auth' || (kind === 'temporary' && isRateLimitFailure(code, message))
      const streak = stepped ? (stillBenched && sameKind ? (previous?.streak ?? 1) : 0) + 1 : 0
      const window = nonOfficial
        ? nonOfficialWindow()
        : kind === 'points'
          ? pointsWindow()
          : kind === 'auth'
            ? authRecheckCooldownMs(streak, authWindow())
            : streak === 0
              ? base()
              : rateLimitCooldownMs(streak, base())
      const until = at + window
      entries.set(id, { at, until, ...(streak === 0 ? {} : { streak }), code, kind })
      return { cooldownMs: window, recoverAt: until }
    },

    markHealthy(id) {
      entries.delete(id)
    },

    status(id) {
      const entry = entries.get(id)
      if (entry === undefined) return { benched: false, permanent: false }
      const until = entry.until ?? entry.at
      return { benched: now() < until, permanent: entry.kind === 'auth', until }
    },
  }
}

export type PoolPick =
  | { kind: 'ok'; account: StoredAccount; healthy: number; total: number }
  | { kind: 'empty'; reason: string }
  | {
      kind: 'none-healthy'
      accounts: StoredAccount[]
      /**
       * 窗口内、等一会儿可能好的账号（限流、额度）。
       *
       * 以前没有这个划分，调用方在"全部不可用"时挑最久没失败的那个——于是
       * 401 的账号也会被拿去烧一次调用，用户看到的是"轮换又挑到了坏账号"。
       */
      recoverable: StoredAccount[]
      /**
       * 上次失败是 auth 类（登录态/密钥）的账号：窗口内不要去试，窗口到了会作为
       * 复核候选（`pick()` 的第二级）。**不是**永不回来——见 `authRecheckCooldownMs`。
       */
      permanent: StoredAccount[]
      /**
       * 最早一个账号可以再试的时刻（epoch ms，含 auth 复核）；一个都没有时为 `null`。
       *
       * 调用方把它变成"最早 HH:MM 自动恢复 / 自动复核"给用户，而不是再打一次上游。
       */
      recoverAt: number | null
      healthy: number
      total: number
    }

export interface AccountPool {
  /** Choose an account for one call. Never throws. */
  pick(): Promise<PoolPick>
  /** Accounts not currently benched. */
  usable(): Promise<StoredAccount[]>
  state(): Promise<{ total: number; healthy: number; entries: PoolEntryView[] }>
  /** Would the pool skip this account right now? */
  isBenched(account: StoredAccount): boolean
  /**
   * Record that a call through `id` failed in a disqualifying way.
   *
   * Returns the cooldown actually applied, so a caller can tell the user when
   * the account comes back. Rate-limit hits grow the window exponentially.
   */
  markUnavailable(id: string, code: string, message: string): Promise<{ cooldownMs: number; recoverAt: number }>
  /** Record that a call through `id` succeeded. */
  markHealthy(id: string): Promise<void>
}

/** One account's pool status, session-free. */
export interface PoolEntryView {
  id: string
  route: string
  unavailable: boolean
  unavailableAt?: number
  code?: string
  message?: string
  /** Why it is out of rotation; absent when it is healthy. */
  kind?: UnavailableKind
}

export interface PoolOptions {
  accounts: AccountDriver
  /** 普通失败/限流的基础窗口（配置项 `cooldownMs`）。 */
  cooldownMs?: () => number
  /** 额度用光的窗口（配置项 `pointsCooldownMs`）。 */
  pointsCooldownMs?: () => number
  /** 401 首次复核的基准窗口（配置项 `authRecheckMs`）。 */
  authRecheckMs?: () => number
  /** 200109「非官方客户端」的窗口（配置项 `nonOfficialCooldownMs`）。 */
  nonOfficialCooldownMs?: () => number
  now?: () => number
  /** Injectable for deterministic tests. */
  random?: () => number
  /** Vendor-specific disqualifying patterns, appended to the shared list. */
  extraPatterns?: RegExp
}

export function createAccountPool(options: PoolOptions): AccountPool {
  const now = options.now ?? (() => Date.now())
  const random = options.random ?? Math.random
  const cooldownMs = (): number => {
    const value = options.cooldownMs?.()
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_POOL_COOLDOWN_MS
  }
  /** 配置值优先；非法/非正值退回共享默认（0 会让池变成"每次失败都立刻重试"）。 */
  const configured = (value: number | undefined, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
  const pointsWindow = (): number => configured(options.pointsCooldownMs?.(), pointsCooldownMs())
  const nonOfficialWindow = (): number => configured(options.nonOfficialCooldownMs?.(), NON_OFFICIAL_CLIENT_BENCH_MS)
  const authWindow = (): number => configured(options.authRecheckMs?.(), DEFAULT_AUTH_RECHECK_MS)
  /** 上次失败是 auth 类（登录态/密钥）。文案据此分叉，不再等于"永不回来"。 */
  const isAuthFailure = (account: StoredAccount): boolean =>
    account.unavailableAt !== undefined &&
    isPermanentFailure(account.unavailableCode, account.unavailableMessage)
  /** 从来没失败过的账号：正常轮换只用这些，401 复核不会污染日常调用。 */
  const isClean = (account: StoredAccount): boolean => account.unavailableAt === undefined
  /** 窗口已经走完：限流恢复的、401 该复核的，都可以再试一次。 */
  const isDue = (account: StoredAccount): boolean => now() >= benchUntil(account)
  /**
   * 池现在愿不愿意用它。
   *
   * auth 类**不再永假**：它有一个很长的复核窗口（见 `authRecheckCooldownMs`）。
   * 窗口到了就返回 true，但 `pick()` 只有在没有干净账号时才走这一档。
   */
  const isHealthy = (account: StoredAccount): boolean => {
    if (account.unavailableAt === undefined) return true
    return isDue(account)
  }

  /**
   * 这个被禁账号什么时候解禁（epoch ms）。
   *
   * **窗口在失败那一刻定死并随记录持久化**（`unavailableUntil`），不是每次
   * 检查都从"过去了多久"现推——后者会自我延长（窗口随时间增长，永远等不到头）。
   * 旧的账号记录没有 `unavailableUntil`（其他驱动/旧版本写入的），退回基础窗口。
   */
  const benchUntil = (account: StoredAccount): number => {
    const failedAt = account.unavailableAt ?? now()
    if (account.unavailableUntil !== undefined) return account.unavailableUntil
    const base = cooldownMs()
    // 旧记录（没有 `unavailableUntil`）也得按同一套窗口推——auth 类尤其重要：
    // 旧版本写下的 401 记录没有解禁时刻，如果不在这里补上复核窗口，它会被当成
    // "一直不可用"，正是用户看到的"这个号再也不回来了"。
    const kind = classifyUnavailable(account.unavailableCode, account.unavailableMessage)
    const window =
      kind === 'points'
        ? pointsWindow()
        : kind === 'auth'
          ? authRecheckCooldownMs(1, authWindow()) // 旧记录没有解禁时刻，按第一级推
          : account.unavailableCode === RATE_LIMIT_CODE
            ? rateLimitCooldownMs(1, base)
            : base
    return failedAt + window
  }

  return {
    async pick() {
      const accounts = await options.accounts.list({ force: true })
      if (accounts.length === 0) {
        return { kind: 'empty', reason: '账号池里还没有账号，请先在账户页登录或导入。' }
      }
      /*
       * 两级挑选：
       *
       * 1. **干净账号**（从没失败过）——正常轮换只用这些；
       * 2. 没有干净账号时，才用**窗口已走完**的账号复核一次：限流恢复的、401 该
       *    验证的。这样"客户端已经换过 token"能自愈，而一个真死的账号也不会在
       *    有别的号可用时被反复撞。
       *
       * 两级都空 → none-healthy，调用方按 `recoverable` / `permanent` 说清原因。
       */
      const clean = accounts.filter(isClean)
      const due = accounts.filter((account) => !isClean(account) && isDue(account))
      const pool = clean.length > 0 ? clean : due
      if (pool.length > 0) {
        const index = Math.min(pool.length - 1, Math.floor(random() * pool.length))
        return { kind: 'ok', account: pool[index] as StoredAccount, healthy: pool.length, total: accounts.length }
      }
      // 窗口内的账号：限流/额度是可"等"的，auth 是"要复核/重登"的，分开报。
      const recoverable = accounts.filter((account) => !isAuthFailure(account))
      const recoverAt =
        accounts.length === 0 ? null : Math.min(...accounts.map((account) => benchUntil(account)))
      return {
        kind: 'none-healthy',
        accounts,
        recoverable,
        permanent: accounts.filter(isAuthFailure),
        recoverAt,
        healthy: 0,
        total: accounts.length,
      }
    },

    async usable() {
      const accounts = await options.accounts.list({ force: false })
      return accounts.filter(isHealthy)
    },

    async state() {
      const accounts = await options.accounts.list({ force: true })
      return {
        total: accounts.length,
        healthy: accounts.filter(isHealthy).length,
        entries: accounts.map((account) => {
          const unavailable = !isHealthy(account)
          return {
            id: account.id,
            route: options.accounts.routeOf(account),
            unavailable,
            ...(account.unavailableAt === undefined ? {} : { unavailableAt: account.unavailableAt }),
            ...(account.unavailableCode === undefined ? {} : { code: account.unavailableCode }),
            ...(account.unavailableMessage === undefined ? {} : { message: account.unavailableMessage }),
            ...(unavailable
              ? { kind: classifyUnavailable(account.unavailableCode, account.unavailableMessage) }
              : {}),
          }
        }),
      }
    },

    isBenched(account) {
      return !isHealthy(account)
    },

    async markUnavailable(id, code, message) {
      const verdict = await options.accounts.markUnavailable(id, code, message)
      const cooldownMsValue =
        verdict && typeof verdict.cooldownMs === 'number' && verdict.cooldownMs > 0
          ? verdict.cooldownMs
          : rateLimitCooldownMs(1, cooldownMs())
      const recoverAt =
        verdict && typeof verdict.recoverAt === 'number' && verdict.recoverAt > 0
          ? verdict.recoverAt
          : now() + cooldownMsValue
      return { cooldownMs: cooldownMsValue, recoverAt }
    },

    async markHealthy(id) {
      await options.accounts.markHealthy(id)
    },
  }
}
