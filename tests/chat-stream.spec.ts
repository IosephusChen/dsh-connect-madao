/**
 * 对话流收尾行为的回归测试。
 *
 * 三条都是真修过的 bug，且都只有「真起一个 HTTP 服务 + 真读 SSE」才能验证：
 *
 *   1. **上游报错后不许补 finish:'stop' + [DONE]**。以前会补，于是半截回答
 *      在只看 finish_reason 的客户端里显示成「正常完成」，一次失败被记成成功。
 *   2. **正常结束仍要补 finish + [DONE]**（别把 1 修过头，让正常流也断不干净）。
 *   3. **客户端断开要 abort 上游**。以前 chatStream 根本不接 signal，DSH 里点
 *      「停止」只是关了本机连接，上游继续生成、继续烧 token。
 *
 * 反向验证：把 `if (upstreamErrorMessage)` 那段收尾改回无条件补帧，用例 1 必红；
 * 把 signal 从 chatStream 里去掉，用例 3 必红。
 */

import { strict as assert } from 'node:assert'
import { createServer, type Server } from 'node:http'
import { test } from 'node:test'

import { chatCompletion } from '../src/server.ts'
import type { ModelInfo } from '../src/models.ts'

const MODELS: ModelInfo[] = [
  { id: 'glm-5.3', name: 'GLM-5.3', context: 1048576, maxOutput: 32768, supportsImages: false, strengths: [] },
]

/** 一个假客户端：按给定 SSE 文本块吐流，并记录外部取消。 */
function fakeClient(chunks: string[], opts: { signalSink?: (s?: AbortSignal) => void } = {}) {
  const aborted = { value: false }
  return {
    aborted,
    heartbeat: async () => true,
    chatStream: async (_payload: unknown, _headers: Record<string, string> = {}, signal?: AbortSignal) => {
      opts.signalSink?.(signal)
      signal?.addEventListener('abort', () => {
        aborted.value = true
      })
      const encoder = new TextEncoder()
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) controller.enqueue(encoder.encode(c))
          controller.close()
        },
      })
    },
  }
}

async function withServer(
  client: ReturnType<typeof fakeClient>,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((req, res) => {
    void chatCompletion(
      res,
      req,
      client as any,
      { model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], max_tokens: 64, stream: true } as any,
      MODELS,
    )
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  try {
    await fn(`http://127.0.0.1:${address.port}`)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`
const textChunk = (t: string) => sse({ choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })
const errorFrame = sse({ text: '[DONE]', error_code: 'InferHub.ModelArts.81001.400', error_msg: 'unsafe image' })

test('上游报错后：发错误帧，但绝不补 finish_reason 和 [DONE]', async () => {
  const client = fakeClient([textChunk('半截回'), errorFrame])
  await withServer(client, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{}' })
    const body = await res.text()
    assert.match(body, /unsafe image/, '错误信息必须透给上游调用方')
    assert.doesNotMatch(body, /"finish_reason":"stop"/, '失败的对话不能被标成正常结束')
    assert.doesNotMatch(body, /\[DONE\]/, '失败的对话不该补 [DONE]')
    assert.match(body, /半截回/, '已经吐出去的内容不该被抹掉')
  })
})

test('正常结束：补 finish_reason 与 [DONE]', async () => {
  const client = fakeClient([
    textChunk('你好'),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  ])
  await withServer(client, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{}' })
    const body = await res.text()
    assert.match(body, /"finish_reason":"stop"/)
    assert.match(body, /\[DONE\]/)
  })
})

test('客户端断开后上游被 abort（不再继续烧 token）', async () => {
  // 上游永不结束：只有 abort 能停下来。
  let upstreamSignal: AbortSignal | undefined
  let release: () => void = () => {}
  const client = {
    heartbeat: async () => true,
    chatStream: async (_p: unknown, _h: Record<string, string> = {}, signal?: AbortSignal) => {
      upstreamSignal = signal
      const encoder = new TextEncoder()
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(textChunk('x')))
          release = () => {
            try {
              controller.close()
            } catch {}
          }
        },
      })
    },
  }
  await withServer(client as any, async (base) => {
    const ac = new AbortController()
    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{}', signal: ac.signal })
    // 读到第一块就断开
    const reader = res.body!.getReader()
    await reader.read()
    ac.abort()
    await new Promise((r) => setTimeout(r, 120))
    assert.ok(upstreamSignal, 'chatStream 必须收到 signal')
    assert.equal(upstreamSignal!.aborted, true, '客户端断开后上游必须被 abort')
    release()
  })
})
