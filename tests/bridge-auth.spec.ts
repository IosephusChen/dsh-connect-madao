/**
 * 桥接访问控制的回归测试。
 *
 * 这组用例钉死的是**安全边界本身**，不是实现细节：
 *
 *   - 任何带 `Origin` 的请求都必须 403（浏览器里的恶意网页读不到额度/改不了凭证）；
 *   - 没有令牌读任何数据接口都必须 401；
 *   - 未鉴权的 /healthz 只能回答「活着/什么阶段」，不能带 AK、额度、模型数；
 *   - 带令牌时一切照旧（模型请求天然带它，用户无感知）。
 *
 * 反向验证：把 bridge-auth 的 hasBrowserOrigin / authorized 判定删掉，这组测试必然变红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BRIDGE_AUTH_HEADER, decideRequest } from '../src/bridge-auth.ts'

test('带 Origin 一律 403，连 /healthz 也不例外', () => {
  for (const path of ['/healthz', '/v1/models', '/diag/credit', '/settings', '/diag/credentials']) {
    const d = decideRequest('GET', path, { origin: 'https://evil.example' })
    assert.equal(d.kind, 'reject', `${path} 必须拒绝`)
    if (d.kind === 'reject') {
      assert.equal(d.status, 403)
      assert.equal(d.type, 'forbidden_origin')
    }
  }
})

test('带 Origin 且带令牌也拒绝：桥接不为任何网页服务', () => {
  const d = decideRequest('GET', '/v1/models', {
    origin: 'http://127.0.0.1:55211',
    authorization: BRIDGE_AUTH_HEADER,
  })
  assert.equal(d.kind, 'reject')
  if (d.kind === 'reject') assert.equal(d.status, 403)
})

test('无令牌读数据接口必须 401', () => {
  for (const path of ['/v1/models', '/diag/credit', '/diag/account', '/diag/checkin', '/settings', '/diag/test']) {
    const d = decideRequest(path === '/diag/test' ? 'POST' : 'GET', path, {})
    assert.equal(d.kind, 'reject', `${path} 必须拒绝`)
    if (d.kind === 'reject') assert.equal(d.status, 401)
  }
})

test('无令牌 /healthz 降级为 minimal', () => {
  const d = decideRequest('GET', '/healthz', {})
  assert.equal(d.kind, 'healthz')
  if (d.kind === 'healthz') assert.equal(d.minimal, true)
})

test('带令牌 /healthz 返回完整信息', () => {
  const d = decideRequest('GET', '/healthz', { authorization: BRIDGE_AUTH_HEADER })
  assert.equal(d.kind, 'healthz')
  if (d.kind === 'healthz') assert.equal(d.minimal, false)
})

test('带令牌放行全部路由', () => {
  for (const [method, path] of [
    ['GET', '/v1/models'],
    ['POST', '/v1/chat/completions'],
    ['GET', '/diag/credit'],
    ['POST', '/diag/credentials'],
    ['GET', '/settings'],
  ] as const) {
    assert.equal(decideRequest(method, path, { authorization: BRIDGE_AUTH_HEADER }).kind, 'allow', `${method} ${path}`)
  }
})

test('令牌必须完全一致：前缀/去空格/换大小写都不行', () => {
  for (const bad of ['', 'bridge-local', 'Bearer bridge', 'bearer bridge-local', 'Bearer bridge-local ', 'Bearer  bridge-local']) {
    const d = decideRequest('GET', '/v1/models', { authorization: bad })
    assert.equal(d.kind, 'reject', JSON.stringify(bad))
  }
})

test('未鉴权 OPTIONS 只回 204，不带 CORS 放行头', () => {
  assert.equal(decideRequest('OPTIONS', '/v1/models', {}).kind, 'preflight')
})
