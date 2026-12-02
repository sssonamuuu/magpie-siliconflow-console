# magpie-siliconflow-console

在 magpie 里显示**硅基流动（SiliconFlow）的余额和代金券到期时间**。

## 为什么需要它

硅基流动把开放 API 的账户接口下线了：

```
GET https://api.siliconflow.cn/v1/user/info
→ {"code":20092,"message":"This endpoint is deprecated and is no longer available."}
```

magpie 内置的 SiliconFlow 供应商只会因此显示一句“余额查询已退役”（它自己也这么判断）。控制台的钱包接口还活着，但它**只认登录态**，不认 API Key：

```
GET /walletd-server/api/v1/subject/profile/peek     → 余额
GET /walletd-server/api/v1/subject/wallets?stage=3  → 代金券（含 expiresAt）
Headers: cookie + x-subject-id
```

所以这个插件用**一台专用浏览器 profile** 完成一次登录，之后自己读 cookie 和 `subjectId` 去问余额。登录态留在 profile 里，下次不用再输密码。

## 安装

```bash
magpie plugin add ~/Github/magpie-siliconflow-console   # 也可以填 npm 包名或 git 地址
magpie plugin login siliconflow-console
```

登录时会先问一个可选的 API Key（填了就能顺便用这个账号的模型），然后打开一个 Chrome 窗口：

1. 在窗口里登录 siliconflow.cn（手机号 / 微信都行）；
2. 登录完成后插件自己会检测到，窗口自动关闭；
3. 终端打印登录成功。

验证：

```bash
magpie quota                      # 余额与代金券
magpie provider test siliconflow-console
```

在 magpie 应用里，插件页上的这个供应商行会显示余额和每张代金券的「剩 / 总额 · 到期日」。

## 数据来源与换算

| 卡片项 | 来源 |
|---|---|
| 余额 | `profile/peek` 的 `financialInfo.available` |
| 可透支额度 | `financialInfo.remainingCreditLine` |
| 每张代金券 | `wallets[]` 的 `cap` / `used` / `balance` / `expiresAt` |

控制台钱包里的金额是整数，**1 元 = 1e12 个整数单位**（用认证奖励券 16 元 = 16e12、赠金券 14 元 = 14e12 对出来的）。平台改单位时改 `lib/card.mjs` 里的 `UNIT_PER_YUAN`。

到期时间用 `expiresAt`（毫秒时间戳），按本机时区显示日历日；2100 年那种表示“永不过期”，不显示到期日。

## 已知限制

- **登录态会过期**。cookie 失效时 magpie 会把账号标成“需要重新登录”，再跑一次 `magpie plugin login siliconflow-console`，窗口里通常已经登录着，秒过。
- **控制台改版就要跟着改**。`walletd-server` 是网页自己的接口，不是公开 API；路径或返回结构变了要更新 `lib/console.mjs`。
- **没有真流式**之类的问题不存在：模型调用仍走 `https://api.siliconflow.cn/v1`，和内置供应商一样。
- 代金券过期后就不会出现在列表里（控制台也只列可用的）。

## 开发

```bash
node --check index.mjs lib/*.mjs          # 语法
node -e 'import("./lib/card.mjs").then(m=>console.log(m.cardOf({})))'   # 卡片形状
MAGPIE_SILICONFLOW_BROWSER=/path/to/chrome MAGPIE_SILICONFLOW_PROFILE=/tmp/sf-profile \
  magpie plugin login siliconflow-console   # 换浏览器 / 换 profile
```

要改卡片样式就改 `lib/card.mjs`：`windows[]` 里 `aside: true` 的行是明细行，`used` 是百分比（进度条），`display` 是一行文字，`runsOutAt`/`runsOut` 用来表达“到期就没了”（而不是 `resetsAt` 那种“会重置”）。

## 卸载

```bash
magpie plugin rm siliconflow-console
rm -rf ~/.config/magpie/siliconflow-console-profile   # 顺带删掉登录态
```

## 许可

MIT
