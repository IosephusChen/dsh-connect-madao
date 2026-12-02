/**
 * `store` 字段透传的回归测试。
 *
 * pi-ai 在 provider 声明 `supportsStore` 时会发 `store: false`（见
 * `pi-ai/dist/api/openai-completions.js`：`if (compat.supportsStore) params.store = false`）。
 * 含义是「网关不要保存这轮对话」。
 *
 * `buildUpstreamBody()` 以前是白名单重建请求体，`store` 不在名单里 —— 客户端传了
 * 也被丢掉，网关按自己的默认值处理。用户以为已经声明了不留存，实际可能被留存。
 * 这不是性能问题，是数据留存承诺的问题。
 *
 * 反向验证：删掉 `...('store' in req ? { store } : {})`，用例 1/2 必红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { buildUpstreamBody } from '../src/protocol/body.ts'
import type { ChatRequestBody } from '../src/protocol/body.ts'

const base = (extra: Record<string, unknown> = {}): ChatRequestBody =>
  ({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], stream: true, ...extra }) as ChatRequestBody

test('store:false 必须原样转发给网关', () => {
  const body = buildUpstreamBody(base({ store: false }))
  assert.equal((body as any).store, false, '不能因为白名单重建就丢掉 store')
})

test('store:true 也照转（插件不该替用户决定留存策略）', () => {
  const body = buildUpstreamBody(base({ store: true }))
  assert.equal((body as any).store, true)
})

test('客户端没传 store 时，请求体里也不该凭空出现这个字段', () => {
  const body = buildUpstreamBody(base())
  assert.equal('store' in body, false, '不传就不加，避免改变对别的 provider 的语义')
})

test('store:null 明确传了也要保留（显式声明与遗漏不是一回事）', () => {
  const body = buildUpstreamBody(base({ store: null }))
  assert.equal('store' in body, true)
  assert.equal((body as any).store, null)
})