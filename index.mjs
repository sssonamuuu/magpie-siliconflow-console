// magpie 插件：SiliconFlow 控制台（余额 + 代金券到期）
//
// 为什么需要它：硅基流动把开放 API 的余额查询下线了（GET /v1/user/info 现在
// 回 410 deprecated），magpie 内置的 SiliconFlow 供应商因此只能显示一行“已退役”。
// 控制台自己的钱包接口还活着，但它只认登录态，所以这个插件用一台专用浏览器
// profile 登录一次，之后读 cookie + subjectId 去问余额和代金券。
//
// 它同时也是一个能用的供应商：登录时可以顺手填 API Key，模型调用照常走
// https://api.siliconflow.cn/v1；不填就只看余额。

import { cardOf } from "./lib/card.mjs"
import { login, profileDir } from "./lib/browser.mjs"
import { peek, readWallet } from "./lib/console.mjs"
import { accountNameOf, accountProfiles, createApiKey, keyName, probeApiKey, resolveApiKey } from "./lib/keys.mjs"
import { catalogOf, fetchModelIds, mergeModels } from "./lib/models.mjs"

const PROVIDER = "siliconflow-console"
const API_BASE = "https://api.siliconflow.cn/v1"

const cookieOf = (auth) => String(auth?.access ?? auth?.cookie ?? auth?.metadata?.cookie ?? "")
const subjectOf = (auth) => String(auth?.subjectId ?? auth?.metadata?.subjectId ?? "")
const apiKeyOf = (auth) => String(auth?.apiKey ?? auth?.key ?? auth?.metadata?.apiKey ?? "")

const expired = () => Object.assign(new Error("SiliconFlow 控制台登录已失效，请重新登录"), { signIn: "expired" })


/** 一次登录尝试：登录控制台 → 拿/建 API Key → 取账号名。 */
function makeMethod({ label, instructions, keepOpen, fresh, askAccount, log }) {
  const prompts = askAccount
    ? [
        {
          type: "text",
          key: "account",
          message: "要续哪个账号？（手机号后 4 位或昵称，可留空＝复用当前窗口里登着的那个）",
        },
      ]
    : undefined
  return {
    type: "oauth",
    label,
    ...(prompts ? { prompts } : {}),
    async authorize(inputs, { signal } = {}) {
      const query = String(inputs?.account ?? "").trim()
      let profile
      if (askAccount && query) {
        const known = accountProfiles()
        const hit = known.find((a) => a.accountId.includes(query))
        if (!hit) {
          const names = known.map((a) => a.accountId).join("、") || "(还没有已登录的账号)"
          return { type: "failed", error: `没找到包含「${query}」的账号。已有：${names}` }
        }
        profile = hit.profile
      }
      return {
        instructions,
        method: "auto",
        async callback() {
          let result
          let key
          let accountId
          try {
            result = await login({
              signal,
              log,
              keepOpen,
              profile: fresh ? `${profileDir()}-${Math.random().toString(36).slice(2, 7)}` : profile,
              browserPath: process.env.MAGPIE_SILICONFLOW_BROWSER,
            })
            key = await resolveApiKey({
              cookie: result.cookie,
              subjectId: result.subjectId,
              log,
            })
            accountId = await accountNameOf(result.cookie, result.subjectId)
          } catch (err) {
            return { type: "failed", error: String(err?.message ?? err).slice(0, 500) }
          }
          return {
            type: "success",
            access: result.cookie,
            subjectId: result.subjectId,
            accountId,
            apiKey: key.key,
            keySource: key.source,
            // 控制台 cookie 到期时间（毫秒），magpie 据此在到期前提醒
            expires: result.expires || 0,
            profile: result.profile,
          }
        },
      }
    },
  }
}

export const SiliconFlowConsolePlugin = async ({ client } = {}) => {
  const log = (level, message) => {
    try {
      client?.app?.log?.({ body: { service: PROVIDER, level, message: String(message ?? "") } })
    } catch {
      /* 日志是尽力而为 */
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "硅基流动（SiliconFlow）",
        npm: "@ai-sdk/openai-compatible",
        api: API_BASE,
        // 模型表在登录后由 provider.models 现查，不写死。
        models: {},
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        // 默认：复用同一个浏览器 profile / 已经打开的窗口。重新登录同一个账号走这条。
        makeMethod({
          label: "登录 / 重新登录（复用已有浏览器）",
          keepOpen: true,
          askAccount: true,
          instructions:
            "会复用插件的浏览器窗口（没有就打开一个）：在里面登录 siliconflow.cn，登录后窗口留着，下次登录直接用它。",
          log,
        }),
        // 服务器 / 无浏览器：手动填 API Key + 控制台 Cookie + x-subject-id。
        // 用 oauth 形状（带 prompts + callback）而不是 api 形状：magpie 只有在 oauth
        // 方式里才认 accountId，否则同一个账号会多出一个槽、额度卡重复。
        {
          type: "oauth",
          label: "手动填写（服务器 / 无浏览器）",
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "API Key（sk-…，可留空；留空会用 Cookie 自动建一把）",
              placeholder: "sk-…",
            },
            {
              type: "password",
              key: "cookie",
              message: "控制台 Cookie（浏览器 F12 → Network → 任一 walletd-server 请求 → Request Headers → Cookie）",
            },
            {
              type: "text",
              key: "subjectId",
              message: "x-subject-id（同一个请求的 Request Headers 里）",
            },
          ],
          async authorize(inputs) {
            const cookie = String(inputs?.cookie ?? "").trim()
            const subjectId = String(inputs?.subjectId ?? "").trim()
            const typed = String(inputs?.apiKey ?? "").trim()
            return {
              instructions: "正在校验 Cookie 与 API Key…",
              method: "auto",
              async callback() {
                if (!cookie || !subjectId) {
                  return { type: "failed", error: "Cookie 和 x-subject-id 两项都要填" }
                }
                const probe = await peek(cookie, subjectId)
                if (!(probe.ok && probe.body?.data?.financialInfo)) {
                  return {
                    type: "failed",
                    error: `Cookie 或 x-subject-id 不可用（HTTP ${probe.status}）。在已登录的控制台里重新复制一次；退出登录或改密码后 Cookie 会失效。`,
                  }
                }
                let key = typed
                if (key) {
                  if (!(await probeApiKey(key))) {
                    return { type: "failed", error: "这个 API Key 验证失败（/v1/models 拒绝），检查是否被删除或复制不全" }
                  }
                } else {
                  key = (await createApiKey(cookie, subjectId, keyName())).key
                }
                const accountId = await accountNameOf(cookie, subjectId)
                // 手动方式没有浏览器 profile，也不知道 cookie 到期时间
                return { type: "success", access: cookie, subjectId, accountId, apiKey: key, expires: 0 }
              },
            }
          },
        },
        // 加第二个账号：换一个全新 profile，避免和已登录的账号串。
        makeMethod({
          label: "添加另一个账号（全新浏览器）",
          keepOpen: false,
          fresh: true,
          instructions:
            "会打开一个全新的浏览器窗口（独立 profile）：在里面登录另一个 siliconflow.cn 账号，成功后窗口自动关闭。",
          log,
        }),
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        const apiKey = apiKeyOf(auth)
        if (!apiKey) return {}
        return {
          baseURL: API_BASE,
          apiKey,
          async fetch(input, init) {
            const headers = new Headers(init?.headers)
            headers.set("authorization", `Bearer ${apiKey}`)
            return fetch(input, { ...init, headers })
          },
        }
      },

      // magpie 自己的钩子：账号卡片的余额与代金券。
      // 注意：控制台 Cookie 过期只影响“读额度”，API Key 还能照常调模型，
      // 所以这里绝不抛 signIn: expired —— 否则 magpie 会把账号停掉，聊天也跟着断。
      async usage(getAuth) {
        const auth = await getAuth()
        const cookie = cookieOf(auth)
        const subjectId = subjectOf(auth)
        const note = "控制台登录已过期，读不到额度；模型调用不受影响。重新登录一次即可恢复。"
        if (!cookie || !subjectId) {
          return { plan: "SiliconFlow 账户", windows: [], error: "还没有登录控制台", signIn: "kept" }
        }
        const { balance, vouchers } = await readWallet(cookie, subjectId)
        const unauthorized = [balance, vouchers].some((r) => r.status === 401 || r.status === 403)
        const notJson = [balance, vouchers].filter((r) => r.json === false).length
        // 没登录时网关回的是 SPA 的 HTML：两份都不是 JSON 就是会话没了。
        if (unauthorized || notJson === 2) {
          return { plan: "SiliconFlow 账户", windows: [], error: note, signIn: "kept" }
        }
        if (!balance.ok && !vouchers.ok) {
          return {
            plan: "SiliconFlow 账户",
            windows: [],
            error: `控制台拒绝了这次读取（HTTP ${balance.status}）；重新登录一次试试。`,
            signIn: "kept",
          }
        }
        return cardOf({ balance, vouchers })
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const apiKey = apiKeyOf(auth)
        if (!apiKey) return provider.models
        try {
          const ids = await fetchModelIds(apiKey)
          if (!ids.length) return provider.models
          return mergeModels(ids, catalogOf("siliconflow"))
        } catch (err) {
          log("warn", `模型列表读取失败，保留原列表：${String(err?.message ?? err)}`)
          return provider.models
        }
      },
    },
  }
}

export const _internal = { cardOf, PROVIDER, API_BASE }
