/**
 * 本机桥接的访问控制。
 *
 * 威胁模型：桥接只监听 `127.0.0.1`，外部网络进不来；真正的攻击面是
 * **用户自己浏览器里的任意网页**。它会自动带上 `Origin` 头，且能发起
 * 跨源请求 —— 早期版本为了图省事回 `Access-Control-Allow-Origin: *`，
 * 于是任何站点都能读走 `/diag/credit` 里的 AK/SK 掩码、改掉
 * `/diag/credentials` 里的凭证、甚至把 provider 指到别的端口。
 *
 * 这里的规矩：
 *   1. 带 `Origin` 头的一律 403，不设任何 CORS 放行头（浏览器侧的插件 UI
 *      走 DSH 同源转发 `remote-bridge.ts`，本来就不需要跨源）。
 *   2. 除 `/healthz` 外，所有路由要求 `Authorization: Bearer <token>`；
 *      这个 token 与写进 llm-pi-ai provider 的头是同一个，所以模型请求
 *      天然带着它，用户无需任何配置。
 *   3. `/healthz` 允许无鉴权，但只回「活着/什么阶段」，不暴露额度、AK、
 *      签到状态 —— 这点信息足够做存活探针，不够做情报收集。
 *
 * @module dsh-connect-madao/bridge-auth
 */

import type { IncomingMessage } from 'node:http'

/** 桥接令牌。写进 llm-pi-ai provider 的 `Authorization` 头，值必须与这里一致。 */
export const BRIDGE_TOKEN = 'bridge-local'

/** 模型请求实际发送的完整头值。 */
export const BRIDGE_AUTH_HEADER = `Bearer ${BRIDGE_TOKEN}`

/** 带浏览器来源的一律拒绝：桥接不为任何网页服务。 */
export function hasBrowserOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  return typeof origin === 'string' && origin.length > 0
}

/** 请求是否携带正确的桥接令牌。 */
export function isAuthorized(req: IncomingMessage): boolean {
  return req.headers.authorization === BRIDGE_AUTH_HEADER
}

/**
 * 一次请求该被怎么处理。纯函数，便于逐条钉死策略而不必起服务器。
 *
 * 顺序即优先级：先挡浏览器来源（连 /healthz 都不给），再放行带令牌的一切，
 * 再给未鉴权的 /healthz 一个「只说活着」的降级版本，最后才 401。
 */
export type BridgeDecision =
  /** 直接按这个状态码拒绝 */
  | { kind: 'reject'; status: 401 | 403; message: string; type: string }
  /** 预检：无 CORS 放行头，直接 204 收尾 */
  | { kind: 'preflight' }
  /** /healthz：minimal 表示只回存活与阶段 */
  | { kind: 'healthz'; minimal: boolean }
  /** 已鉴权，正常路由 */
  | { kind: 'allow' }

export function decideRequest(
  method: string | undefined,
  pathname: string,
  headers: { origin?: string; authorization?: string },
): BridgeDecision {
  const hasOrigin = typeof headers.origin === 'string' && headers.origin.length > 0
  const authorized = headers.authorization === BRIDGE_AUTH_HEADER
  if (hasOrigin) {
    return { kind: 'reject', status: 403, message: '浏览器来源不允许访问本机桥', type: 'forbidden_origin' }
  }
  // 预检一律 204：带了令牌也不该往下走（下面没有 OPTIONS 分支，会掉进 404）。
  // 浏览器预检本来就不带 Authorization，这里只是把两种情形收敛到同一行为。
  if (method === 'OPTIONS') return { kind: 'preflight' }
  if (method === 'GET' && pathname === '/healthz') return { kind: 'healthz', minimal: !authorized }
  if (!authorized) {
    return { kind: 'reject', status: 401, message: `需要 Authorization: ${BRIDGE_AUTH_HEADER}`, type: 'unauthorized' }
  }
  return { kind: 'allow' }
}
