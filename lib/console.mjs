// SiliconFlow 控制台的钱包接口。
//
// 官方开放 API 没有余额：`GET https://api.siliconflow.cn/v1/user/info` 已下线
// （410 deprecated，magpie 内置的 readSiliconFlow 也只会回一句“已退役”）。
// 控制台自己走的是 web 接口，认登录 cookie + `x-subject-id` 头，不认 API Key：
//
//   GET /walletd-server/api/v1/subject/profile/peek      → financialInfo（余额）
//   GET /walletd-server/api/v1/subject/wallets?stage=3   → 代金券（含 expiresAt）
//
// stage=3 是代金券；stage=1 是余额钱包。这两条路径是 2026-12-02 从控制台
// 的真实请求里抓到的，平台改版后要重新对一遍。

export const CONSOLE_BASE = "https://cloud.siliconflow.cn"

const headersOf = (cookie, subjectId) => ({
  cookie: String(cookie ?? ""),
  "x-subject-id": String(subjectId ?? ""),
  "content-type": "application/json",
  accept: "application/json",
})

async function getJson(url, cookie, subjectId, timeoutMs = 20000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers: headersOf(cookie, subjectId), signal: controller.signal })
    const text = await res.text()
    let body
    let json = true
    try {
      body = JSON.parse(text)
    } catch {
      // 没登录时控制台的网关会把 SPA 的 index.html 回给你，而不是 401：
      // 这类回答必须当成“登录态没了”，不能当成数据。
      json = false
      body = { raw: text.slice(0, 200) }
    }
    return { ok: res.ok, status: res.status, json, body }
  } catch (err) {
    return { ok: false, status: 0, body: { error: String(err?.message ?? err) } }
  } finally {
    clearTimeout(timer)
  }
}

/** 余额。成功时 body.data.financialInfo 里是 balance / available 等字符串金额。 */
export function peek(cookie, subjectId) {
  return getJson(`${CONSOLE_BASE}/walletd-server/api/v1/subject/profile/peek`, cookie, subjectId)
}

/** 代金券。成功时 body.data.wallets 是数组，每项有 cap / used / balance / expiresAt。 */
export function vouchers(cookie, subjectId, { pageSize = 20 } = {}) {
  const qs = new URLSearchParams({
    pageSize: String(pageSize),
    stage: "3",
    visible: "1",
    serviceable: "1",
  })
  return getJson(`${CONSOLE_BASE}/walletd-server/api/v1/subject/wallets?${qs}`, cookie, subjectId)
}

/** 账号资料：昵称 + 手机号（用来给账号起个能看懂的名字）。 */
export function myInfo(cookie, subjectId) {
  return getJson(`${CONSOLE_BASE}/iam-server/api/v1/my/info`, cookie, subjectId)
}

/** 一次读全：余额 + 代金券。两段各自失败，互不拖累。 */
export async function readWallet(cookie, subjectId) {
  const [balance, vouchersRes] = await Promise.all([peek(cookie, subjectId), vouchers(cookie, subjectId)])
  return { balance, vouchers: vouchersRes }
}

/** cookie 数组 → `k=v; k2=v2`，只保留 siliconflow 域名下的。 */
export function cookieHeaderFrom(cookies, { domain = "siliconflow.cn" } = {}) {
  const parts = []
  for (const c of cookies ?? []) {
    const d = String(c?.domain ?? "").replace(/^\./, "")
    if (d && !(d === domain || d.endsWith(`.${domain}`))) continue
    if (!c?.name) continue
    parts.push(`${c.name}=${c.value ?? ""}`)
  }
  return parts.join("; ")
}
