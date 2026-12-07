# dsh-gemini-cache-guard（Gemini 隐式缓存卫士）

简体中文 | [English](README.md)

一个零运行时依赖的 **DeepSeek Harness (DSH)** 插件（宿主 + Web UI）：专门用来**实时监测 Gemini 隐式缓存是否生效、抓出碎缓存/未命中的精确归因、并一键生成可复制给 AI 修复的诊断报告**。

专为 **DSH + `dsh-gemini-parameter` + `dsh-aurabot-qq`** 组合设计，原生兼容 Google 官方端点与各类自定义 Gemini 反向代理/中转站。

---

## 核心功能

1. **侧边栏实时缓存状态灯（`sidebar.footer.action`）**
   - 直接显示在 DSH 左下角侧边栏底部（与余额插件并排）：健康命中显示绿色 `缓存 81%`，短请求/预热期显示 `缓存 预热`，一旦归零失效或大幅缩水立刻变红闪烁 `缓存失效!` 并弹出桌面级告警横幅。
   - 底层基于 `response.clone()` 旁路解析 SSE `usageMetadata.cachedContentTokenCount`，**零首字延迟损耗**。
2. **只做真归因，不搞盲目误报**
   - **多链路与内部子请求隔离**：把 `session-title-llm` 等 `< 4096` tokens 的短辅助请求与主对话隔离，并自动跳过 DSH `compaction/start`～`compaction/end` 窗口及 `You are now acting as a compaction engine` 内部摘要子请求（同时继续正常监控压缩后携带 `checkpoint` 前言的主对话轮次），彻底避免压缩摘要串台误报。
   - **原生 ~2,050 token 尾部规则识别**：Google 官方对 Gemini 3.x / 4 多轮对话在每次新增不足 ~2,050 tokens 时会正常重算上一轮最后 ~2,050 tokens 的尾巴。插件内置 `tailAllowanceTokens`（默认 `2200`）与生效门槛判断，不会把这种正常滚动机制误报成“碎缓存”。
   - **段落级 SHA-256 + 轻量 Diff + 多模态负载指标**：发生 `MISS` 或 `PARTIAL_DROP` 时，精确对比 `systemInstruction`（附带首处分叉前后约 40 字符片段）、`tools`（列出具体新增/移除/修改的工具名）、`safetySettings`、`generationConfig`（含 `thinkingConfig`）、`serviceTier`、`cachedContent`、`contents[0..k]`，并同步统计**请求体大小（MiB）与图片张数及增减变化**，帮助一眼识别 20 MiB 踢图或大体积请求引起的上游换机。
   - **联动 DSH 会话与压缩事件**：按 `sessionId` 捕捉 `request/header`、`compaction/start`、`compaction/end`（含失败回滚 `error`）、`compaction/prune`、`system/message` 等事件辅助归因，并在日志和 `~/.dsh/plugins-data/dsh-gemini-cache-guard/alerts.jsonl` 中持久化记录。
3. **一键“复制给 AI 修复报告”（`shell.overlay` & 插件详情页）**
   - 点击左下角状态胶囊即可打开悬浮诊断抽屉，或进入 **插件 -> dsh-gemini-cache-guard** 查看完整配置与日志。
   - 每条告警都带有一键 **「复制给 AI 修复报告」** 按钮：包含精确 token 账单、各段 diff 表、推断出的 DSH/Aurabot 模块根因（如 `purpose` 收起工具、群聊工具闸 `applyGroupGate`、`tool-result-pruner` 原位替换、或上游/中转站过期等），直接复制粘贴给 AI 即可开始定向修复。
4. **QQ 直连失效告警（专为主要在 QQ 聊、不常看 DSH 网页的场景）**
   - 默认自动读取 `$DSH_HOME/plugins-data/aurabot/config.json` 中的主人 QQ 与 SnowLuma OneBot v11 HTTP 地址（也可在面板手填）。
   - 触发阈值（默认 `spike_or_consecutive`：连续 `MISS >= 2` 轮，或单轮多花 `>= $0.02`，或 `>= 25,000` tokens 大上下文失效，带 120 秒防刷屏冷却）时，直接通过底层 OneBot `/send_private_msg` 给你的 QQ 发私信预警：**绝对不进 Aurabot 对话流水和记忆库，也不消耗任何 LLM token**。
   - 插件详情页提供 **「发一条 QQ 测试告警」** 按钮，点一下即可确认手机 QQ 能否正常收到预警。
5. **可选“紧急止损熔断”开关（`circuitBreaker`，默认关闭）**
   - 如果担心在外面聊嗨了遇到连环碎缓存导致 10 倍原价狂烧，可在面板打开自动熔断（例如 `>= 25,000` tokens 且连续 `3` 轮 `MISS` 或单轮多花超过 `\$0.10`）：触发后会直接拦截下一条高费率请求并 QQ 通知你，防止继续烧钱；看完原因后在网页点 **「解除熔断」**（或设定几分钟自动冷却恢复）即可继续。

---

## 零额外 Token 开支保证 & 护栏副作用说明

**本插件自身绝对不消耗任何额外 Token**：
- **0 额外 API 请求**：不做定时唤醒、不用小模型总结、不发探测包；所有归因分析、SHA-256 哈希和 AI 诊断报告全部在你电脑本地 Node.js CPU 内完成。
- **0 上下文 / 工具注入**：不往 DSH/Aurabot 注册任何插件工具、不注入任何系统提示词或隐藏用户消息，因此请求体 `promptTokenCount` 和 `tools` 大小**一字节都不会增加**。

| 护栏 / 机制 | 默认状态 | 副作用 | 说明 |
|---|---|---|---|
| **实时监听 + 多链分桶 + 归因弹窗** | **常开** | **零副作用 (0% / +0 tokens)** | 所有规范化开关默认关闭时，请求 `input` / `init` 字节级原样直传；`response.clone()` 旁路读取，0 延迟、0 额外 token。 |
| `guardrails.stabilizeSafetyOrder`（安全阈值稳定排序） | **默认关闭（可选）** | **零语义副作用** | 按 `category` 排序；默认关闭以免重排 `dsh-gemini-parameter` 既有顺序导致首轮多算一次，仅在归因报 `SAFETY_SETTINGS_CHANGED` 时再开启。 |
| `guardrails.stabilizeToolOrder`（工具声明稳定排序） | **默认关闭（可选）** | **极低** | 按工具名对 `functionDeclarations` 排序，防止插件热重载或异步注册导致工具数组顺序微调而碎缓存。不增删工具，仅在当前序与字典序不同时重建 1 次。 |
| `guardrails.canonicalizeConfigKeys`（配置键序规范化） | **默认关闭（可选）** | **极低** | 递归对 `generationConfig` / `toolConfig` 按键名字母排序，防止上游或中间件反复 JSON 序列化时键序抖动。 |
| 自动改掉 `purpose` / 群聊工具闸 / 历史压缩 / 定时唤醒 | **不做** | **有实质副作用** | 强改会带来后台误调工具、群聊越权或上下文费用暴涨风险；插件只负责抓现行并给出归因报告。 |

---

## 在另一台电脑上安装（GitHub 拉取）

要求 DSH 版本 `>= 0.2.2-rc.1 < 0.3.0-0`。

### 方式一：通过 `dsh plugin` 从 GitHub 一键拉取安装
（请先将本仓库推送到你自己的 GitHub，例如 `Maither13/dsh-gemini-cache-guard`）

```bash
dsh plugin --profile web add github:Maither13/dsh-gemini-cache-guard
```

安装完成后重启 `dsh web` 并刷新浏览器即可看到左下角状态胶囊与插件详情页面板。

### 方式二：在已运行环境下本地调试安装（开发/测试用）
```bash
dsh plugin --profile web add file:<你的本地仓库路径>
```

> **提示**：两台电脑都装上同一个插件并共用同一个 API Key 后，各自都会获得完全一致的监控、报错和护栏；但受本地聊天记录与 `runtime-context` 本机路径差异影响，两台电脑各自维护自己的缓存前缀，不会互相共用同一份热缓存。

---

## 与其他插件共存说明

- **`dsh-gemini-parameter`**：可完全自由共存，无需调整 `dsh.profile.bundles` 顺序（DSH 会并发挂载同级插件；默认常量 `safetySettings` / `officialParams` 注入不会引起前缀变化，也不会产生误导告警）。
- **`billion-context` 等路径改写代理**：已默认启用 `relayUnwrap: ["/bili/"]`，自动解包后再匹配 Gemini 端点。
- **自定义中转站 / 反代 API**：默认 `hosts: ["*"]`，只要请求方法是 `POST` 且路径以 `:generateContent` 或 `:streamGenerateContent` 结尾，无论官方向口还是自建中转站都能开箱即用。

---

## 常见归因代码速查

完整说明与修复对照表请看 [docs/ATTRIBUTION.md](docs/ATTRIBUTION.md)。常见代码含义：

- `TOOLS_CHANGED`：工具列表数量、名称或 schema 变化（如 Aurabot `purpose` 的 `noTools: true` 或群聊 `applyGroupGate`）。
- `SYSTEM_INSTRUCTION_CHANGED`：系统提示词变化（DSH 对 Google 未开启对话中更新 system，会直接重建前缀）。
- `HISTORY_REWRITTEN`：前面某条 `contents[i]` 被原地替换或历史被截断（如 `tool-result-pruner` / `compaction-basic`）。
- `GENERATION_CONFIG_CHANGED`：`thinkingConfig`、`maxOutputTokens`、`temperature` 等参数改动。
- `UPSTREAM_EVICTED_OR_RELAY_MISMATCH`：**本地发出的前缀字节 100% 一致，但服务端返回 0 命中**（典型原因：空闲过久被上游淘汰，或 API 中转站改写了请求头/路由池）。
- `NO_USAGE_METADATA`：HTTP 200 但上游/中转站响应里根本没带 `usageMetadata`。

---

## 更新日志（v0.2.1）

- **过滤内部压缩摘要子请求**：通过按会话追踪 `compaction/start`～`compaction/end` 窗口与 `compaction engine` 指令精确旁路内部摘要请求（同时保留正常压缩后 `checkpoint` 对话的监控），避免压缩后误报 `HISTORY_REWRITTEN` 与 `GENERATION_CONFIG_CHANGED`。
- **关联压缩报错与高水位提示**：按 `sessionId` 记录 `compaction/end` 失败回滚与 `compaction/prune` 信息（失败记录 15 分钟有效并在压缩成功、会话重置或 `contents` 显著缩减时自动清除）；在 `promptTokens >= 150,000` 触发 `UPSTREAM_EVICTED_OR_RELAY_MISMATCH` 时主动提示检查 `compaction`。
- **系统提示词首处分叉 Diff**：`SYSTEM_INSTRUCTION_CHANGED` 报告新增分叉偏移位置与前后约 40 字符片段（超 `65,536` 字符截断窗口时给出明确截断说明）。
- **多模态请求体与图片数量指标**：报告、面板与 QQ 告警同步统计请求体体积（`MiB`/`KiB`）和 `contents` 图片张数及本轮增减，辅助识别 20 MiB 踢图及 `>= 15 MiB` 大负载上游换机。
- **消除 `dsh-gemini-parameter` 误导警告**：移除无意义的 `bundles` 排序告警横幅与 `warn` 日志，仅保留安静的 `info` 检测记录。
- **界面主题与重启清零**：适配 DSH 亮/暗色主题变量、桌面端右上角弹窗下移避让标题栏，并改为每次重启 DSH 自动清零本轮累计统计。

完整版本历史见 [CHANGELOG.md](CHANGELOG.md)。

---

## 本地测试

零外部运行时依赖，直接用 Node 内置测试运行器：

```bash
npm test
```

## 开源协议

MIT
