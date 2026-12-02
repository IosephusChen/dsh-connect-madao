# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 未发布 — 桥接加固与稳定性

吸收自 `dshgo-connect-madao@0.2.2` 的若干实测结论。这些改动不改变任何用户可见的
功能入口，改的是「会不会出事」和「出事后能不能查」。

### 安全

- **桥接不再对任意 `Origin` 放行**。此前 `Access-Control-Allow-Origin` 回
  `<请求里的 Origin>`，理由是「只监听 127.0.0.1」。但 127.0.0.1 只挡住外网，
  挡不住用户浏览器里的其它网页：任何站点都能跨源读 `/diag/credit`（含 AK/SK
  掩码）、通过 `/diag/credentials` 覆写凭证。现在带 `Origin` 一律 403，且不再
  发任何 CORS 放行头；插件自己的界面走同源转发，不需要 CORS。
- **除 `/healthz` 外全部要求 `Authorization: Bearer bridge-local`**。这个值与
  写进 llm-pi-ai provider 的头相同，所以模型请求天然带着它，用户无感知；手敲
  `curl` 时需要显式加头。
- **未鉴权的 `/healthz` 只回 `{ok, stage}`**，不再泄露 AK/SK 掩码、STS 到期、
  模型数量与签到状态。
- 访问控制集中到 `bridge-auth.ts` 的 `decideRequest()` 纯函数，新增路由不会
  因为忘了写鉴权而漏掉。

### 修复

- **点「停止」不再继续烧 token**。`chatStream()` 此前不接受 `AbortSignal`，
  客户端断开只关掉本机连接，上游 SSE 仍在生成。现在客户端断开即 abort 上游。
- **上游报错后不再补 `finish:'stop'` + `[DONE]`**。以前错误帧发完仍会照常收尾，
  于是半截回答在只看 `finish_reason` 的客户端里显示成「正常完成」，一次失败的
  对话被记成成功。现在发完错误帧直接结束。
- **换账号会清掉旧状态**。AK 变了（或凭证来源从 env 切到文件）时，清空额度
  缓存、额度/STS 退避计数与「上次签到领到多少」—— 以前界面会挂着上一个账号的
  余额，看着像新账号还有钱。
- **模型清单落盘缓存**（`models-cache.json`）。网关不可达时用上次成功同步的
  清单，而不是退回写死在源码里的旧兜底表 —— 后者会让 provider 里的模型 id
  对不上，选择器里全是点了不响的模型。缓存里的 `maxOutput` 一律收敛到 32768。

### 修复（续）

- **`max_completion_tokens` 不再被丢弃**。DSH 0.2.x 发的是 OpenAI 新字段
  `max_completion_tokens`，老字段 `max_tokens` 往往不传；早期只认后者，于是
  按模型上限算好的 32768 退回写死的 65536，实际发给网关的是两倍。日志表现为
  `max_tokens=未传 max_completion_tokens=32768 → 实际发给网关=65536`。
  现在按 `max_tokens ?? max_completion_tokens` 取值，并用 `clampMaxTokens()`
  收敛到当前模型的上限。

### 审查发现的并发与边界问题

一次系统性审查（逐条对照代码路径，不是凭感觉）找到五处：

- **并发加载凭证**：`credRetryAt` 只在失败后设置，成功前恒为 0，所以凭证未加载
  时多个请求会同时去换 STS；而 `loadClientInto` 的失败分支会无条件
  `ctx.client = null`，A 刚建好连接、B 失败就把它抹掉。现在并发复用同一个
  Promise，失败分支也只在真的没加载上时才清空。
- **`/diag/credit` 的 force 从未生效**：注释写着「由面板的刷新按钮传」，但调用点
  没传，于是在额度退避窗口内点「刷新额度」根本不会真的去查。
- **带令牌的 OPTIONS 掉进 404**：`decideRequest` 只在未鉴权时返回 preflight，
  带了令牌被判为 allow，而路由里没有 OPTIONS 分支。现在预检一律 204。
- **`readBody` 没有大小上限**：三个 POST 入口都是「先把整个 body 攒进内存，
  再判断」—— 9.5MB 的业务守卫来得太晚。现在边读边计数，超限立即停止接收并回
  413（带 `Connection: close`）。注意不能直接 `req.destroy()`：那会让客户端只
  看到 ECONNRESET，拿不到 413。
- **设置文件的并发写**：`patchSettings` 是 read-modify-write 且无锁，两个并发
  「只改一个字段」的请求会互相覆盖；`writeSettings` 的临时文件名只用 pid，
  同进程并发写会用同一个 tmp。现在 patch 串行化、临时文件名唯一化。

### 日志与数据留存

- **`chat.log` 不再无限增长**。跑了一个月后它长到 **87MB / 24643 行**，其中
  93% 的体积来自请求行逐条列出的 `msgs=[role:长度,...]`：中位数 385 条、最长
  3007 条消息时，单行能到 35KB。现在改成「聚合 + 头尾采样」，摘要长度不随消息数
  增长；并加了 8MB 上限，超过就轮转成 `chat.log.1`，最多留两份。
  排查需要的「几条消息、角色怎么分布、头尾长什么样」都还在。
- **`store` 字段改为透传**。pi-ai 在 provider 声明 supportsStore 时发
  `store: false`（网关不要保存这轮对话），而 `buildUpstreamBody()` 的白名单
  重建会把它丢掉，网关于是按自己的默认值处理。用户以为已经声明了不留存，实际
  可能被存下来 —— 这不是性能问题，是数据留存承诺的问题。

### 修复（续）

- **启动时一次网络抖动会让插件永久报废**。2026-12-02 的真实事故：fnOS 升级后
  Host 于 18:45 启动，那一刻网络还没恢复，所有凭证来源都在换 STS 时
  `fetch failed`；之后网络早就通了，插件却**整整 8 小时**卡在
  `stage:"credentials"`，只能重启才能救。
  原因在 `ensureFreshClient()` 第一行 `if (!ctx.loaded) return` —— 凭证没加载上
  时没有任何重试路径。现在按 30s → 5min 退避重试加载凭证，成功后清掉
  `loadError` 并写一行 `credentials: 重试成功，桥接已恢复`；`/diag/test`
  也不再在未加载时直接返回。
- **网络错误不再只说 `fetch failed`**。Node 的 fetch 在网络层失败时把真正的
  原因藏在 `error.cause.{code,syscall,hostname}` 里，不透出来用户只看到
  「所有凭证来源都不可用 → fetch failed」，分不清是断网、DNS 还是证书问题。
  现在会写成 `IAM 请求发不出去（ECONNREFUSED / connect iam....），…`。
  顺带给 IAM 请求加了 15 秒超时（此前无超时，网络半断时会一直挂着）。

### 减少无谓往返

- **企业角色信息缓存 10 分钟**。输入框胶囊每 60 秒调一次 `/diag/account`，
  而它每次都拉 `/snap-manager/v1/member/roles` —— 一小时 60 次往返只为刷新一个
  几乎不变的列表。现在缓存 10 分钟（并跟随账号指纹失效），把这块请求砍掉约 90%。
  拉取失败时保留旧值，不让一次抖动把界面上已有的角色清空。

### 其它

- **额度查询失败退避**（30s → 60s → … → 5min）：面板连点「刷新额度」不再
  变成连打网关；退避窗口内返回上一次的结果并标明已过期。日志只在第 1 次和
  每 10 次记录，一次网关抖动不会刷满 `chat.log`。
- **STS 续期失败退避**（2s → … → 60s）：抖动期间不再每个聊天请求都先白等一轮
  IAM 超时。
- **provider 写入撞上 HMR 事务时自动重投**（2s → 4s → … 最多 5 次）。这是
  「装完/升级完模型不出现、重启一次才出现」的根因：插件在 HMR 事务里被 apply，
  此时调 ConfigEditor 抛 `HMR transactions cannot be nested`，而写入只在
  `apply()` 跑一次、没有重试。结构性错误（没有 configEditor、被更高层 patch
  覆盖）不重投。
- 单测 129 → **200** 项，新增 `bridge-auth` / `models-cache` / `retry` /
  `chat-stream` / `account-and-credit` / `max-tokens` / `log-volume` /
  `store-passthrough` / `roles-cache` / `credential-recovery` / `audit-fixes`
  十一组。每条修复都做了反向验证：去掉修复
  后对应用例必须变红。

## 0.10.0 — 2026-12-01

本版功能来自 **[@KaenFelix](https://github.com/KaenFelix)** 的
[PR #4](https://github.com/XLNC-L/dsh-connect-madao/pull/4)（原提交 `0.10.0`：
设置页侧栏入口、界面开关、自动签到，并修浅色模式配色）。按其正文描述的「四件事」
摘取，**未包含**该分支后续引入的 native adapter 改架（0.12+）、图片 attachment、
包名迁移等与本次无关的改动；所有源码均已重放到当前代码并以本仓库重新构建。

### 新增

- **设置页侧栏入口** —— 面板注册到 `settings.section`（`id = dsh-connect-madao`，
  `order = 55`），设置页左侧导航出现「码道连接器」一页，与其它连接器并列。
  图标走 `settings.section.icon`（同一 id）；该槽位在部分宿主版本可能缺失，
  单独 `try/catch`，缺了只退回默认齿轮，页面本身不受影响。原来的
  `plugins.bundle.config` 卡片保留，插件详情页照旧。
- **自动签到（默认关闭 + 显式开关）** —— 新增 `auto-checkin.ts`。只有用户在
  「账号 → 每日签到」下打开开关才运行，不打开一个请求都不发。
  - 每分钟 tick 比对（不联网），睡眠 / 跨天 / 手动改时间最多 60 秒自纠正；
    启动时先跑一轮，避免「10:05 关机、10:30 开机要等到明天」。
  - 两次真实请求之间至少间隔 15 分钟，避免撞签到接口频率限制。
  - 开关从关变开时立刻跑一轮，不让人等 15 分钟窗口。
  - 失败不放大：任何异常吞掉并记录；凭据没就绪时安静跳过等下一轮。
  - 复用桥接那一份客户端与 STS 续期（`borrowClient()`），不另起一套，避免两条
    链路各自换 STS 撞 IAM 频率限制。
- **`GET` / `POST /settings`** —— 两个开关（`composerChip` 胶囊显隐、`autoCheckin`）
  的读写端点，GET 顺带返回自动签到运行状态。状态落在
  `$DSH_HOME/dsh-connect-madao-state.json`（`DSH_HOME` 未设时 `~/.dsh`），权限 `0600`，
  写入走「临时文件 + rename」，逐字段回落。**走桥接而不写 DSH 插件 config**，
  因为开关要求「点一下立刻生效」，写 config 会触发插件重载把桥接与在途对话一起掀掉。
  - 客户端经 DSH 同源转发访问该端点（`/settings` 已加入 PR #2 的转发白名单），
    因此 NAS / 远程访问时同样可用。

### 修复

- **浅色模式下设置面板几乎看不清** —— 面板原先用的 `--dsh-fg` / `--dsh-border` /
  `--dsh-muted` / `--dsh-input-bg` 在当前 DSH 里并不存在，`var()` 全部回退到写死的
  暗色值，导致浅色主题下「账号」标签白字白底、说明文字浅灰、输入框一块黑。
  全部换成真实的 `--dsw-alias-*` 主题令牌；叠加 `opacity` 的文字改成语义色，
  避免对比度被二次削弱。

## 0.9.3 — 2026-12-01

本版聚焦「远程可用」与「签到链路补漏」，来自两份社区贡献：

- 远程访问与渠道合并两项修复来自 **[@IosephusChen](https://github.com/IosephusChen)**
  的 [PR #2](https://github.com/XLNC-L/dsh-connect-madao/pull/2)。
- `claimCheckin` 漏补 `confirm` 的缺陷修复思路来自
  **[@KaenFelix](https://github.com/KaenFelix)** 的
  [PR #4](https://github.com/XLNC-L/dsh-connect-madao/pull/4)。

### 修复

- **远程/ NAS 访问时设置页连不上桥接** —— 设置面板与状态胶囊原来直连浏览器所在设备的
  `127.0.0.1:8765`：在电脑上访问 NAS 上的 DSH 时该地址指向电脑自身，手机上则指向手机，
  都够不到真正跑在 NAS 上的桥接服务。现在改为经 DSH 同源转发（`connection.fetch.register`）
  把固定的账号/诊断/模型查询请求转给本地桥接；转发前确认桥接已监听，未就绪或端口被占时
  返回 503，避免把凭证发给别的进程。接口校验 JSON 与请求体大小、拒绝任意路径与重定向，
  并透传取消信号与上游错误。
- **码道模型被其它渠道配置覆盖而消失** —— 当 profile 里已有手动添加的模型来源时，
  码道模型可能不出现在选择列表。现在改由插件通过 `configEditor.configuration()/edit()`
  在运行时把码道渠道合并进现有配置，保留 ark 等其它 provider；同名用户配置存在时保留用户
  版本并提示冲突，端口变化时同步更新连接地址，模型无变化时不重复写入。插件安装包与命令行
  工具不再写入整份 provider 配置，统一交给插件同步，避免互相覆盖。
- **`claimCheckin` 在「已领未确认」时不补 `confirm`** —— 面板「领取」按钮走的
  `claimCheckin`，在活动已处于 `CLAIMED` 时只写了「已自动补 confirm」的文案却没真正
  调用接口（真正调用只发生在「刚 claim 成功」那条路径），于是状态会一直卡在 `CLAIMED`。
  现在对 `status === 'CLAIMED'` 的活动会真正发一次 `confirm`，并把对外状态推进到
  `CONFIRMED`；失败时如实停在 `CLAIMED` 并提示下轮再试，绝不假装已确认。

### 测试

- 新增 `claimCheckin` + `CLAIMED` 的回归用例两条（成功推进 / 失败不推进），
  已做 A/B 对照：修复前两条失败、修复后通过。

## 0.9.2 — 2026-11-20

本版主要来自社区贡献者 **[@vzhentian1-design](https://github.com/vzhentian1-design)** 的
[PR #1](https://github.com/XLNC-L/dsh-connect-madao/pull/1)。该 PR 基于 11-16 的 main，
之后 `server.ts` / `sse.ts` / `lib/index.js` 均已大改，无法直接合并；这里按「只移植协议
增量」的方式重放了他的四项改动，其余部分（含提交进仓库的 `lib/index.js` 构建产物）
未采用，产物由本仓库重新构建生成。原始思路与判据均来自他。

### 新增

- **`POST /v1/ops/confirm`** —— 补上漏掉的协议环节。
  上游是四态状态机 `ELIGIBLE → CLAIMED → CONFIRMED → CONSUMED`：`claim` 之后积分
  虽然已经到账，状态却停在 `CLAIMED`（"已领取"），必须再 `confirm` 一次才变
  `CONFIRMED`（"已到账"）。本仓库之前只做了 `claim`，所以网页端会一直显示「已领取」。
  - `confirm` 的 body **只认 `{campaignId}`**，多带 `channel` 会 `HTTP 400 HDN.1000
    channel : unknown exception`（实测）。
  - `confirm` **不校验状态机**：对已经 `CONFIRMED` 的活动再调用也返回 `code=0`。
    因此只对 `status === "CLAIMED"` 的活动调用，绝不随手乱发。
  - 列表里遇到 `CLAIMED` 时只补 `confirm`，不重复 `claim`。
- **多活动扫描 + `type` / `triggerEvent` 白名单** —— 之前只认死 `campaignId=34`，
  其它签到类活动全部漏领（实测曾见过 `campaignId=40`「Skill创新赛每日签到礼」
  每天 1000 分，是每日签到的十倍）。现在：
  - 判据按可靠程度：`type === 'USER_LOGIN'` → `extra.triggerEvent === 'user.login'`
    → 标题含「签到」且不含「报名 / 认证 / 注册 / 邀请」（前两者缺失时才用标题兜底）。
  - 只领 `triggerMode !== 'AUTO_GRANT'` 且 `claimable === true` 且
    `status === 'ELIGIBLE'` 的活动。
  - **不替用户报名/认证**：报名、学生认证、邀请有礼这类一次性动作一律跳过，
    宁可漏领也不误签。
  - 新增 `POST /diag/checkin/all`（面板上的「领全部」按钮）。
- **积分到期预警** —— 上游在额度接口里给了 `package_credit_expiring_amount`
  （即将到期的数量）和顶层的 `start_date` / `end_date`，之前一个字段都没读，
  用户只能等某天突然发现余额少了一大截。现在读取并算出三档提醒
  （`urgent` ≤ 2 天 / `warn` ≤ 7 天 / `info`），通过 `/diag/account` 的
  `creditExpiry` 字段暴露，面板上额度行下面直接显示。
  - 实测这两个汇总指标报的是**同一个值**（同一批积分），取首个命中即可，
    累加会把 33.54 说成 67.08。
- **`LICENSE`** —— MIT 全文。之前仓库根确实没有；`package.json` 的 `files`
  也一并补上，否则 npm 包里不会带这个文件。

### 未采用（本仓库已自行实现）

- **缓存命中透传**：PR 里的 `pickUsage` 会挑字段重组 usage，覆盖面反而比本仓库
  0.8.x 起的实现更窄 —— 本仓库在 `protocol/sse.ts` 是**整体保留**上游 usage
  （含 `prompt_tokens_details.cached_tokens`），并在 `server.ts` 里读取打日志。
- **自动签到调度器**（`src/checkin-scheduler.ts`）：每分钟轮询、开机补跑、
  每天最多 3 次重试、默认开启。本版**不包含** —— 签到仍只由用户点击触发，
  不替用户自动改账号状态。需要的话建议后续以「默认关闭 + 显式开关」的方式加。

### 内部

- `chatLog` 从 `server.ts` 抽到 `src/protocol/log.ts`（签到模块也要写同一个
  `chat.log`，两处各写一份会互相交错）。
- 签到逻辑独立成 `src/checkin.ts`，纯函数可单测，不绑在 HTTP 层；
  `server.ts` 已 1100+ 行，不再往里塞。
- `src/credit-expiry.ts` 只依赖一个极小的 `ExpiryInput` 接口，不 import `server.ts`。
- 单测 42 → **80**，新增 `tests/checkin-filter.spec.ts`（16 项）与
  `tests/credit-expiry.spec.ts`（22 项）。

## 0.9.1 — 2026-11-19

- 请求体超限返回 413 而不是 400。
- 上下文窗口改为如实上报真实值（系数 2.5 → 1.0），修掉「压缩失败」。

## 0.9.0 — 2026-11-19

- 首个正式发布版本，插件市场上架。