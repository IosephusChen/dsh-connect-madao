# dsh-connect-madao

把华为云码道（CodeArts Agent）的模型接入 DeepSeek Harness。

自签 `SDK-HMAC-SHA256`、P-256 密钥协商、SM4-GCM 载荷加解密，对外提供 OpenAI 兼容接口，带设置面板与状态胶囊。

支持远程/NAS 部署（请求经 DSH 同源转发）、模型渠道运行时合并、可选的自动签到（默认关闭）。

---

## 状态

| 部分 | 状态 |
|---|---|
| 协议逆向 | ✅ 全部实测确认 |
| 密码层（ECDH / SM4-GCM / 签名） | ✅ 单测通过 |
| 凭证（AK/SK → 自动换 STS） | ✅ 端到端验证 |
| OpenAI 兼容 HTTP 服务 | ✅ 流式 + 非流式均验证 |
| 福利活动（签到 / `confirm` / 多活动白名单 / 到期预警） | ✅ 单测 + 真机验证 |
| 自动签到（默认关闭 + 开关） | ✅ 真机验证（runs / 节流 / 已领判定） |
| 前端设置面板 + 侧栏入口 + 浅色配色 | ✅ 构建通过（61.9KB bundle） |
| 输入框状态胶囊 | ✅ 构建通过 |
| 单测总数 | ✅ **200 项通过**（`node --test --experimental-strip-types tests/*.spec.ts`） |
| 桥接访问控制（拒绝 Origin / Bearer 令牌 / healthz 降级） | ✅ 单测 + 真机鉴权矩阵 5/5 |

**已实测打通**：`doctor` 四步全绿，HTTP 流式返回 `reasoning_content` + `content` + `[DONE]`，非流式返回完整 JSON。

---

## 快速开始

### 1. 凭证：三种来源，按需选一种

插件按下面的顺序找凭证，**找到第一个能用的就用**，不需要三种都配。

| 顺序 | 来源 | 有效期 | 怎么来 |
|---|---|---|---|
| 1 | 环境变量 `MADAO_AK` / `MADAO_SK` | 永久 | 临时测试用 |
| 2 | 设置页填的 AK/SK（或 `credentials.json`） | **永久** | 华为云控制台 → 我的凭证 → 访问密钥 |
| 3 | 码道客户端登录态 | 几小时 | **什么都不用做** |

#### 想一劳永逸 → 选第 2 种

装好插件后在设置页填一次（设置 → 插件 → 码道连接器 → 账号）。

只有 IAM 的 AK/SK 两项，**不需要填 STS**，也不需要填模型清单 ——
STS 由插件调 IAM 自动换取并按期续租；模型清单在每次启动时从网关实时拉取。

也可以直接写文件：

```json
// ~/.dsh-connect-madao/credentials.json
{ "ak": "HPUA...", "sk": "kDls..." }
```

> AK/SK 在华为云控制台 → 我的凭证 → 访问密钥创建。

#### 想零配置 → 选第 3 种

如果本机装过**码道客户端**（CodeArts Agent）并且登录过，**可以什么都不填**。

插件会读码道存在这里的登录态：

```
%APPDATA%\codearts-agent\User\globalStorage\state.vscdb
```

码道已经把换好的临时三件套（AK + SK + STS）明文存在里面，插件直接借用。

**限制**：这是临时凭证，通常只有几小时。过期后打开一次码道客户端让它刷新，
再点浮层里的「测试并刷新额度」（或设置页的「测试连接」）就恢复。

临时凭证换不出新的 STS，只有永久 AK/SK 可以。所以想彻底免维护，还是选第 2 种。

### 2. 重启 DSH

就这样。插件会自动：

1. 起本地桥接服务 `http://127.0.0.1:8765/v1`（端口可配，见下）
2. 从网关拉当前模型清单（含倍率、是否多模态、可选思考强度）
3. 通过 DSH ConfigEditor 把 `madao` 合并到 `llm-pi-ai.providers`，保留继承层和当前配置中的其他渠道
4. 把 `madao` provider 注册进 DSH

**端口冲突时换一个**：默认 8765。若该端口被别的程序占用（日志里会出现
`EADDRINUSE`、面板显示「桥接服务未就绪」），在 profile 的 `cordis.patch.yml` 末尾加：

```yaml
- id: dsh-connect-madao
  config:
    port: 8770
```

插件会按这个值起桥接，并自动把 provider 的 `baseURL` 同步过去；设置面板走同源转发，
不依赖具体端口，无需额外改动。

**不需要手写任何 YAML**，上游上新模型或调价，重启即同步。目录不变时不会重复写入；更改桥接端口后会同步本插件管理的渠道地址。若同名 `madao` 渠道由用户自行配置，插件会保留并在日志中提示冲突。

此同步使用 DSH 的 `configEditor.configuration()` / `edit()` 接口，已按 DSH 0.2.2-rc.5 核对。自动同步需要 ConfigEditor 服务；缺少该服务时插件不会激活。若服务拒绝配置写入，日志会记录失败，本地桥接仍可使用。同步的渠道保存在 profile 中；停用或卸载插件后，如不再使用码道，请在模型设置中手动移除该渠道。

### 3. 验证

输入框右侧会出现 `● 码道` 状态胶囊，点开能看到账号和积分额度，
点「测试并刷新额度」会跑完整链路：STS → 密钥协商 → 模型清单 → 额度。

命令行也能查：

```bash
node lib/bin.js doctor        # 四步自检
node lib/bin.js models        # 打印网关当前模型清单
node lib/bin.js models --write # 刷新插件条目补丁；模型目录由插件启动时通过 ConfigEditor 合并
```

### 远程打开 DSH 网页

设置面板和输入框状态胶囊通过 DSH 当前页面的同源 `/api/madao-bridge` 发请求，DSH 在认证后把允许的设置和诊断操作转发到宿主机上的本地桥接。远程浏览器不再访问自己机器上的 `127.0.0.1:8765`，也不需要把桥接端口开放到网络。

需要 DSH Web Host 支持 `connection.fetch.register` 的精确 API 路由；接口已按 DSH 0.2.2-rc.5 核对。通过远程网页保存 AK/SK 前请使用可信的 HTTPS 入口；凭证保存在运行 DSH 的机器上。

### 界面开关与自动签到

设置页左侧导航里有一页「码道连接器」（也可从插件详情页打开）。「界面」页的两个开关**点一下立刻生效，不需要重启 DSH**：

- **输入框状态胶囊显隐** —— 关掉后输入框右侧的「● 码道」不再出现。
- **自动签到（默认关闭）** —— 只有你显式打开才运行，不打开一个请求都不发。开启后：
  - 每分钟检查一次（不联网，只比对时间），发现当天可领就自动领；启动时会先补跑一轮（避免「10:05 关机、10:30 开机要等明天」）。
  - 两次真实请求之间至少间隔 15 分钟，避免撞签到接口频率限制。
  - 复用桥接那一份客户端与 STS 续期，不另起一套。
  - 失败不放大：异常吞掉并记日志；凭据没就绪时安静跳过等下一轮。
  - 面板显示上次结果：「已自动签到，+100 积分」/「今日已领取（已到账）」等。

两个开关的状态落在 `$DSH_HOME/dsh-connect-madao-state.json`（`DSH_HOME` 未设时为 `~/.dsh`，权限 `0600`），通过桥接的 `GET/POST /settings` 读写（同样走上面的同源转发，远程可用）。

### 4. 手动接入（不走插件）

如果不装插件，只要本地服务：

```bash
node lib/bin.js serve --port 8765
```

然后把任意 OpenAI 兼容客户端的 base URL 指向 `http://127.0.0.1:8765/v1`，
并带上 API Key **`bridge-local`**（0.11.0 起桥接要鉴权，等价于请求头
`Authorization: Bearer bridge-local`）。多数客户端把 API Key 直接拼成这个头，
填 `bridge-local` 即可；同时**不要**设置自定义 `Origin` 头，否则会被 403。

---

## 日志

`~/.dsh-connect-madao/chat.log` 只记元数据，不记消息内容。

体积控制（0.11 起）：请求行里的消息摘要按「聚合 + 头尾采样」输出，长度不随会话
条数增长；文件超过 8MB 轮转成 `chat.log.1`，最多留两份。此前只 append 不轮转，
实测一个月长到 87MB，其中 93% 是逐条列出的消息长度。

排查空响应时该看的三处：

- `chat in=...` 行：`est_tokens`（估算）、`实际发给网关`（真实 max_tokens）、
  `sysHash`（前缀指纹，变了说明上游 prompt 在变）；
- `chat done stream ...` 行：`cached=x/y`（前缀缓存命中，命中率高说明省额度）、
  末尾的 `⚠` 标记（完全空响应 / content 为空）；
- `UPSTREAM_ERROR`：上游错误码，内容审核是 `InferHub.ModelArts.81011.403`。

## 接口

除 `/healthz` 外，所有接口都要求 `Authorization: Bearer bridge-local`（与写进 provider 的那个头一致，模型请求天然带着它）。带 `Origin` 的请求一律 403：桥接只服务本机引擎，不为任何网页提供 CORS。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/chat/completions` | 对话，支持 `stream` |
| GET | `/v1/models` | 当前网关模型清单（数量随上游动态变化，本机实测 9 个） |
| GET | `/healthz` | 存活与阶段；**无令牌时只回 `{ok, stage}`**，不暴露凭证、额度、模型数 |
| GET | `/diag/account` | 账号信息 + 额度 + 到期待遇（60 秒退避，状态胶囊轮询用） |
| GET | `/diag/credit` | 同上，但**跳过退避强制刷新**（用户主动点「刷新额度」） |
| GET / POST | `/diag/checkin` | 签到状态；POST 为签今天的到 |
| POST | `/diag/checkin/all` | 领取全部可领活动 |
| GET / POST | `/diag/test` | 完整链路自检（STS → 协商 → 模型 → 额度） |
| POST | `/diag/credentials` | 覆写凭证（设置页保存账号时用） |
| GET / POST | `/settings` | 界面开关与自动签到状态（`composerChip` / `autoCheckin`） |

手动调用时需要自己加头：

```bash
curl -H 'Authorization: Bearer bridge-local' http://127.0.0.1:8765/diag/credit
```

> 令牌是固定的 `bridge-local`，写死在 `provider-profile.ts` 与 `bridge-auth.ts` 两处，值必须一致。
> 它防的是**本机浏览器里的其它网页**跨源打桥接，不是防本机进程 —— 同一台机器上能读到你 profile 的程序本来就能看到它。

---

## 结构

```
src/
  protocol/
    crypto.ts     P-256 ECDH + SHA256 派生 + SM4-GCM 加解密
    sign.ts       华为云 SDK-HMAC-SHA256（码道网关）
    huawei-sign.ts 同一签名的早期版本（IAM 换 STS 用）
    body.ts       请求体规范化（上游就是 OpenAI 形状）
    sse.ts        SSE 翻译
  sts.ts          IAM 换 STS
  sts-provider.ts STS 缓存与自动续期
  client.ts       协商缓存 + 签名 + 加密请求 + SSE 解密流
  credentials.ts  凭证加载（env / file）
  checkin.ts      签到：单活动 / 领全部 / confirm / 多活动白名单
  credit-expiry.ts 积分到期预警（读 package_credit_expiring_amount）
  settings.ts     界面设置（输入框胶囊、自动签到；落 $DSH_HOME/*-state.json）
  auto-checkin.ts 自动签到调度器（默认关闭、每分钟 tick、15 分钟节流）
  provider-profile.ts 模型渠道经 ConfigEditor 运行时合并（保留其它 provider）
  remote-bridge.ts 远程/同源转发（connection.fetch.register，白名单固定路由）
  bridge-auth.ts  桥接访问控制（拒绝 Origin、Bearer 令牌、healthz 最小信息）
  models-cache.ts 模型清单本地缓存（网关不可达时用上次成功的清单）
  retry.ts        指数退避与重投（额度失败退避、provider 写入撞 HMR 事务后重投）
  server.ts       OpenAI 兼容 HTTP 服务（含 /diag/*、/settings、/v1/*）
  bin.ts          CLI：serve / doctor / models
  client/
    index.ts      客户端插件入口（apply/inject/name；注册 settings.section 等槽位）
    Panel.tsx     设置面板（账号 / 界面 / 模型 / 诊断 / 关于）
    ComposerChip.tsx 输入框状态胶囊
    settings.ts   客户端设置 store（订阅 + localStorage 首屏缓存）
    SectionIcon.tsx 设置页侧栏「码道」图标
lib/              构建产物
  index.js        宿主侧
  client.js       前端 bundle
  bin.js          CLI
```

---

## 实测踩过的 8 个坑

全部用真实网关验证，写下来省得重踩：

| # | 坑 | 正确做法 |
|---|---|---|
| 1 | IAM 换 STS 的认证方式 | body 用 `methods:["token"]`，不是 `hw_ak_sk` |
| 2 | 签名路径 | 签名用带尾斜杠 `/a/b/c/`，请求发 `/a/b/c` |
| 3 | payloadHash | 用**真实 body 的 SHA256**，不是 `UNSIGNED-PAYLOAD` |
| 4 | SignedHeaders | 必须与实际发送的头**一一对应**，多签少签都 401 |
| 5 | 密钥协商曲线 | 是 **P-256**（`prime256v1`），不是 X25519 |
| 6 | KDF | **裸 SHA256 截前 16 字节**，不是 HKDF |
| 7 | 加密请求体 | 是 **Base64 文本**，不是原始二进制 |
| 8 | SSE 解密 AAD | **`keyId\|chunkIndex`**，与请求的 method/path/ts 无关 |

第 5、6 条推翻了内核源码给人的印象；第 8 条尤其隐蔽——源码里写的是 `aadPrefix|index`，而实际 `aadPrefix` 就是 keyId。

---

## 已知限制

- **思考强度已生效**（0.5.1 起）：网关认的是 **`reasoning_effort`**，不是 `strength`。
  之前一直发 `strength`，网关当未知字段忽略，所以界面上换档位毫无效果 ——
  这也是当时误判成「完全不支持」的原因。`off` 走网关的 `none`。

  档位由网关动态下发，码道 26.11.200 起从 2 个模型扩到 8 个：
  - `GLM-5.2` / `GLM-5.2-ArkTS-SPARK`：`high` / `max`（梯度小，`max` 仅比默认多约 5%）
  - `GLM-5.3` / `GLM-5.3-Flash` / `DeepSeek-V4.1-Flash`(含 1017) / `Kimi-K3`(含 3.1-Pro)：
    `low` / `high` / `max`（梯度明显：295 → 330 → 684 字）

  插件每次启动重新拉取档位列表，并通过 DSH ConfigEditor 更新模型目录。
- **工具调用（tool_calls）已支持**（0.4.1 起）：早期版本只转发 `content` 和
  `reasoning_content`，把 `tool_calls` 帧整个丢掉了。表现是 `finish_reason: "tool_calls"`
  但 `content` 为空，客户端只看到「有思考、没内容」，于是判定异常并中断 ——
  用户观感就是「莫名其妙中断」。现在按 OpenAI 标准原样透传分片
  （`id`+`name` 在第一帧，`arguments` 后续逐片累积，`index` 标识同一调用）。
- **图片已支持**（0.4.0 起）：网关接受**标准 OpenAI** 的
  `{type:"image_url", image_url:{url:"data:image/png;base64,…"}}`，实测能真正识别图片内容
  （8×8 纯蓝 PNG：带图答"蓝色"，无图答"无法确定"）。
  注意码道客户端自己在内部用的是 `{type:"file", filename, mime, url}`，
  那个格式网关**不认**（返回空内容）—— 桥接用的是 OpenAI 标准格式。
  `supports_images` 为真的 5 个模型才建议发图：glm-5.3-flash、deepseek-v4.1-flash、
  deepseek-v4.1-flash-1017、kimi-k3、kimi-k3.1-pro。
  音频和 file 类型仍会返回 `400 unsupported_content`。
- **签到接口已打通**（0.9.2 起）：早期版本判定「`/snap-manager`、`/v1/ops` 下 12 个候选路径全 404」是找错了路径。实际是 `GET /v1/ops/delivery?channel=IDE` 列活动、`POST /v1/ops/claim` 领取、`POST /v1/ops/confirm` 确认（四态 `ELIGIBLE → CLAIMED → CONFIRMED → CONSUMED`）。细节见 PROTOCOL.md §13.3。
- **并发上限 3 个会话**（`TM.00001041`）。网关按 `user-session-id` 头计会话数，
  早期版本没带这个头，每次请求都被算作新会话，重启几次就把名额占满。
  现已固定复用同一个会话 id（按 AK 哈希），并在每次对话前后发 `heartbeat` 标
  busy/idle，让名额及时释放。万一仍撞上，等 1–2 分钟让旧会话过期。
- **IAM 换 STS 有频率限制**，短时间反复换会触发 `forbidden`，等约 1 分钟恢复。
  插件已做缓存与提前 10 分钟续期。
- **额度是实时值**：基础包 500 + 赠送包（活动得来，可能有过期时间）= 总额。
  数字会随使用和活动变化，以网关返回为准。
- **DSH 的上下文估算是虚高的**：pi-ai 在发请求前会自己估算上下文，把 `tools` 的
  JSON schema 按接近 1 token/字符 算，而那是英文+JSON，真实只有 1/3 左右。
  DSH 自带几百个工具，光 tools 就可能被估成十几二十万 token —— 于是 202752 的
  GLM-5.2 被判超限，请求根本发不出去（`CONTEXT_WINDOW_EXCEEDED`），
  而实测同一请求打到网关往往远在窗口内。
  **历史演进**：早期把报给 DSH 的 `contextWindow` 放大 2.5 倍来绕过；副作用是界面把
  窗口吹得过大、DSH 自动压缩按虚高值算导致「压缩失败」。**自 0.9.1 起改为如实上报
  真实上下文窗口（系数 1.0）**，真正的保护留在桥接里，按网关给的真实窗口判断。
- **桥接自己的估算也可能偏**：没有 tokenizer，只能按字符类型粗估，实测偏差
  1.15–2.0×（内容越重复、英文越多，偏差越大）。所以闸门放在窗口的 1.2 倍，
  宁可漏拦也不误拦 —— 误拦会让模型彻底不可用，漏拦只是网关返回空内容，
  而空响应会被 `chat.log` 标记，且请求体落盘到 `last-rejected.json` 可复查。
- **网关不认 `developer` 角色**：DSH 用 OpenAI 新规范的 `developer` 角色承载系统提示，
  而码道网关只接受 `system`/`user`/`assistant`/`tool`。收到 `developer` 时它**不报错**，
  而是返回 HTTP 200 + `finish_reason: stop` + 空 `content`，DSH 只能显示
  `EMPTY_RESPONSE: returned a completed response with no content`。
  桥接已统一把它降级成 `system`（`protocol/body.ts`）。
  这也是为什么"新对话、短上下文、换哪个思考档位都失败" —— 只要带系统提示就必失败。
- **`max_tokens` 设太小会返回空 content**：码道的模型都会先输出 `reasoning_content`
  （思考过程），它和正文共享 `max_tokens` 预算。给 60 这种小值，思考就把额度吃光了，
  正文 `content` 为空，DSH 显示成 `EMPTY_RESPONSE: model 'GLM-5.2' returned a completed
  response with no content`。这不是模型坏了，把 `max_tokens` 提到几百以上即可。
- **模型名要用 model_id 或显示名，别自己拼**：网关只认 `model_id`（如 `deepseek-v4.1-flash`），
  不认显示名。DSH 界面上显示的是 `名称 · 倍率`（如 `GLM-5.2 · 0.7x`），桥接会自动还原成
  id；但如果你绕过桥接直接打网关，就必须自己用 id，否则会拿到 HTTP 200 + 空 content。

---

## 协议全文

见 [`../PROTOCOL.md`](../PROTOCOL.md)。

## 侦察记录

见 [`../RECON.md`](../RECON.md)。

---

## 致谢

- **[@IosephusChen](https://github.com/IosephusChen)** —— 0.11.0 的桥接加固与稳定性修复
  （拒绝浏览器来源 + Bearer 鉴权、停止时中止上游、错误帧不再补收尾、换账号清状态、
  模型落盘缓存、额度/STS 退避、HMR 事务重投）来自他的
  [PR #5](https://github.com/XLNC-L/dsh-connect-madao/pull/5)；0.9.3 的两项修复来自
  [PR #2](https://github.com/XLNC-L/dsh-connect-madao/pull/2)：设置面板改走 DSH 同源转发
  （修复 NAS/远程访问时连不上本地桥接）、模型渠道经 `configEditor` 运行时合并
  （修复码道模型被其它渠道配置覆盖）。
- **[@KaenFelix](https://github.com/KaenFelix)** —— 0.10.0 的设置页侧栏入口、
  自动签到（默认关闭）、`/settings` 界面开关与浅色模式配色修复，以及 0.9.3 修复的
  `claimCheckin` 在 `CLAIMED` 状态下没真正补 `confirm` 的缺陷，均来自他的
  [PR #4](https://github.com/XLNC-L/dsh-connect-madao/pull/4)。
- **[@vzhentian1-design](https://github.com/vzhentian1-design)** —— 0.9.2 的
  `POST /v1/ops/confirm` 补全、多活动扫描 + `type`/`triggerEvent` 白名单、
  积分到期预警，以及 `LICENSE`，均来自他的
  [PR #1](https://github.com/XLNC-L/dsh-connect-madao/pull/1)。
  四态状态机 `ELIGIBLE → CLAIMED → CONFIRMED → CONSUMED` 和
  「`confirm` 只认 `{campaignId}`、多带 `channel` 会 `400 HDN.1000`」
  这两条协议事实也是他先实测出来的。

变更明细见 [CHANGELOG.md](./CHANGELOG.md)。
