/**
 * 模型清单的本地缓存。
 *
 * 为什么需要：清单以前只活在内存里，网关一断（离线、IAM 抖动、网关维护）
 * 就退回 `FALLBACK_MODELS` —— 而兜底清单是写死在源码里的旧快照，跟网关
 * 当前在售的模型、倍率、上下文窗口都会漂。更糟的是 ConfigEditor 里已经
 * 写进去的 provider 是按真清单生成的，重启后模型 id 对不上，选择器里就
 * 是一片不能用的模型。
 *
 * 落一份缓存后：网关可达 → 用真清单并刷新缓存；不可达 → 用上次成功同步
 * 的缓存；连缓存都没有 → 才退兜底。三个层级，逐级降级。
 *
 * 缓存不存凭证，只存公开的模型元数据，所以与 `credentials.json` 分开放在
 * 配置目录里。写盘走「临时文件 + rename」，避免读到半个 JSON。
 *
 * @module dsh-connect-madao/models-cache
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { ModelInfo } from './models.ts'

/** 缓存目录：与凭证同目录，权限交给 credentials.ts 的既有约定。 */
const CACHE_DIR = join(process.env.APPDATA || join(homedir(), '.config'), 'dsh-connect-madao')

/** 缓存文件路径。 */
export const MODELS_CACHE_PATH = join(CACHE_DIR, 'models-cache.json')

/** 缓存里记的格式版本；字段变化时递增，旧缓存自动丢弃。 */
const CACHE_VERSION = 1

/** 单次输出上限：旧缓存里的 65536 之类必须收敛回这里。 */
const MAX_OUTPUT_CAP = 32768

export interface ModelsCache {
  version: number
  /** 上次成功同步的时间（epoch ms），只用于诊断 */
  syncedAt: number
  models: ModelInfo[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 逐字段校验并收敛一条模型记录；不合法返回 null。 */
function normalizeModel(raw: unknown): ModelInfo | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (id === '') return null
  const context = Number(raw.context)
  const maxOutput = Number(raw.maxOutput)
  const strengths = Array.isArray(raw.strengths)
    ? raw.strengths.filter((s): s is string => typeof s === 'string')
    : []
  return {
    id,
    name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : id,
    context: Number.isFinite(context) && context > 0 ? context : 0,
    // 上限必须收敛：0.1.4 时代留下的 65536 会让 DSH 的压缩预留吃掉半个窗口。
    maxOutput: Number.isFinite(maxOutput) && maxOutput > 0 ? Math.min(maxOutput, MAX_OUTPUT_CAP) : MAX_OUTPUT_CAP,
    ...(typeof raw.ratio === 'string' ? { ratio: raw.ratio } : {}),
    supportsImages: raw.supportsImages === true,
    strengths,
    ...(typeof raw.defaultStrength === 'string' ? { defaultStrength: raw.defaultStrength } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
  }
}

/**
 * 读缓存。文件缺失、坏 JSON、版本不符、字段全非法都返回 `[]`（永不抛）。
 *
 * @param path 缓存路径（测试注入用）
 */
export async function readModelsCache(path: string = MODELS_CACHE_PATH): Promise<ModelInfo[]> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!isRecord(parsed) || parsed.version !== CACHE_VERSION || !Array.isArray(parsed.models)) return []
  const models = parsed.models.map(normalizeModel).filter((m): m is ModelInfo => m !== null)
  // 一条都没有等于没有缓存 —— 返回空让上层走兜底，而不是拿个空清单覆盖 provider。
  return models
}

/**
 * 写缓存。失败静默（缓存是优化项，不能因为写不进去就把启动流程搞挂）。
 *
 * @param models 要缓存的清单；空清单不写，避免一次失败的发现覆盖掉可用缓存
 * @param path 缓存路径（测试注入用）
 */
export async function writeModelsCache(models: ModelInfo[], path: string = MODELS_CACHE_PATH): Promise<boolean> {
  if (!Array.isArray(models) || models.length === 0) return false
  const payload: ModelsCache = { version: CACHE_VERSION, syncedAt: Date.now(), models }
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, path)
    return true
  } catch {
    try {
      await unlink(tmp)
    } catch {}
    return false
  }
}
