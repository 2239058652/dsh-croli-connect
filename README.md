# dsh-croli-connect

把 Croli 的模型服务接进 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的私有 DSH 插件：
纯 JavaScript 实现浏览器授权、设备签名、服务池查询和会话续期，**不启动、不依赖、也不打包任何 Croli 原生程序**。

> 状态（2026-11-29）：纯 JS 版本已真实完成浏览器 PKCE 首次登录、私有令牌轮换保存、服务池查询与生成，并通过正式 `PrivateSessionStore`、`DirectSession` 与生产适配器验收。启动时自动恢复已保存登录并重建模型池（重启实测有效）。图片输入已用 `DeepSeek-V4.1-Flash` 真实请求验证通过（HTTP 200，模型正确识别测试图颜色）。`grok-4.6` 因上游无可用渠道（`503 No available channel`）已从目录中剔除，不再展示。完整本地回归 262/262 通过。自然到期后的长期无人值守运行仍未实测。

## 它做什么

| 部分 | 行为 |
|---|---|
| LLM provider route `croli` | 复用宿主已有的 `PiAiAdapter`；GPT/DeepSeek 用 `openai-completions`，Claude 5.5 用 `anthropic-messages`，无新增依赖 |
| 模型列表 | 只来自服务池真实返回的 model id，再剔除已确证无可服务渠道的 id；支持刷新与单模型启用/禁用，选择保存在私有 `models.json`；禁用项不进入 DSH 模型目录 |
| 图片输入 | 模型声明 `text + image`；签名桥转发 `image_url`（base64 / https）与原生 `image` block，畸形图片仍在签名前拒绝 |
| 积分与签到 | 复用私有会话查询余额、试用额度和签到任务；只在用户点击后查询或签到，不自动领取、不重试 |
| 登录 | 浏览器 PKCE：本地随机端口监听 `/callback`，授权码换令牌后写入私有 `auth.json` |
| 本机管理路由 | `/api/croli-connect/*`，只服务 loopback，浏览器卡片调用 |
| 管理界面 | 插件配置卡片与 Connect Hub 的 Croli 标签页共用管理面板（模型表）；选中 Croli 模型时，输入框右侧图标可打开积分与签到弹窗 |

## 首次使用

1. 在插件页的卡片上点 **浏览器授权**，用卡片给出的链接在你的浏览器里登录并同意。页面显示 Signed in 后会自动回调到本机（本地监听端口，约 10 分钟内有效）；**不需要输入任何设备码**。
2. 回到卡片点 **检查认证状态**，确认显示"已登录"。
3. 点一次 **注册本插件设备**。这是显式动作：已有本插件设备时直接复用，不重复登记；首次注册会占用账号的一个设备名额。刷新模型**不会**替你注册。
4. 点 **刷新模型**，取到服务池里的真实模型列表。
5. 在 DSH 的模型选择里选 `Croli / gpt-6.1-sol` 开始对话。该模型已在当前纯 JS 生产适配器上真实生成成功；浏览器中手动选模型后的点击流程未直接观察。

**之后每次启动 DSH 都不需要再点任何按钮**：插件加载时会自动用已保存的登录检查会话（临近到期会顺带续期），确认已登录就直接重建模型池并广播模型目录，等于替你完成了「检查认证状态 + 刷新模型」。首次安装、尚未登录、尚未注册设备时不会自动做任何事，也**不会**替你授权或注册——这三点仍然只需要人在卡片上点一次。

自动恢复失败时只写插件自己的 debug 日志，不会把宿主状态标成错误，卡片上的按钮照常可用。需要彻底关闭这次启动自动恢复，可在配置里设 `restoreOnStart: false`。

**纯 JS 版本没有“启用/停用连接”按钮**：登录与刷新模型会直接建立连接，模型目录是否可用由模型块说明。Host 端仍保留 `/start`、`/stop` 两条路由供脚本与回归使用，但它们不再是必须的用户步骤。

安装：本包是 `private` 的本地目录，不发布到任何 registry。用 DSH 已有的 GUI 本地目录安装（插件页 / 官方 plugin manager）即可，不需要任何命令行。

## 切换账号

卡片上有两个动作，都要二次确认，都只删本机文件：

| 动作 | 删掉什么 | 不做什么 |
|---|---|---|
| **退出登录** | `auth.json`（含残留的 `auth-session.pending`）、当前模型池、`account.json` 余额缓存 | 不通知服务端，不注销远端会话；旧令牌在过期前仍然有效。保留 `direct-device.json`、`models.json` |
| **重置设备身份** | `direct-device.json`（本机设备私钥），并先撤销用它签名的模型桥 | 不访问网络；旧账号上的那条设备记录删不掉——中继客户端只有 challenge / register / search 三个路由，没有删除接口 |

顺序：**退出登录 → 浏览器授权（新账号）→ 检查认证状态 → 刷新模型**。

若新账号不接受这台旧机器注册的设备（刷新模型报 `pool_absent` / `unauthorized` / `device_registration_required` 一类错误），再点 **重置设备身份**，然后 **注册本插件设备**。注意重置后重新注册会生成一把新密钥，会**再占新账号一个设备名额**。

`退出登录` 之后 `auth-session.pending` 一并删除是有意的：那个标记用于阻止重放一条可能已轮换的刷新令牌，会话都没了还留着它，只会让下一次登录立刻以 `refresh_unconfirmed` 被拒。

**未验证**：「换账号后旧设备是否仍被接受」没有任何实测，也不存在服务端文档——插件能做的是给你一条回退路径（重置设备），不是替服务端保证。另外 `models.json` 的启用/禁用按模型 id 存、不带账号身份，换号后原样保留。

## 不做的事

- **没有专用 agent 工具**：agent 没有 `croli_*` 工具，不会主动启用、授权、注册或取池。但这**不是**阻止本机程序调用管理路由的技术机制——任何本机进程都能 `POST /api/croli-connect/*`。技术上生效的只有 **loopback 限定 + 同源判定 + 方法校验 + `busy` 单飞**；"每个动作都由人在卡片上点击"是**使用约定**，不是访问控制。
- **不自动授权、不自动注册设备、不自动签到**：插件加载时只用已保存的登录检查会话并在已登录时重建模型池（见「首次使用」），不会打开浏览器、不会登记新设备、不会领取积分。页面挂载时仅 `GET` 本插件缓存的状态、模型与账户信息，不因此请求 Croli 远端。
- **不注册占位模型**：没有真实 model id 就是零模型，`modelReady` 保持 `false`。
- **不写 DSH 配置或 credentials**：池密钥只在本插件内存里。
- **不自动切换或注销账户**：`退出登录` 与 `重置设备身份` 都是显式点击 + 二次确认，只删本机文件，不通知服务端、不注销远端会话。
- **不重试聊天请求**：模型请求失败就失败，不会自动重发。

## 数据文件

全部在 `dataDir`（默认 `$DSH_HOME/croli-connect/data`）下，不含 DSH 的 credentials：

| 文件 | 内容 |
|---|---|
| `auth.json` | 插件私有授权会话（访问令牌 / 刷新令牌 / 到期时间），`0o600` |
| `direct-device.json` | 本插件自己的设备身份与私钥 PEM，注册成功后 `registered: true` |
| `auth-session.lock` / `auth-session.pending` | 续期的独占锁与"结果未确认"标记 |
| `direct-device.register.lock` | 设备注册的独占锁 |
| `models.json` | 非秘密的模型禁用清单；刷新与重新启动后保留，不写入 profile 配置 |
| `account.json` | **仅用于显示的余额/额度缓存**：只含数字与时间戳，不含令牌或账号身份；启动时读取，刷新成功或签到成功后写入，`退出登录` 时删除 |

Web 池的 `sk` 只在签名桥内存中使用，配合设备签名发往 `ds.croli.net`；`croli_free_device_proxy` 只是池选择器，始终不能作为远端 Bearer。

## 管理接口

前缀 `/api/croli-connect`，只接受 loopback 调用方；非 loopback 返回 `403`，方法错误返回 `405`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/status` | 本插件缓存状态，不触发任何网络调用 |
| GET | `/models` | 完整模型列表和启用状态，不含池凭据或入口 URL；已确证无可服务渠道的 id 不在其中 |
| POST | `/set-model` | `{modelId,enabled}`；先保存选择，再更新 DSH 模型目录，不发模型请求 |
| GET | `/account` | 缓存的积分与签到状态；尚未查询的余额为 `null`，不补零 |
| POST | `/refresh-account` | 查询 Croli 余额与当前签到任务；允许自动续期，不发聊天 |
| POST | `/invites` | `{invites}`；读邀请码（`rotate:false`，不轮换）与邀请记录。只在打开邀请弹窗时调用 |
| POST | `/check-in` | `{taskId}`；先确认当前任务确为可用签到，再至多提交一次；领取成功后的刷新失败不伪报领取失败 |
| GET | `/icon` | 提供包内原 PNG 图标，不访问客户端安装目录 |
| POST | `/start` | 启用连接（纯开关，不启动进程、不联网） |
| POST | `/stop` | 停用连接，撤销签名入口与全部模型凭据 |
| POST | `/login` | 开始浏览器 PKCE 授权，body 只能是 `{locale}`；返回一次性 `authorizationUrl` |
| POST | `/cancel-login` | 撤回当前授权并关闭本地回调监听 |
| POST | `/check-auth` | 确认登录状态；临近到期会顺带续期 |
| POST | `/register-device` | 显式注册本插件设备；已注册则复用 |
| POST | `/reset-device` | 删除本机的设备身份文件，下次注册会生成新密钥；不访问网络，旧账号上的设备记录删不掉 |
| POST | `/logout` | 删除本机保存的登录并清空模型池与余额缓存；不通知服务端 |
| POST | `/refresh-models` | 用私有会话和已注册设备查池并建立签名入口；不注册设备、不发聊天 |

`status` 字段：

```json
{ "state": "idle", "processReady": false, "connectionReady": false,
  "modelReady": false, "configured": false, "pending": false,
  "authenticated": false, "modelCount": 0, "error": null }
```

- `processReady` 现在**恒为 `false`**（本插件不再持有子进程），保留只为兼容旧字段；卡片读的是 `connectionReady`。
- `modelReady` = 连接已启用 **且** 模型数 > 0，所以"接口就绪"不会被展示成"模型可用"。
- `error` 是机器码（如 `login_denied`、`pool_invalid`、`registration_locked`），不是响应正文。
- `enforcedMaxTokens`（有配置时出现）是当前实际生效的输出硬上限，纯数字，不含 key、路径或账号信息。

`authorizationUrl` 只出现在 `/login` 的一次性回复里：不写 console、不写 storage、不进 `status`；卡片也不 `window.open`（避免异步弹窗被拦截），只显示一个由用户自己点击的链接。

## 积分与任务

积分和任务使用 Croli 第一方 0.0.19 前端中确认的接口：`GET /credits/v1/account/balance`、`GET /credits/v1/ops/home` 和 `POST /credits/v1/ops/checkin`（`{taskId}`），共用本插件的私有会话，不需要启动或读取已安装的客户端。

**上游在 2026-12-04 前后更换了任务类型。** 现在 `ops/home` 不再返回任何 `eventKey === "checkin"` 的签到任务，取而代之的是两个行为型任务：

| 任务 | `eventKey` | 奖励 | 周期 |
|---|---|---|---|
| 每日首次对话 | `agent_turn_completed` | 200 积分 | 每日 |
| 导入本地会话 | `conversations_imported` | 100 积分 | 一次性 |

行为型任务**不会**因为调用一次模型就自动到账：实测 `trial.usedCredits` 已变成 1，但 `progress` 仍是 `0/1`。结算需要两步：

1. `POST /credits/v1/ops/events` `{eventKey, eventId, metadata}` —— 上报完成事件；
2. 若上报后任务落到 `claimable`，再 `POST /credits/v1/ops/tasks/{id}/claim` `{milestoneIndex: 0, periodKey}`。

本插件在**模型请求真正成功返回之后**自动完成这两步（挂在签名桥转发出协议终止事件的位置，失败、中断、在完成前断开的请求一律不算），无需点击。

- `eventId` 由账号标识（JWT `sub`）与该任务自己的 `periodKey` 派生并取哈希，同一天重复对话得到同一个 id，靠服务端去重防止重复计数；id 里不含令牌。**令牌读不到 `sub` 时用常量而不是拿令牌本身做哈希**：Clerk 的 access token 约每小时轮换一次，拿令牌做哈希会让每次轮换都产生新的 eventId，同一天的第二次上报就会被当成新事件、可能重复计数。
- 已完成（`settled`）的任务不再上报，不产生任何写请求。
- 上报或领取失败**不会**抛出，也不会写进卡片的错误区：对话已经拿到回答，积分问题不该变成一次失败的对话。
- 卡片上这两个任务只读展示（名称、进度、奖励），没有按钮。

**已实测**（2026-12-04，真实账号）：这两个写接口确实被调用并到账——`agent_turn_completed` 变成 `1/1`、milestone 为 `claimed`，余额 10,420 → 10,620。请求/响应形状最初来自独立实现（`MYCF711/magpie-croli` 的 `recordDailyConversation`），现已被这次真实到账印证。之后 2026-12-16 发现「有时不触发」的时机缺陷并修复（见「对话完成观测」）。

**旧签到已失效**：`POST /ops/checkin` 仍然保留在代码与路由中（上游若恢复 `checkin` 任务即自动可用），但当前没有任务会用到它。`GET /ops/events` 返回 405，确认该路径存在且要求 POST。

### 邀请

卡片上有一个「邀请」按钮，点开是**弹窗**，不占用面板空间。内容：邀请码、分享链接、每邀请奖励、已到账人数、累计奖励，以及每位被邀请人的表格（人、状态、奖励、时间）。

只读，只在打开时查一次：

- `POST /credits/v1/invite/code` 固定 `{rotate: false}` —— 官方「读取或首次创建」形态，插件**从不**用 `rotate: true`；
- `GET /credits/v1/invite/list?limit=50` —— 纯 GET。

**状态码原样显示**：`completed` 显示为「已到账」，`pending` 显示为「待完成」并附一句说明。这不是美化，而是因为 `pending` 正是「为什么没到账」的答案——**对方还没满足结算条件**（通常是没通过邀请链接完成新注册），不是奖励被扣下。`rewardCredits` 为 `null` 表示尚未发放，不显示成 0。

两半独立：邀请码读失败仍显示邀请记录，反之亦然，各自带一行失败提示；只有两半都失败才整体报错。

**已实测**（2026-12-04，真实账号）：`code: IZNKVWLYAT`、`inviterRewardCredits: 1000`、`completedCount: 1`、`totalRewardCredits: 2500`，两条记录（1 条 `completed` 2500 积分、1 条 `pending`）均正确解析。

- 未查询的余额显示为未查询；没有返回真实余额时不会伪造为零。
- 手动签到（若上游恢复 `checkin` 任务）：只列出服务器返回的签到任务；提交前再次确认当前任务可用，未知、已完成或不可领取的任务不会提交。
- 签到至多发送一次，不自动重试。签到已经成功但后续查询失败时，保留成功结果并单独提示刷新失败。
- **余额自动恢复**：启动时先显示 `account.json` 里上次的数字（并标注更新时间），确认已登录后**后台静默查一次**并更新。这个后台查询排在「会话确认 → 模型池发布」之后，不会与登录流程竞争；失败只写 debug 日志，保留屏上的旧数字，不改 `status.error`。
- **任务列表读取失败不牵连余额**：余额、签到任务、行为任务三者各自独立，任一失败只写自己的错误字段并保留先前列表。
- 金额按精确值显示（`10,120`），不缩写为 `10K`；只有上下文/输出这类容量数字才用 K/M。
- 接口已做静态源码核对与本地测试；**真实查询余额与真实签到均已实测通过**（2026-11-30 签到成功获 120 积分）。行为任务自动上报已于 2026-12-04 真实到账验证（余额 10,420 → 10,620）；2026-12-16 修复了上报时机（见「对话完成观测」）。

## 配置

`cordis.patch.yml` 里 `llm-croli` 那一行的 `config`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `$DSH_HOME/croli-connect/data` | 登录、设备与锁文件所在目录 |
| `streamIdleTimeoutMs` | `120000` | 一次模型流允许的最长空闲；持续有输出的长回答不会被总时长截断（签名桥与适配器共用） |
| `contextWindowBudget` | `1048576` | 上下文容量元数据（1M），用于窗口展示与压缩判断；**不构成请求上限** |
| `maxTokensBudget` | `131072` | 无实测数据的模型的输出上限（128K）；有实测值的模型按各自上限，见下表 |
| `restoreOnStart` | `true` | 启动时用已保存登录自动重建模型池；首次运行或回归测试可设 `false` |

### 每个模型的输出上限

输出上限按模型分别设置，取自独立实现 [`MYCF711/magpie-croli`](https://github.com/MYCF711/magpie-croli) 的实测（`docs/internals.md`），不是同一个猜测值：

| 模型 | 上下文 | 最大输出 |
|---|---:|---:|
| `DeepSeek-V4.1-Flash` | 1,048,576 | **384,000** |
| `gpt-5.6-sol` / `gpt-5.6-luna` / `gpt-6.1-sol` | 1,048,576 | 128,000 |
| `claude-opus-5.5` / `claude-sonnet-5` | 1,048,576 | 128,000 |
| `gemini-4-argon` | 1,048,576 | 128,000 |

`maxTokensBudget` 只作为**没有实测值的模型的兜底**，不会压掉上表里更大的实测值。签名桥自身有一个不低于所有实测值的通用上限，避免在这一层把大模型卡回去。

这些数值来自第三方实测与上游文档交叉核对，本次**没有**用真实请求压测到 384K。

### 容量元数据 ≠ 请求硬上限

- `contextWindowBudget` 只写进模型描述（`Model.contextWindow`），用于窗口展示与压缩判断，**不限制任何请求**。
- 输出上限做两件事：
  1. 按模型填进 profile 的 `configuredMaxTokens`，成为**默认值**（调用方没指定 `maxTokens` 时用它）；
  2. 由 `CappedPiAiAdapter`（`PiAiAdapter` 的生产子类）在**最终 stream options** 上按模型收敛，成为**硬上限**——调用方显式给更大值也会被压回来。

| 调用方给的 `maxTokens` | 实际发出的 wire 值 |
|---|---|
| 未指定 | 该模型的上限 |
| 大于上限（如 1000 但上限 128K） | 该模型的上限 |
| 小于上限（如 8） | 保留 8（更严的值不会被放宽） |

只改 `configuredMaxTokens` 不够：`dsh-llm` 的 `resolveCallWithInfo()` 只在调用方**没给**时才填默认值。硬上限必须落在 adapter 的 stream 路径上，本插件就是这么做的，且**没有** patch 任何全局。

模型容量两项：上下文对所有模型统一按 1M 声明；输出按上表逐模型设置。上游对部分模型未公开规格，插件不伪称这些数字来自服务端实时目录。

## 思考档位与模型能力

思考档位使用 DSH 原生选择器，由单模型详情里的 `reasoning.efforts` 提供。仅当池中真实存在以下精确 ID 时声明对应能力，不新增模型，也不按名称前缀猜测：

| 模型 ID | 可选档位 |
|---|---|
| `gpt-6.1-sol` | `low / medium / high / xhigh / max`，没有关闭档 |
| `gpt-5.6-sol`、`gpt-5.6-luna` | `off / low / medium / high / xhigh / max` |
| `DeepSeek-V4.1-Flash` | `off / low / high / max` |
| `claude-opus-5.5` | `low / medium / high / xhigh / max`，自适应思考常开，没有关闭档 |

- GPT 用 `reasoning_effort`；GPT-5.6 的 `off` 映射为 `none`，未指定时本插件使用 `medium`。GPT-6.1 未指定时省略该字段，采用中转默认。
- DeepSeek 用 `thinking.type` 开关和 `reasoning_effort` 强度。未指定时保持原来的关闭状态；显式开启或关闭不再被签名桥覆盖，签名始终覆盖最终请求字节。
- `claude-opus-5.5` 单独使用原生 Messages 协议，思考强度发往 `output_config.effort`；保留池里带点的模型别名，不改成原厂带连字符的 ID。仅启用自适应思考及禁用温度参数这两项已核对的兼容声明，不开启额外 beta 能力。
- 其他未适配 ID 暂不声明思考档位；这是当前插件适配范围，不表示模型本身没有推理能力。所有模型声明 `text + image` 输入，输出上限按模型分别设置。
- 档位取自模型厂商公开规范；本地真实生产适配器已验证 21 个已声明档位的参数、4 个缺省路径和 DeepSeek 思考内容流。**Croli 是否逐模型原样支持，尚未真实逐档验收。**
- GPT 和 DeepSeek 保留原来的 Chat Completions 路径。Claude 5.5 通过 `/v1/messages` 发送，SDK 的本地 `?beta=true` 标记被规范为无 query 的原生路径，实际 beta 头保留；签名覆盖最终路径和请求体。原生文本、思考签名、工具调用和工具结果保留结构，图片块原样转发。
- Claude 5.5 的五档、缺省路径、文本和思考内容流，以及带签名的两轮工具结果回放均已通过本地生产适配器测试。新版已重载；`low` 档原生工具调用 → 工具结果 → 最终文本回复的两轮真实验收也已通过，详见下方记录。其他四档尚未逐档真实验收。
- GPT-6.1 原生 Responses 协议未新增；Croli 经现有 Chat Completions 路径的工具转换没有专项实测，本轮不扩大修改 GPT 或 DeepSeek。

## 会话续期

- 每次取模型池和每次聊天前都会读 `auth.json`；**剩余有效期不足 5 分钟时**在锁内续期一次，成功后原子保存新令牌对。
- 服务池结果缓存 **5 分钟**；并发请求共享同一次查询，不会各自打一遍。
- **失效关闭**：续期用 `auth-session.lock`（`wx` 独占，持有者不会被抢）；结果不确定时留下 `auth-session.pending` 标记，之后的续期直接拒绝（`refresh_unconfirmed`），不会拿可能已被轮换的旧 refresh token 重放。
- 插件自身**从不重试**聊天请求；会话确实不可用或上游拒绝时，错误会带 HTTP 状态和分类后的固定原因（见下节），不回显上游正文。

**续期证据分开记录**：正式 `PrivateSessionStore` 已用真实会话强制续期一次，成功轮换并保存访问/刷新令牌，随后同一套纯 JS 模块完成模型生成与重建；到期前自动触发由假时钟本地用例覆盖。自然等待至到期后的长期无人值守运行仍未实测。

## 上游错误显示

非 2xx 时，签名桥保留上游 HTTP 状态，并返回**分类后的固定说明**，不再统一显示 `Croli model request failed`；上游消息原文不会进入错误文本：

- `403` + 结构化 `User has been banned`：明确显示账号已被封禁，并保留 request id；
- `403` + `x-croli-device-auth`：显示设备校验失败代码（如 `device_not_bound`）与处理建议；
- `403` + 设备专属文案（当前设备无法使用免费模型 / 客户端版本门槛）：显示本机设备或客户端被拒；只有泛化的 `access_denied` 不当作设备门槛；
- `401`：显示登录或网关凭据失效，识别到 `Invalid token` 时一并标明；
- `429` / `5xx` / 其他状态：显示对应 HTTP 状态。

错误正文最多读取 16 KiB，并有不拖满空闲窗口的 2 秒读取上限；只解析结构化 JSON 字段用于分类，以及提取形如 `request id: ...` 或 `request_id` 的受限标识。**所有响应只输出固定文案 + 分类代码 + request id**，不输出任意上游原文，因此 `csk_*`、Bearer、JWT、邮箱、手机号等不会经由错误路径回显。`x-croli-device-auth` 只接受已知机器码白名单，其余显示为 `unrecognized`；HTML、纯文本或无法识别的响应不参与封禁判断，只显示状态分类。

## 模型可用性

服务池的 `models` 数组会列出**当前没有可用渠道**的 id，选中它们只会在请求阶段失败。插件因此维护一个很小的排除表：

| 模型 ID | 状态 | 依据 |
|---|---|---|
| `grok-4.6` | 已剔除 | 每次请求返回 `503 No available channel for model grok-4.6 under group default`；独立实现 `MYCF711/magpie-croli` 也因同一原因排除它（见其 `src/croli.mjs` 注释） |

排除表只放**有实测证据**的条目：剔除一个其实可用的模型，等于悄悄拿掉用户能用的东西。要让某个模型回来，先删掉 `src/controller.mjs` 里 `UNAVAILABLE_MODELS` 的对应项，再刷新模型。

`claude-sonnet-5`、`gemini-4-argon` 未做过真实请求验证，目前按正常模型展示。

## 图片输入

模型声明 `text + image`，签名桥支持两种协议各自的图片形状：

- Chat Completions：`{type:'image_url', image_url:{url}}`，URL 必须是 `data:image/*;base64,` 或 http(s)。
- 原生 Messages：`{type:'image', source:{type:'base64'|'url', ...}}`，`media_type` 必须是 `image/*`。

畸形图片（`javascript:`、`data:text/html`、缺字段、混入 tool 部分）仍在**签名和发出之前**拒绝，不会把无效字节发给上游。

**真实证据**：用 `DeepSeek-V4.1-Flash` 发过一次带 1×1 红色 PNG 的请求，返回 HTTP 200 且模型正确回答 `Red`，说明中转确实解析了图片内容。

## 请求体大小上限

签名桥对**整个请求体**有一个本地字节上限，当前 **8 MiB**（`signed-relay-bridge.mjs` 的 `MAX_BODY`）。

这个数**不是**上游的限制——`ds.croli.net` 从未观察到任何大小限制，也没有任何文档。它是本插件自己的防御值：早期版本沿用了本项目「读本地文件」的 1 MiB 常量，对真实会话来说远远太小。1 MiB 的 UTF-8 中文只有约 35 万字（约 23 万 token），所以 DSH 显示「上下文才几十 %」的会话也可能被这里拦住。

选 8 MiB 的依据是覆盖一个**满载**上下文：1M 中文 token ≈ 4.7 MB、1M 英文 token ≈ 4.2 MB，再加几张内联图片仍有余量。

**超限时的行为**（很重要）：返回 **HTTP 400**，不是 413。

pi-ai 的 `overflow.js` 会把**任何** 413 判定为上下文溢出（`/^(?:[\w - ]+ API error \(413\):|413(?:\s|:|$))/i`，只看行首状态码，不看正文）。一旦被这样判定，DSH 会归到 `CONTEXT_WINDOW_EXCEEDED`：
- 该失败码**没有** `retryChoice`，不走常规重试；
- 转而走「压缩后重发」，而压缩救不了字节超限；
- `maxOverflowRetries` 默认 1，第二次同样失败后放弃。

结果就是用户在一个 DSH 自己认为「才几十 % 满」的会话上看到「上下文超出」，且重发必然复现。改用 400 后走 `INVALID_REQUEST`，不会被误判成溢出，且错误文案会带上实际字节数和上限值，能直接看出是文本还是图片导致的。

图片部件另有独立上限 `MAX_IMAGE_PART`（2 MiB，按 URL 字符数）：适配器会把每张请求图归一到 ≤1 MiB，base64 后是 `ceil(1048576/3)*4 = 1_398_104` 字符，所以两处若共用一个常量，1 MiB 会**误拒一张合法的满尺寸图片**。两个上限现在分开。

## 分发

`package.json` 的 `files` 包含 `src`、`client`、`locale`、`cordis.patch.yml`、`README.md` 和用户提供的 `welcome-hero-idle.png` 图标——**不包含任何原生二进制，也不包含 `scripts`**。纯 JS 实现，安装后不需要额外的可执行文件或权限设置。

2026-11-29 经用户确认，已清理早期原生路线的 23 个历史文件（95,231,786 字节，约 90.8 MiB）：旧 EXE、诊断脚本、原生测试与 fixtures，以及正式入口不可达的两份兼容源码。当前正式模块和回归测试全部保留；没有删除登录、设备或模型选择数据。

Croli 客户端可以卸载：当前运行不读取其安装目录、进程或客户端数据。保留本插件自己的 `dataDir`；实际卸载后的独立端到端回归尚未执行。

## 测试

```sh
node scripts/controller.test.mjs             # 79 项
node scripts/model-preferences.test.mjs      #  4 项
node scripts/croli-account.test.mjs          # 28 项
node scripts/host.test.mjs                   # 16 项
node scripts/provider-stream.test.mjs        # 13 项
node scripts/device-signing.test.mjs         # 10 项
node scripts/device-registration.test.mjs    #  4 项
node scripts/native-relay-client.test.mjs    #  4 项
node scripts/signed-relay-bridge.test.mjs    # 42 项
node scripts/direct-session.test.mjs         #  6 项
node scripts/private-session-store.test.mjs  #  8 项
node scripts/device-login.test.mjs           #  6 项
node scripts/device-registry.test.mjs        #  7 项
node scripts/proxy-chat-once.test.mjs        #  4 项
node scripts/browser-login.test.mjs          #  5 项
node scripts/account-cache.test.mjs          # 10 项
node scripts/client-account-view.test.mjs    # 16 项
```

合计 **262 项**（直接依次运行上列 17 个文件，全 pass；受限沙箱不要使用包管理器包装测试），全部本地 fixture：只用假凭据、临时目录和自建回环 HTTP/SSE 服务，无外网、不启动真实 Croli、不碰真实账号。`device-login.test.mjs` 的 6 项仍保留，用途是给 `userinfo` 等共享逻辑做委托验证——设备码的 `startLogin` 目前不从 Host 调用，不是现行登录方式。

`client-account-view.test.mjs` 从 `client/index.js` 源码里取函数求值，测的是浏览器实际运行的那份代码，不是复制品。切换账号相关的用例覆盖：退出登录的顺序（先撤授权 → 再撤模型 → 删会话）、删除失败时不谎报已退出登录、`auth-session.pending` 一并清除、被拒的设备重置不误撤正在用的模型、重置后能重新注册且 `deviceId` 确实变了、以及两个动作在 loopback / 方法 / 跨站三方面的拒绝。

`provider-stream.test.mjs` 的传输守卫只允许本文件自建 fixture 的 loopback 端口；任何其他目标在发出字节前就被拒绝，所以"没有真实请求"这条是可断言的。

Node 的 `node --test` 聚合模式在本机沙箱下可能需要 `--test-isolation=none`（已知 `EPERM`）；直接 `node <脚本>` 运行最稳（脚本自带 `node:test`）。

## 已验证 / 未验证

**已验证（本地 fixture，无外部依赖）**

- 生产适配器链路：经真实 `PiAiAdapter` + pi-ai `openai-completions` 完成文本流、工具参数流、`usage` / `finish` 终止、abort 取消，以及停止后旧 key 吊销；传输层被约束为只允许 fixture 自己的 loopback 端口。
- 请求硬上限：预算 16 时 wire 分别为 `16 / 16 / 8`（未指定 / 显式 1000 / 显式 8），都经生产 `CappedPiAiAdapter` 路径。
- 密钥分离与吊销：provider 级 `auth.apiKey.resolve()` 与 `PiAiAdapter.resolveApiKey` 读同一实时查找；`stop` 后先前已构造的 provider 也解析不出旧 key。
- 浏览器 PKCE：错 `state` 不消费、正确回调只换一次令牌、重复回调不再换、交换中再发起被拒且 `cancel` 不落盘。
- 会话续期：有效令牌 0 次网络、到期前续期并原子保存、两个并发只续一次、超时/失败留 pending 且不重复、跨实例锁不抢。
- 设备注册：已注册直接复用 0 次注册请求、首次注册签名校验通过并落盘、失败后再调用不会多发一次注册。
- `status` 序列化后不含控制令牌、池密钥、URL 或账号身份；请求策略（loopback、方法、跨站拒绝、`busy` 单飞）有直接用例。
- 启动自动恢复：已登录时一次读取会话 + 一次取池后模型直接可用；未登录时不取池、不写错误；缺设备时报 `device_registration_required` 但仍是"用户没做错事"的中性状态；恢复期间点击得到 `busy` 而不是与取池竞争；恢复途中 dispose 不会发布迟到的模型池。
- 图片转发：Chat Completions 的 `image_url` 与原生 Messages 的 `image` block 原样透传；`javascript:`、`data:text/html`、缺字段、混入 tool 部分的畸形图片在发出前被拒绝（4 个新用例）。
- 模型可用性过滤：`grok-4.6` 不出现在目录里；整条资源全是不可用模型时不产生空路由。
- 按模型输出上限：`DeepSeek-V4.1-Flash` 取 384000，其余取 128000，无实测值的模型回落到配置预算。
- 请求体上限：超限的 body 返回 **400**（不是 413）且在错误里报出实际字节数与上限、明确说「不是模型上下文限制」；2 MiB 的会话能正常转发（旧上限下会失败）；1 MiB 满尺寸图片的 base64（1,398,104 字符）能被接受而不是被请求体上限误拒。`MAX_BODY` / `MAX_IMAGE_PART` 已导出，测试直接 `import` 断言数值，不再正则解析源码——旧写法在 `8_388_608`、`8 << 20` 这类等价拼法下会把值读成 `8`，换成这些写法测试就会误报。
- 上游错误显示：`403 User has been banned` 会显示封禁与 request id；`x-croli-device-auth: device_not_bound` 会显示设备未绑定；结构化 `401 Invalid token` 会显示登录失效。只输出固定分类与受限 request id，不输出任意上游原文；已知凭据、手机号等无论以何种格式出现在上游消息中，都不会经错误路径回显。
- 对话完成观测：只有成功的响应才上报一次（失败、流截断、客户端在完成前断开、桥已关闭都不上报）；并发 3 个请求各上报一次；model 名称一路传到事件元数据——这些都逐个断言。**2026-12-16 修复**：客户端（OpenAI SDK）在解析到 `data: [DONE]` 时立刻结束流并取消响应体，DSH 适配器随后在 `finally` 里 abort，于是回环连接在桥读上游 EOF 之前就被销毁，原先「复制循环结束后 `!res.destroyed` 才上报」几乎每个真实回合都不成立。现在改为在转发出协议终止事件（Chat Completions `[DONE]`、Messages `message_stop`、Responses `response.completed`/`done`/`incomplete`）时就上报，无终止事件的网关仍走原来的 EOF 兜底；跨读边界与「终止事件后同块还有长载荷」都能识别（匹配整个窗口再截尾）；同一流里先出现错误事件（`event: error` 或以 `"error"` 开头的 data 对象）则不上报，避免把失败的回合记成完成。
- 图片字节预算（DSH 0.3.0 升级后报 `INVALID_ATTACHMENT_REF: Image request maxImageBytes must be a positive integer.`）：手工构造的 profile 必须提供已解析字段 `requestImageBudgetCount` 与 `maxImageBytes`，缺前者会让 `resolveImageRequestBudget` 除以 `undefined` 得到 `NaN`；补上后每张图硬上限 768 KiB 原始字节（1 MiB base64 份额），与原聚合上限下的实际效果一致。回归用例直接驱动已安装的 `PiAiAdapter.imageRequestTarget`：修好的 profile 得到 `786432`，删掉 `requestImageBudgetCount` 的旧形状得到 `NaN`。
- 令牌轮换不改 eventId：两次上报之间换一个 access token，id 必须相同；并把旧实现（拿令牌做哈希）反向验证过，退回它会立刻失败 2 项。
- 图片卸载量子：`imageOffloadCountQuantum` 通过生产 `createProfileFactory` 断言为正整数且不超过 `maxRequestImages`——`0` 会让 `requiredImageOffload` 的删除循环用 `NaN` 比较、把请求里**所有**图片一次性卸掉。
- 切换账号：`/logout` 的顺序是撤销进行中的授权 → 清空模型池与池密钥 → 删除会话 → 清空余额缓存；删除失败时（`refresh_locked`）如实回 502，且**不**报告成已退出登录（`auth.json` 还在，下一次检查认证会当场矛盾），但已释放的池密钥不会复活；`/reset-device` 先删文件再撤模型桥，因此被拒时（`registration_locked`）不会关掉正在用的模型，也不改变登录状态；两个动作都拒绝非 loopback、错误方法与跨站请求。

**已真实验证（外部服务）**

- **图片输入**：`DeepSeek-V4.1-Flash` + 1×1 红色 PNG，HTTP 200 且回答 `Red`（单次请求、无重试）。
- **启动自动恢复**：重启 DSH 后未点任何按钮即恢复 8 个模型、`error: null`；剔除 grok 后为 7 个。
- **模型剔除**：`grok-4.6` 每次请求均 `503 No available channel`，独立实现同样排除。

**以下为更早的验收记录**（当时服务池返回 8 个模型；`grok-4.6` 剔除后现为 7 个。记录保留原文，不追改历史数据）

- **当前纯 JS 版本**：浏览器 PKCE 授权 → 用户浏览器显示 Signed in → 回调写入私有 `auth.json` → `check-auth` 为真 → 取池 **8 个模型**，全程无 Croli 进程（`processReady: false`，Croli 进程数 0）。
- 当前正式 `PrivateSessionStore`：真实强制续期一次，访问令牌和刷新令牌均变化并保存；随后复用同一设备查池成功，未新增设备。
- 当前纯 JS `DirectSession` → 签名桥 → 生产适配器：`gpt-6.1-sol` 一次真实生成成功，有文本且正常 `stop`，输入 190 / 输出 5 token。停用后旧入口不可访问，重建后 8 个模型，最后清理成功，Croli 进程数 0。
- 2026-11-29 新增思考档位验收：插件已重载（`application: applied`）。复用现有登录与设备，经正式模块对四个目标各发一次 `low` 请求，固定提示词 Reply with OK only.，输出上限 256 token、每次超时 60 秒、无重试，结果如下。

| 模型 | HTTP | 实际生成结果 |
|---|---|---|
| `gpt-6.1-sol` | 200 | 有文本，正常 `stop`，输入 190 / 输出 5 token |
| `gpt-5.6-sol` | 200 | 无文本，约 42 秒后流传输失败 |
| `gpt-5.6-luna` | 200 | 无文本，约 41 秒后流传输失败 |
| `DeepSeek-V4.1-Flash` | 200 | 有文本，正常 `stop`，输入 190 / 输出 5 token |

本轮恰好 4 次模型请求，测试 `DirectSession` 已 dispose，模型条目归零，进程正常退出。两个成功请求均未返回可见思考内容；这证明携带 `low` 参数能完成文本生成，不能证明中转实际采用的内部思考强度，更不能代替其他档位验收。两个 GPT-5.6 的具体断流根因未定位，未擅自重试。

**Claude Opus 5.5 真实工具验收（2026-11-29）**

新版已通过插件管理器重载，`application: applied`，无警告。使用现有登录与设备，经正式 `DirectSession`、签名桥和生产适配器，以 `low` 档完成内存回声工具的两轮闭环：

| 轮次 | HTTP | 结果 | 输入 / 输出 token |
|---|---|---|---|
| 第一轮 | 200 | 返回唯一的 `croli_acceptance_echo` 调用，参数为 OK，正常 `tool-calls` | 4220 / 22 |
| 第二轮 | 200 | 接收工具结果后回复 OK，正常 `stop` | 111 / 5 |

恰好两次模型请求，每次输出上限 1024 token、超时 60 秒，无重试。回声工具只返回内存固定值，不读写文件或执行命令。测试会话已 dispose，模型条目归零，旧签名入口不可访问；随后正式插件刷新成功，状态 `ready`、8 个模型、`processReady: false`，Croli 进程数 0。

本轮未返回可见思考内容；其他四档只做本地参数验证，不能据此证明中转实际采用的内部思考强度。真实 DSH 文件/终端工具操作及浏览器显示尚未直接观察。

**未验证（不要当成已完成）**

- **自然真实到期（而非假时钟）后的自动续期**；长期无人值守运行未验证。
- Web 端卡片的实际渲染与按钮可用性（只做了模块级加载与槽注册断言，没有浏览器截图/DOM 控制）。启动自动恢复同样未在浏览器里目视确认。
- **大输出上限未压测**：384K / 128K 取自第三方实测与上游文档交叉核对，没有用真实请求跑到这个长度验证。
- **图片只验证了 DeepSeek 一种**：`claude-opus-5.5` 的原生 Messages 图片块通过了本地 fixture，但没有做过真实请求；其他模型同理。
- **2026-12-16 的两处修复只做了本地回归**：对话完成上报的时机（终止事件）与图片字节预算（`requestImageBudgetCount`）都只用自建 fixture 和真实 `PiAiAdapter` 复现/验证过；运行中的 DSH 需要重载插件后才会生效，未在真实会话里复验到账与发图。
- **8 MiB 上限从未对上游验证过**：没有任何 >1 MiB 的真实请求发出去过（用户明确要求不要拿真实账号去试探，以免封号）。上游是否接受、是否更慢、是否另有更小的限制，全部未知。若上游也拒绝，会表现为上游自己的错误码，而不是本地的这条提示。
- `claude-sonnet-5`、`gemini-4-argon` 从未做过真实请求验证（既没验证可用性，也没验证协议或图片）。
- 卸载 Croli 桌面端后"仍可用"这一点：当前实现已不依赖它（无子进程、无原生二进制），但未在已卸载环境里单独回归。

## 许可

本包为私有包（`"private": true`，`"license": "UNLICENSED"`），未授予任何开源许可。

本包不包含 Croli 原生二进制。
