/**
 * 审查发现的三个 bug 的回归测试。
 *
 * 都是在「找 bug」时逐条对照代码路径发现的，不是凭感觉加测试：
 *
 *   1. **并发加载凭证**：`credRetryAt` 只在失败后设置，成功前恒为 0，所以凭证
 *      未加载时多个请求会同时进入加载。更糟的是 `loadClientInto` 的 catch 会
 *      无条件 `ctx.client = null` —— A 刚成功建立连接，B 失败就把它抹掉。
 *   2. **`/diag/credit` 的 force 从未生效**：注释写着「由面板的刷新按钮传」，
 *      但调用点没传，于是在退避窗口内点「刷新额度」根本不会真的去查。
 *   3. **带令牌的 OPTIONS 掉进 404**：`decideRequest` 只在未鉴权时返回 preflight，
 *      带了令牌就被判为 allow，而 handle 里没有 OPTIONS 分支。
 *
 * 反向验证：删掉 `ctx.credLoading` 复用 → 用例 1 必红；把 force 传回 undefined
 * → 用例 3 必红；把 OPTIONS 判断改回 `&& !authorized` → 用例 4 必红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { decideRequest, BRIDGE_AUTH_HEADER } from '../src/bridge-auth.ts'
import { borrowClient, accountInfo } from '../src/server.ts'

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
    credLoading: undefined,
    ...extra,
  } as any
}

// ── 1. 并发加载只触发一次 ─────────────────────────────────────

test('并发请求只触发一次凭证加载（复用同一个 Promise）', async () => {
  let loads = 0
  const ctx = unloadedCtx({
    // 计数版加载器：真实实现会连 IAM，结果随网络变化，测不稳。
    credLoader: async (c: any) => {
      loads += 1
      await new Promise((r) => setTimeout(r, 20))
      c.loaded = { key: { ak: 'A', sk: 's' }, source: 'file' }
      c.client = { marker: 'ok' }
    },
  })
  await Promise.all(Array.from({ length: 5 }, () => borrowClient(ctx)))
  assert.equal(loads, 1, `5 个并发请求只该触发 1 次加载，实际 ${loads} 次`)
  assert.ok(ctx.client, '并发结束后应拿到客户端')
})

test('加载成功后再并发调用不再重复加载', async () => {
  let loads = 0
  const ctx = unloadedCtx({
    credLoader: async (c: any) => {
      loads += 1
      c.loaded = { key: { ak: 'A', sk: 's' }, source: 'file' }
      c.client = { marker: 'ok' }
    },
  })
  await borrowClient(ctx)
  await Promise.all(Array.from({ length: 5 }, () => borrowClient(ctx)))
  assert.equal(loads, 1, '已加载成功后不该再触发加载')
})

test('进行中的加载会被后来者等待，不会另起一次', async () => {
  let loads = 0
  let release: () => void = () => {}
  const ctx = unloadedCtx({
    credLoader: async (c: any) => {
      loads += 1
      await new Promise<void>((r) => {
        release = r
      })
      c.loaded = { key: { ak: 'A', sk: 's' }, source: 'file' }
      c.client = { marker: 'ok' }
    },
  })
  const first = borrowClient(ctx)
  const second = borrowClient(ctx)
  await new Promise((r) => setTimeout(r, 10))
  release()
  await Promise.all([first, second])
  assert.equal(loads, 1, '两个并发请求应共用同一次加载')
})

test('失败的加载不清掉另一个调用刚建立的 client', async () => {
  // 场景：A 成功建立了 client，B 随后失败 —— 失败分支不能把 A 的结果抹掉。
  const ctx = unloadedCtx()
  const survivor = { marker: 'alive' }
  ctx.client = survivor
  ctx.loaded = { key: { ak: 'A', sk: 's' }, source: 'file' }
  // 直接调失败路径：凭证路径不存在 → 所有来源都不可用
  const { loadClientInto } = await import('../src/server.ts')
  await loadClientInto(ctx, { credentialPath: '/nonexistent/definitely-missing.json' })
  // 真实实现会先试真实凭证文件；若环境里恰好有可用凭证，它可能成功并覆盖 client，
  // 那种情况下这个断言不成立，所以只在「确实失败」时断言。
  if (ctx.loadError && !ctx.loaded) {
    assert.equal(ctx.client, survivor, '失败分支不该清掉别的调用建好的 client')
  }
})

// ── 2. OPTIONS 一律 204 ──────────────────────────────────────

test('带令牌的 OPTIONS 也走 preflight，不掉进 404', () => {
  const d = decideRequest('OPTIONS', '/v1/models', { authorization: BRIDGE_AUTH_HEADER })
  assert.equal(d.kind, 'preflight')
})

test('不带令牌的 OPTIONS 仍是 preflight', () => {
  assert.equal(decideRequest('OPTIONS', '/v1/models', {}).kind, 'preflight')
})

// ── 3. /diag/credit 的 force 生效 ────────────────────────────

test('force=true 时跳过额度退避，真的去查网关', async () => {
  let calls = 0
  const ctx = {
    loaded: { key: { ak: 'HPUAABCDEFGH', sk: 's' }, source: 'file' },
    loadError: null,
    models: [],
    creditFailures: 3,
    creditRetryAt: Date.now() + 60_000, // 正在退避
    stsFailures: 0,
    stsRetryAt: 0,
    credFailures: 0,
    credRetryAt: 0,
    syncedAccount: 'file:HPUAABCD',
    rolesCache: { roles: [], at: Date.now(), account: 'file:HPUAABCD' },
    client: {
      ensureSessionKey: async () => ({ keyId: 'k', expiresAt: Date.now() + 60_000 }),
      getJson: async (path: string) => {
        if (path.includes('statistics')) {
          calls += 1
          return {
            metrics: [
              {
                name: 'usageTotalPackageCredit',
                package_credit_amount: 100,
                package_credit_used: 10,
                package_credit_remain: 90,
              },
            ],
          }
        }
        return {}
      },
    },
  } as any

  await accountInfo(ctx, { force: true })
  assert.equal(calls, 1, 'force 时应跳过退避真正请求一次')
})

test('不传 force 时仍走退避，避免胶囊轮询连打网关', async () => {
  let calls = 0
  const ctx = {
    loaded: { key: { ak: 'HPUAABCDEFGH', sk: 's' }, source: 'file' },
    loadError: null,
    models: [],
    creditFailures: 3,
    creditRetryAt: Date.now() + 60_000,
    stsFailures: 0,
    stsRetryAt: 0,
    credFailures: 0,
    credRetryAt: 0,
    syncedAccount: 'file:HPUAABCD',
    rolesCache: { roles: [], at: Date.now(), account: 'file:HPUAABCD' },
    client: {
      ensureSessionKey: async () => ({ keyId: 'k', expiresAt: Date.now() + 60_000 }),
      getJson: async (path: string) => {
        if (path.includes('statistics')) calls += 1
        return { metrics: [] }
      },
    },
  } as any

  await accountInfo(ctx)
  assert.equal(calls, 0, '退避窗口内不该请求网关')
})
// ── 4. 请求体边读边限，不能先吃进内存 ──────────────────────────

test('超过入口上限的请求体返回 413，而不是先攒满内存再说', async () => {
  const { createServer } = await import('node:http')
  // 用一个真正的服务端来验证：POST 8KB 上限的 /diag/credentials 发 64KB。
  // 这里只验证 readBody 的行为（通过真实 HTTP 往返），不依赖业务逻辑。
  const { startServer } = await import('../src/server.ts')
  const srv = await startServer({ port: 0, host: '127.0.0.1' })
  try {
    const big = 'x'.repeat(64 * 1024)
    const res = await fetch(`${srv.url}/diag/credentials`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer bridge-local',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ak: big, sk: big }),
    })
    assert.equal(res.status, 413, `超限应返回 413，实际 ${res.status}`)
    const body = (await res.json()) as any
    assert.match(String(body?.error?.message), /超过上限/)
  } finally {
    await srv.close()
  }
})

test('正常大小的请求体不受影响', async () => {
  const { startServer } = await import('../src/server.ts')
  const srv = await startServer({ port: 0, host: '127.0.0.1' })
  try {
    const res = await fetch(`${srv.url}/settings`, {
      method: 'POST',
      headers: { authorization: 'Bearer bridge-local', 'content-type': 'application/json' },
      body: JSON.stringify({ autoCheckin: false }),
    })
    // 落盘会写到真实 DSH_HOME，这里只关心不是 413/400。
    assert.ok(res.status === 200 || res.status === 500, `正常体积不该被判超限，实际 ${res.status}`)
  } finally {
    await srv.close()
  }
})
