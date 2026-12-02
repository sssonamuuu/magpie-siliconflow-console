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
import { login } from "./lib/browser.mjs"
import { readWallet } from "./lib/console.mjs"
import { resolveApiKey } from "./lib/keys.mjs"

const PROVIDER = "siliconflow-console"
const API_BASE = "https://api.siliconflow.cn/v1"

const DEFAULT_MODELS = {
  "deepseek-ai/DeepSeek-V4.1-Flash": {
    name: "DeepSeek V4.1 Flash",
    limit: { context: 1000000, output: 16384 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"] },
  },
}

const cookieOf = (auth) => String(auth?.access ?? auth?.cookie ?? auth?.metadata?.cookie ?? "")
const subjectOf = (auth) => String(auth?.subjectId ?? auth?.metadata?.subjectId ?? "")
const apiKeyOf = (auth) => String(auth?.apiKey ?? auth?.metadata?.apiKey ?? "")

const expired = () => Object.assign(new Error("SiliconFlow 控制台登录已失效，请重新登录"), { signIn: "expired" })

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
        name: "SiliconFlow 控制台",
        npm: "@ai-sdk/openai-compatible",
        api: API_BASE,
        models: DEFAULT_MODELS,
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "oauth",
          label: "浏览器登录 SiliconFlow（看余额与代金券）",
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "API Key（可选：填了就用这个账号的模型，不填只看余额）",
              placeholder: "sk-…",
            },
          ],
          async authorize(inputs, { signal } = {}) {
            const apiKey = String(inputs?.apiKey ?? "").trim()
            // magpie 的 oauth 方式要求 authorize 先回“怎么登录”，真正的结果由
            // callback 交回；直接回 success 会被当成“没给出完成登录的东西”。
            return {
              instructions:
                "会弹出一个专用的 Chrome 窗口：在里面登录 siliconflow.cn（手机或微信都行），登录后窗口自己关掉，凭据会保存在插件的 profile 里。",
              method: "auto",
              async callback() {
                let result
                let key
                try {
                  result = await login({
                    signal,
                    log,
                    browserPath: process.env.MAGPIE_SILICONFLOW_BROWSER,
                  })
                  // 有缓存且还活着就复用；否则用这次手填的；再没有就建一把。
                  key = await resolveApiKey({
                    cookie: result.cookie,
                    subjectId: result.subjectId,
                    provided: apiKey,
                    log,
                  })
                } catch (err) {
                  return { type: "failed", error: String(err?.message ?? err).slice(0, 500) }
                }
                return {
                  type: "success",
                  access: result.cookie,
                  subjectId: result.subjectId,
                  accountId: result.subjectId,
                  apiKey: key.key,
                  keySource: key.source,
                  expires: 0,
                }
              },
            }
          },
        },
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

      // magpie 自己的钩子：账号卡片的余额与代金券
      async usage(getAuth) {
        const auth = await getAuth()
        const cookie = cookieOf(auth)
        const subjectId = subjectOf(auth)
        if (!cookie || !subjectId) {
          return { plan: "SiliconFlow 账户", windows: [], error: "还没有登录控制台", signIn: "expired" }
        }
        const { balance, vouchers } = await readWallet(cookie, subjectId)
        const unauthorized = [balance, vouchers].some((r) => r.status === 401 || r.status === 403)
        const notJson = [balance, vouchers].filter((r) => r.json === false).length
        // 没登录时网关回的是 SPA 的 HTML：两份都不是 JSON 就是登录态没了。
        if (unauthorized || notJson === 2) throw expired()
        if (!balance.ok && !vouchers.ok) {
          return {
            plan: "SiliconFlow 账户",
            windows: [],
            error: `控制台拒绝了这次读取（HTTP ${balance.status}）——重新登录一次试试`,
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
          const res = await fetch(`${API_BASE}/models`, { headers: { authorization: `Bearer ${apiKey}` } })
          if (!res.ok) return provider.models
          const { data } = await res.json()
          if (!Array.isArray(data) || data.length === 0) return provider.models
          const base = provider.models?.["deepseek-ai/DeepSeek-V4.1-Flash"] ?? DEFAULT_MODELS["deepseek-ai/DeepSeek-V4.1-Flash"]
          return Object.fromEntries(
            data.map((m) => {
              const id = String(m?.id ?? "").trim()
              if (!id) return []
              return [id, { ...base, id, name: String(m?.name ?? id) }]
            }).filter((e) => Array.isArray(e) && e.length === 2),
          )
        } catch {
          return provider.models
        }
      },
    },
  }
}

export const _internal = { cardOf, PROVIDER, API_BASE }
