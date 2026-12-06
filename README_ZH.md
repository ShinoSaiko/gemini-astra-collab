<div align="center">
  <img src="assets/logo.svg" alt="Codex Astra Collab Logo" width="88" height="88" />
  <h1>Gemini × GPT-6.2 Astra Collab</h1>
  <p>
    <strong>在 Google Antigravity 中直接协同调用 OpenAI GPT-6.2 Astra 与 Sol —— 复用现有 ChatGPT 订阅额度，实现双模型优势互补与并行开发。</strong>
  </p>
  <p>
    <a href="README.md">English README</a> ·
    <a href="#安装与启用">安装与启用</a> ·
    <a href="#mcp-工具一览">MCP 工具</a> ·
    <a href="#双模型分工策略">分工策略</a> ·
    <a href="#常见问题">常见问题</a>
  </p>
</div>

---

## 项目简介

Google Antigravity 原生支持 **Gemini 4**（Neon / Carbon / Hydrogen）与 Claude 模型，而许多持有 **ChatGPT Plus / Pro / Business** 订阅的开发者在本地 Codex CLI 中拥有充裕的 **GPT-6.2 Astra** 与 **GPT-6.2 Sol** 额度。

**Codex Astra Collab** 将两者无缝打通到同一套 Antigravity 工作流中，免去来回切换窗口与复制粘贴：

- **Gemini（总控编排）**：全仓上下文梳理、快速脚手架、前端 UI 与内置浏览器视觉实测、多模态文档（PDF / 图片 / LaTeX）处理及最终集成交付。
- **GPT-6.2 Astra（深度攻坚专家）**：复杂算法、数学推导与优化、跨模块 / 并发 / 隐蔽 Bug 的深层根因定位、严苛后端架构、安全漏洞排查与独立 Code Review。

---

## 系统架构

```text
Antigravity (Gemini 主控编排)
 ├── 常驻分工规则 (rules/AGENTS.md)
 ├── 双模型协作手册 (/astra-collab)
 ├── 后台并行子代理 (agents/astra-partner.md)
 └── 零依赖 Stdio MCP 桥接服务 (scripts/codex-astra-mcp.mjs)
       └── 原生调用 `codex exec` / `codex exec resume` (--ignore-user-config)
             └── 复用本地 ChatGPT 订阅 OAuth 登录态（无需 API Key）
```

### 核心特性

1. **基于前沿研究防退化的提示词架构**：遵循 **单模型默认（避免紧耦合顺序任务拆分导致的 39%–70% 性能下降）**、**隔离作者解释的对抗 Review（防互吹/顺从偏差）**、**GPT-6.2 完整证据交付（避免旧式“尽量简短”指令导致推理截断）** 与 **Gemini 集中验证把关**。
2. **零外部依赖与安全子进程管理**：纯 Node.js (`>=20`) ESM Stdio MCP Server，禁用 `shell: true`，支持流式 JSONL 解析、受控 stderr 截断、`EPIPE` 防护与完整进程树清理。
3. **严格复用 ChatGPT 订阅额度**：以 `--ignore-user-config` 隔离 Codex Desktop 桌面端插件，并自动剥离 `CODEX_API_KEY`/`OPENAI_API_KEY`，避免意外消耗 API 额度或与桌面端冲突。
4. **持久化会话防漂移**：将已确认的 `session_id -> { model, effort, cwd, sandbox }` 持久化至插件数据目录，`astra_resume` 跨重启自动继承原模型与推理档位，并拦截模型切换/跨项目误续聊（防止 GPT-6.2 丢弃内部推理链）。
5. **桥接托管 Git Worktree + 高保真后台并行**：`worktree: true` 由桥接层直接创建独立 Git worktree（完美兼容 `--ignore-user-config`）并返回精确路径与基准 commit；`astra-partner` 子代理专用于互不重叠的后台并行模块并原样透传结果，杜绝“传话失真”。

---

## 双模型分工策略

| 任务类型 | 主责模型 | 调用方式 | 默认推理档位 |
| :--- | :--- | :--- | :--- |
| 全仓梳理、脚手架、前端 UI、浏览器实测、文档总结 | **Gemini** | Antigravity 原生工具 | — |
| 复杂算法、数学证明、数值优化 | **GPT-6.2 Astra** | `astra_consult` (`read-only`) | `xhigh` / `max` |
| 跨模块 / 并发竞态 / 顽固 Bug 根因排查 | **GPT-6.2 Astra** | `astra_consult` 或 `astra_code_task` | `xhigh` |
| 代码 / Diff / 安全与并发独立审计 | **GPT-6.2 Astra** | `astra_review` (`read-only`) | `high` / `xhigh` |
| 独立后端/算法模块实现与测试闭环 | **GPT-6.2 Astra** | `astra_code_task` (`workspace-write`) | `xhigh` |
| 高频轻量检查、快速第二意见 | **GPT-6.2 Sol** | `astra_consult` (`model: "gpt-6.2-sol"`) | `medium` / `high` |

---

## MCP 工具一览

内置 MCP Server（`codex-astra-collab_astra-bridge`）提供以下 5 个工具：

| 工具名称 | 沙箱权限 | 说明 |
| :--- | :--- | :--- |
| `astra_consult` | `read-only` | 只读深度技术咨询、数学/算法验证、架构评估与根因分析，返回 `session_id` |
| `astra_review` | `read-only` | 对未提交改动（`uncommitted`）、分支对比（`branch`）、指定 `commit` 或文件列表做独立审计 |
| `astra_code_task` | `workspace-write` | 委派编码、重构或修 Bug 任务，支持 `constraints` 文件边界、`verification_command` 自测与 `worktree: true` 隔离 |
| `astra_resume` | 继承 / 可选覆盖 | 基于之前的 `session_id` 续聊，保留完整上下文缓存 |
| `astra_status` | 仅本地（0 额度） | 检查 Codex CLI 版本、ChatGPT 登录状态、二进制路径及可用模型列表 |

---

## 前置条件

1. 已安装 **Google Antigravity**（App / IDE / `agy` CLI）。
2. 已安装 **OpenAI Codex CLI**（`>= 0.166.0`）并完成 ChatGPT 账号登录：
   ```bash
   npm install -g @openai/codex
   codex login
   codex login status   # 确认输出：Logged in using ChatGPT
   ```
3. 系统已安装 **Node.js `>= 20`** 且 `node` 在 `PATH` 中。

---

## 安装与启用

克隆本仓库并使用 `agy` CLI 一键校验并安装为 Antigravity 全局插件：

```bash
git clone https://github.com/ShinoSaiko/gemini-astra-collab.git
agy plugin validate --strict ./gemini-astra-collab
agy plugin install ./gemini-astra-collab
```

验证安装结果：

```bash
agy plugin list
```

安装完成后**新建一个 Antigravity 对话**，即可自动加载 `codex-astra-collab_astra-bridge` MCP 工具、常驻分工规则、`/astra-collab` 技能与 `astra-partner` 子代理。

> **权限建议**：首次触发 `astra_*` MCP 工具时如果弹出确认框，点击 **Always allow**（或在设置中放行 `mcp(codex-astra-collab_astra-bridge/*)`），之后即可实现无感自动协同。

---

## 使用示例

- **自动路由协同**（常驻规则自动生效）：
  > “帮我排查这个任务队列的竞态条件 Bug，并审计一下锁逻辑。”
- **显式双轨并行开发**（`/astra-collab` + `astra-partner`）：
  > “用 `/astra-collab`：让 Astra 在 `src/solver/` 下实现核心求解器并跑通单测，你同步完成前端交互页面。”
- **跨模型对抗 Review**：
  > “让 GPT-6.2 Astra 独立审查我当前未提交的代码改动，重点看并发和安全边界。”
- **零额度健康检查**：
  > “检查一下 GPT-6.2 Astra 的连接状态和可用模型。”

---

## 目录结构

```text
gemini-astra-collab/
├── plugin.json                    # Antigravity 插件清单
├── mcp_config.json                # Stdio MCP 配置（900s 超时，核心工具预加载）
├── scripts/
│   └── codex-astra-mcp.mjs        # 零依赖 Node.js MCP 桥接服务
├── rules/
│   └── AGENTS.md                  # 常驻双模型分工与并发安全规则
├── skills/
│   └── astra-collab/
│       └── SKILL.md               # /astra-collab 协作 SOP 手册
├── agents/
│   └── astra-partner.md           # 后台并行委派子代理
├── assets/
│   └── logo.svg                   # 插件图标
├── LICENSE                        # MIT 开源协议
├── README.md                      # 英文主文档
└── README_ZH.md                   # 中文完整文档
```

---

## 常见问题

- **提示未登录或鉴权失败**：在终端执行 `codex login` 重新授权 ChatGPT 账号，然后调用 `astra_status` 确认状态。
- **`max` / `ultra` 深度推理超时**：缩小单次问题范围、改用 `reasoning_effort: "xhigh"`，或在工具调用中提高 `timeout_seconds`（最高支持 `1800` 秒）。
- **`worktree: true` 报错**：Git Worktree 隔离仅适用于 Git 仓库目录；非 Git 目录请保持 `worktree: false` 并通过 `constraints` 明确文件边界。

---

## 开源协议

[MIT](LICENSE)
