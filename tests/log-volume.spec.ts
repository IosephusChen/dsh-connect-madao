/**
 * 日志体积与轮转的回归测试。
 *
 * 起因是一次真实体检：`chat.log` 长到 87MB / 24643 行，其中 93% 的体积来自
 * 请求行逐条列出的 `msgs=[role:长度,...]` —— 中位数 385 条、最长 3007 条消息时
 * 单行能到 35KB。而这个文件**没有任何轮转**，只 append。
 *
 * 钉住三条契约：
 *   1. 摘要长度**不随消息数线性增长**（3000 条消息的摘要必须和 300 条一样短）；
 *   2. 摘要仍要能看出「几条消息、按角色怎么分布、头尾长什么样」；
 *   3. 超过上限要轮转，且最多留两份。
 *
 * 反向验证：把 summarizeMessages 换回逐条 map().join()，用例 1 必红；
 * 把 rotateIfNeeded 的调用删掉，用例 3 必红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { summarizeMessages, chatLog, logDir, MAX_LOG_BYTES } from '../src/protocol/log.ts'

/** 造 n 条消息，内容长度各不相同。 */
function messages(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    role: i % 3 === 0 ? 'assistant' : 'tool',
    content: 'x'.repeat((i % 50) + 1),
  }))
}

test('摘要长度不随消息数增长：3000 条和 300 条一样短', () => {
  const small = summarizeMessages(messages(300))
  const huge = summarizeMessages(messages(3000))
  // 逐条列出时两者的长度差是 10 倍；采样 + 聚合后应该几乎一样（只差位数）。
  assert.ok(huge.length < 200, `3000 条消息的摘要不该超过 200 字符，实际 ${huge.length}`)
  assert.ok(Math.abs(huge.length - small.length) < 20, `大小摘要长度应接近：${small.length} vs ${huge.length}`)
})

test('摘要保留可诊断信息：条数、角色分布、头尾', () => {
  const s = summarizeMessages(messages(100))
  assert.match(s, /^100条\[/, '开头要有总条数')
  assert.match(s, /tool\d+/, '要有角色分布')
  assert.match(s, /头:/, '要有头部采样')
  assert.match(s, /尾:/, '要有尾部采样')
})

test('空输入 / 非数组：返回占位符而不是抛', () => {
  for (const bad of [undefined, null, [], 'not-array', 42, {}]) {
    assert.equal(summarizeMessages(bad), '-', JSON.stringify(bad))
  }
})

test('消息内容为数组时按 part 数展示（图片消息）', () => {
  const s = summarizeMessages([{ role: 'user', content: [{ type: 'text' }, { type: 'image_url' }] }])
  assert.match(s, /user:arr2/)
})

test('logDir 支持 MADAO_LOG_DIR 覆盖，默认不碰真实目录', () => {
  const previous = process.env.MADAO_LOG_DIR
  try {
    process.env.MADAO_LOG_DIR = '/tmp/madao-log-test'
    assert.equal(logDir(), '/tmp/madao-log-test')
    delete process.env.MADAO_LOG_DIR
    assert.match(logDir(), /\.dsh-connect-madao$/)
  } finally {
    if (previous === undefined) delete process.env.MADAO_LOG_DIR
    else process.env.MADAO_LOG_DIR = previous
  }
})

test('超过上限时轮转：留一份 .1，不再无限增长', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'madao-log-'))
  const previous = process.env.MADAO_LOG_DIR
  process.env.MADAO_LOG_DIR = dir
  try {
    // 造一个超过上限的文件
    await writeFile(join(dir, 'chat.log'), 'x'.repeat(MAX_LOG_BYTES + 1024), 'utf8')
    // 轮转检查是节流的（每 200 次写才 stat 一次），所以要多写几次。
    for (let i = 0; i < 250; i++) chatLog(`line ${i}`)
    const entries = (await readdir(dir)).sort()
    assert.deepEqual(entries, ['chat.log', 'chat.log.1'], `应只剩两份，实际 ${entries.join(',')}`)
    // .1 是被轮转走的大文件
    const rotated = await readFile(join(dir, 'chat.log.1'), 'utf8')
    assert.ok(rotated.length > MAX_LOG_BYTES, '.1 应该是原来的大文件')
    // 新的 chat.log 只装轮转之后的写入
    const fresh = await readFile(join(dir, 'chat.log'), 'utf8')
    assert.ok(fresh.length < MAX_LOG_BYTES, '轮转后的新文件应很小')
    assert.match(fresh, /line 249/)
  } finally {
    if (previous === undefined) delete process.env.MADAO_LOG_DIR
    else process.env.MADAO_LOG_DIR = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('目录不存在时自动创建，且不抛', async () => {
  const base = await mkdtemp(join(tmpdir(), 'madao-log-'))
  const dir = join(base, 'nested', 'deep')
  const previous = process.env.MADAO_LOG_DIR
  process.env.MADAO_LOG_DIR = dir
  try {
    chatLog('hello')
    assert.ok(existsSync(join(dir, 'chat.log')))
  } finally {
    if (previous === undefined) delete process.env.MADAO_LOG_DIR
    else process.env.MADAO_LOG_DIR = previous
    await rm(base, { recursive: true, force: true })
  }
})