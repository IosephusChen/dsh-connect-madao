/**
 * 模型清单缓存的回归测试。
 *
 * 钉死的契约：
 *   - 网关断线重启后，模型清单来自缓存而不是写死在源码里的旧兜底表；
 *   - 缓存里的 `maxOutput` 一律收敛到 32768（0.1.4 时代留下的 65536 会让
 *     DSH 的压缩预留吃掉半个上下文窗口）；
 *   - 坏 JSON / 版本不符 / 字段全非法 / 空清单都不抛，也不覆盖已有缓存。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readModelsCache, writeModelsCache } from '../src/models-cache.ts'
import type { ModelInfo } from '../src/models.ts'

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'madao-models-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const sample: ModelInfo[] = [
  { id: 'glm-5.3', name: 'GLM-5.3', context: 1048576, maxOutput: 32768, ratio: '0.79x', supportsImages: false, strengths: ['low', 'high', 'max'] },
  { id: 'kimi-k3', name: 'Kimi-K3', context: 1048576, maxOutput: 32768, ratio: '2.38x', supportsImages: true, strengths: [] },
]

test('写入后能读回同样的清单', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'models-cache.json')
    assert.equal(await writeModelsCache(sample, path), true)
    assert.deepEqual(await readModelsCache(path), sample)
  })
})

test('缓存文件不存在时返回空数组，不抛', async () => {
  await withDir(async (dir) => {
    assert.deepEqual(await readModelsCache(join(dir, 'nope.json')), [])
  })
})

test('坏 JSON 返回空数组，不抛', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'bad.json')
    await writeFile(path, '{not json', 'utf8')
    assert.deepEqual(await readModelsCache(path), [])
  })
})

test('版本不符的缓存整体丢弃（字段变了就不信旧数据）', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'old.json')
    await writeFile(path, JSON.stringify({ version: 0, syncedAt: 1, models: sample }), 'utf8')
    assert.deepEqual(await readModelsCache(path), [])
  })
})

test('旧缓存里的 65536 被收敛到 32768', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'big.json')
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        syncedAt: Date.now(),
        models: [{ ...sample[0], maxOutput: 65536 }],
      }),
      'utf8',
    )
    const models = await readModelsCache(path)
    assert.equal(models.length, 1)
    assert.equal(models[0]!.maxOutput, 32768)
  })
})

test('缺 id 的记录被丢弃，其余照留', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'partial.json')
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        syncedAt: Date.now(),
        models: [{ name: '没有 id 的脏数据' }, sample[0]],
      }),
      'utf8',
    )
    const models = await readModelsCache(path)
    assert.equal(models.length, 1)
    assert.equal(models[0]!.id, 'glm-5.3')
  })
})

test('空清单不写盘，避免一次失败覆盖掉可用缓存', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'models-cache.json')
    await writeModelsCache(sample, path)
    const before = await readFile(path, 'utf8')
    assert.equal(await writeModelsCache([], path), false)
    assert.equal(await readFile(path, 'utf8'), before)
  })
})

test('写盘走临时文件：目录里不应残留 .tmp', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'models-cache.json')
    await writeModelsCache(sample, path)
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(dir)
    assert.deepEqual(entries, ['models-cache.json'])
  })
})
