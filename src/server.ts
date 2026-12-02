/**
 * OpenAI 兼容 HTTP 服务。
 *
 * 暴露：
 *   POST /v1/chat/completions   对话（流式/非流式）
 *   GET  /v1/models             模型清单
 *   GET  /healthz               自检：凭证 → STS → 密钥协商
 *
 * 只监听 127.0.0.1。
 */

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { MadaoClient } from './client.ts'
import { StsProvider } from './sts-provider.ts'
import { buildUpstreamBody, hasUnsupportedContent, type ChatRequestBody } from './protocol/body.ts'
import { makeChunk, parseUpstreamEvent, sseLine, SSE_DONE } from './protocol/sse.ts'
import { DEFAULT_CRED_PATH, candidateCredentials, loadCredentials, maskKey, migratePlaintextToEncrypted, saveCredentials, type LoadResult } from './credentials.ts'
import { FALLBACK_MODELS, type ModelInfo } from './models.ts'
import { parseStsIdentity } from './identity.ts'
import { evaluateExpiry } from './credit-expiry.ts'
import { claimAllCheckins, claimCheckin, queryCheckin, type CheckinState } from './checkin.ts'
import { chatLog, logDir, summarizeMessages } from './protocol/log.ts'
import { patchSettings, readSettings } from './settings.ts'
import { decideRequest } from './bridge-auth.ts'
import { backoffDelayMs, shouldLogFailure } from './retry.ts'
import type { AutoCheckinScheduler } from './auto-checkin.ts'

export { chatLog }

export interface ServerOptions {
  port?: number
  host?: string
  gateway?: string
  credentialPath?: string
  /** 启动时已发现的模型清单；不传则用兜底清单 */
  models?: ModelInfo[]
}

export interface RunningServer {
  server: Server
  port: number
  url: string
  close(): Promise<void>
  /**
   * 桥接内部的 ctx。
   *
   * 自动签到的调度器要复用同一份已登录客户端（含 STS 续期），否则两条链路
   * 会各自换 STS，撞上 IAM 的频率限制。
   */
  ctx: Ctx
}

/** 码道可用模型（实测自 /v1/model/builtin）。 */

interface Ctx {
  client: MadaoClient | null
  sts: StsProvider | null
  loaded: LoadResult | null
  loadError: string | null
  /** 当前生效的模型清单（网关发现结果，或兜底） */
  models: ModelInfo[]
  /** 上次用于构造 client 的凭证引用，用于判断是否需要重建 */
  lastCreds?: unknown
  /** 自动签到调度器（由 index.ts 在桥接起来后挂上并启动） */
  autoCheckin?: AutoCheckinScheduler
  /**
   * 额度查询的退避状态。
   *
   * 面板上「刷新额度」每点一次就打一次网关，网关抖动时会被连点放大。
   * 连续失败后按指数退避，成功一次清零。
   */
  creditFailures: number
  creditRetryAt: number
  /**
   * STS 续期失败的重连退避。
   *
   * 踩过的坑：网关/IAM 抖动时 `ensureFreshClient` 会一直失败，而它每条聊天
   * 请求前都跑一遍 —— 抖动期间每个请求都先白等一轮 IAM 超时。退避后只按
   * 2s→…→60s 的间隔去试，其余请求直接用手上这份（可能刚过期的）凭证先打，
   * 让网关自己判，比逐个请求卡在 IAM 上更快。
   */
  stsFailures: number
  stsRetryAt: number
  /**
   * 凭证加载失败后的重试退避。
   *
   * 启动时网络抖一下就会让所有来源都失败，`ctx.loaded` 停在 null。以前
   * 没有重试路径，插件会永久卡在「所有凭证来源都不可用」，直到重启
   * （实测卡了 8 小时）。这里给它一个 30s → 5min 的退避重试。
   */
  credFailures: number
  credRetryAt: number
  /**
   * 正在进行的凭证加载。
   *
   * 没有它就会有一类很难复现的错：凭证未加载时多个请求同时进来，各自都看到
   * `credRetryAt` 还是 0，于是一起去换 STS —— 既浪费 IAM 配额，又可能交错：
   * A 成功建立了 client，B 随后失败并把 `ctx.client` 清成 null，刚恢复的连接
   * 被并发的失败者打回原点。并发时复用同一个 Promise。
   */
  credLoading?: Promise<void>
  /**
   * 凭证加载实现，默认 `loadClientInto`。
   *
   * 只为测试注入：并发、失败不清空这类路径要精确数「调用了几次」，
   * 而真实实现会去连 IAM，结果随网络状态变化，测不稳。
   */
  credLoader?: (ctx: Ctx, opts?: { gateway?: string; credentialPath?: string }) => Promise<void>
  /** 最近一次成功读到的额度。退避窗口内直接回它，并标明已过期多久。 */
  creditStale?: CreditInfo & { staleMs: number; cachedAt?: number }
  /**
   * 角色信息的缓存。
   *
   * `/snap-manager/v1/member/roles` 是企业角色，几乎不变，但胶囊每 60 秒
   * 调一次 `/diag/account`，每次都拉一遍 —— 一小时 60 次纯浪费的网关往返。
   * 缓存 10 分钟：够快反映权限变更，又砍掉 90% 的请求。
   */
  rolesCache?: { roles: unknown[]; at: number; account: string }
  /**
   * 已同步给 provider 的账号指纹（AK 前 8 位 + 来源）。
   *
   * 换了账号就必须清掉额度/签到/退避记录 —— 否则界面上会挂着上一个人的余额，
   * 看起来像是新账号还有钱。AK 变了但数字没变是最难发现的那种错。
   */
  syncedAccount?: string
}

/**
 * 确保 client 用的是**当前有效**的 STS。
 *
 * 踩过的坑：MadaoClient 构造时接收的是凭证快照，之后不会再更新。
 * STS 有效期只有 1 小时，过期后客户端仍拿旧 token 签名，网关直接回
 * `APIG.0602 Bad request: the security token has expired`。
 *
 * StsProvider.get() 自带缓存与提前 10 分钟续期，未过期时返回**同一个引用**，
 * 所以这里用引用比较判断是否需要重建客户端 —— 成本几乎为零。
 */
/**
 * 账号指纹：AK 前 8 位 + 来源。
 *
 * 只看 AK 就够了 —— 同一个 AK 后面挂的永远是一个账号。加上来源是为了让
 * 「同一份 AK 从环境变量切到文件」这种无害变化也被当成同一账号，避免白清。
 */
export function accountFingerprint(loaded: LoadResult): string {
  const ak = String(loaded.key.ak ?? '').slice(0, 8)
  return `${loaded.source}:${ak}`
}

/**
 * 账号变了就清掉与账号绑定的旧状态。
 *
 * 踩过的坑：换账号后，界面上的额度、签到结果、失败计数全都留着上一个账号的，
 * 看起来很像是「新账号里还有钱」—— 这种错不但难看，还会让人误判额度够不够。
 */
export function resetAccountState(ctx: Ctx, loaded: LoadResult): void {
  const next = accountFingerprint(loaded)
  const previous = ctx.syncedAccount
  ctx.syncedAccount = next
  // 首次同步（previous 为空）不算换账号：那只是刚启动。
  if (previous === undefined || previous === next) return
  ctx.creditFailures = 0
  ctx.creditRetryAt = 0
  ctx.creditStale = undefined
  ctx.stsFailures = 0
  ctx.stsRetryAt = 0
  ctx.rolesCache = undefined
  ctx.autoCheckin?.resetAccount()
  chatLog(`account changed (${previous} → ${next})：已清空额度/签到缓存`)
}

async function ensureFreshClient(ctx: Ctx): Promise<void> {
  // 凭证没加载上（启动时断网、IAM 抖动、刚填完凭证）：按退避重试，
  // 而不是一直返回 —— 否则一次冷启动时的网络故障会让插件永久不可用。
  if (!ctx.loaded) {
    if (Date.now() < ctx.credRetryAt) return
    // 已经有一次加载在路上：等它的结果，不要再发一次。
    if (ctx.credLoading) {
      await ctx.credLoading
      return
    }
    ctx.credFailures += 1
    const loading = (ctx.credLoader ?? loadClientInto)(ctx).finally(() => {
      ctx.credLoading = undefined
    })
    ctx.credLoading = loading
    await loading
    if (ctx.loaded) {
      ctx.credFailures = 0
      ctx.credRetryAt = 0
      chatLog('credentials: 重试成功，桥接已恢复')
    } else {
      const delay = backoffDelayMs(ctx.credFailures, CREDIT_BACKOFF_BASE_MS, CREDIT_BACKOFF_MAX_MS)
      ctx.credRetryAt = Date.now() + delay
      if (shouldLogFailure(ctx.credFailures)) {
        chatLog(`credentials: 重试失败（第 ${ctx.credFailures} 次，退避 ${Math.round(delay / 1000)}s）`)
      }
    }
    return
  }
  // 账号判断放在最前面：即使不需要换 STS（例如直接用三件套），也可能换了账号。
  resetAccountState(ctx, ctx.loaded)
  if (!ctx.sts) return
  // 直接用登录态三件套时无法续期，只能等它过期
  if (ctx.loaded.key.securityToken) return
  // 上一轮续期刚失败、还没到重试时间：先用手上这份凭证打，
  // 让网关判（它自己会报 0602），不要每个请求都堵在 IAM 超时上。
  if (Date.now() < ctx.stsRetryAt) return
  try {
    const creds = await ctx.sts.get()
    ctx.stsFailures = 0
    ctx.stsRetryAt = 0
    if (ctx.lastCreds !== creds) {
      ctx.client = new MadaoClient({ credentials: creds })
      ctx.lastCreds = creds
      chatLog('client rebuilt with refreshed STS')
    }
  } catch (e) {
    ctx.stsFailures += 1
    const delay = backoffDelayMs(ctx.stsFailures, 2_000, 60_000)
    ctx.stsRetryAt = Date.now() + delay
    // 持续失败时只在第 1 次和每 10 次记一行 —— 否则一次网关抖动能刷满整个日志。
    if (shouldLogFailure(ctx.stsFailures)) {
      chatLog(
        `STS refresh failed (${ctx.stsFailures} 次，退避 ${Math.round(delay / 1000)}s)：${String((e as Error)?.message ?? e).slice(0, 160)}`,
      )
    }
  }
}

/**
 * 给自动签到调度器取「当前可用的客户端」。
 *
 * 先续一次 STS（`ensureFreshClient`），再返回；凭据没就绪时返回 null 而不是
 * 抛错 —— 那不是故障，只是桥接还在初始化。
 */
export async function borrowClient(ctx: Ctx): Promise<MadaoClient | null> {
  await ensureFreshClient(ctx)
  return ctx.client
}

/**
 * 按优先级加载凭证并建立 client：env → 加密文件 → 明文文件 → 旧路径 → 码道登录态。
 *
 * 只看"文件存在"不够：AK 被停用后文件还在、格式也对，但换 STS 会一直 0301，
 * 用户就会被卡在一个用不了的来源上。所以每个来源都真连一次，用第一个能用的。
 *
 * 抽成函数是为了**失败后能重试**：以前这段只在 startServer 里跑一次，启动时
 * 网络抖一下（`fetch failed`），ctx.loaded 就永远是 null，之后
 * `ensureFreshClient()` 第一行 `if (!ctx.loaded) return` 直接返回 ——
 * 插件永久停在「所有凭证来源都不可用」，直到重启。实测就是这么卡了 8 小时。
 */
export async function loadClientInto(
  ctx: Ctx,
  opts: { gateway?: string; credentialPath?: string } = {},
): Promise<void> {
  try {
    if (await migratePlaintextToEncrypted()) {
      chatLog('credentials: 已把明文凭证迁移为 DPAPI 加密')
    }

    const candidates = await candidateCredentials(opts.credentialPath)
    if (candidates.length === 0) {
      throw new Error('未找到任何可用凭证来源（环境变量 / 凭证文件 / 码道登录态）')
    }

    const failures: string[] = []
    for (const c of candidates) {
      try {
        if (c.key.securityToken) {
          const probe = new MadaoClient({
            credentials: { ak: c.key.ak, sk: c.key.sk, securityToken: c.key.securityToken },
            gateway: opts.gateway,
          })
          await probe.ensureSessionKey()
          ctx.loaded = c
          ctx.client = probe
          ctx.loadError = null
          chatLog(`credentials: 采用 ${c.label}（三件套）`)
          return
        }

        const sts = new StsProvider({ ak: c.key.ak, sk: c.key.sk })
        const creds = await sts.credentials()
        ctx.loaded = c
        ctx.sts = sts
        ctx.client = new MadaoClient({ credentials: creds, gateway: opts.gateway })
        ctx.lastCreds = creds
        ctx.loadError = null
        chatLog(`credentials: 采用 ${c.label}（已换 STS）`)
        return
      } catch (e) {
        const msg = String((e as Error)?.message ?? e).slice(0, 200)
        failures.push(`${c.label} → ${msg}`)
        chatLog(`credentials: 跳过 ${c.label}（${msg}）`)
      }
    }

    throw new Error(`所有凭证来源都不可用：\n${failures.map((f) => `  ${f}`).join('\n')}`)
  } catch (err) {
    // 只在真的没加载上时才清空：并发场景下可能已经有别的调用 succeed 了，
    // 把它的结果清掉会让刚恢复的桥接立刻又不可用。
    if (!ctx.client) {
      ctx.loaded = null
    }
    ctx.loadError = err instanceof Error ? err.message : String(err)
  }
}

export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const port = opts.port ?? 8765
  const host = opts.host ?? '127.0.0.1'

  const ctx: Ctx = {
    client: null,
    sts: null,
    loaded: null,
    loadError: null,
    models: opts.models ?? FALLBACK_MODELS,
    creditFailures: 0,
    creditRetryAt: 0,
    stsFailures: 0,
    stsRetryAt: 0,
    credFailures: 0,
    credRetryAt: 0,
  }

  await loadClientInto(ctx, opts)

  const server = createServer((req, res) => {
    handle(req, res, ctx).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(err?.message ?? err), type: 'internal_error' } }))
        return
      }
      try {
        res.end()
      } catch {}
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port

  return {
    server,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
    ctx,
  }
}

async function handle(req: IncomingMessage, res: ServerResponse, ctx: Ctx): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)

  // 访问控制集中在一处判定，避免「加了个新路由忘了鉴权」。
  //
  // 以前这里回 `Access-Control-Allow-Origin: <任意 Origin>`，理由是「只监听
  // 127.0.0.1 所以安全」。但 127.0.0.1 只挡住了外网，挡不住**用户浏览器里
  // 的其它网页** —— 任何站点都能跨源读走 /diag/credit 里的 AK/SK 掩码、
  // 通过 /diag/credentials 覆写凭证。插件自己的界面走 DSH 同源转发
  // （remote-bridge.ts），根本不需要 CORS，所以这里直接关死。
  const decision = decideRequest(req.method, url.pathname, {
    ...(typeof req.headers.origin === 'string' ? { origin: req.headers.origin } : {}),
    ...(typeof req.headers.authorization === 'string' ? { authorization: req.headers.authorization } : {}),
  })
  if (decision.kind === 'reject') {
    return json(res, decision.status, { error: { message: decision.message, type: decision.type } })
  }
  if (decision.kind === 'preflight') {
    // 没有 CORS 放行头，预检只能是「不允许」。
    res.writeHead(204)
    res.end()
    return
  }
  if (decision.kind === 'healthz') {
    return json(res, 200, await healthz(ctx, { minimal: decision.minimal }))
  }

  // 界面设置：输入框胶囊显隐、自动签到开关。
  //
  // 走桥接而不是 DSH 的插件 config，是因为这两个开关要求「点一下立刻生效」——
  // 写 config 会触发插件重载，把桥接服务和在途对话一起掀掉。
  //
  // GET 顺带返回自动签到的运行状态（上次跑了没、领到多少），面板据此显示
  // 「上次：已自动签到，+100 积分」。
  if (url.pathname === '/settings' && (req.method === 'GET' || req.method === 'POST')) {
    if (req.method === 'GET') {
      const settings = await readSettings()
      return json(res, 200, {
        ok: true,
        settings,
        autoCheckin: ctx.autoCheckin ? ctx.autoCheckin.state() : null,
      })
    }
    let payload: any = {}
    try {
      payload = JSON.parse(await readBody(req, BODY_LIMITS.settings))
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        return json(res, 413, { error: { message: err.message, type: 'request_too_large' } })
      }
      return json(res, 400, { error: { message: '请求体不是合法 JSON' } })
    }
    const patch: { composerChip?: boolean; autoCheckin?: boolean } = {}
    if (typeof payload.composerChip === 'boolean') patch.composerChip = payload.composerChip
    if (typeof payload.autoCheckin === 'boolean') patch.autoCheckin = payload.autoCheckin
    if (Object.keys(patch).length === 0) {
      return json(res, 400, { error: { message: '没有可更新的字段' } })
    }
    try {
      const settings = await patchSettings(patch)
      // 等这一轮跑完再回包：否则前端拿到的是上一轮的状态，刚打开会显示「已关闭」。
      if (ctx.autoCheckin) {
        try {
          await ctx.autoCheckin.tick()
        } catch {}
      }
      return json(res, 200, {
        ok: true,
        settings,
        autoCheckin: ctx.autoCheckin ? ctx.autoCheckin.state() : null,
      })
    } catch (e) {
      return json(res, 500, { error: { message: `保存设置失败：${String((e as Error)?.message ?? e)}` } })
    }
  }

  // 浮层用：账号 + 额度（额度每次现查）
  if (req.method === 'GET' && (url.pathname === '/diag/account' || url.pathname === '/diag/credit')) {
    // `/diag/account` 是输入框胶囊每 60 秒的轮询 —— 必须走退避，不能连点网关；
    // `/diag/credit` 是用户主动「刷新额度」，跳过退避。
    return json(res, 200, await accountInfo(ctx, { force: url.pathname === '/diag/credit' }))
  }

  // 「测试」按钮：STS → 协商 → 模型 → 额度 全链路自检。
  // 自检是幂等的，GET / POST 都接受 —— 前端浮层用的是 bridgeJson（GET），
  // 只注册 POST 会让「测试并刷新额度」报 HTTP 404。
  if ((req.method === 'POST' || req.method === 'GET') && url.pathname === '/diag/test') {
    return json(res, 200, await runSelfTest(ctx))
  }

  // 福利/签到：查询状态（GET，安全）与执行领取（POST，一天只有一次）
  //
  // 接口是从码道客户端抓出来的（extension.js 里 welfareClaimUrl 拼的是
  // ${policyCenterDomain}/v1/ops/claim，policyCenterDomain 就是网关域名）：
  //   列表  GET  /v1/ops/delivery?channel=IDE
  //   领取  POST /v1/ops/claim    { campaignId, idempotentKey, channel:"IDE" }
  //   确认  POST /v1/ops/confirm  { campaignId }   ← claim 之后必须补这一步
  //
  // 具体逻辑在 checkin.ts（白名单、多活动、confirm 都在那儿），这里只做
  // 路由和错误包装 —— 那边要能被单元测试直接 import，不能绑在 HTTP 上。
  if (url.pathname === '/diag/checkin' && (req.method === 'GET' || req.method === 'POST')) {
    await ensureFreshClient(ctx)
    if (!ctx.client) {
      return json(res, 503, { error: { message: ctx.loadError ?? '凭证未加载', type: 'credentials_error' } })
    }
    try {
      // GET 只查不领 —— 签到一天一次，绝不因为"打开了面板"就替用户点掉
      const state: CheckinState =
        req.method === 'GET' ? await queryCheckin(ctx.client) : await claimCheckin(ctx.client)
      return json(res, 200, state)
    } catch (e) {
      chatLog(`checkin ERROR ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      return json(res, 502, {
        error: { message: `签到接口调用失败：${String((e as Error)?.message ?? e)}`, type: 'checkin_error' },
      })
    }
  }

  // 领取**所有**可领的签到类活动（含 confirm），面板上是另一个按钮。
  // 与 /diag/checkin 分开：那个的语义是「签今天的到」，这个才是「全部领一遍」。
  if (req.method === 'POST' && url.pathname === '/diag/checkin/all') {
    await ensureFreshClient(ctx)
    if (!ctx.client) {
      return json(res, 503, { error: { message: ctx.loadError ?? '凭证未加载', type: 'credentials_error' } })
    }
    try {
      return json(res, 200, await claimAllCheckins(ctx.client))
    } catch (e) {
      chatLog(`checkin/all ERROR ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      return json(res, 502, {
        error: { message: `批量签到失败：${String((e as Error)?.message ?? e)}`, type: 'checkin_error' },
      })
    }
  }

  // 保存 AK/SK 到 credentials.json。
  //
  // 之前面板上的「保存」按钮只改本地 React state，什么都没写盘 —— 用户以为存好了，
  // 重启后凭证还是旧的。这里补上真正的持久化。
  if (req.method === 'POST' && url.pathname === '/diag/credentials') {
    let payload: any = {}
    try {
      payload = JSON.parse(await readBody(req, BODY_LIMITS.credentials))
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        return json(res, 413, { error: { message: err.message, type: 'request_too_large' } })
      }
      return json(res, 400, { error: { message: '请求体不是合法 JSON' } })
    }
    const ak = String(payload.ak ?? '').trim()
    const sk = String(payload.sk ?? '').trim()
    if (!ak || !sk) {
      return json(res, 400, { error: { message: 'Access Key ID 与 Secret Access Key 都不能为空' } })
    }
    let saved: { encrypted: boolean; path: string }
    try {
      // saveCredentials 内部优先用 DPAPI 加密存储，不可用时才回退明文
      saved = await saveCredentials({ ak, sk })
      chatLog(
        `credentials saved via panel → ${saved.path}` +
          ` (${saved.encrypted ? 'DPAPI 加密' : '⚠ 明文，DPAPI 不可用'}, ak=${ak.slice(0, 4)}…)`,
      )
    } catch (e) {
      return json(res, 500, {
        error: {
          message:
            `保存凭证失败：${String((e as Error)?.message ?? e)}` +
            `\n可改用环境变量 MADAO_AK / MADAO_SK。`,
        },
      })
    }

    // 立即用新凭证重建客户端，不重启也生效
    try {
      const reloaded = await loadCredentials()
      // 用户在这里手填 AK/SK 时，多半就是换账号 —— 必须在换之前把旧账号的
      // 额度/签到记录清掉，否则界面会挂着上一个人的余额。
      resetAccountState(ctx, reloaded)
      ctx.loaded = reloaded
      ctx.loadError = null
      if (reloaded.key.securityToken) {
        ctx.client = new MadaoClient({
          credentials: {
            ak: reloaded.key.ak,
            sk: reloaded.key.sk,
            securityToken: reloaded.key.securityToken,
          },
        })
        ctx.sts = null
      } else {
        const sts = new StsProvider({ ak: reloaded.key.ak, sk: reloaded.key.sk })
        const creds = await sts.credentials()
        ctx.sts = sts
        ctx.client = new MadaoClient({ credentials: creds })
        ctx.lastCreds = creds
      }
      chatLog(`credentials reloaded after save (source=${reloaded.source})`)
    } catch (e) {
      return json(res, 200, {
        ok: true,
        warning: `已写入，但立即加载失败（重启 DSH 后生效）：${String((e as Error)?.message ?? e)}`,
      })
    }
    return json(res, 200, { ok: true, source: ctx.loaded?.source })
  }

  if (req.method === 'GET' && url.pathname === '/v1/models') {
    return json(res, 200, {
      object: 'list',
      data: ctx.models.map((m) => ({
        id: m.id,
        object: 'model',
        owned_by: 'huawei-codearts',
        name: m.name,
        // 下划线是 OpenAI 生态的惯例，驼峰给前端面板用。
        // 之前只给了下划线，而面板读 m.context / m.maxOutput / m.supportsImages，
        // 结果三列全是 undefined —— `m.context.toLocaleString()` 直接抛错，
        // 模型 tab 一打开就崩。
        context_window: m.context,
        max_output_tokens: m.maxOutput,
        supports_images: m.supportsImages,
        default_strength: m.defaultStrength,
        context: m.context,
        maxOutput: m.maxOutput,
        supportsImages: m.supportsImages,
        defaultStrength: m.defaultStrength,
        ratio: m.ratio,
        strengths: m.strengths,
        description: m.description,
      })),
    })
  }

  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    // STS 只有 1 小时寿命，每次对话前确保客户端拿的是最新凭证，
    // 否则会以 APIG.0602（security token expired）失败。
    await ensureFreshClient(ctx)
    if (!ctx.client) {
      return json(res, 503, { error: { message: ctx.loadError ?? '凭证未加载', type: 'credentials_error' } })
    }

    // 借用码道登录态时，三件套有明确到期时间，过点就必然 APIG.0602。
    // 与其让用户看到一行英文原始错误，不如提前拦住并告诉他该做什么。
    if (ctx.loaded?.source === 'codearts') {
      const exp = typeof ctx.loaded.key.expiresAt === 'number' ? ctx.loaded.key.expiresAt : ctx.loaded.expiresAtMs
      if (typeof exp === 'number' && Date.now() > exp) {
        const mins = Math.max(1, Math.round((Date.now() - exp) / 60000))
        chatLog(`chat REJECT codearts credential expired ${mins}min ago`)
        return json(res, 401, {
          error: {
            message:
              `码道登录态的临时凭证已经过期（过期约 ${mins} 分钟）。\n` +
              `这不是模型故障：临时凭证只有几小时寿命，插件无法替你续期。\n` +
              `恢复办法：打开一次码道客户端让它刷新登录态 → 回到这里点「测试连接」。\n` +
              `想一劳永逸，就在账号页填永久 AK/SK（插件会自动换 STS 并续期）。`,
            type: 'credentials_expired',
          },
        })
      }
    }
    let body: ChatRequestBody
    try {
      body = JSON.parse(await readBody(req, BODY_LIMITS.chat)) as ChatRequestBody
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        return json(res, 413, {
          error: { message: err.message, type: 'request_too_large' },
          // 连接里还有没读完的字节，不关掉会被当成下次请求的开头。
        })
      }
      return json(res, 400, { error: { message: '请求体不是合法 JSON', type: 'invalid_request_error' } })
    }
    return chatCompletion(res, req, ctx.client, body, ctx.models)
  }

  json(res, 404, { error: { message: `未知路径 ${url.pathname}`, type: 'not_found' } })
}

/**
 * 归一化上游请求参数。
 *
 * 1. model id 大小写：清单里 `GLM-5.2` 是大写，传小写时网关**静默返回空内容**
 *    （不是报错，只是没有任何 delta）—— 必须纠正成清单里的写法。
 * 2. 思考强度：DSH / OpenAI 侧用 `reasoning_effort`，
 *    码道上游用 `strength`，这里统一映射。
 */

/**
 * 粗估一段内容的 token 数。
 *
 * 系数是用网关返回的真实 `prompt_tokens` 校准过的（实测 5 组样本）：
 *
 *   请求                 旧算法(cjk/1.5,other/3.5)   网关真实   旧算法偏差
 *   无工具                       593                   306      1.94×
 *   377 工具/短 desc            76825                 63619      1.21×
 *   377 工具/中 desc           160225                110974      1.44×
 *   377 工具/长 desc           311025                197029      1.58×
 *   纯中文 250K 字符            71450                 35734      2.00×
 *
 * 旧系数系统性高估 1.2–2 倍，导致本该放行的请求被拦（GLM-5.2 就是这样被误拦的）。
 * 这里换成校准后的系数：CJK≈2.5 字符/token，其余≈5 字符/token。
 *
 * 仍会有误差，所以宁可**低估**（漏拦）也不要高估（误拦）：
 * 误拦会让模型完全不可用，漏拦只是让网关返回空内容，而空内容现在会被日志和
 * SSE error 事件标记出来，可诊断。
 */
/**
 * 估算 token 数，用于在发请求前判断是否超出上下文窗口。
 *
 * **图片必须单独处理，不能按 base64 字符数折算。**
 *
 * 踩过的坑：早期版本把 `data:image/png;base64,...` 当成普通文本逐字符统计，
 * 按 `字符/5` 折算。但模型看的不是 base64 字符，而是解码后的图像 ——
 * 一张 1024×1024 的图通常只有几百到一千多 token，而它的 base64 有几十万字符。
 *
 * 实测（真实会话，712 条消息 / 428 个工具 / 12 张图）：
 *   旧算法：1,380,616 tokens  → 超过 1,048,576 的窗口，被守卫拦下
 *   网关真实：405,009 tokens  → 直连能正常返回内容
 *   偏差 3.41×，其中 80% 来自 12 张图片的 base64（5.25 MB）
 *
 * 现改为：base64 图片按张数估（每张约 1500 token），文本部分照旧按字符类型折算。
 * 同一请求重新估算为 297,288，偏差变成 0.73× —— 方向是**低估**，
 * 对守卫来说是可接受的一侧（低估只是漏拦，网关自己还会兜底；
 * 高估则会把本来能跑的请求拦死）。
 */
const IMAGE_TOKEN_ESTIMATE = 1500

function estimateTokens(value: unknown): number {
  let cjk = 0
  let other = 0
  let images = 0

  // 先把 base64 图片换成占位符，避免几 MB 的字符污染统计
  const text = JSON.stringify(value ?? '', (_k, v) => {
    if (typeof v === 'string' && v.startsWith('data:image/')) {
      images++
      return '__IMG__'
    }
    return v
  })

  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0
    // CJK 统一表意文字 + 扩展 A + 兼容表意 + 全角标点
    if (
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0x3000 && c <= 0x303f) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      cjk++
    } else {
      other++
    }
  }
  return Math.ceil(cjk / 2.5 + other / 5) + images * IMAGE_TOKEN_ESTIMATE
}

/**
 * 把客户端传来的 model 值还原成网关认识的 model_id。
 *
 * DSH 在模型选择器里显示的是 `displayName(m)` = `名称 · 倍率`（如 `GLM-5.2 · 0.7x`），
 * 上层很可能把这个显示名原样塞进请求体。网关不认显示名 —— 实测 `GLM-5.2 · 0.7x`
 * 会返回 HTTP 200 但 content 为空，表现成 `EMPTY_RESPONSE`，很难查。
 *
 * 所以这里按 id → 名称 → 去掉倍率后缀，逐级回退。
 */
function resolveModelId(input: string, models: ModelInfo[]): string | null {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  const low = raw.toLowerCase()

  // 1. model_id 精确（忽略大小写）—— 网关要求大写时这一步就纠正了
  const byId = models.find((m) => m.id.toLowerCase() === low)
  if (byId) return byId.id

  // 2. 显示名精确（`名称 · 倍率`）
  const shown = (m: ModelInfo) => (m.ratio ? `${m.name} · ${m.ratio}` : m.name)
  const byShown = models.find((m) => shown(m) === raw || m.name === raw)
  if (byShown) return byShown.id

  // 3. 忽略大小写的显示名
  const byShownCi = models.find((m) => shown(m).toLowerCase() === low || m.name.toLowerCase() === low)
  if (byShownCi) return byShownCi.id

  // 4. 砍掉 ` · 倍率` 尾巴再试（倍率可能被上层改写过）
  const stripped = raw.split('·')[0].trim()
  if (stripped && stripped !== raw) {
    const s = stripped.toLowerCase()
    const byStrip = models.find((m) => m.id.toLowerCase() === s || m.name.toLowerCase() === s)
    if (byStrip) return byStrip.id
  }

  // 找不到就返回 null。绝不能原样透传 —— 网关遇到不认识的模型名同样会
  // 返回 HTTP 200 + 空 content，上层只能看到 EMPTY_RESPONSE，没法查。
  return null
}

function normalizeRequest(body: ChatRequestBody, models: ModelInfo[]): ChatRequestBody {
  const out: ChatRequestBody = { ...body }

  const resolved = resolveModelId(String(body.model ?? ''), models)
  // 解析失败时置空，由调用方给出明确报错（而不是透传给网关换来一个空响应）
  out.model = resolved ?? ''

  const effort = body.strength ?? (body.reasoning_effort as string | undefined)
  if (typeof effort === 'string' && effort) out.strength = effort

  return out
}

export async function chatCompletion(
  res: ServerResponse,
  req: IncomingMessage,
  client: MadaoClient,
  rawBody: ChatRequestBody,
  ctxModels: ModelInfo[],
): Promise<void> {
  // 桥接只转发文本。带上图片就明确拒绝，避免 flattenContent 静默吃掉。
  // 图片（image_url）现在是支持的：网关实测能真正看到图。
  // 只有音频、file 这类网关不认的 part 才拒绝，避免静默丢内容。
  const unsupported = hasUnsupportedContent(rawBody.messages)
  if (unsupported) {
    return json(res, 400, {
      error: {
        message:
          `不支持的内容类型：${unsupported}。` +
          `桥接目前转发 text 与 image_url（图片），其他类型（音频、file 等）网关不认。`,
        type: 'unsupported_content',
      },
    })
  }

  const body = normalizeRequest(rawBody, ctxModels)
  const wantStream = body.stream !== false
  const id = `chatcmpl-${Date.now().toString(36)}`
  const model = body.model

  // 未知模型直接拒绝。
  // 网关遇到不认识的 model 名会返回 HTTP 200 + 空 content，上层只看到
  // EMPTY_RESPONSE，完全不知道是模型名写错了。这里提前给出可用清单。
  if (!model) {
    const requestId = String(rawBody.model ?? '')
    chatLog(`chat REJECT unknown model ${JSON.stringify(requestId)}`)
    return json(res, 400, {
      error: {
        message:
          `未知模型：${JSON.stringify(requestId)}\n` +
          `可用模型（model_id 或界面上的显示名都可）：\n` +
          ctxModels.map((m) => `  ${m.id}${m.ratio ? `（显示名 ${m.name} · ${m.ratio}）` : ''}`).join('\n'),
        type: 'model_not_found',
      },
    })
  }

  // 上下文超窗口必须在这里挡住。
  // 实测：请求超过模型窗口时，网关**不报错**，而是正常返回一个 content 为空的流，
  // DSH 只能显示 `EMPTY_RESPONSE: returned a completed response with no content`，
  // 完全看不出真正原因（比如 294k 的会话塞给只有 202752 窗口的 GLM-5.2）。
  const info = ctxModels.find((m) => m.id === model)
  // 输出上限按模型收敛（见 clampMaxTokens）。放在拿到 info 之后构建，
  // 否则 max_completion_tokens 会被丢掉、退回 65536。
  const upstreamBody = buildUpstreamBody(body, info?.maxOutput)
  // 估算要覆盖整个请求体（含 tools）——DSH 会带几百个工具定义，
  // 只算 messages 会严重低估，真超限时拦不住。
  const estMessages = estimateTokens(rawBody.messages)
  const toolCount = Array.isArray((rawBody as any).tools) ? (rawBody as any).tools.length : 0
  // 没有 tools 时直接记 0 —— estimateTokens([]) 会把 "[]" 这两个字符也算出来
  const estTools = toolCount > 0 ? estimateTokens((rawBody as any).tools) : 0
  const estTokens = estMessages + estTools

  // ── 请求体体积守卫 ──────────────────────────────────────────
  //
  // 网关对**单次请求体**有约 10 MB 的硬上限，超了只会返回一条
  // 语焉不详的 `InferHub.001001005.400 The request param is invalid`，
  // 完全不说是体积问题，极难排查。
  //
  // 实测边界（同一个真实会话，逐步增加消息数）：
  //   345 条  9.45 MB  → ✓ 正常
  //   347 条 10.24 MB  → ✗ 001001005
  //
  // 这个限制插件突破不了（body 由 DSH 给），但可以提前拦住并说清原因，
  // 免得用户对着"参数无效"瞎猜。阈值取 9.5 MB，留一点余量。
  const BODY_LIMIT_BYTES = 9.5 * 1024 * 1024
  let bodyBytes = 0
  try {
    bodyBytes = Buffer.byteLength(JSON.stringify(upstreamBody), 'utf8')
  } catch {
    bodyBytes = 0
  }
  if (bodyBytes > BODY_LIMIT_BYTES) {
    const mb = (bodyBytes / 1024 / 1024).toFixed(2)
    const toolCountForMsg = Array.isArray((rawBody as any).tools) ? (rawBody as any).tools.length : 0
    const msgCount = Array.isArray(rawBody.messages) ? rawBody.messages.length : 0
    chatLog(`chat REJECT body ${mb}MB (msgs ${msgCount} + tools ${toolCountForMsg}) > 9.5MB for ${model}`)

    const smaller = ctxModels
      .filter((m) => m.context <= 262144)
      .slice(0, 4)
      .map((m) => `${m.name}（${m.context}）`)

    // 413 Payload Too Large，不是 400。
    // 语义上这是"客户端发了太多"，不是"参数写错了"。DSH 对 413 的处理
    // 是当成容量问题（可以触发压缩或提示用户开新会话），对 400 则当参数
    // 错误——后者会让人去查配置，方向完全错。
    // 参考 dsh-connect-workbuddy 的同类处理：它也用 413 + request_too_large。
    return json(res, 413, {
      error: {
        message:
          `当前会话的请求体 ${mb} MB，超过码道网关约 10 MB 的单次上限。\n` +
          `这不是配置问题，网关会返回「参数无效」而不说是体积超了。\n\n` +
          `怎么解决（任选其一）：\n` +
          `  1. 开新会话，把需要延续的结论复制过去 —— 最直接\n` +
          `  2. 换成窗口更小的模型，让 DSH 更早压缩历史` +
          (smaller.length ? `：${smaller.join('、')}` : '') +
          `\n  3. 检查会话里有没有大图片，它们的 base64 占体积最多\n\n` +
          `当前：${msgCount} 条消息 + ${toolCountForMsg} 个工具定义`,
        type: 'request_too_large',
      },
    })
  }

  if (info && info.context > 0) {
    // 闸门 = 真实输入上限 × 1.2
    //
    // 两个关键修正：
    //
    // 1) **不能用 context_window**。网关的 `context_window` 比真实可用的
    //    `max input length` 大 4096，那部分是给输出预留的。实测：
    //      glm-5.2-sft-harmony  context_window=202752  真实上限=196608
    //      deepseek-v4.1-flash  context_window=1048576 真实上限=1044480
    //    按 context_window 算闸门，会让超限请求一路放行到网关，
    //    用户只看到 `81001.400 Prompt length exceeds`。
    //
    // 2) 系数保持 1.2（估算没有 tokenizer，实测偏差 1.15–2.0×）。
    //    曾经按 0.9 倍拦，结果 GLM-5.2 的 377 工具请求被误判为超限，
    //    但网关官方计数只有 172491（窗口 202752），完全能跑。
    //    两害相权：漏拦只是网关报错（现在错误已经很清楚），
    //    误拦会让模型彻底不可用。
    const RESERVED_FOR_OUTPUT = 4096
    const realInputLimit = Math.max(1, info.context - RESERVED_FOR_OUTPUT)
    const limit = Math.floor(realInputLimit * 1.2)
    if (estTokens > limit) {
      const bigger = ctxModels
        .filter((m) => m.context - RESERVED_FOR_OUTPUT > estTokens)
        .sort((a, b) => a.context - b.context)
        .slice(0, 4)
        .map((m) => `${m.name}（${m.context - RESERVED_FOR_OUTPUT}）`)
      chatLog(
        `chat REJECT context ${estTokens} (msgs ${estMessages} + tools ${estTools}/${toolCount}) > ${limit} for ${model}`,
      )
      // 把被拦下的请求体落盘，便于事后用真实请求直接打网关复核估算是否准确。
      // 只保留最后一次，避免堆积。
      try {
        writeFileSync(join(logDir(), 'last-rejected.json'), JSON.stringify(rawBody), 'utf8')
        chatLog('chat REJECT 请求体已存至 ~/.dsh-connect-madao/last-rejected.json')
      } catch {}
      // 工具定义往往是主要占用。如果光 tools 就超窗口，那就不是"压缩会话"能解决的，
      // 必须换模型或减少插件/MCP —— 这点要说清楚，否则用户会以为是对话历史太长。
      const toolsAloneExceed = estTools > limit
      return json(res, 400, {
        error: {
          message:
            `上下文超出「${info.name}」的窗口 ${info.context}（可用约 ${limit}）：\n` +
            `  工具定义 ${estTools}（${toolCount} 个）\n` +
            `  对话与系统提示 ${estMessages}\n` +
            `  合计 ${estTokens} tokens\n` +
            (toolsAloneExceed
              ? `\n注意：光工具定义就超过了该模型整个窗口，所以哪怕新开会话、只发一个字也装不下。\n` +
                `这不是对话历史太长，压缩会话没有用 —— 需要换窗口更大的模型，或者禁用一些插件/MCP 服务器来减少工具数量。\n`
              : `\n可以压缩会话、开新对话，或换窗口更大的模型。\n`) +
            (bigger.length ? `窗口够用的模型：${bigger.join('、')}` : `请减少工具数量或换更大的模型。`),
          type: 'context_length_exceeded',
        },
      })
    }
  }

  // 记录实际发往网关的关键参数，便于排查空响应
  const rb = rawBody as any
  // 聚合 + 头尾采样，长度不随消息数增长（以前逐条列出，最长的一条 35KB、
  // 占整个日志体积的 93%）。
  const msgBrief = summarizeMessages(rb.messages)
  // 前缀指纹：缓存是按 token 前缀匹配的，长度相同不代表内容相同。
  // 记录第一条 system 的 sha256 前 8 位，对比两次请求就能看出前缀是否稳定 ——
  // 指纹一致却没命中，才是网关的问题；指纹变了，就是上游 prompt 在变。
  const prefixMsg = (rb.messages ?? []).find((m: any) => m.role === 'system' || m.role === 'developer')
  const sysHash = prefixMsg
    ? createHash('sha256')
        .update(typeof prefixMsg.content === 'string' ? prefixMsg.content : JSON.stringify(prefixMsg.content))
        .digest('hex')
        .slice(0, 8)
    : 'none'
  chatLog(
    `chat in=${JSON.stringify(String(rawBody.model ?? ''))} → out=${JSON.stringify(model)}` +
      ` strength=${JSON.stringify(body.strength ?? null)}` +
      ` max_tokens=${rb.max_tokens ?? '未传'} max_completion_tokens=${rb.max_completion_tokens ?? '未传'}` +
      ` → 实际发给网关=${(upstreamBody as any).max_tokens}` +
      ` stream=${wantStream} est_tokens=${estTokens}` +
      ` msgs=${msgBrief} tools=${Array.isArray(rb.tools) ? rb.tools.length : 0}` +
      ` sysHash=${sysHash}` +
      ` 顶层字段=${Object.keys(rb).join('|')}`,
  )

  // 标 busy / idle 让码道的并发名额及时释放（上限 3 个）。
  // 失败静默：心跳只是优化，不能影响对话本身。
  void client.heartbeat('busy')
  const markIdle = () => {
    void client.heartbeat('idle')
  }

  // 上游取消链路：客户端一断开就 abort，网关那边的生成随之中断。
  //
  // 踩过的坑：以前 chatStream() 根本不接受 signal，DSH 里点「停止」只是把
  // 本机这条 HTTP 连接关掉，上游 SSE 仍在继续生成 —— token 照烧，额度照扣，
  // 用户以为停了。`req` 的 close 在 HTTP/1.1 下既覆盖正常结束也覆盖断开，
  // 所以用 `aborted` 位区分，只有真断开才 abort。
  const upstreamAbort = new AbortController()
  let clientGone = false
  const onClientClose = () => {
    if (!res.writableEnded) {
      clientGone = true
      upstreamAbort.abort()
    }
  }
  req.on('close', onClientClose)

  let up: ReadableStream<Uint8Array>
  try {
    up = await client.chatStream(upstreamBody, {}, upstreamAbort.signal)
  } catch (err) {
    req.off('close', onClientClose)
    markIdle()
    if (upstreamAbort.signal.aborted) {
      chatLog(`chat aborted before upstream stream model=${model}`)
      if (!res.headersSent) res.end()
      return
    }
    throw err
  }
  const reader = up.getReader()
  const decoder = new TextDecoder()
  /** 关闭读端：取消上游读、解除事件监听，保证无论走哪条分支都只做一次。 */
  const releaseUpstream = async () => {
    req.off('close', onClientClose)
    try {
      await reader.cancel()
    } catch {}
  }

  /** 逐事件解析上游流。 */
  async function* events(): AsyncGenerator<ReturnType<typeof parseUpstreamEvent>> {
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        if (buf.trim()) {
          for (const line of buf.split('\n')) {
            if (line.startsWith('data:')) yield parseUpstreamEvent(line.slice(5))
          }
        }
        return
      }
      buf += decoder.decode(value, { stream: true })
      let sep: number
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, sep)
        buf = buf.slice(sep + 2)
        for (const line of block.split('\n')) {
          if (line.startsWith('data:')) yield parseUpstreamEvent(line.slice(5))
        }
      }
    }
  }

  if (!wantStream) {
    let text = ''
    let reasoning = ''
    let finish: string | null = null
    let usage: any
    // 非流式要把分片的 tool_calls 按 index 合并成完整调用再返回
    const mergedCalls: any[] = []
    for await (const ev of events()) {
      if (ev.reasoning) reasoning += ev.reasoning
      if (ev.text) text += ev.text
      if (ev.toolCalls) {
        for (const tc of ev.toolCalls as any[]) {
          const idx = typeof tc?.index === 'number' ? tc.index : mergedCalls.length
          const cur = mergedCalls[idx] ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
          if (tc.id) cur.id = tc.id
          if (tc.type) cur.type = tc.type
          if (tc.function?.name) cur.function.name += tc.function.name
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments
          mergedCalls[idx] = cur
        }
      }
      // 网关的内容审核/参数错误会以 error_code 形式塞进一条 [DONE] 帧。
      // 不识别它就只能看到"有结束信号但没内容"，上层报 EMPTY_RESPONSE。
      if (ev.error) {
        chatLog(`chat UPSTREAM_ERROR model=${model} code=${ev.error.code} msg=${ev.error.message.slice(0, 200)}`)
        await releaseUpstream()
        markIdle()
        return json(res, 400, {
          error: { message: `${ev.error.message}（${ev.error.code}）`, type: 'upstream_error', code: ev.error.code },
        })
      }
      if (ev.finish) finish = ev.finish
      if (ev.usage) usage = ev.usage
    }
    await releaseUpstream()
    chatLog(
      `chat done model=${model} content_len=${text.length} reasoning_len=${reasoning.length}` +
        ` tool_calls=${mergedCalls.length} cached=${(usage as any)?.prompt_tokens_details?.cached_tokens ?? 0}/${usage?.prompt_tokens ?? 0} finish=${finish ?? 'stop'}` +
        (text.length === 0 && mergedCalls.length === 0 ? '  ⚠ content 为空且无工具调用' : ''),
    )
    markIdle()
    return json(res, 200, {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: text,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            ...(mergedCalls.length > 0 ? { tool_calls: mergedCalls.filter(Boolean) } : {}),
          },
          finish_reason: finish ?? 'stop',
        },
      ],
      ...(usage ? { usage } : {}),
    })
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, max-age=0, must-revalidate',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(sseLine(makeChunk(id, model, { role: 'assistant' })))

  let finish: string | null = null
  let usage: any
  // 流式路径也要统计正文/思考的字数 —— 否则 content 为空时日志里什么都看不出来，
  // 只能看到一句 finish=stop，和 DSH 的 EMPTY_RESPONSE 对不上。
  let contentChars = 0
  let reasoningChars = 0
  let textEvents = 0
  let reasoningEvents = 0
  let toolCallEvents = 0
  /** 上游以 error_code 帧报的错（如内容审核拦截），非空表示本轮失败 */
  let upstreamErrorMessage = ''
  /** 本机这一侧是否还能写（客户端断开后就不能写了） */
  const writable = () => !clientGone && !res.writableEnded
  try {
    for await (const ev of events()) {
      if (!writable()) break
      if (ev.reasoning) {
        reasoningChars += ev.reasoning.length
        reasoningEvents++
        res.write(sseLine(makeChunk(id, model, { reasoning_content: ev.reasoning })))
      }
      if (ev.text) {
        contentChars += ev.text.length
        textEvents++
        res.write(sseLine(makeChunk(id, model, { content: ev.text })))
      }
      // 工具调用帧原样透传。上游按 index 分片下发 arguments，
      // 由 DSH 自己累积成完整调用 —— 这里绝不能丢，否则模型的
      // 操作意图整体消失，表现为「有思考没内容」然后中断。
      if (ev.toolCalls) {
        toolCallEvents++
        res.write(sseLine(makeChunk(id, model, { tool_calls: ev.toolCalls })))
      }
      // 网关的内容审核/参数错误会以 error_code 形式塞进一条 [DONE] 帧。
      // 必须转成明确的 SSE 错误帧，否则用户只看到 EMPTY_RESPONSE，
      // 完全不知道是图片被内容审核拦了还是别的原因。
      if (ev.error) {
        chatLog(`chat stream UPSTREAM_ERROR model=${model} code=${ev.error.code} msg=${ev.error.message.slice(0, 200)}`)
        res.write(
          sseLine({
            error: { message: `${ev.error.message}（${ev.error.code}）`, type: 'upstream_error', code: ev.error.code },
          }),
        )
        upstreamErrorMessage = ev.error.message
        break
      }
      if (ev.finish) finish = ev.finish
      if (ev.usage) usage = ev.usage
    }
  } catch (err) {
    if (!upstreamAbort.signal.aborted && writable()) {
      res.write(sseLine({ error: { message: String((err as Error)?.message ?? err), type: 'upstream_error' } }))
    }
    chatLog(`chat stream ERROR model=${model} ${String((err as Error)?.message ?? err).slice(0, 160)}`)
  }

  await releaseUpstream()

  // 客户端已经走了：不要补收尾帧，也不要把这轮记成正常结束。
  if (clientGone) {
    chatLog(`chat stream CLIENT_GONE model=${model} content=${contentChars}(${textEvents}段) — 上游已取消`)
    markIdle()
    return
  }

  // 上游报过错：错误帧已经发出去，这里**直接结束**。
  //
  // 以前这条路径会继续补 `finish:'stop'` + `[DONE]`，于是半截回答在只看
  // finish_reason 的客户端里显示成「正常完成」—— 一次失败的对话被记成成功，
  // 用户还以为模型答完了。带上 error 帧一起看才是真话。
  if (upstreamErrorMessage) {
    chatLog(
      `chat stream FAILED model=${model} content=${contentChars}(${textEvents}段) — 错误帧后不再补 finish/DONE`,
    )
    res.end()
    markIdle()
    return
  }

  if (usage) {
    res.write(sseLine({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage }))
  }
  res.write(sseLine(makeChunk(id, model, {}, finish ?? 'stop')))
  res.write(SSE_DONE)
  res.end()
  chatLog(
    `chat done stream model=${model} finish=${finish ?? 'stop'}` +
      ` content=${contentChars}(${textEvents}段) reasoning=${reasoningChars}(${reasoningEvents}段)` +
      ` tool_calls=${toolCallEvents}帧` +
      // cached/prompt：网关只在**真的命中前缀缓存**时才返回 cached_tokens，
      // 所以这行是判断缓存是否生效的唯一依据。配合请求行的 sysHash 看：
      //   sysHash 相同 + cached>0  → 缓存正常
      //   sysHash 相同 + cached=0  → 网关那边没命中，值得反馈
      //   sysHash 每次都变          → 是上游 prompt 在变，不是插件的问题
      ` cached=${(usage as any)?.prompt_tokens_details?.cached_tokens ?? 0}/${usage?.prompt_tokens ?? 0}` +
      // 有工具调用时 content 为空是正常的（模型在调工具，不是产文本），不能报"空响应"
      (contentChars === 0 && toolCallEvents === 0
        ? reasoningChars === 0
          ? '  ⚠ 完全空响应'
          : '  ⚠ content 为空'
        : ''),
  )
  markIdle()
}

/**
 * 自检信息。
 *
 * @param options.minimal 未带令牌时只回答存活与阶段，不暴露额度/AK/签到。
 *   浏览器或本机其它进程能在不知道令牌的前提下探测到的东西，仅此而已。
 */
async function healthz(ctx: Ctx, options: { minimal?: boolean } = {}): Promise<unknown> {
  if (!ctx.loaded || !ctx.client) {
    const stage = ctx.loadError ? 'credentials' : 'starting'
    return options.minimal ? { ok: false, stage } : { ok: false, stage, error: ctx.loadError }
  }
  if (options.minimal) {
    // 不调 ensureSessionKey：它会产生一次网络往返，未鉴权的探针不该触发。
    return { ok: true, stage: 'ready' }
  }
  const masked = maskKey(ctx.loaded.key.ak, ctx.loaded.key.sk)
  try {
    const key = await ctx.client.ensureSessionKey()
    const stsExpiry = ctx.sts?.expiresAtMs() ?? null
    return {
      ok: true,
      stage: 'ready',
      credentials: { source: ctx.loaded.source, ...masked },
      sts: stsExpiry ? { expiresAt: new Date(stsExpiry).toISOString() } : 'provided',
      sessionKey: { keyId: key.keyId, ttlSec: Math.round((key.expiresAt - Date.now()) / 1000) },
      models: ctx.models.length,
    }
  } catch (err) {
    return {
      ok: false,
      stage: 'handshake',
      error: String((err as Error)?.message ?? err),
      credentials: { source: ctx.loaded.source, ...masked },
    }
  }
}

/** 积分额度。字段取自 /snap-manager/v1/statistics/plugin 的 metrics。 */
export interface CreditInfo {
  /** 套餐总额度 */
  total: number
  used: number
  remain: number
  /** 基础包 */
  basic?: { amount: number; used: number; remain: number }
  /** 赠送包 */
  bonus?: { amount: number; used: number; remain: number }
  /** 按需付费包 */
  onDemand?: { amount: number; used: number; remain: number }
  /** 累计消耗 token */
  totalTokens?: number
  /**
   * 即将到期的积分数量（上游 package_credit_expiring_amount）。
   *
   * 体验版 / 活动赠送的积分按批次到期、过期即清零，这是唯一能提前知道
   * 「有多少积分要作废」的信号。
   */
  expiringAmount?: number
  /** 套餐周期（上游顶层 start_date / end_date，YYYY-MM-DD） */
  packageStart?: string
  packageEnd?: string
}

function pickMetric(list: any[], name: string): any | undefined {
  return list.find((m) => m?.name === name)
}

/**
 * 从汇总指标里取「即将到期」的积分。
 *
 * 上游只在 usageTotalPackageCredit / usageBonusPackageCredit 上带
 * package_credit_expiring_amount，分项指标（basic / onDemand）没有。
 * 2026-11-20 实测两者报的是**同一个值**（33.54，同一批积分），
 * 所以取首个命中就返回 —— 累加会翻倍。
 *
 * 取不到就当 0，绝不因为一个可选字段把整个额度查询打成失败。
 */
export function pickExpiring(list: any[]): number {
  for (const name of ['usageTotalPackageCredit', 'usageBonusPackageCredit']) {
    const m = pickMetric(list, name)
    if (m && m.package_credit_expiring_amount != null) {
      const n = Number(m.package_credit_expiring_amount)
      if (Number.isFinite(n) && n > 0) return n
    }
  }
  return 0
}

/** 读积分额度。失败返回 null，不影响其它诊断项。 */
async function queryCredit(client: MadaoClient): Promise<CreditInfo | null> {  try {
    const r = (await client.getJson('/snap-manager/v1/statistics/plugin')) as {
      metrics?: any[]
      start_date?: unknown
      end_date?: unknown
    }
    const list = r?.metrics ?? []
    const total = pickMetric(list, 'usageTotalPackageCredit')
    if (!total) return null
    const pkg = (m: any) =>
      m ? { amount: Number(m.package_credit_amount ?? 0), used: Number(m.package_credit_used ?? 0), remain: Number(m.package_credit_remain ?? 0) } : undefined
    const tokens = pickMetric(list, 'usageTokenChatMessages')
    return {
      total: Number(total.package_credit_amount ?? 0),
      used: Number(total.package_credit_used ?? 0),
      remain: Number(total.package_credit_remain ?? 0),
      basic: pkg(pickMetric(list, 'usageBasicPackageCredit')),
      bonus: pkg(pickMetric(list, 'usageBonusPackageCredit')),
      onDemand: pkg(pickMetric(list, 'usageOnDemandPackageCredit')),
      totalTokens: tokens ? Number(tokens.usage_token_num ?? 0) : undefined,
      // package_credit_expiring_amount 只在两个「汇总」指标上出现，
      // 分项指标（basic / onDemand）没有这个字段，所以取汇总那份。
      expiringAmount: pickExpiring(list),
      packageStart: typeof r?.start_date === 'string' ? r.start_date : undefined,
      packageEnd: typeof r?.end_date === 'string' ? r.end_date : undefined,
    }
  } catch {
    return null
  }
}

/** 企业角色信息的缓存时长（10 分钟）。 */
const ROLES_CACHE_MS = 10 * 60_000

/** 额度接口失败后的退避上限（5 分钟）与基数（30 秒）。 */
const CREDIT_BACKOFF_BASE_MS = 30_000
const CREDIT_BACKOFF_MAX_MS = 5 * 60_000

/**
 * 带退避的额度读取。
 *
 * 面板上的「刷新额度」是用户手点的，连点几下不该变成连打网关；网关抖动时
 * 更不该每次重试都完整走一遍 IAM → 网关。失败按 30s→…→5min 退避，窗口内
 * 直接返回上一次的成功结果并标记 `staleMs`，界面就能显示「上次：xx（3 分钟前）」。
 *
 * 成功一次立刻清零：这个退避只用来压住连续失败，不是限流器。
 */
export async function queryCreditThrottled(ctx: Ctx, client: MadaoClient, force = false): Promise<unknown> {
  const now = Date.now()
  if (!force && now < ctx.creditRetryAt) {
    // 退避窗口内：有旧值就给旧值，没有就明说「正在退避」。
    if (ctx.creditStale) {
      return {
        ...ctx.creditStale,
        staleMs: now - (ctx.creditStale.cachedAt ?? now),
        creditError: `额度接口暂时不可用，这是上一次的结果（已退避 ${Math.ceil((ctx.creditRetryAt - now) / 1000)}s）`,
      }
    }
    return { creditError: `额度接口暂时不可用，${Math.ceil((ctx.creditRetryAt - now) / 1000)}s 后重试` }
  }
  const credit = await queryCredit(client)
  if (credit) {
    ctx.creditFailures = 0
    ctx.creditRetryAt = 0
    ctx.creditStale = { ...credit, cachedAt: Date.now(), staleMs: 0 } as CreditInfo & { staleMs: number; cachedAt: number }
    return credit
  }
  ctx.creditFailures += 1
  const delay = backoffDelayMs(ctx.creditFailures, CREDIT_BACKOFF_BASE_MS, CREDIT_BACKOFF_MAX_MS)
  ctx.creditRetryAt = Date.now() + delay
  // 只在第一次与每 10 次记一行：持续失败时把日志留给真正有用的信息。
  if (shouldLogFailure(ctx.creditFailures)) {
    chatLog(`credit query failed (${ctx.creditFailures} 次，退避 ${Math.round(delay / 1000)}s)`)
  }
  return ctx.creditStale
    ? { ...ctx.creditStale, creditError: '额度接口暂时不可用，这是上一次的结果' }
    : { creditError: '额度接口暂时不可用' }
}

/**
 * 账号与额度详情。给输入框的「码道」浮层用。
 *
 * 额度默认现查，但失败会退避（见 queryCreditThrottled）；`force` 由面板上
 * 显式的「刷新额度」按钮传，跳过退避但不清零失败计数。
 */
export async function accountInfo(ctx: Ctx, options: { force?: boolean } = {}): Promise<unknown> {
  if (!ctx.loaded || !ctx.client) {
    return { ok: false, stage: 'credentials', error: ctx.loadError }
  }
  const masked = maskKey(ctx.loaded.key.ak, ctx.loaded.key.sk)
  // 身份来自 securityToken。直接用三件套时它在 loaded 里；
  // 只配 AK/SK 时看 STS 缓存，缓存为空才真去换一次。
  let token = ctx.loaded.key.securityToken ?? ctx.sts?.peek()?.securityToken
  if (!token && ctx.sts) {
    try {
      token = (await ctx.sts.get()).securityToken
    } catch {}
  }
  const identity = parseStsIdentity(token)
  // 借码道登录态时拿到的是临时三件套，会把到期时间一起带出来，
  // 面板要据此提示"还剩几分钟 / 已过期"。
  const borrowedExpiry =
    ctx.loaded.source === 'codearts'
      ? (typeof ctx.loaded.key.expiresAt === 'number'
          ? ctx.loaded.key.expiresAt
          : (ctx.loaded.expiresAtMs ?? null))
      : null
  const base: any = {
    ak: masked.ak,
    sk: masked.sk,
    source: ctx.loaded.source,
    account: identity.accountName,
    userId: identity.userId,
    /** 码道登录态借来的临时凭证到期时间（epoch ms）；永久 AK/SK 为 null */
    expiresAtMs: borrowedExpiry,
    /** 是否为临时凭证 —— 面板据此显示过期提示 */
    temporary: ctx.loaded.source === 'codearts',
  }
  try {
    const key = await ctx.client.ensureSessionKey()
    const stsExpiry = ctx.sts?.expiresAtMs() ?? null
    base.sts = stsExpiry ? { expiresAt: new Date(stsExpiry).toISOString(), ttlSec: Math.round((stsExpiry - Date.now()) / 1000) } : 'provided'
    base.sessionKey = { keyId: key.keyId, ttlSec: Math.round((key.expiresAt - Date.now()) / 1000) }

    // force 由「刷新额度」这类主动操作传入：用户明确点了，就该跳过退避真去查一次。
    const credit = await queryCreditThrottled(ctx, ctx.client, options.force === true)
    if (credit) {
      base.credit = credit
      // 到期预警：expiringAmount 是上游给的「即将到期」数量，
      // 这个字段以前完全没被读，导致积分悄悄清零都没人知道。
      // 退避期间的旧值不带完整字段，所以只在有 remain 时才判断。
      if (typeof (credit as CreditInfo).remain === 'number') {
        const notice = evaluateExpiry(credit as CreditInfo)
        if (notice.level !== 'none') base.creditExpiry = notice
      }
    }

    // 角色信息拿不到也无所谓，纯展示 —— 所以缓存，不每次都拉。
    const accountKey = accountFingerprint(ctx.loaded)
    const cached = ctx.rolesCache
    if (cached && cached.account === accountKey && Date.now() - cached.at < ROLES_CACHE_MS) {
      base.roles = cached.roles
    } else {
      try {
        const roles = (await ctx.client.getJson('/snap-manager/v1/member/roles')) as any
        const list = roles?.enterprise_roles ?? []
        ctx.rolesCache = { roles: list, at: Date.now(), account: accountKey }
        base.roles = list
      } catch {
        // 拉失败时如果有旧值就继续用，别让一次抖动把界面上已有的角色清空。
        if (cached) base.roles = cached.roles
      }
    }

    return { ok: true, stage: 'ready', ...base }
  } catch (err) {
    return { ok: false, stage: 'handshake', error: String((err as Error)?.message ?? err), ...base }
  }
}

/**
 * 「测试」按钮：把整条链路走一遍。
 *
 * 1. 重新换 STS（失败即账号异常）
 * 2. 丢弃旧会话密钥重新协商
 * 3. 拉模型清单
 * 4. 读一次额度
 *
 * 每步单独记结果，方便看出卡在哪。
 */
async function runSelfTest(ctx: Ctx): Promise<unknown> {
  // 自检本来就是为了「搞不定时点一下试试」，所以先给一次重新加载的机会，
  // 而不是看到「未加载」就直接返回 —— 那会让用户在断网恢复后仍然点不动。
  if (!ctx.loaded) {
    await loadClientInto(ctx)
  }
  if (!ctx.loaded) return { ok: false, steps: [{ name: '凭证', ok: false, detail: ctx.loadError ?? '未加载' }] }

  const steps: Array<{ name: string; ok: boolean; detail?: string; ms?: number }> = []

  const step = async (name: string, fn: () => Promise<string | void>) => {
    const t0 = Date.now()
    try {
      const detail = await fn()
      steps.push({ name, ok: true, detail: detail || undefined, ms: Date.now() - t0 })
      return true
    } catch (e) {
      steps.push({ name, ok: false, detail: String((e as Error)?.message ?? e).slice(0, 200), ms: Date.now() - t0 })
      return false
    }
  }

  // 1) 强制刷新凭证：优先重读码道登录态（零配置场景下这是唯一来源）
  const stsOk = await step('凭证就绪', async () => {
    // 重新加载一次，能捡到用户在码道里刚刷新过的登录态
    let reloaded: LoadResult | null = null
    try {
      reloaded = await loadCredentials()
    } catch {}
    if (reloaded) {
      resetAccountState(ctx, reloaded)
      ctx.loaded = reloaded
      ctx.loadError = null
      if (!reloaded.key.securityToken && !ctx.sts) {
        try {
          ctx.sts = new StsProvider({ ak: reloaded.key.ak, sk: reloaded.key.sk })
        } catch {}
      }
    }

    const l = ctx.loaded
    if (!l) throw new Error(ctx.loadError ?? '未加载')

    if (l.key.securityToken) {
      const left = typeof l.key.expiresAt === 'number' ? Math.round((l.key.expiresAt - Date.now()) / 60000) : null
      const from = l.source === 'codearts' ? '码道登录态' : l.source
      return `${from} · 临时凭证${left !== null ? `，剩 ${left} 分钟` : ''}`
    }

    const sts = new StsProvider({ ak: l.key.ak, sk: l.key.sk })
    const creds = await sts.credentials()
    ctx.sts = sts
    ctx.client = new MadaoClient({ credentials: creds })
    return `永久 AK/SK · 已换 STS，有效至 ${new Date(sts.expiresAtMs() ?? 0).toLocaleTimeString()}`
  })
  if (!stsOk) return { ok: false, steps }

  // 2) 重新协商会话密钥（换模型也靠这个，避免用旧 key）
  await step('密钥协商', async () => {
    ctx.client!.resetSessionKey()
    const k = await ctx.client!.ensureSessionKey()
    return `keyId ${k.keyId.slice(0, 8)} · TTL ${Math.round((k.expiresAt - Date.now()) / 1000)}s`
  })

  // 3) 拉模型清单
  await step('模型清单', async () => {
    const { discoverModels } = await import('./models.ts')
    const found = await discoverModels(ctx.client!)
    if (found.source === 'gateway') {
      ctx.models = found.models
      return `${found.models.length} 个模型`
    }
    throw new Error(found.error ?? '网关未返回清单')
  })

  // 4) 额度
  await step('积分额度', async () => {
    const c = await queryCredit(ctx.client!)
    if (!c) throw new Error('额度接口无返回')
    return `剩余 ${c.remain} / 共 ${c.total}`
  })

  const ok = steps.every((s) => s.ok)
  return { ok, steps }
}

/** 请求体超限。单独成类，好让调用方区分「太大」和「不是合法 JSON」。 */
class BodyTooLarge extends Error {
  // 不用 TS 参数属性（`constructor(readonly limit)`）：Node 的
  // `--experimental-strip-types` 是 strip-only 模式，不支持语法糖。
  readonly limit: number
  constructor(limit: number) {
    super(`请求体超过上限 ${Math.round(limit / 1024)}KB`)
    this.name = 'BodyTooLarge'
    this.limit = limit
  }
}

/** 各入口的请求体上限。聊天给足余量（9.5MB 的业务守卫在更上层），其它入口只该收小 JSON。 */
const BODY_LIMITS = {
  chat: 12 * 1024 * 1024,
  settings: 64 * 1024,
  credentials: 8 * 1024,
} as const

/**
 * 读请求体，**边读边计数**，超限立刻停。
 *
 * 以前是无上限地把所有 chunk 攒进数组再 `Buffer.concat`：一个异常客户端
 * （或 DSH 自己某次把巨长的会话整个发过来）会把整份内容先吃进内存，之后
 * 那个 9.5MB 的业务守卫才基于序列化结果报错 —— 守卫来得太晚。
 *
 * 超限时 `req.destroy()` 是必要的：不销毁的话连接会停在半读状态，客户端
 * 还在发，服务端已经不收了。
 */
function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (c: Buffer) => {
      if (settled) return
      size += c.length
      if (size > maxBytes) {
        // 只停止接收，不销毁连接：先让调用方把 413 发出去，客户端才看得到
        // 「太大了」而不是一个没头没脑的 ECONNRESET。剩下的字节由 413 响应
        // 的 Connection: close 收尾。
        req.pause()
        fail(new BodyTooLarge(maxBytes))
        return
      }
      chunks.push(Buffer.from(c))
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))))
  })
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    // 413 意味着请求体没读完：连接必须关掉，否则残留字节会被当成下一个请求。
    ...(status === 413 ? { Connection: 'close' } : {}),
  })
  res.end(body)
}

















