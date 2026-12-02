/**
 * 凭证加载失败后的自愈重试。
 *
 * 这是真实事故的回归测试：2026-12-02 上午 10:46，Host 重启时网络抖了一下，
 * 所有凭证来源都在换 STS 那一步 `fetch failed`。之后插件**永久**停在
 *
 *   {"ok":false,"stage":"credentials","error":"所有凭证来源都不可用：... → fetch failed"}
 *
 * 整整 8 小时，而网络早就恢复了。原因在 `ensureFreshClient()` 的第一行：
 *
 *   if (!ctx.loaded) return
 *
 * 凭证没加载上时直接返回，没有任何重试路径 —— 一次冷启动时的网络故障
 * 就等于插件报废，只能重启。
 *
 * 断言方式刻意与运行环境无关：这台机器上有可用凭证时重试会成功，CI 上没有
 * 凭证时重试会失败 —— 两种情况下「是否尝试过」都必须成立，所以用
 * 「client 出现」或「退避时间被推后」二者之一作为证据，而不是死等某一种结果。
 *
 * 反向验证：把重试段改回 `if (!ctx.loaded) return`，用例 1 必红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { borrowClient } from '../src/server.ts'

/** 构造一个「凭证未加载」的 ctx（字段与 server.ts 的 Ctx 对齐）。 */
function unloadedCtx(extra: Record<string, unknown> = {}) {
  return {
    client: null,
    sts: null,
    loaded: null,
    loadError: '所有凭证来源都不可用：fetch failed',
    models: [],
    creditFailures: 0,
    creditRetryAt: 0,
    stsFailures: 0,
    stsRetryAt: 0,
    credFailures: 0,
    credRetryAt: 0,
    ...extra,
  } as any
}

test('凭证未加载且已过退避：borrowClient 会尝试重新加载（不再直接 return）', async () => {
  const ctx = unloadedCtx()
  const retryAtBefore = ctx.credRetryAt
  await borrowClient(ctx)

  // 成功 → client 被建立；失败 → 退避时间被推后。两种都算「尝试过」。
  const recovered = ctx.client !== null
  const scheduledRetry = ctx.credRetryAt > retryAtBefore
  assert.ok(recovered || scheduledRetry, '未加载时必须真的去重试，而不是直接 return')

  if (recovered) {
    assert.equal(ctx.loadError, null, '恢复后不该还挂着旧错误')
    assert.ok(ctx.loaded, '恢复后应有 loaded 记录')
  } else {
    assert.ok(typeof ctx.loadError === 'string' && ctx.loadError.length > 0, '失败原因不能被吞掉')
  }
})

test('退避窗口内不重复尝试，避免每个请求都打 IAM', async () => {
  const future = Date.now() + 60_000
  const ctx = unloadedCtx({ credRetryAt: future })
  await borrowClient(ctx)
  assert.equal(ctx.client, null, '窗口内不该真的去加载')
  assert.equal(ctx.credRetryAt, future, '窗口内不该改动退避时间')
  assert.equal(ctx.credFailures, 0, '窗口内不该累加失败次数')
})

test('未加载时 borrowClient 返回 null 而不是抛错（自动签到依赖这一点）', async () => {
  const ctx = unloadedCtx({ credRetryAt: Date.now() + 60_000 })
  const client = await borrowClient(ctx)
  assert.equal(client, null, '没有可用客户端时应安静返回 null，让调用方等下一轮')
})