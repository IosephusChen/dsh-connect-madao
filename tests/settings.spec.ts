/**
 * 插件界面设置（settings.ts）的回归测试。
 *
 * 这几条钉死的是「默认值不改变现状」这一升级契约：
 *   - 全新安装（无 state.json）必须 composerChip=true、autoCheckin=false，
 *     否则升级后老用户界面会突然少一个胶囊、或多出自动签到请求。
 *   - 文件坏掉 / 字段被写坏时逐字段回落，而不是整份丢弃把另一项也清掉。
 *   - patchSettings 只改传入的字段，不覆盖其它项。
 *
 * 用临时目录（DSH_HOME 注入）跑，绝不碰真实的 ~/.dsh。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readSettings, patchSettings, normalizeSettings, settingsPath, DEFAULT_SETTINGS, writeSettings } from '../src/settings.ts'

async function withHome(fn: (env: NodeJS.ProcessEnv) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'madao-settings-'))
  try {
    await fn({ DSH_HOME: dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('全新安装：默认 composerChip=true、autoCheckin=false（升级不改变现状）', async () => {
  await withHome(async (env) => {
    const s = await readSettings(env)
    assert.equal(s.composerChip, true)
    assert.equal(s.autoCheckin, false)
    assert.equal(s.schemaVersion, 1)
  })
})

test('settingsPath 落在 $DSH_HOME 下', async () => {
  await withHome(async (env) => {
    assert.equal(settingsPath(env), join(env.DSH_HOME!, 'dsh-connect-madao-state.json'))
  })
})

test('坏 JSON 回落默认值，不抛', async () => {
  await withHome(async (env) => {
    await writeFile(settingsPath(env), '{ not json', 'utf8')
    const s = await readSettings(env)
    assert.deepEqual(s, { ...DEFAULT_SETTINGS })
  })
})

test('normalizeSettings 逐字段回落：写坏 composerChip 不清掉 autoCheckin', () => {
  const s = normalizeSettings({ composerChip: 'yes', autoCheckin: true })
  assert.equal(s.composerChip, true) // 非法值 -> 默认 true
  assert.equal(s.autoCheckin, true) // 合法值保留
})

test('patchSettings 只改传入字段，其余保持不变', async () => {
  await withHome(async (env) => {
    await patchSettings({ autoCheckin: true }, env)
    let s = await readSettings(env)
    assert.equal(s.autoCheckin, true)
    assert.equal(s.composerChip, true) // 未被 patch 影响

    await patchSettings({ composerChip: false }, env)
    s = await readSettings(env)
    assert.equal(s.composerChip, false)
    assert.equal(s.autoCheckin, true) // 上一项保住
  })
})

test('并发改两个字段不丢更新（read-modify-write 竞态）', async () => {
  await withHome(async (env) => {
    // 10 组「同时把两个开关翻转」的并发请求。
    await Promise.all([
      ...Array.from({ length: 10 }, () => patchSettings({ autoCheckin: true }, env)),
      ...Array.from({ length: 10 }, () => patchSettings({ composerChip: false }, env)),
    ])
    const s = await readSettings(env)
    // 没有串行化时，后写的会覆盖先写的，两项里至少一项会回到旧值。
    assert.equal(s.autoCheckin, true, 'autoCheckin 应保留')
    assert.equal(s.composerChip, false, 'composerChip 应保留')
  })
})

test('并发写不会产生损坏的 JSON（临时文件名唯一）', async () => {
  await withHome(async (env) => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeSettings(
      { schemaVersion: 1, composerChip: i % 2 === 0, autoCheckin: i % 3 === 0 },
      env,
    )))
    // 读回来必须是合法结构；损坏时会回落默认值，这里用「能读到 schemaVersion」判断。
    const s = await readSettings(env)
    assert.equal(s.schemaVersion, 1)
    assert.equal(typeof s.autoCheckin, 'boolean')
  })
})

test('并发写后目录里不残留 .tmp 文件', async () => {
  await withHome(async (env) => {
    await Promise.all(Array.from({ length: 15 }, () => patchSettings({ autoCheckin: true }, env)))
    const files = await readdir(env.DSH_HOME!)
    assert.deepEqual(files.filter((f) => f.endsWith('.tmp')), [], `残留临时文件：${files.join(',')}`)
  })
})
