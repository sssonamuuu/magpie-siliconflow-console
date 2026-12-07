// 钱包数据 → magpie 的账号用量卡。
//
// 卡片形状（magpie 的 auth.usage 约定）：
//   { plan, user?, balance?, windows: [...], error?, signIn? }
// 每个 window 用 used（百分比）+ display（一行字），aside: true 的行放进明细。
// 到期用 runsOutAt/runsOut 而不是 resetsAt——代金券到期是“用不完就没了”，
// 不是“会重置”。
//
// 金额单位：控制台钱包里是整数，一个“元”等于 1e12 个整数单位（按认证奖励券
// 16 元、赠金券 14 元对着 16e12 / 14e12 推出来的）。平台改单位时改这里。

export const UNIT_PER_YUAN = 1e12

const num = (v) => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim())
  return Number.isFinite(n) ? n : 0
}

/** 整数单位 → 元，最多两位小数。 */
export function yuan(value, scale = UNIT_PER_YUAN) {
  const n = num(value)
  if (!n) return "0"
  const s = (n / scale).toFixed(2)
  return s.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")
}

function isoOf(ms) {
  const n = num(ms)
  if (!(n > 0)) return undefined
  const d = new Date(n > 1e12 ? n : n * 1000)
  if (Number.isNaN(d.getTime())) return undefined
  return d.toISOString()
}

/** 本机时区的日历日：控制台按本地时间显示到期日，UTC 切片会差一天。 */
const dayOf = (iso) => {
  if (!iso) return undefined
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return undefined
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 券名是 JSON 字符串：{"zh-cn":"认证奖励券","en-us":"…"}。 */
export function voucherName(raw, fallback) {
  if (typeof raw !== "string") return fallback
  const text = raw.trim()
  if (!text.startsWith("{")) return text || fallback
  try {
    const obj = JSON.parse(text)
    for (const key of ["zh-cn", "zh", "en-us", "en"]) {
      const v = obj?.[key]
      if (typeof v === "string" && v.trim()) return v.trim()
    }
    const first = Object.values(obj).find((v) => typeof v === "string" && v.trim())
    return first ? first.trim() : fallback
  } catch {
    return fallback
  }
}

/** 过期时间太远（2100 年那种）就当不过期，不占一行字。 */
const NEVER_AFTER = new Date(Date.UTC(2099, 0, 1))

function voucherRows(wallets, scale) {
  // 所有代金券合并成一条：
  //   amount/limit 是合计（已用 / 总额），used 是百分比（进度条）；
  //   expiresAt 取“还有余额的券里最快到期的那一天”（用完了的不算）；
  //   runsOut 是那天要过期的金额。
  // 另给一条 aside 提示行，写清“多少钱将于哪天过期”。
  const live = []
  for (const w of wallets ?? []) {
    const left = num(w?.balance)
    if (!(left > 0)) continue
    const cap = num(w?.cap)
    const usedRaw = num(w?.used)
    const total = cap > 0 ? cap : left + usedRaw
    if (!(total > 0)) continue
    const spent = Math.max(0, Math.min(total, usedRaw > 0 ? usedRaw : total - left))
    const expMs = num(w?.expiresAt ?? w?.expires_at ?? w?.expires)
    const never = expMs > 0 && expMs >= NEVER_AFTER.getTime()
    live.push({ left, total, spent, expMs: never ? 0 : expMs })
  }
  if (!live.length) return []

  const leftSum = live.reduce((a, b) => a + b.left, 0)
  const totalSum = live.reduce((a, b) => a + b.total, 0)
  const spentSum = live.reduce((a, b) => a + b.spent, 0)
  const pct = totalSum > 0 ? Math.max(0, Math.min(100, (spentSum / totalSum) * 100)) : 0

  // 最快到期：有到期时间且有余额的券里最早的一天；同一天的合并算。
  const dated = live.filter((x) => x.expMs > 0)
  const soonest = dated.length ? Math.min(...dated.map((x) => x.expMs)) : 0
  const expiringSoon = soonest ? dated.filter((x) => x.expMs === soonest).reduce((a, b) => a + b.left, 0) : 0

  const rows = [
    {
      name: "代金券",
      used: Number(pct.toFixed(2)),
      amount: Number((spentSum / scale).toFixed(2)),
      limit: Number((totalSum / scale).toFixed(2)),
      unit: "元",
      ...(soonest ? { runsOutAt: new Date(soonest).toISOString(), runsOut: Number((expiringSoon / scale).toFixed(2)) } : {}),
    },
  ]
  if (soonest) {
    rows.push({
      name: "最快过期",
      display: `¥${yuan2(expiringSoon, scale)} 将于 ${dayOf(new Date(soonest).toISOString())} 过期`,
      aside: true,
    })
  }
  return rows
}

/** 金额短写：千分位 + 两位小数（卡片文字用）。 */
function yuan2(value, scale) {
  const n = num(value) / scale
  return n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

/**
 * 组装整张卡。余额和代金券各读各的：一个失败不拖垮另一个。
 * @param {{balance?: object, vouchers?: object, error?: string, scale?: number, user?: string}} input
 */
export function cardOf({ balance, vouchers, error, scale = UNIT_PER_YUAN, user } = {}) {
  const errors = []
  const info = balance?.ok ? balance.body?.data?.financialInfo : undefined
  if (balance && !balance.ok) errors.push(`余额读取失败（HTTP ${balance.status}）`)

  const wallets = vouchers?.ok ? (vouchers.body?.data?.wallets ?? []) : []
  if (vouchers && !vouchers.ok) errors.push(`代金券读取失败（HTTP ${vouchers.status}）`)

  const rows = voucherRows(wallets, scale)
  const available = info ? num(info.available ?? info.balance) : undefined
  const lineOfCredit = info ? num(info.remainingCreditLine) : 0
  // 充过值的话，把“已用 / 充值总额”也做成一条能画进度条的窗口。
  const recharged = info ? num(info.recharged) : 0
  const spentCash = info ? num(info.used) : 0
  const cashRow =
    recharged > 0
      ? [
          {
            name: "余额",
            used: Number(Math.max(0, Math.min(100, (spentCash / recharged) * 100)).toFixed(2)),
            // financialInfo 里的金额本来就是“元”字符串，不再除以 UNIT_PER_YUAN。
            amount: Number(spentCash.toFixed(2)),
            limit: Number(recharged.toFixed(2)),
            unit: "元",
          },
        ]
      : []

  return {
    plan: "SiliconFlow 账户",
    ...(user ? { user } : {}),
    ...(available !== undefined
      ? { balance: `¥${yuan(available, scale)}${lineOfCredit > 0 ? ` · 可透支 ¥${yuan(lineOfCredit, scale)}` : ""}` }
      : {}),
    windows: [
      ...cashRow,
      ...(rows.length
        ? rows
        : info
          ? [{ name: "代金券", used: 0, display: "没有可用的代金券", aside: true }]
          : []),
    ],
    ...(errors.length || error ? { error: [...errors, ...(error ? [String(error)] : [])].join("; ") } : {}),
    signIn: "kept",
  }
}
