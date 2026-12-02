/**
 * 对话/诊断日志。
 *
 * 只记元数据，不记消息内容。
 *
 * 空响应（`EMPTY_RESPONSE`）这类问题，光看 DSH 的报错完全定位不了：
 * 可能是显示名没还原、max_tokens 太小、或者上游限流。把实际发出去的
 * model / 强度 / 预算记下来，下次一眼就能看出是哪一类。
 *
 * 单独成模块是因为 server.ts 和 checkin.ts 都要写同一个文件 ——
 * 两个文件各自 append 同一个 log 会互相交错，也没法统一格式。
 *
 * **体积控制**：以前这里只 append，没有任何上限。实测跑了一个月后
 * `chat.log` 长到 87MB / 24643 行，其中 93% 是请求行里逐条列出的
 * `msgs=[role:长度,...]` —— 中位数 385 条、最长 3007 条消息时，单行能到
 * 35KB。这个文件没人会整份读，但会一直占磁盘、`grep` 也越来越慢。
 *
 * 两条约束：
 *   1. 摘要按「聚合 + 头尾采样」压缩，长度不再随消息数线性增长；
 *   2. 超过 `MAX_BYTES` 时轮转一份 `.1` 后重新开始，最多留两份。
 *
 * @module dsh-connect-madao/protocol/log
 */

import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 日志目录：`~/.dsh-connect-madao`。
 *
 * 测试可以通过 `MADAO_LOG_DIR` 指到临时目录，绝不碰用户真实的日志。
 */
export function logDir(): string {
  const override = process.env.MADAO_LOG_DIR
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  return join(homedir(), '.dsh-connect-madao')
}

/**
 * 单个日志文件的上限（8MB）。
 *
 * 8MB 大约是一年日常使用的量级；到了就轮转，旧的改名 `.1`，
 * 更早的一份直接删掉 —— 排查问题基本只需要最近两次会话的日志。
 */
export const MAX_LOG_BYTES = 8 * 1024 * 1024

/** 摘要里采样多少条消息（头尾各一半）。 */
const SAMPLE_MESSAGES = 8

/**
 * 把消息数组压成一行固定长度的摘要。
 *
 * 形如 `385条[sys1,u120,a48,t216] 头:developer:7077,user:54,... 尾:user:163`。
 *
 * 排查空响应真正需要的是「几条消息、按角色怎么分布、头尾长什么样」，
 * 逐条列出全部消息既没人看，又让日志随会话长度无限膨胀。
 *
 * @param messages 请求里的 messages 数组（可能是任意脏形状）
 * @returns 供日志拼接的字符串；不是数组时返回 `-`
 */
export function summarizeMessages(messages: unknown): string {
  if (!Array.isArray(messages) || messages.length === 0) return '-'

  const lengthOf = (m: any): string => {
    const c = m?.content
    if (typeof c === 'string') return String(c.length)
    if (Array.isArray(c)) return `arr${c.length}`
    return typeof c
  }

  const counts = new Map<string, number>()
  for (const m of messages) {
    const role = String((m as any)?.role ?? '?')
    counts.set(role, (counts.get(role) ?? 0) + 1)
  }
  const roleSummary = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([role, n]) => `${role}${n}`)
    .join(',')

  const brief = (m: any): string => `${String(m?.role ?? '?')}:${lengthOf(m)}`
  const head = messages.slice(0, SAMPLE_MESSAGES / 2).map(brief)
  const tail = messages.length > SAMPLE_MESSAGES
    ? messages.slice(-SAMPLE_MESSAGES / 2).map(brief)
    : []

  return (
    `${messages.length}条[${roleSummary}]` +
    (head.length > 0 ? ` 头:${head.join(',')}` : '') +
    (tail.length > 0 ? ` 尾:${tail.join(',')}` : '')
  )
}

/** 轮转检查的节流：每 N 次写入才 stat 一次，避免每次 append 都多一次系统调用。 */
const STAT_EVERY = 200
let writesSinceStat = 0

/** 超过上限就轮转：`chat.log` → `chat.log.1`（旧的 `.1` 被覆盖）。 */
function rotateIfNeeded(file: string): void {
  writesSinceStat += 1
  if (writesSinceStat < STAT_EVERY) return
  writesSinceStat = 0
  try {
    if (statSync(file).size < MAX_LOG_BYTES) return
    const previous = `${file}.1`
    try {
      unlinkSync(previous)
    } catch {}
    renameSync(file, previous)
  } catch {
    // 文件还不存在，或并发下已被别人处理 —— 都不影响本次写入。
  }
}

export function chatLog(line: string): void {
  try {
    const dir = logDir()
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'chat.log')
    rotateIfNeeded(file)
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {}
}