// 自动建 API Key + 账号显示名。
//
// 控制台自 2026-11-28 起不再支持查看已有密钥的明文，新建时只展示一次，
// 所以插件在登录时自己建一把并保存下来；下次登录先验证缓存里那把还活着，
// 活着就继续用，不重复建。
//
// 建密钥的接口是从控制台真实请求里抓到的：
//   POST /biz-server/api/v1/apikey/create
//   {"description":"…","enc":true}
//   → data.secretKey（明文，仅此一次）
//
// 验证不靠控制台，直接用公开 API 打一次 /v1/models：401/403 就是被删或失效。
//
// 账号名来自 /iam-server/api/v1/my/info（昵称 + 手机号），不用那串 subjectId。

import { readFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import { CONSOLE_BASE, myInfo } from "./console.mjs"

const API_BASE = "https://api.siliconflow.cn/v1"
const PROVIDER = "siliconflow-console"

/** 配置目录：跟 magpie 一致（XDG_CONFIG_HOME 优先）。 */
export function configDir() {
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg ? join(xdg, "magpie") : join(homedir(), ".config", "magpie")
}

/** 本机标识，用来给密钥起名，便于在控制台认出是哪个插件建的。 */
export function keyName(prefix = "magpie") {
  const host = String(hostname() || "host")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 4)
  const rand = Math.random().toString(36).slice(2, 6)
  return `${prefix}-${host}-${rand}`.slice(0, 20)
}

/** 建一把新密钥。返回 { id, key }。失败时抛错并带上控制台原话。 */
export async function createApiKey(cookie, subjectId, description) {
  const res = await fetch(`${CONSOLE_BASE}/biz-server/api/v1/apikey/create`, {
    method: "POST",
    headers: {
      cookie: String(cookie ?? ""),
      "x-subject-id": String(subjectId ?? ""),
      "content-type": "application/json",
    },
    body: JSON.stringify({ description, enc: true }),
  })
  let body = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  const key = body?.data?.secretKey
  if (!res.ok || !key) {
    const msg = body?.message ?? body?.msg ?? `HTTP ${res.status}`
    throw new Error(`创建 API Key 失败：${msg}`)
  }
  return { id: body?.data?.id ?? "", key: String(key) }
}

/** 这把 key 还能用吗：公开 API 回 2xx 就算活着。 */
export async function probeApiKey(apiKey) {
  if (!apiKey) return false
  try {
    const res = await fetch(`${API_BASE}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(20000),
    })
    return res.ok
  } catch {
    return false
  }
}

/** 读 plugin-auth.json 里我们这个供应商的所有槽位。 */
function authSlots(providerId = PROVIDER) {
  try {
    const data = JSON.parse(readFileSync(join(configDir(), "plugin-auth.json"), "utf8"))
    return Object.entries(data ?? {}).filter(
      ([slot]) => slot === providerId || slot.startsWith(`${providerId}#`),
    )
  } catch {
    return []
  }
}

/**
 * 从 magpie 的 plugin-auth.json 里找同一个账号（subjectId 相同）缓存的 key。
 * 登录时 magpie 还没写回新的账号，所以这里读到的就是上一次的。
 */
export function cachedKeyFor(subjectId, providerId = PROVIDER) {
  for (const [, value] of authSlots(providerId)) {
    if (!value || typeof value !== "object") continue
    const sid = String(value.subjectId ?? value?.metadata?.subjectId ?? "")
    if (sid !== String(subjectId ?? "")) continue
    const key = String(value.apiKey ?? value?.metadata?.apiKey ?? "").trim()
    if (key) return key
  }
  return ""
}

/** 同一个账号之前用过的 accountId（拿不到昵称时兜底）。 */
export function cachedAccountIdFor(subjectId, providerId = PROVIDER) {
  for (const [, value] of authSlots(providerId)) {
    if (!value || typeof value !== "object") continue
    const sid = String(value.subjectId ?? value?.metadata?.subjectId ?? "")
    if (sid !== String(subjectId ?? "")) continue
    const id = String(value.accountId ?? "").trim()
    if (id) return id
  }
  return ""
}

/** 手机号打码：前三****后四，和别处看到的样式一致。 */
export function maskPhone(phone) {
  const digits = String(phone ?? "").replace(/\D/g, "")
  if (digits.length < 7) return ""
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

/** 账号显示名：手机号打码；没有手机号才退回昵称，再不行才用 subjectId。 */
export async function accountNameOf(cookie, subjectId) {
  try {
    const res = await myInfo(cookie, subjectId)
    const info = res?.ok ? res.body?.data : null
    const masked = maskPhone(info?.phone)
    if (masked) return masked
    const name = String(info?.name ?? "").trim()
    if (name) return name
  } catch {
    /* 读不到就往下退 */
  }
  const keep = cachedAccountIdFor(subjectId)
  return keep || String(subjectId ?? "")
}

/**
 * 登录时决定用哪把 key：
 *   1. 用户这次手填的 → 验证后直接用；
 *   2. 同账号缓存的 → 验证还活着就复用（被删了就往下走）；
 *   3. 都没有 → 建一把新的并验证。
 */
export async function resolveApiKey({ cookie, subjectId, provided = "", log = () => {} }) {
  const typed = String(provided ?? "").trim()
  if (typed) {
    if (await probeApiKey(typed)) return { key: typed, created: false, source: "input" }
    log("warn", "手填的 API Key 验证失败，改为自动创建")
  }

  const cached = cachedKeyFor(subjectId)
  if (cached) {
    if (await probeApiKey(cached)) {
      log("info", "复用缓存的 API Key（验证有效）")
      return { key: cached, created: false, source: "cache" }
    }
    log("warn", "缓存的 API Key 已失效（可能被删除），重新创建")
  }

  const name = keyName()
  const made = await createApiKey(cookie, subjectId, name)
  log("info", `已创建 API Key：${name}`)
  if (!(await probeApiKey(made.key))) {
    throw new Error("新建的 API Key 验证失败，请到控制台确认密钥权限")
  }
  return { key: made.key, created: true, source: "created" }
}

/** 已登录账号 → 它的浏览器 profile（本机换账号重登时用得上）。 */
export function accountProfiles(providerId = PROVIDER) {
  const out = []
  for (const [, value] of authSlots(providerId)) {
    if (!value || typeof value !== "object") continue
    const accountId = String(value.accountId ?? "").trim()
    const profile = String(value.profile ?? "").trim()
    if (accountId && profile) out.push({ accountId, profile })
  }
  return out
}
