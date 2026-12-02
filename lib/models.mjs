// 模型列表：id 来自硅基流动自己的接口，元信息来自 magpie 已经维护的目录。
//
// 两条都不写死：
//   GET https://api.siliconflow.cn/v1/models   → 这个账号能用哪些 id（只有 id，
//   没有上下文/价格，所以元信息得另找）
//   ~/.cache/magpie/models.json → magpie 自带的厂商目录（models.dev），
//   siliconflow 那一段里有 name / limit / cost / reasoning / modalities
//
// 目录里没有的新模型就只给 id 当名字，不编造上下文和价格——宁可少显示，不显示假的。

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const API_BASE = "https://api.siliconflow.cn/v1"

/** magpie 的缓存目录（和它自己一致：XDG_CACHE_HOME 优先）。 */
export function cacheDir() {
  const xdg = process.env.XDG_CACHE_HOME
  return xdg ? join(xdg, "magpie") : join(homedir(), ".cache", "magpie")
}

/** magpie 目录里某个厂商的模型表；读不到就是空表。 */
export function catalogOf(providerId = "siliconflow") {
  try {
    const data = JSON.parse(readFileSync(join(cacheDir(), "models.json"), "utf8"))
    const models = data?.[providerId]?.models
    return models && typeof models === "object" ? models : {}
  } catch {
    return {}
  }
}

/** 这个 key 能用的模型 id。失败抛错，让调用方保留原列表。 */
export async function fetchModelIds(apiKey, timeoutMs = 20000) {
  const res = await fetch(`${API_BASE}/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`模型列表读取失败（HTTP ${res.status}）`)
  const body = await res.json()
  const list = Array.isArray(body?.data) ? body.data : []
  return list.map((m) => String(m?.id ?? "")).filter(Boolean)
}

/** 目录条目 → magpie 的模型形状。缺字段就留空，不猜。 */
export function entryOf(id, catalog = {}) {
  const c = catalog?.[id] ?? {}
  const entry = { id, name: c.name || id }
  if (c.limit?.context) entry.limit = { context: c.limit.context, ...(c.limit.output ? { output: c.limit.output } : {}) }
  if (c.reasoning) entry.reasoning = true
  if (c.tool_call) entry.tool_call = true
  if (c.modalities?.input?.length) entry.modalities = { input: c.modalities.input }
  if (c.cost) {
    const cost = {}
    for (const key of ["input", "output", "cache_read", "cache_write"]) {
      if (typeof c.cost[key] === "number") cost[key] = c.cost[key]
    }
    if (Object.keys(cost).length) entry.cost = cost
  }
  if (c.release_date) entry.release_date = c.release_date
  return entry
}

/** 拼出完整的模型表：接口给的 id × 目录给的元信息。
 * 目录的 id 大小写不一定和接口一致，所以再建一份小写索引兜底。 */
export function mergeModels(ids, catalog) {
  const lower = new Map()
  for (const [key, value] of Object.entries(catalog ?? {})) {
    lower.set(key.toLowerCase(), value)
    const canonical = value?.canonical_model_id
    if (typeof canonical === "string" && canonical) lower.set(canonical.toLowerCase(), value)
  }
  const out = {}
  for (const id of ids) {
    const hit = catalog?.[id] ?? lower.get(String(id).toLowerCase())
    out[id] = entryOf(id, hit ? { [id]: hit } : {})
  }
  return out
}
