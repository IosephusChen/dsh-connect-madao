/**
 * 退避与重投的回归测试。
 *
 * 两条都对应真实故障：
 *   - 额度接口持续失败时，日志不能被刷屏（否则真正有用的那几行被埋掉）；
 *   - provider 写入撞上 HMR 事务时必须**重投**（不重投就是「装完模型不出现、
 *     重启一次才出现」）；而其它错误（没有 configEditor、被更高层覆盖）重投
 *     一万次也不会好，必须不重投。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { backoffDelayMs, shouldLogFailure, isRetryableProviderError, scheduleRetry } from '../src/retry.ts'

test('退避按指数增长并封顶', () => {
  const one = backoffDelayMs(1, 1000, 60_000)
  const two = backoffDelayMs(2, 1000, 60_000)
  const three = backoffDelayMs(3, 1000, 60_000)
  assert.equal(one, 1000)
  assert.equal(two, 2000)
  assert.equal(three, 4000)
  assert.equal(backoffDelayMs(99, 1000, 60_000), 60_000)
  // 上限始终生效：基数比上限还大时按上限走，不会出现「越退越急」。
  assert.equal(backoffDelayMs(1, 90_000, 60_000), 60_000)
  // attempt 小于 1 也按第 1 次算，不会因为传 0 得到 0 延迟。
  assert.equal(backoffDelayMs(0, 1000, 60_000), 1000)
})

test('日志只在第 1 次和每 10 次放行', () => {
  const logged = [1, 2, 9, 10, 11, 20, 30].filter((n) => shouldLogFailure(n))
  assert.deepEqual(logged, [1, 10, 20, 30])
})

test('HMR 事务冲突与 entry 竞态才算可重投', () => {
  assert.equal(isRetryableProviderError('HMR transactions cannot be nested'), true)
  assert.equal(isRetryableProviderError('Configuration entry is no longer available'), true)
  assert.equal(isRetryableProviderError('Configuration entry changed during reload'), true)
})

test('结构性错误不可重投：重投只会刷日志并覆盖用户的改动', () => {
  assert.equal(isRetryableProviderError('madao: DSH configEditor is unavailable'), false)
  assert.equal(isRetryableProviderError('madao: providers expression cannot be merged automatically'), false)
  assert.equal(isRetryableProviderError('Configuration for "llm-pi-ai" is overridden by a home patch'), false)
})

test('scheduleRetry 到点执行，cancel 之后不执行', async () => {
  let ran = 0
  scheduleRetry(() => {
    ran++
  }, 5)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(ran, 1)

  const handle = scheduleRetry(() => {
    ran++
  }, 5)
  handle.cancel()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(ran, 1)
})

test('scheduleRetry 里的异常不会冒泡', async () => {
  scheduleRetry(() => {
    throw new Error('boom')
  }, 1)
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(true)
})
