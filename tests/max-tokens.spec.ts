/**
 * 单次输出上限（max_tokens）的回归测试。
 *
 * 钉死的是一个真踩到的坑：DSH 0.2.x 发的是 OpenAI 新字段
 * `max_completion_tokens`，老字段 `max_tokens` 往往不传。早期只认后者，
 * 于是 32768 被丢掉、退回默认 65536 —— provider 里明明按模型上限配好了，
 * 实际发给网关的却是两倍。日志当时长这样：
 *
 *   max_tokens=未传 max_completion_tokens=32768 → 实际发给网关=65536
 *
 * 反向验证：把 buildUpstreamBody 里的 `?? req.max_completion_tokens` 删掉，
 * 用例 1 必红；把 clampMaxTokens 改成直接返回 requested，用例 2 必红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { buildUpstreamBody, clampMaxTokens } from '../src/protocol/body.ts'
import type { ChatRequestBody } from '../src/protocol/body.ts'

const req = (extra: Partial<ChatRequestBody> = {}): ChatRequestBody =>
  ({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], stream: true, ...extra }) as ChatRequestBody

test('只给 max_completion_tokens 时不能丢：必须采纳它而不是退回模型上限', () => {
  // 故意用一个**不等于模型上限**的值：等于上限的话，就算字段被丢掉、
  // 退回 cap，结果也还是它，测不出问题（这是第一版测试的漏洞）。
  const body = buildUpstreamBody(req({ max_completion_tokens: 8192 } as any), 32768)
  assert.equal(body.max_tokens, 8192, 'DSH 发的 max_completion_tokens 必须被采纳')
})

test('老字段 max_tokens 仍然优先（兼容旧客户端）', () => {
  const body = buildUpstreamBody(req({ max_tokens: 8192 }), 32768)
  assert.equal(body.max_tokens, 8192)
})

test('超上限时压回模型上限，不把网关不认的值发出去', () => {
  const body = buildUpstreamBody(req({ max_completion_tokens: 65536 } as any), 32768)
  assert.equal(body.max_tokens, 32768)
})

test('两个字段都不传：用模型上限而不是写死的 65536', () => {
  const body = buildUpstreamBody(req(), 16384)
  assert.equal(body.max_tokens, 16384)
})

test('模型上限未知时退回默认值', () => {
  assert.equal(clampMaxTokens(undefined, undefined), 65536)
  assert.equal(clampMaxTokens(undefined, 0), 65536)
  assert.equal(clampMaxTokens(undefined, Number.NaN), 65536)
})

test('非法请求值一律当未传处理', () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 'abc', null, {}]) {
    assert.equal(clampMaxTokens(bad, 32768), 32768, JSON.stringify(bad))
  }
})

test('小数向下取整，不做四舍五入', () => {
  assert.equal(clampMaxTokens(1000.9, 32768), 1000)
})
