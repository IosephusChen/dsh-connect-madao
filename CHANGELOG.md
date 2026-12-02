# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 0.11.1 — 2026-12-03

**仅文档修正，无代码改动。** 0.11.0 的包内 `README.md` 停留在 0.10.0 时代的描述，
其中「手动接入」一段会让照着做的人在 0.11.0 上直接撞 401，故以补丁版本重发。

### 文档

- **单测数 129 → 200**：0.10.0（tag `v0.10.0`）实跑为 129 项，0.11.0 为 200 项，
  增 71 项（新增 11 个 spec 文件 + 扩充 `remote-bridge` / `settings` 两个既有文件）。
- **接口表补全**：补上 `/diag/credit`（跳过退避强制刷新）、`/diag/test`（完整链路自检）、
  `/diag/credentials`（设置页保存账号时覆写凭证），共 10 个路由。
  并把 `/diag/account` 与 `/diag/credit`、`/diag/checkin` 与 `/diag/checkin/all` 拆行写清语义差异。
- **手动接入补鉴权说明**：明确了「base URL 指向 `http://127.0.0.1:8765/v1` 之后还要带
  API Key **`bridge-local`**」，并提醒**不要**设置自定义 `Origin` 头（会 403）。
  此前 0.11.0 引入鉴权时这处漏改，照旧文档接第三方客户端会拿到 401。
- 状态表新增「桥接访问控制」一行；补一句令牌语义说明——固定令牌
  `bridge-local` 防的是*本机浏览器里其它网页的跨源请求*，不是防本机进程。

## 0.11.0 — 2026-12-03

吸收自 **[@IosephusChen](https://github.com/IosephusChen)** 的
[PR #5](https://github.com/XLNC-L/dsh-connect-madao/pull/5)（桥接加固与四项稳定性修复），
另修一处 Windows 平台缺陷（见文末「维护者补充」）。

> ⚠️ **对自建客户端的影响**：以前直接 `curl http://127.0.0.1:8765/...` 的脚本，现在需要
> 带上 `Authorization: Bearer bridge-local`。插件自身（设置面板、状态胶囊、模型请求）
> 走同源转发或已配置的头，**无需任何改动**。

### 安全

- **拒绝浏览器来源**：带 `Origin` 的请求一律 403，不再回 `Access-Control-Allow-Origin`。
  背景：桥接只监听 `127.0.0.1` 只挡住外网，用户浏览器里的任意网页仍能跨源打到它；
  此前任何站点都能读走 `/diag/credit` 里的 AK/SK 掩码、用 `/diag/credentials` 覆写凭证。
- **除 `/healthz` 外要求 `Authorization: Bearer bridge-local`**。该值与写进 `llm-pi-ai`
  provider 的头相同，模型请求天然带它。
- **未鉴权的 `/healthz` 降级**为只回 `{ok, stage}`，不再暴露 AK/SK 掩码、STS 到期、
  模型数量、签到状态。
- 访问控制集中到 `bridge-auth.ts` 的 `decideRequest()` 纯函数，新增路由不会漏写鉴权。

### 修复

- **点「停止」不再继续烧 token**：`chatStream()` 支持 `AbortSignal`，客户端断开时中止上游。
- **上游报错后不再补 `finish:'stop'` + `[DONE]`**：避免半截回答被当成正常完成。
- **换账号清旧状态**：AK 或凭证来源变化时清空额度缓存、退避计数与自动签到上次结果。
- **模型清单落盘缓存**（`~/.config/dsh-connect-madao/models-cache.json`）：网关不可达时
  用上次成功清单，而不是退回写死的旧快照。
- **额度查询退避**（30s→…→5min）、**STS 续期退避**（2s→…→60s）。
- **provider 写入撞 HMR 事务自动重投**（2s→4s→…最多 5 次）——根治「装完/升级完模型
  不出现、重启一次才出现」（`HMR transactions cannot be nested`）。

### 维护者补充（本仓库）

- **修 Windows 上并发写设置时报 `EPERM`**：`settings.ts` 的原子替换改为
  `renameWithRetry()`，对 `EPERM`/`EACCES`/`EBUSY` 做短退避重试（1→16ms，最多 5 次），
  写盘失败时清理自己的临时文件。原实现直接 `rename`，Windows 在目标被瞬时占用时会抛
  `EPERM` —— 实测 20 次并发写有约 5 次失败，用户快速连点开关即可触发。

### 测试

单测 129 → **200 项全部通过**（含新增 `bridge-auth` / `chat-stream` / `account-and-credit`
/ `models-cache` / `retry` 等 9 组回归），并已做反向验证：去掉任一修复，对应用例变红。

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
