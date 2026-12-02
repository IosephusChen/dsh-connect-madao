/**
 * Host plugin: start the loopback OpenAI bridge, merge its model catalog into
 * DSH through ConfigEditor while preserving existing provider routes, and
 * register the authenticated remote settings forwarder.
 */
import { borrowClient, startServer, type RunningServer } from './server.ts'
import { createAutoCheckinScheduler, emptyAutoCheckinState } from './auto-checkin.ts'
import { loadCredentials, DEFAULT_CRED_PATH } from './credentials.ts'
import { StsProvider } from './sts-provider.ts'
import { MadaoClient } from './client.ts'
import { discoverModels, FALLBACK_MODELS, type ModelInfo } from './models.ts'
import { readModelsCache, writeModelsCache } from './models-cache.ts'
import { scheduleRetry, isRetryableProviderError, type RetryHandle } from './retry.ts'
import { syncMadaoProviderConfig } from './provider-profile.ts'
import { registerRemoteBridge } from './remote-bridge.ts'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-connect-madao'
export const inject: string[] = ['connection', 'configEditor']

export const PROVIDER = 'madao'

/** 启动诊断落盘，便于在没有 console 的宿主环境里定位问题。 */
function diag(line: string): void {
  const dir = join(homedir(), '.dsh-connect-madao')
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'host.log'), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {}
  try {
    console.log(`[dsh-connect-madao] ${line}`)
  } catch {}
}

export interface MadaoConfig {
  enabled?: boolean
  port?: number
  gateway?: string
  ak?: string
  sk?: string
  /** 是否在启动时从网关刷新目录；false 使用兜底目录（默认 true） */
  autoSyncModels?: boolean
}

export function apply(ctx: any, config: MadaoConfig = {}): void {
  diag(`apply() called; enabled=${config.enabled} port=${config.port ?? 8765}`)
  if (config.enabled === false) {
    diag('disabled, returning')
    return
  }

  const port = config.port ?? 8765
  let server: RunningServer | undefined
  let disposed = false
  // Only forward remote settings once this plugin's own bridge is listening, so
  // credentials are never sent to another process occupying the port.
  registerRemoteBridge(ctx, port, () => !disposed && server?.server.listening === true)

  if (config.ak && config.sk) {
    process.env.MADAO_AK = config.ak
    process.env.MADAO_SK = config.sk
  }

  ctx.effect(
    () => async () => {
      disposed = true
      pendingProviderRetry?.cancel()
      pendingProviderRetry = undefined
      try {
        server?.ctx.autoCheckin?.dispose()
      } catch {}
      const running = server
      server = undefined
      await running?.close().catch(() => {})
      diag('disposed')
    },
    'dsh-connect-madao: local OpenAI bridge',
  )

  /**
   * 模型清单发现，三层降级：网关 → 本地缓存 → 内置兜底。
   *
   * 缓存这一层是新加的：清单以前只活在内存里，网关一断就退回写死在源码里的
   * 旧快照，而 ConfigEditor 里已写入的 provider 是按真清单生成的 —— 重启后
   * 模型 id 对不上，选择器里就是一堆点了不响的模型。
   */
  const discover = async (): Promise<{ models: ModelInfo[]; source: 'gateway' | 'cache' | 'fallback' }> => {
    if (config.autoSyncModels === false) return { models: FALLBACK_MODELS, source: 'fallback' }
    try {
      const loaded = await loadCredentials()
      if (disposed) return { models: FALLBACK_MODELS, source: 'fallback' }
      let creds = loaded.key
      if (!creds.securityToken) {
        const sts = new StsProvider({ ak: creds.ak, sk: creds.sk })
        creds = await sts.credentials()
      }
      if (disposed) return { models: FALLBACK_MODELS, source: 'fallback' }
      const client = new MadaoClient({ credentials: creds, gateway: config.gateway })
      const found = await discoverModels(client)
      if (found.source === 'gateway' && found.models.length > 0) {
        // 顺手刷缓存；写不进去不影响本次启动。
        await writeModelsCache(found.models)
        return { models: found.models, source: 'gateway' }
      }
      diag(`model discovery fell back (${found.error ?? '网关返回空清单'})`)
    } catch (err) {
      diag(`model discovery skipped: ${String((err as Error)?.message ?? err)}`)
    }
    const cached = await readModelsCache()
    if (cached.length > 0) {
      diag(`model catalog from cache (${cached.length} models)`)
      return { models: cached, source: 'cache' }
    }
    diag('model catalog unavailable: using built-in fallback list')
    return { models: FALLBACK_MODELS, source: 'fallback' }
  }

  /**
   * provider 写入，事务冲突时自动重投。
   *
   * 踩过的坑：安装/升级插件后，插件是在 HMR 事务里被 apply 的，此时调
   * ConfigEditor 会抛 `HMR transactions cannot be nested` —— 而这行写入只在
   * apply() 里跑一次、没有重试，于是「装完模型不出现、重启一次才出现」，
   * 用户完全无从判断这是插件问题还是配置问题。
   *
   * 这里的做法：撞上事务就退避重投（最多 5 次），事务结束后那一次就能成。
   * 重投句柄随插件卸载一起取消，避免已卸载的实例还在改 profile。
   */
  let pendingProviderRetry: RetryHandle | undefined
  const providerSync = async (
    models: ModelInfo[],
    attempt = 1,
  ): Promise<void> => {
    if (disposed) return
    try {
      const result = await syncMadaoProviderConfig(ctx, models, port, () => !disposed)
      if (disposed) return
      diag(result.conflict
        ? 'provider config unchanged: an existing madao route is not managed by this plugin'
        : result.updated
          ? `provider config merged (${models.length} models; existing channels preserved)`
          : `provider config unchanged (${models.length} models)`)
    } catch (err) {
      const message = String((err as Error)?.message ?? err)
      if (isRetryableProviderError(message) && attempt <= 5 && !disposed) {
        // 事务里写入被拒：等这一轮事务结束再试，2s → 4s → …（封顶 16s）。
        const delay = Math.min(16_000, 2_000 * 2 ** (attempt - 1))
        diag(`provider config write blocked (${message}); retry #${attempt} in ${Math.round(delay / 1000)}s`)
        const handle = scheduleRetry(() => {
          pendingProviderRetry = undefined
          void providerSync(models, attempt + 1)
        }, delay)
        pendingProviderRetry = handle
        return
      }
      diag(`provider config sync failed: ${message}`)
    }
  }

  void (async () => {
    try {
      const found = await discover()
      const models = found.models
      if (disposed) return
      await providerSync(models)
      if (disposed) return
      let hint = '未配置（请求会返回 503）'
      try {
        await loadCredentials()
        hint = '已解析'
      } catch (err) {
        diag(`loadCredentials failed: ${String(err)}`)
      }
      if (disposed) return
      const started = await startServer({ port, host: '127.0.0.1', gateway: config.gateway, models })
      // startServer itself awaits credentials and listen(); unloading during
      // those awaits must not leave a newly listening server behind.
      if (disposed) {
        await started.close()
        return
      }
      server = started
      diag(`bridge ready at ${server.url}/v1 (models=${models.length}, credentials: ${hint})`)

      // 自动签到：默认关闭，由 /settings 的开关控制。挂在这里而不是 startServer
      // 里，是因为它要复用桥接的 ctx（同一份客户端与 STS 续期）。
      const scheduler = createAutoCheckinScheduler({
        state: emptyAutoCheckinState(),
        getClient: () => borrowClient(server!.ctx),
      })
      server.ctx.autoCheckin = scheduler
      scheduler.start()
      // 开机补跑一次：命中「今天还没签」就当场领掉，不必等到下个 tick。
      void scheduler.tick().catch(() => {})
    } catch (err) {
      diag(`bridge failed to start: ${String((err as Error)?.stack ?? err)}`)
    }
  })()
}

export const meta = {
  PROVIDER,
  DEFAULT_CRED_PATH,
  models: FALLBACK_MODELS,
}