# dsh-croli-connect

把 Croli 的模型服务接进 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的私有 DSH 插件：
纯 JavaScript 实现浏览器授权、设备签名、服务池查询和会话续期，**不启动、不依赖、也不打包任何 Croli 原生程序**。

> 状态（2026-11-29）：当前纯 JS 版本已真实完成浏览器 PKCE 首次登录、私有令牌轮换保存、服务池查询和 `gpt-6.1-sol` 生成。最终联合验收通过正式 `PrivateSessionStore`、`DirectSession` 与生产适配器：有文本、正常 `stop`，输入 190 / 输出 5 token，仅一次聊天；停用后旧入口不可访问，重建后再次取到 8 个模型。前后 Croli/Croli-server 进程数均为 0，结束已关闭测试入口并停用连接。含思考档位适配的完整本地回归 112/112 通过（思考档位尚未真实逐档验收）。自然到期后的长期无人值守运行仍未实测。

## 它做什么

| 部分 | 行为 |
|---|---|
| LLM provider route `croli` | 复用宿主已有的 `PiAiAdapter`；GPT/DeepSeek 用 `openai-completions`，Claude 5.5 用 `anthropic-messages`，无新增依赖 |
| 模型列表 | 只来自服务池真实返回的 model id；池没取到就一个模型都不注册 |
| 登录 | 浏览器 PKCE：本地随机端口监听 `/callback`，授权码换令牌后写入私有 `auth.json` |
| 本机管理路由 | `/api/croli-connect/*`，只服务 loopback，浏览器卡片调用 |
| 管理卡片 | 插件页 `plugins.bundle.config` 槽里一张卡片：连接 / 认证 / 模型数量 |

## 首次使用

1. 在插件页的卡片上点 **浏览器授权**，用卡片给出的链接在你的浏览器里登录并同意。页面显示 Signed in 后会自动回调到本机（本地监听端口，约 10 分钟内有效）；**不需要输入任何设备码**。
2. 回到卡片点 **检查认证状态**，确认显示"已登录"。
3. 点一次 **注册本插件设备**。这是显式动作：已有本插件设备时直接复用，不重复登记；首次注册会占用账号的一个设备名额。刷新模型**不会**替你注册。
4. 点 **刷新模型**，取到服务池里的真实模型列表。
5. 在 DSH 的模型选择里选 `Croli / gpt-6.1-sol` 开始对话。该模型已在当前纯 JS 生产适配器上真实生成成功；浏览器中手动选模型后的点击流程未直接观察。

**启用连接 只是一个纯开关**：启动时默认未启用；它不启动进程、不联网。点登录或刷新模型也会顺带把它打开，所以单独点它不是必需的。

安装：本包是 `private` 的本地目录，不发布到任何 registry。用 DSH 已有的 GUI 本地目录安装（插件页 / 官方 plugin manager）即可，不需要任何命令行。

## 不做的事

- **没有专用 agent 工具**：agent 没有 `croli_*` 工具，不会主动启用、授权、注册或取池。但这**不是**阻止本机程序调用管理路由的技术机制——任何本机进程都能 `POST /api/croli-connect/*`。技术上生效的只有 **loopback 限定 + 同源判定 + 方法校验 + `busy` 单飞**；"每个动作都由人在卡片上点击"是**使用约定**，不是访问控制。
- **不自动启用、不自动授权、不自动注册设备、不自动取池**：卡片挂载时只 `GET` 一次本插件缓存的状态。
- **不注册占位模型**：没有真实 model id 就是零模型，`modelReady` 保持 `false`。
- **不写 DSH 配置或 credentials**：池密钥只在本插件内存里。
- **没有退出登录按钮**，也不自动注销账户。
- **不重试聊天请求**：模型请求失败就失败，不会自动重发。

## 数据文件

全部在 `dataDir`（默认 `$DSH_HOME/croli-connect/data`）下，不含 DSH 的 credentials：

| 文件 | 内容 |
|---|---|
| `auth.json` | 插件私有授权会话（访问令牌 / 刷新令牌 / 到期时间），`0o600` |
| `direct-device.json` | 本插件自己的设备身份与私钥 PEM，注册成功后 `registered: true` |
| `auth-session.lock` / `auth-session.pending` | 续期的独占锁与"结果未确认"标记 |
| `direct-device.register.lock` | 设备注册的独占锁 |

Web 池的 `sk` 只在签名桥内存中使用，配合设备签名发往 `ds.croli.net`；`croli_free_device_proxy` 只是池选择器，始终不能作为远端 Bearer。

## 管理接口

前缀 `/api/croli-connect`，只接受 loopback 调用方；非 loopback 返回 `403`，方法错误返回 `405`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/status` | 本插件缓存状态，不触发任何网络调用 |
| POST | `/start` | 启用连接（纯开关，不启动进程、不联网） |
| POST | `/stop` | 停用连接，撤销签名入口与全部模型凭据 |
| POST | `/login` | 开始浏览器 PKCE 授权，body 只能是 `{locale}`；返回一次性 `authorizationUrl` |
| POST | `/cancel-login` | 撤回当前授权并关闭本地回调监听 |
| POST | `/check-auth` | 确认登录状态；临近到期会顺带续期 |
| POST | `/register-device` | 显式注册本插件设备；已注册则复用 |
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

## 配置

`cordis.patch.yml` 里 `llm-croli` 那一行的 `config`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `$DSH_HOME/croli-connect/data` | 登录、设备与锁文件所在目录 |
| `streamIdleTimeoutMs` | `120000` | 一次模型流的最长空闲 |
| `contextWindowBudget` | `131122` | **本地保守容量元数据，不是上游规格**（不构成请求上限） |
| `maxTokensBudget` | `8192` | **本地请求硬上限**：每次模型请求的输出 token 都不超过它 |

### 容量元数据 ≠ 请求硬上限

- `contextWindowBudget` 只写进模型描述（`Model.contextWindow`），用于窗口展示与压缩判断，**不限制任何请求**。
- `maxTokensBudget` 做两件事：
  1. 按模型填进 profile 的 `configuredMaxTokens`，成为**默认值**（调用方没指定 `maxTokens` 时用它）；
  2. 由 `CappedPiAiAdapter`（`PiAiAdapter` 的生产子类）在**最终 stream options** 上收敛，成为**硬上限**——调用方显式给更大值也会被压回来。

| 调用方给的 `maxTokens` | 实际发出的 wire 值 |
|---|---|
| 未指定 | `maxTokensBudget` |
| 大于预算（如 1000） | `maxTokensBudget` |
| 小于预算（如 8） | 保留 8（更严的值不会被放宽） |

只改 `configuredMaxTokens` 不够：`dsh-llm` 的 `resolveCallWithInfo()` 只在调用方**没给**时才填默认值。硬上限必须落在 adapter 的 stream 路径上，本插件就是这么做的，且**没有** patch 任何全局。

模型容量两项是本地保守值：上游未披露，插件不伪称它们来自服务端。如果真实上限更低，请调小。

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
- 其他未适配 ID 暂不声明思考档位；这是当前插件适配范围，不表示模型本身没有推理能力。所有模型仍只声明文本输入，容量仍使用本地预算。
- 档位取自模型厂商公开规范；本地真实生产适配器已验证 21 个已声明档位的参数、4 个缺省路径和 DeepSeek 思考内容流。**Croli 是否逐模型原样支持，尚未真实逐档验收。**
- GPT 和 DeepSeek 保留原来的 Chat Completions 路径。Claude 5.5 通过 `/v1/messages` 发送，SDK 的本地 `?beta=true` 标记被规范为无 query 的原生路径，实际 beta 头保留；签名覆盖最终路径和请求体。原生文本、思考签名、工具调用和工具结果保留结构，图片仍拒绝。
- Claude 5.5 的五档、缺省路径、文本和思考内容流，以及带签名的两轮工具结果回放均已通过本地生产适配器测试。新版已重载；`low` 档原生工具调用 → 工具结果 → 最终文本回复的两轮真实验收也已通过，详见下方记录。其他四档尚未逐档真实验收。
- GPT-6.1 原生 Responses 协议未新增；Croli 经现有 Chat Completions 路径的工具转换没有专项实测，本轮不扩大修改 GPT 或 DeepSeek。

## 会话续期

- 每次取模型池和每次聊天前都会读 `auth.json`；**剩余有效期不足 5 分钟时**在锁内续期一次，成功后原子保存新令牌对。
- 服务池结果缓存 **5 分钟**；并发请求共享同一次查询，不会各自打一遍。
- **失效关闭**：续期用 `auth-session.lock`（`wx` 独占，持有者不会被抢）；结果不确定时留下 `auth-session.pending` 标记，之后的续期直接拒绝（`refresh_unconfirmed`），不会拿可能已被轮换的旧 refresh token 重放。
- 聊天请求**从不重试**；会话确实不可用时返回固定错误码，不返回上游正文。

**续期证据分开记录**：正式 `PrivateSessionStore` 已用真实会话强制续期一次，成功轮换并保存访问/刷新令牌，随后同一套纯 JS 模块完成模型生成与重建；到期前自动触发由假时钟本地用例覆盖。自然等待至到期后的长期无人值守运行仍未实测。

## 分发

`package.json` 的 `files` 只包含 `src`、`client`、`locale`、`cordis.patch.yml`、`README.md`——**不包含任何原生二进制，也不包含 `scripts`**。纯 JS 实现，安装后不需要额外的可执行文件或权限设置。

工作区里还留着早期原生路线的历史二进制和诊断脚本；`resources` 与 `scripts` 不在发布清单中。`src/native-runtime.mjs`、`src/croli-client.mjs` 仍随 `src` 目录保留为兼容源码，但正式入口 `src/index.mjs` 不引用它们，当前运行不依赖任何 EXE。未擅自删除用户工作区的历史文件。

## 测试

```sh
node scripts/controller.test.mjs             # 31 项
node scripts/host.test.mjs                   # 13 项
node scripts/provider-stream.test.mjs        # 13 项
node scripts/device-signing.test.mjs         # 10 项
node scripts/device-registration.test.mjs    #  4 项
node scripts/native-relay-client.test.mjs    #  4 项
node scripts/signed-relay-bridge.test.mjs    #  8 项
node scripts/direct-session.test.mjs         #  6 项
node scripts/private-session-store.test.mjs  #  5 项
node scripts/device-login.test.mjs           #  6 项
node scripts/device-registry.test.mjs        #  3 项
node scripts/proxy-chat-once.test.mjs        #  4 项
node scripts/browser-login.test.mjs          #  5 项
```

合计 **112 项**（直接依次运行上列 13 个文件，全 pass；受限沙箱不要使用包管理器包装测试），全部本地 fixture：只用假凭据、临时目录和自建回环 HTTP/SSE 服务，无外网、不启动真实 Croli、不碰真实账号。`device-login.test.mjs` 的 6 项仍保留，用途是给 `userinfo` 等共享逻辑做委托验证——设备码的 `startLogin` 目前不从 Host 调用，不是现行登录方式。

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

**已真实验证（外部服务）**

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
- Web 端卡片在真实页面里的渲染与按钮可用性（只做了模块级加载与槽注册断言，没有浏览器截图/DOM 控制）。
- 浏览器手动选模型后的整条调用链未直接观察；DeepSeek 系模型出现过无文本或缺少 `[DONE]` 的断流（原客户端也有相同现象），不能据此认为整个服务不可用。
- 卸载 Croli 桌面端后"仍可用"这一点：当前实现已不依赖它（无子进程、无原生二进制），但未在已卸载环境里单独回归。

## 许可

本包为私有包（`"private": true`，`"license": "UNLICENSED"`），未授予任何开源许可。

工作区里的 `resources/win32-x64/croli-server.exe` 是早期路线的第三方二进制副本，**不在本包的发布清单中**；其使用条件不因本包的 `UNLICENSED` 声明而改变，此处不作法律分析，也不提供分发建议。
