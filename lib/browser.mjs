// 用一台专用浏览器 profile 完成 SiliconFlow 控制台登录，再通过 CDP 读出
// cookie 和 subjectId。
//
// 为什么要浏览器：控制台的钱包接口只认登录态（cookie + `x-subject-id`），
// API Key 进不去。所以插件的登录方式是“打开一个自己的浏览器窗口，用户登进去，
// 插件自己取凭据”，之后这个 profile 留着，下一次登录不用再输密码。
//
// 只用 CDP 的 Network / Runtime / Target 三个域：cookie 由 Network.getAllCookies
// 从浏览器层读（HttpOnly 也能读），subjectId 从页面的 localStorage 读。

import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { cookieHeaderFrom, peek } from "./console.mjs"

export const LOGIN_URL = "https://cloud.siliconflow.cn/me"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const CANDIDATES = [
  process.env.MAGPIE_SILICONFLOW_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
]

/** 本机可用的 Chromium 系浏览器。`MAGPIE_SILICONFLOW_BROWSER` 可覆盖。 */
export function findBrowser(explicit) {
  const list = explicit ? [explicit, ...CANDIDATES] : CANDIDATES
  for (const p of list) {
    if (p && existsSync(p)) return p
  }
  throw new Error(
    "没找到 Chromium 系浏览器（Chrome / Edge / Chromium）。装一个，或用 MAGPIE_SILICONFLOW_BROWSER 指向它的可执行文件。",
  )
}

/** 专用 profile：登录一次，之后一直用它。 */
export function profileDir() {
  return process.env.MAGPIE_SILICONFLOW_PROFILE || join(homedir(), ".config/magpie", "siliconflow-console-profile")
}

function launch(browserPath, profile) {
  mkdirSync(profile, { recursive: true })
  const child = spawn(
    browserPath,
    [
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--new-window",
      LOGIN_URL,
    ],
    // detached：插件宿主每次命令都会重启，浏览器不能跟着一起死，
    // 否则下次登录又要弹新窗口。
    { stdio: "ignore", detached: true },
  )
  try {
    child.unref()
  } catch {
    /* 老运行时没有 unref 也不影响 */
  }
  return child
}

/**
 * 认证 cookie 的到期时间（epoch 毫秒）。
 * 服务器下发的会话 token 是 HttpOnly + Secure 的那个；取这些里最晚到期的一个，
 * 免得被反爬类的短命 cookie 带偏。读不到就是 0（当成“不知道”）。
 */
function authCookieExpiry(cookies) {
  const sf = (cookies ?? []).filter((c) => {
    const d = String(c.domain ?? "").replace(/^\./, "")
    return d === "siliconflow.cn" || d.endsWith(".siliconflow.cn")
  })
  const candidates = sf.filter((c) => c.httpOnly && Number(c.expires) > 0)
  if (!candidates.length) return 0
  const latest = Math.max(...candidates.map((c) => Number(c.expires)))
  return Math.round(latest * 1000)
}

/** Chrome 把实际端口和 ws 路径写进 profile 里的 DevToolsActivePort。 */
async function waitPort(profile, timeoutMs = 20000) {
  const file = join(profile, "DevToolsActivePort")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        const [portLine, pathLine] = readFileSync(file, "utf8").split("\n")
        const port = Number(String(portLine).trim())
        const wsPath = String(pathLine ?? "").trim()
        if (port > 0 && wsPath) return { port, wsPath }
      } catch {
        /* 写了一半，下一轮再读 */
      }
    }
    await sleep(200)
  }
  throw new Error("浏览器没有在 20 秒内打开调试端口")
}

/** 端口上是不是真有一个活的调试端点（残留的 DevToolsActivePort 会骗人）。 */
async function portAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    })
    return res.ok
  } catch {
    return false
  }
}

/** 清掉上一次留下的、用着同一个 profile 的浏览器进程。 */
function killLeftovers(profile) {
  try {
    execFileSync("pkill", ["-f", `--user-data-dir=${profile}`], { stdio: "ignore" })
  } catch {
    /* 没有残留就是好事 */
  }
}

/** 极简 CDP 客户端。 */
function connect(port, wsPath) {
  return new Promise((resolve, reject) => {
    const url = `ws://127.0.0.1:${port}${wsPath || "/devtools/browser"}`
    let ws
    try {
      ws = new WebSocket(url)
    } catch (err) {
      reject(err)
      return
    }
    const pending = new Map()
    let nextId = 0
    const send = (method, params = {}, sessionId) =>
      new Promise((res, rej) => {
        const id = ++nextId
        pending.set(id, { res, rej })
        const payload = { id, method, params }
        if (sessionId) payload.sessionId = sessionId
        ws.send(JSON.stringify(payload))
      })
    ws.onmessage = (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data))
      } catch {
        return
      }
      if (!msg?.id || !pending.has(msg.id)) return
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message ?? "CDP error"))
      else res(msg.result ?? {})
    }
    ws.onerror = () => reject(new Error("连不上浏览器的调试端口"))
    ws.onopen = () =>
      resolve({
        send,
        close: () => {
          try {
            ws.close()
          } catch {
            /* 已经关了 */
          }
        },
      })
  })
}

async function pageSession(conn) {
  const { targetInfos = [] } = await conn.send("Target.getTargets")
  const page =
    targetInfos.find((t) => t.type === "page" && /siliconflow\.cn/.test(t.url ?? "")) ??
    targetInfos.find((t) => t.type === "page")
  if (!page) return ""
  const { sessionId } = await conn.send("Target.attachToTarget", { targetId: page.targetId, flatten: true })
  return sessionId
}

async function readSubjectId(conn, sessionId) {
  if (!sessionId) return ""
  try {
    const { result } = await conn.send(
      "Runtime.evaluate",
      {
        expression: "JSON.stringify(Object.keys(localStorage).filter(function(k){return k.indexOf('authGuild-')===0}))",
        returnByValue: true,
      },
      sessionId,
    )
    const text = result?.value
    if (typeof text !== "string") return ""
    const keys = JSON.parse(text)
    const first = (keys ?? []).find((k) => typeof k === "string" && k.length > "authGuild-".length)
    return first ? first.slice("authGuild-".length) : ""
  } catch {
    return ""
  }
}

// 控制台把 x-subject-id 放进每个钱包请求的头里，但新 profile 里 localStorage
// 不一定已经有 authGuild- 键（那要等页面自己同步过）。最可靠的办法是拦一次
// 控制台自己的请求：挂钩子，再点一下侧栏“余额充值”，把那条请求的头抄下来。
const HOOK_EXPR = `(() => {
  if (window.__sfHook) return "already";
  window.__sfHook = true;
  window.__sfSid = "";
  const of = window.fetch;
  window.fetch = function (...a) {
    try {
      const u = typeof a[0] === "string" ? a[0] : a[0] && a[0].url;
      if (u && /walletd-server|biz-server/.test(u)) {
        const H = (a[1] && a[1].headers) || {};
        let v = "";
        if (typeof H.get === "function") v = H.get("x-subject-id") || "";
        else {
          const k = Object.keys(H).find((n) => String(n).toLowerCase() === "x-subject-id");
          if (k) v = H[k];
        }
        if (v) window.__sfSid = String(v);
      }
    } catch (e) {}
    return of.apply(this, a);
  };
  return "hooked";
})()`

const CLICK_EXPR = `(() => {
  const el = [...document.querySelectorAll("li,a,div,span")].find((n) => n.textContent.trim() === "余额充值");
  if (!el) return "no-nav";
  el.click();
  return "clicked";
})()`

const SID_EXPR = `window.__sfSid || ""`

/**
 * 打开专用 profile 等用户登录，直到钱包接口真的答 200 才返回。
 * @returns {{cookie:string, subjectId:string, financialInfo:object}}
 */
export async function login({
  browserPath,
  profile,
  signal,
  log = () => {},
  timeoutMs = 8 * 60_000,
  pollMs = 1500,
  keepOpen = true,
} = {}) {
  const dir = profile || profileDir()
  const portFile = join(dir, "DevToolsActivePort")
  let child = null
  let conn
  let reused = false
  try {
    // 已经有一个用这个 profile 的浏览器在跑？直接接上去，不再弹新窗口。
    if (existsSync(portFile)) {
      try {
        const [portLine, wsLine] = readFileSync(portFile, "utf8").split("\n")
        const port = Number(String(portLine).trim())
        const wsPath = String(wsLine ?? "").trim()
        if (port > 0 && wsPath && (await portAlive(port))) {
          conn = await connect(port, wsPath)
          reused = true
          log("info", "复用已经打开的浏览器窗口")
        }
      } catch {
        /* 端口文件不可用，下面重新开 */
      }
    }
    if (!conn) {
      // 上次没关干净的浏览器会让新实例直接退出，留下一个连不上的端口文件。
      killLeftovers(dir)
      await sleep(400)
      try {
        rmSync(portFile, { force: true })
      } catch {
        /* 删不掉就继续，waitPort 会等新的 */
      }
      const exe = findBrowser(browserPath)
      log("info", `打开 ${exe}，profile=${dir}`)
      child = launch(exe, dir)
      const { port, wsPath } = await waitPort(dir)
      conn = await connect(port, wsPath)
    }

    const deadline = Date.now() + timeoutMs
    let hookedSession = ""
    let lastClick = 0
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")
      const sessionId = await pageSession(conn).catch(() => "")
      if (!sessionId) {
        await conn.send("Target.createTarget", { url: LOGIN_URL }).catch(() => {})
        await sleep(pollMs)
        continue
      }
      if (sessionId !== hookedSession) {
        await conn.send("Runtime.evaluate", { expression: HOOK_EXPR, returnByValue: true }, sessionId).catch(() => {})
        hookedSession = sessionId
        lastClick = 0
      }
      // subjectId 两条路：先抄控制台自己发出的请求头，再退到 localStorage 的 authGuild- 键。
      let subjectId = ""
      try {
        const r = await conn.send("Runtime.evaluate", { expression: SID_EXPR, returnByValue: true }, sessionId)
        subjectId = typeof r?.result?.value === "string" ? r.result.value : ""
      } catch {
        subjectId = ""
      }
      if (!subjectId && Date.now() - lastClick > 2500) {
        lastClick = Date.now()
        await conn.send("Runtime.evaluate", { expression: CLICK_EXPR, returnByValue: true }, sessionId).catch(() => {})
      }
      if (!subjectId) subjectId = await readSubjectId(conn, sessionId)
      if (subjectId) {
        let cookies = []
        try {
          cookies = (await conn.send("Network.getAllCookies", {}, sessionId)).cookies ?? []
        } catch {
          cookies = []
        }
        const cookie = cookieHeaderFrom(cookies)
        if (cookie) {
          const probe = await peek(cookie, subjectId)
          if (probe.ok && probe.body?.data?.financialInfo) {
            log("info", "控制台登录完成")
            let cookiesNow = cookies
            return {
              cookie,
              subjectId,
              financialInfo: probe.body.data,
              profile: dir,
              expires: authCookieExpiry(cookiesNow),
            }
          }
        }
      }
      await sleep(pollMs)
    }
    throw new Error("登录超时：请在打开的窗口里完成 SiliconFlow 控制台登录")
  } finally {
    try {
      conn?.close()
    } catch {
      /* ignore */
    }
    // 默认把窗口留着：下次登录直接复用它，不再弹新的。
    if (child && !keepOpen) {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }
  }
}
