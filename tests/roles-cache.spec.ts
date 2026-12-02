/**
 * 角色信息缓存的回归测试。
 *
 * 起因：输入框胶囊每 60 秒调一次 `/diag/account`，而那个处理函数每次都拉
 * `/snap-manager/v1/member/roles` —— 一小时 60 次网通往返，只为刷新一个几乎
 * 不变的企业角色列表。
 *
 * 钉住三条：
 *   1. 缓存窗口内不再请求网关；
 *   2. 窗口过期后重新请求；
 *   3. 换账号立刻失效（不能把 A 的角色显示给 B）；
 *   4. 拉取失败时保留旧值，别让一次抖动把界面上已有的角色清空。
 *
 * 反向验证：把 `Date.now() - cached.at < ROLES_CACHE_MS` 改成恒 false，
 * 用例 1 必红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { accountInfo } from '../src/server.ts'

/** 极简 ctx：只带 accountInfo 会碰的字段。 */
function ctxWith(rolesCalls: { n: number }, opts: { failRoles?: boolean; throwKey?: boolean } = {}) {
  const loaded = { key: { ak: 'HPUAABCDEFGH1234', sk: 'sk' }, source: 'file' as const }
  return {
    loaded,
    loadError: null,
    models: [],
    creditFailures: 0,
    creditRetryAt: 0,
    stsFailures: 0,
    stsRetryAt: 0,
    sts: null,
    rolesCache: undefined as unknown,
    syncedAccount: 'file:HPUAABCD',
    client: {
      ensureSessionKey: async () => {
        if (opts.throwKey) throw new Error('handshake down')
        return { keyId: 'k1', expiresAt: Date.now() + 60_000 }
      },
      getJson: async (path: string) => {
        if (path.includes('/member/roles')) {
          rolesCalls.n += 1
          if (opts.failRoles) throw new Error('roles down')
          return { enterprise_roles: [{ name: 'admin' }] }
        }
        // 额度接口：返回最小可用结构
        return {
          metrics: [
            {
              name: 'usageTotalPackageCredit',
              package_credit_amount: 1000,
              package_credit_used: 100,
              package_credit_remain: 900,
            },
          ],
        }
      },
    },
  } as any
}

test('缓存窗口内只拉一次角色，第二次不再请求网关', async () => {
  const calls = { n: 0 }
  const ctx = ctxWith(calls)
  const first = (await accountInfo(ctx)) as any
  assert.equal(calls.n, 1, '第一次应真的去拉')
  assert.deepEqual(first.roles, [{ name: 'admin' }])

  const second = (await accountInfo(ctx)) as any
  assert.equal(calls.n, 1, '窗口内不得再请求')
  assert.deepEqual(second.roles, [{ name: 'admin' }], '缓存值仍要返回')
})

test('缓存过期后重新请求', async () => {
  const calls = { n: 0 }
  const ctx = ctxWith(calls)
  await accountInfo(ctx)
  assert.equal(calls.n, 1)
  // 把缓存时间挪到窗口之外
  ctx.rolesCache.at = Date.now() - 11 * 60_000
  await accountInfo(ctx)
  assert.equal(calls.n, 2, '过期后应重新拉')
})

test('换账号立刻失效：不能把上一个账号的角色显示给新账号', async () => {
  const calls = { n: 0 }
  const ctx = ctxWith(calls)
  await accountInfo(ctx)
  assert.equal(calls.n, 1)
  // 模拟换了 AK（accountInfo 内部用 accountFingerprint 比对）
  ctx.loaded = { key: { ak: 'HPUAXYZ0000OTHER', sk: 'sk' }, source: 'file' }
  await accountInfo(ctx)
  assert.equal(calls.n, 2, '换了账号必须重新拉')
})

test('角色接口失败时保留旧值，不清空界面上已有的角色', async () => {
  const calls = { n: 0 }
  const ctx = ctxWith(calls)
  await accountInfo(ctx)
  assert.deepEqual((ctx as any).rolesCache.roles, [{ name: 'admin' }])

  // 让缓存过期 + 接口开始失败
  ctx.rolesCache.at = Date.now() - 11 * 60_000
  const failing = ctxWith(calls, { failRoles: true })
  failing.rolesCache = ctx.rolesCache
  const result = (await accountInfo(failing)) as any
  assert.deepEqual(result.roles, [{ name: 'admin' }], '失败时应退回旧值而不是空数组')
})

test('从未成功拉过角色且接口失败：不塞 roles 字段，也不抛', async () => {
  const calls = { n: 0 }
  const ctx = ctxWith(calls, { failRoles: true })
  const result = (await accountInfo(ctx)) as any
  assert.equal(result.roles, undefined, '没有旧值就不该编一个空数组出来')
  assert.equal(result.ok, true, '角色只是展示信息，拉失败不该让整个查询失败')
})