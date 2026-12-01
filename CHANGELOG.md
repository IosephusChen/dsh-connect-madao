# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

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