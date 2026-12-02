/**
 * 账号切换与额度退避的回归测试。
 *
 * 两个都是「数字看起来对、其实是别人的」这类最难察觉的错：
 *
 *   1. **换账号不清旧状态** —— 换了 AK 之后界面还挂着上一个账号的余额和签到结果。
 *      用户会以为新账号还有钱，额度判断直接错。
 *   2. **额度接口失败不退避** —— 面板连点「刷新」就变成连打网关，网关抖动时更糟；
 *      而且每次失败都写一行日志，一次抖动能把 chat.log 刷满。
 *
 * 反向验证：把 resetAccountState 里的清理块删掉，用例 1 必红；
 * 把 queryCreditThrottled 的退避判断去掉，用例 3 必红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { accountFingerprint, resetAccountState, queryCreditThrottled } from '../src/server.ts'
import type { LoadResult } from '../src/credentials.ts'

function loaded(ak: string, source: LoadResult['source'] = 'file'): LoadResult {
  return { key: { ak, sk: 'sk-test' }, source }
}

/** 最小可用的 ctx：只带被测试函数会碰的字段。 */
function emptyCtx() {
  return {
    client: null,
    sts: null,
    loaded: null,
    loadError: null,
    models: [],
    creditFailures: 0,
    creditRetryAt: 0,
    stsFailures: 0,
    stsRetryAt: 0,
    resets: 0,
    autoCheckin: {
      resetAccount() {
        // 用计数记录「确实通知了调度器」
        ;(this as any).called = ((this as any).called ?? 0) + 1
      },
    },
  } as any
}

test('指纹取 AK 前 8 位 + 来源：AK 变了才算换账号', () => {
  assert.equal(accountFingerprint(loaded('HPUAABCDEFG12345')), 'file:HPUAABCD')
  assert.notEqual(accountFingerprint(loaded('HPUAABCDEFG12345')), accountFingerprint(loaded('HPUAXYZ0000012345')))
  // 同一份 AK 从 env 切到文件：来源变了，指纹也变 —— 这是刻意的，
  // 因为它往往意味着「用户从临时环境变量切到了永久凭证」。
  assert.notEqual(accountFingerprint(loaded('HPUAABCDEFG12345', 'env')), accountFingerprint(loaded('HPUAABCDEFG12345')))
})

test('首次同步不算换账号：刚启动不该清任何东西', () => {
  const ctx = emptyCtx()
  resetAccountState(ctx, loaded('HPUAABCDEFG12345'))
  assert.equal(ctx.creditFailures, 0)
  assert.equal(ctx.autoCheckin.called, undefined)
})

test('换账号必须清额度缓存、退避计数与签到记录', () => {
  const ctx = emptyCtx()
  resetAccountState(ctx, loaded('HPUAABCDEFG12345'))
  // 上一个账号积累的状态
  ctx.creditFailures = 7
  ctx.creditRetryAt = Date.now() + 60_000
  ctx.creditStale = { total: 100, used: 10, remain: 90, staleMs: 0 }
  ctx.stsFailures = 3
  ctx.stsRetryAt = Date.now() + 30_000

  resetAccountState(ctx, loaded('HPUAXYZ0000012345'))
  assert.equal(ctx.creditFailures, 0, '失败计数必须归零')
  assert.equal(ctx.creditRetryAt, 0, '退避窗口必须清掉')
  assert.equal(ctx.creditStale, undefined, '上一个账号的余额必须消失')
  assert.equal(ctx.stsFailures, 0)
  assert.equal(ctx.stsRetryAt, 0)
  assert.equal(ctx.autoCheckin.called, 1, '必须通知自动签到清掉「上次领到多少」')
})

test('同一账号重复同步不重复清（避免每次请求都清缓存）', () => {
  const ctx = emptyCtx()
  resetAccountState(ctx, loaded('HPUAABCDEFG12345'))
  ctx.creditStale = { total: 100, used: 10, remain: 90, staleMs: 0 }
  resetAccountState(ctx, loaded('HPUAABCDEFG12345'))
  assert.notEqual(ctx.creditStale, undefined, '同账号不该清')
  assert.equal(ctx.autoCheckin.called, undefined)
})

test('额度接口连续失败：进入退避，且窗口内不再打网关', async () => {
  const ctx = emptyCtx()
  let calls = 0
  const failingClient = {
    getJson: async () => {
      calls++
      throw new Error('gateway down')
    },
  } as any

  const first = (await queryCreditThrottled(ctx, failingClient)) as any
  assert.equal(calls, 1, '第一次应真的去查')
  assert.equal(ctx.creditFailures, 1)
  assert.ok(ctx.creditRetryAt > Date.now(), '应设置退避窗口')
  assert.ok(first.creditError, '应告诉调用方额度不可用')

  // 窗口内再查：不允许再打网关
  const second = (await queryCreditThrottled(ctx, failingClient)) as any
  assert.equal(calls, 1, '退避窗口内不得再请求网关')
  assert.match(String(second.creditError), /重试|不可用/)
})

test('额度失败后退避窗口内有旧值：返回旧值并说明已过期', async () => {
  const ctx = emptyCtx()
  ctx.creditStale = { total: 100, used: 10, remain: 90, staleMs: 0, cachedAt: Date.now() - 5000 }
  ctx.creditRetryAt = Date.now() + 30_000
  let calls = 0
  const client = { getJson: async () => (calls++, {}) } as any
  const r = (await queryCreditThrottled(ctx, client)) as any
  assert.equal(calls, 0)
  assert.equal(r.remain, 90)
  assert.match(String(r.creditError), /上一次/)
})

test('额度查询成功后清空退避与失败计数', async () => {
  const ctx = emptyCtx()
  ctx.creditFailures = 5
  ctx.creditRetryAt = Date.now() + 60_000
  const metrics = [
    {
      name: 'usageTotalPackageCredit',
      package_credit_amount: 1000,
      package_credit_used: 100,
      package_credit_remain: 900,
    },
  ]
  const okClient = { getJson: async () => ({ metrics }) } as any
  const r = (await queryCreditThrottled(ctx, okClient, true)) as any
  assert.equal(r.remain, 900)
  assert.equal(ctx.creditFailures, 0)
  assert.equal(ctx.creditRetryAt, 0)
  assert.notEqual(ctx.creditStale, undefined, '成功结果要留底，供下次失败时兜底')
})
