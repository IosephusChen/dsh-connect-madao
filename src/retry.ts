/**
 * 退避与重投的小工具。
 *
 * 两个场景，共用一个形状：
 *
 *   1. **外部接口失败退避**：额度接口是网关侧的，用户连点「刷新」不该转化成
 *      连点网关。失败后按 30s → 60s → … → 5min 退避，只在第 1 次和每 10 次
 *      打一行日志 —— 否则一个持续失败的接口能把日志刷成一片，真正有用的
 *      那几行反而被埋掉。
 *
 *   2. **事务内不能写时重投**：DSH 的 ConfigEditor 在 HMR 事务里调用会抛
 *      `HMR transactions cannot be nested`。插件在自己的 `apply()` 里写
 *      provider 时很容易撞上（尤其安装/升级后的那次热重载）。正确的做法不是
 *      失败后永远放弃、也不是硬写，而是**等这次事务结束再重试**。
 *
 * @module dsh-connect-madao/retry
 */

/** 指数退避，封顶可配。attempt 从 1 开始。 */
export function backoffDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  const n = Math.max(1, Math.min(attempt, 12))
  return Math.min(maxMs, Math.max(baseMs, baseMs * 2 ** (n - 1)))
}

/**
 * 只在「第一次失败」和「每 N 次」时放行日志。
 *
 * @param failures 当前连续失败次数（含这一次）
 * @param every 每多少次额外记一条
 */
export function shouldLogFailure(failures: number, every = 10): boolean {
  return failures === 1 || failures % every === 0
}

/**
 * 延迟重投。
 *
 * 不用 `setTimeout` 裸跑，而是返回句柄，便于在插件卸载时取消 —— 一个已经
 * 卸载的插件还在后台改用户的 profile，比不重投更糟。
 */
/**
 * 判断 provider 写入失败是否值得重投。
 *
 * 只有两类该重投：
 *   - 撞上 HMR 事务（`HMR transactions cannot be nested`）—— 等这轮事务结束就好；
 *   - 写入过程中 entry 被换掉（重载竞态）—— 下一轮拿到新 entry 就能写。
 *
 * 其它错误（没有 configEditor、被更高层 patch 覆盖、providers 是表达式）重投
 * 一万次也不会好，重投只会让日志膨胀、还可能覆盖用户刚做的改动。
 */
export function isRetryableProviderError(message: string): boolean {
  return /HMR transactions cannot be nested/i.test(message)
    || /Configuration entry is no longer available/i.test(message)
    || /Configuration entry changed during reload/i.test(message)
}

export interface RetryHandle {
  cancel(): void
}

export function scheduleRetry(fn: () => void | Promise<void>, delayMs: number): RetryHandle {
  let cancelled = false
  const timer = setTimeout(() => {
    if (cancelled) return
    void Promise.resolve()
      .then(fn)
      .catch(() => {})
  }, Math.max(0, delayMs))
  if (typeof timer.unref === 'function') timer.unref()
  return {
    cancel() {
      cancelled = true
      clearTimeout(timer)
    },
  }
}
