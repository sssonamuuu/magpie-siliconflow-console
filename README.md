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

登录有两个入口（在 magpie 里是两个按钮，终端里是 `magpie plugin login siliconflow-console "<方法名>"`）：

| 方法 | 用什么时候 | 浏览器 |
|---|---|---|
| **登录 / 重新登录（复用已有浏览器）** | 第一次登录，或给同一个账号续期 | 复用同一个 profile 和已经打开的窗口，登录后窗口留着 |
| **添加另一个账号（全新浏览器）** | 要加第二个账号 | 开一个独立 profile 的新窗口，成功后关掉 |

不需要填 `sk-`：API Key 由插件自己创建或复用（见下节）。窗口会一直留着，所以再登录时通常一两秒就完成，不用重新输密码。

## 控制台 Cookie 过期会怎样

**只影响额度显示，不影响模型调用。** API Key 和浏览器会话是两条独立的路：

| 情况 | 模型调用 | 额度卡片 |
|---|---|---|
| Cookie 有效 | ✅ | 余额 + 每张券的进度条 |
| Cookie 过期 | ✅ **照常** | 显示“控制台登录已过期，读不到额度；模型调用不受影响” |
| API Key 被删 | ❌ 401 | 登录时会自动重建（见下） |

插件**不会**因为 Cookie 过期把账号标成 `expired`——那样 magpie 会把账号停掉，聊天也跟着断。

Cookie 本身约 30 天到期（实测当前这把到 2027-01-01），到期时间会存进 `auth.expires`，magpie 可据此提醒。平台**没有提供刷新接口**（`/auth/refresh` 之类都是 404，页面加载也只刷新反爬 cookie），所以到期后只能重新登录。

## 多账号时续哪个号

“登录 / 重新登录”会先问一句：

```
要续哪个账号？（手机号后 4 位或昵称，可留空＝复用当前窗口里登着的那个）
```

- 留空 → 复用当前浏览器窗口里已经登着的账号；
- 填 `0763` → 找到该账号**自己的 profile** 去开（每个账号的 profile 登录时会记进 `auth.profile`）；
- 填一个不存在的 → 直接列出已有账号，不会乱登。

## 服务器 / 没有浏览器怎么办

浏览器登录需要本机有 Chromium，纯服务器上用不了。这时选 **「手动填写（服务器 / 无浏览器）」**，填三项：

| 字段 | 从哪来 |
|---|---|
| API Key | `sk-…`，**可留空**；留空会用下面的 Cookie 自动建一把 |
| 控制台 Cookie | 浏览器里登录 cloud.siliconflow.cn → F12 → Network → 任一 `walletd-server` 请求 → Request Headers → `Cookie` 整串复制 |
| x-subject-id | 同一个请求的 Request Headers 里，`x-subject-id: …`（10 位左右） |

插件会先用 Cookie + x-subject-id 调一次钱包接口验证：

- 通过 → 存下来，之后额度、代金券照常显示；
- 不通过 → 直接报错，不会存坏数据（退出登录、改密码后 Cookie 会失效，重新复制即可）。

> API Key 填了的话会先验证 `/v1/models`，不通过就报错；留空则自动创建并把明文存进 `plugin-auth.json`。

## API Key 是自动处理的

控制台自 2026-11-28 起不再支持查看已有密钥的明文，所以插件登录时按下面的顺序决定用哪把：

| 顺序 | 情况 | 动作 |
|---|---|---|
| 1 | 这次手填了 key | 验证有效就用；无效则继续往下 |
| 2 | 同账号（subjectId 相同）之前存过 key | 打一次 `GET /v1/models` 验证；**活着就复用，不重复建** |
| 3 | 都没有，或缓存那把已被删除 | 调 `POST /biz-server/api/v1/apikey/create` 建一把，名字形如 `magpie-<主机4位>-<随机4位>` |

验证用的是公开 API（`/v1/models` 回 2xx 即有效），所以“被删除/被禁用”的情况能及时发现并重建，不会把死 key 存下来。

终端里能看到走了哪条路：

```
plugin [info]: [siliconflow-console] 复用缓存的 API Key（验证有效）
plugin [info]: [siliconflow-console] 已创建 API Key：magpie-liao-kx97
```

> 密钥数量有上限（控制台限制），反复重建到顶时会报错并提示你手动清理；插件不会自动删你的 key。

验证：

```bash
magpie quota                      # 余额与代金券
magpie provider test siliconflow-console
```

在 magpie 应用里，插件页上的这个供应商行会显示余额和每张代金券的「剩 / 总额 · 到期日」。

## 账号显示名

账号名取自控制台的 `/iam-server/api/v1/my/info`，用**打码手机号**：前三 + `****` + 后四（例如 `181****0763`）。没有手机号时退回昵称，再读不到才用 subjectId。

## 数据来源与换算

| 卡片项 | 来源 |
|---|---|
| 余额 | `profile/peek` 的 `financialInfo.available` |
| 可透支额度 | `financialInfo.remainingCreditLine` |
| 每张代金券 | `wallets[]` 的 `cap` / `used` / `balance` / `expiresAt` |

控制台钱包里的金额是整数，**1 元 = 1e12 个整数单位**（用认证奖励券 16 元 = 16e12、赠金券 14 元 = 14e12 对出来的）。平台改单位时改 `lib/card.mjs` 里的 `UNIT_PER_YUAN`。

到期时间用 `expiresAt`（毫秒时间戳），按本机时区显示日历日；2100 年那种表示“永不过期”，不显示到期日。

## 模型列表也不是写死的

登录后每次刷新都现查：

| 内容 | 来源 |
|---|---|
| 有哪些模型 | `GET https://api.siliconflow.cn/v1/models`（这个账号实际能调的 id） |
| 上下文 / 输出上限 / 价格 / 推理 / 多模态 | magpie 自带的厂商目录 `~/.cache/magpie/models.json` 里 `siliconflow` 那一段 |
| 目录里没有的新模型 | 只显示 id，不编造上限和价格 |

目录匹配做了大小写兜底（`canonical_model_id` 也参与匹配），所以厂商改大小写不会掉元信息。接口失败时保留上一次的列表，不会把模型清空。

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

要改卡片样式就改 `lib/card.mjs`：每张代金券是一条 `windows[]`，给的是 `used`（百分比）/ `amount`（已用）/ `limit`（面额）/ `unit`（元），**不写 `display`**——这样 magpie 会自己画进度条。到期用 `runsOutAt`/`runsOut` 表达“用不完就没了”，不是 `resetsAt` 那种“会重置”。余额充过值时也会多一条「余额」窗口，`amount` 是已花、`limit` 是累计充值。

## 卸载

```bash
magpie plugin rm siliconflow-console
rm -rf ~/.config/magpie/siliconflow-console-profile   # 顺带删掉登录态
```

## 许可

MIT
