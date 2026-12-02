# agy-qq-digest

<div align="center">

**面向 Antigravity 与本地独立运行的零依赖 QQ 群干货雷达 & AI 日报系统**  
*Zero-dependency OneBot v11 QQ group monitor, real-time deal/tech radar, self-healing NapCat diagnostics, and scheduled AI digests.*

[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-0%20Runtime-0ea5e9)](#核心架构设计)
[![Protocol](https://img.shields.io/badge/OneBot-v11%20WS%20%2F%20HTTP-6366f1)](#2-分钟接入-onebot-v11napcat--llonebot--lagrange)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b.svg)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/Jianlai8868999/agy-qq-digest/ci.yml?label=CI)](.github/workflows/ci.yml)

[快速开始](#-快速开始) · [系统架构](#-核心架构设计) · [自愈诊断](#-自愈诊断与防投毒架构) · [护眼光学主题](#-护眼光学驾驶舱) · [安全与隐私](#-安全与隐私边界) · [常见问题](#-常见问题排查)

</div>

---

## ✨ 为什么做 `agy-qq-digest`？

技术交流群、薅羊毛群每天产出数千条消息，其中 80% 是重复刷屏、表情包与水群闲聊，真正高价值的**限免活动、内测资格、神价线报、开源项目链接**极易被淹没。

`agy-qq-digest` 以 **纯原生 Node.js 24+** 构建（`node:sqlite` + 原生 `WebSocket` / `fetch` / `http`，**零第三方 npm 运行时依赖**），为你提供：

- **📰 4 段式智能群聊日报**：支持固定分钟周期或每日定点自动总结，也支持侧栏手动指定回溯窗口（`增量` / `3h` / `6h` / `12h` / `24h`）；自动过滤水群复读噪音后，严格按以下结构输出 Markdown 日报（支持长对话分段 Map-Reduce 提炼、星标置顶与 `.md` 离线导出）：
  1. `### 🎁 羊毛与福利`（原样保留真实价格、门槛与链接，无则诚实留空）
  2. `### 💡 高价值干货与工具`（开源仓库、文档教程、工具链与实测结论）
  3. `### 💬 群友吹水与热聊速览`（即使暂无羊毛或干货，也按话题精炼群友吃瓜与讨论脉络）
  4. `### ⏭️ 统计与噪音过滤`（真实消息数、发言人数、命中信号与过滤噪音条数）
- **🎯 实时羊毛与干货雷达**：内置可定制关键词引擎与高价值外链识别（自动剔除 QQ 内置图床与纯媒体 URL），命中消息实时入流、附带彩色分类标签芯片，支持全文检索、星标置顶与一键复制线报。
- **💬 严格群聊白名单管理**：一键从 OneBot 同步群列表并搜索勾选，支持单群独立启停、备注名覆写、一键补录最近 80 条（建连自动增量补录最多 200 条）历史消息。
- **🩺 NapCat 自愈诊断与抗休眠重连**：全链路侦测 `NapCat 离线 / 快捷登录就绪 / 票据失效待扫码 / 手机待确认 / OneBot 通道待握手` 5 种状态，支持内联扫码、3 次有界退避快捷登录守护、WebSocket 95s 心跳看门狗 + 时钟跳变休眠唤醒探针，以及防 `ELECTRON_RUN_AS_NODE` 环境变量投毒清洗。
- **🎨 护眼光学驾驶舱（Optical Sanctuary）**：专为长时间高频阅读打造 **暗曜（Obsidian）/ 松烟（Pine）/ 宣纸（Paper）** 三款防眩光低蓝光主题 + **`100% / 112% / 126%`** 三档无级护眼字号缩放，全部使用矢量 SVG 图标，零刺眼纯白/纯黑。
- **🚀 双模运行**：既可作为 **Antigravity IDE Sidecar 侧栏插件**（含可选 MCP App 面板），也可通过 **`--standalone` 独立 Web 模式**在任意系统（Windows / macOS / Linux）直接用浏览器访问！

---

## 🧭 核心架构设计

```mermaid
flowchart LR
    subgraph Client["OneBot v11 协议端"]
        OB["NapCatQQ / LLOneBot / Lagrange"]
        WebUI["NapCat WebUI API (可选自愈)"]
    end

    subgraph Core["agy-qq-digest (Node.js 24 零依赖核心)"]
        direction TB
        OneBotMod["onebot.mjs\n正向WS / 反向WS / HTTP补录\n95s 心跳看门狗 + 400ms 快连探针"]
        Bridge["napcat-bridge.mjs + qr-svg.mjs\n凭证内存缓存 / 限流熔断\nSVG 二维码兜底 & 净环境拉起"]
        Store["store.mjs\nnode:sqlite (WAL 模式)\n群消息去重 / 检索 / 自动清理"]
        Summarizer["summarizer.mjs\n超长分片 Map-Reduce\nOpenAI 兼容接口定时日报"]
    end

    subgraph UI["交互入口"]
        Sidecar["Antigravity Sidecar 侧栏\n(X-Sidecar-Token 鉴权)"]
        Standalone["独立 Web 控制台\n(--standalone · 127.0.0.1 + CSRF)"]
    end

    OB <-->|"WS :3001 / 反向 :3011\nHTTP :3000"| OneBotMod
    WebUI <-->|"Bearer Credential (内存态)"| Bridge
    OneBotMod -->|"仅白名单启用群落库"| Store
    Store <--> Summarizer
    Summarizer -->|"POST /chat/completions"| LLM["OpenAI / 本地兼容网关"]
    Core <-->|"POST /api/*"| Sidecar
    Core <-->|"POST /api/* + CSRF校验"| Standalone
```

### 目录结构

```text
agy-qq-digest/
├── plugin.json                         # Antigravity 插件清单与推荐提示词
├── mcp_config.json                     # 可选 MCP App 服务配置
├── package.json                        # Node >= 24 ESM 工程配置（零第三方依赖）
├── settings.example.json               # 脱敏配置模板（含 OneBot / NapCat / LLM / 定时）
├── .env.example                        # 环境变量覆盖示例
├── assets/logo.svg                     # 插件矢量图标
├── sidecars/qq_digest/
│   ├── sidecar.json                    # Sidecar 启动描述（Aux Pane 入口）
│   ├── server.mjs                      # HTTP / Sidecar / Standalone 运行时与配置管理
│   ├── onebot.mjs                      # OneBot v11 客户端/反向服务端/CQ解析/心跳看门狗
│   ├── napcat-bridge.mjs               # NapCat WebUI 诊断、二维码、快捷登录守护与安全拉起
│   ├── qr-svg.mjs                      # 零依赖 ISO 18004 QR Code SVG 本地兜底渲染器
│   ├── store.mjs                       # node:sqlite WAL 持久化存储引擎
│   ├── summarizer.mjs                  # 定时调度器与 OpenAI 兼容模型 Map-Reduce 汇总器
│   └── index.html                      # Optical Sanctuary 三主题单页控制面板
├── mcp/
│   ├── mcp-server.mjs                  # Antigravity MCP App 桥接（可选动态加载，无外部强耦合）
│   └── dist/app.html                   # 预编译单文件 MCP App UI
├── skills/qq-digest/SKILL.md           # Agent 交互式唤起 Skill
├── scripts/
│   ├── NapCat-AutoStart.example.vbs    # Windows 隔离 NapCat 静默自启参数化模板（三门禁探针）
│   ├── check-syntax.mjs                # 语法与 HTML 内联脚本校验
│   └── check-privacy.mjs               # 零隐私/密钥/硬编码门禁扫描
└── tests/                              # node:test 自动化测试套件（5 套用例，全临时目录隔离）
```

---

## ⚡ 快速开始

### 环境要求

- **Node.js `>= 24.0.0`**（原生使用内置 `node:sqlite`，无需 Python / C++ 编译环境或 `npm install`）
- 任意支持 **OneBot v11** 的协议端：**NapCatQQ**（推荐）、LLOneBot 或 Lagrange.OneBot
- 任意 **OpenAI 兼容接口**（OpenAI、DeepSeek、本地 Ollama / vLLM / OneAPI / Magpie 等）

### 方式一：独立 Web 模式（Windows / macOS / Linux 通用，1 分钟启动）

```bash
git clone https://github.com/Jianlai8868999/agy-qq-digest.git
cd agy-qq-digest

# 运行语法、隐私与全量测试自检（Ubuntu & Windows CI 门禁）
npm run ci

# 启动独立 Web 控制台（默认监听 127.0.0.1:3948）
npm start
# 或自定义端口与数据目录：
node sidecars/qq_digest/server.mjs --standalone --port 3948 --data-dir ./tmp-dev-data
```

启动后打开浏览器访问 `http://127.0.0.1:3948/`，在 **连接与模型** 标签页填入 OneBot 与模型配置即可使用。

### 方式二：作为 Antigravity IDE / App 插件安装

> 提示：本插件目前尚未提交至 Antigravity 官方内置 Marketplace 商店，因此客户端搜索栏暂不会列出；请直接使用以下任一官方支持方式从 GitHub 安装：

1. **方案 A（推荐 · Antigravity CLI 一键从 GitHub 直装）**：
   ```bash
   agy plugin install https://github.com/Jianlai8868999/agy-qq-digest
   agy plugin list
   ```
2. **方案 B（手动克隆 · 桌面 App / IDE 通用）**：
   将仓库克隆到 Antigravity 全局插件目录 `~/.gemini/config/plugins/agy-qq-digest/`：
   - **Windows (PowerShell)**：
     ```powershell
     git clone https://github.com/Jianlai8868999/agy-qq-digest.git "$env:USERPROFILE\.gemini\config\plugins\agy-qq-digest"
     ```
   - **macOS / Linux**：
     ```bash
     git clone https://github.com/Jianlai8868999/agy-qq-digest.git ~/.gemini/config/plugins/agy-qq-digest
     ```
3. **启用面板**：安装后重启或在 Antigravity 右侧辅助栏（Aux Pane）点击 **`+`** → 选择 **`agy-qq-digest`**，也可在对话中通过 `qq-digest` Skill 唤起面板 `[QQ 群干货雷达](sidecar://agy-qq-digest/qq_digest/)`。

---

## 🔌 2 分钟接入 OneBot v11（NapCat / LLOneBot / Lagrange）

> **风控提示**：强烈建议优先使用 **QQ 小号** 登录协议端并加入需要追踪的群聊；本插件仅做被动收信与历史拉取，**绝不向任何群聊或好友主动发送消息**，最大程度降低账号风控风险。

1. **配置协议端（任选其一）**
   - **NapCatQQ**：在 WebUI「网络配置」中：
     - 新建 **Websocket 服务器（正向 WS）**，端口设为 `3001`（推荐设置 Access Token）；
     - 新建 **HTTP 服务器**，端口设为 `3000`（用于同步群列表与补录历史消息）；
     - *可选*：若使用本插件的 NapCat 自愈面板（状态诊断 / 内联扫码 / 快捷登录），可在「连接与模型 → OneBot v11 低频连接抽屉」填入 `webuiUrl`（默认 `http://127.0.0.1:6099/webui`）或 `webui.json` 路径，亦可通过环境变量 `NAPCAT_WEBUI_URL` / `NAPCAT_WEBUI_CONFIG_PATH` / `NAPCAT_WEBUI_TOKEN` 指定。
   - **LLOneBot**：开启正向 WebSocket 服务（`3001`）与 HTTP 服务（`3000`）。
   - **Lagrange.OneBot**：在 `appsettings.json` 的 `Implementations` 中配置 `ForwardWebSocket`（`Port: 3001`）与 `Http`（`Port: 3000`）。
   - **反向 WebSocket（可选）**：若你的协议端运行在容器/内网环境不方便被连接，可在插件「连接与模型」开启 **反向 WebSocket 服务端**（默认 `ws://127.0.0.1:3011/onebot/v11/ws`，仅绑回环地址）。
2. **添加白名单群聊**
   - 切到 **指定群聊** → 点击 **「从 OneBot 同步群列表」** 搜索并添加群聊，或手动输入纯数字群号。
   - 点击 **「补录最近 80 条」** 验证历史拉取与羊毛关键词匹配。
3. **配置摘要模型**
   - 切到 **连接与模型** → 填写任意 OpenAI 兼容接口 `Base URL`、`API Key` 与 `Model` 名称（支持 OpenAI、DeepSeek、Ollama、vLLM、OneAPI 等标准接口；若本机部署了兼容本地网关如 Magpie，可点击便捷探测按钮自动读取 `~/.config/magpie/gateway.json` 地址），点击 **「测试模型」** 通过后保存。

---

## 🩺 自愈诊断与防投毒架构

为了解决跨网络切换、笔记本睡眠唤醒（Modern Standby）、Electron 宿主环境变量污染导致的断联与假死问题，`agy-qq-digest` 内置了多层工业级自愈机制：

1. **抗宿主环境投毒（Anti-`ELECTRON_RUN_AS_NODE`）**：
   - 从 Electron/IDE 宿主拉起本地启动脚本时，自动剥离 `ELECTRON_RUN_AS_NODE`、`NODE_OPTIONS`、`ANTIGRAVITY_*`、`NAPCAT_FORCE_NODE_PROCESS` 等环境变量，防止注入式协议端误退化为普通桌面客户端并产生僵尸进程死锁。
   - 拉起后持续真实探测 WebUI 端口监听状态，拒绝「盲返启动成功」，并在超时或僵尸态时提示/执行 `/restart` 清理重建。
2. **有界快捷登录守护与防限流**：
   - 登录凭证（`Credential`）在服务端内存缓存 45 分钟（Single-flight 并发去重），遇鉴权失效自动冷却防打爆 NapCat 登录限流器；
   - 仅当目标账号在 NapCat 有效快捷登录列表中时按 `30s → 60s → 120s` 最多尝试 3 次；一旦检测到「登录态已失效 / 票据过期」立即熔断为 `halted_ticket_expired` 并引导内联扫码，绝不空转刷码。
3. **二维码防过期诈尸 & 本地兜底**：
   - 严格校验本地 `cache/qrcode.png` 文件修改时间与刷新时间戳，禁止在刷新失败时回显陈旧二维码图片；当端口在线且接口返回 `qrcodeurl` 时支持纯本地生成 SVG 二维码兜底展示。
4. **OneBot 心跳看门狗与时钟跳变唤醒**：
   - 每 30 秒巡检连接活跃度，超过 95 秒无事件（或检测到系统休眠唤醒导致的时钟大跨度跳变）立即发送 `get_status` 心跳探针，3 秒无响应即主动断开并启动 `400ms` 快速 TCP 探针重连，避免半开 TCP 连接假在线。
5. **Windows 静默自启参数化模板（可选）**：
   - 仓库内提供脱敏版 [`scripts/NapCat-AutoStart.example.vbs`](scripts/NapCat-AutoStart.example.vbs)，内置「物理网卡（排除虚拟/TUN 网卡） + Windows NCSI 外网态 + WAN ICMP」三门禁网络就绪探针、防环境变量污染清洗与僵尸自愈逻辑。复制为本地脚本并填入你自己的小号 UIN 与目录即可使用（已被 `.gitignore` 严格忽略，不会误提交个人配置）。

---

## 🎨 护眼光学驾驶舱

| 主题 | 适用场景 | 色彩策略 |
| :--- | :--- | :--- |
| **暗曜 · Obsidian** | 夜间 / 常规深色工作区 | 暖灰炭底 `#111318` + 柔米白字 `#EDEAE2` + 翡翠青点缀，拒绝死黑高对比眩光 |
| **松烟 · Pine** | 长时间代码/资讯深阅读 | 深林青灰 `#0E1614` + 低蓝光柔白 `#E9F1EC`，缓解夜间视觉疲劳 |
| **宣纸 · Paper** | 日间强光 / 纸质阅读感 | 暖米宣纸 `#F5F2EA` + 墨灰正文 `#1A1D24`，告别纯白 `#FFFFFF` 刺眼 |

支持 **`100%` / `112%` / `126%`** 三档全局字号即时切换（持久化至 `localStorage`），并确保窄侧栏下所有卡片、代码块、二维码抽屉自动折行无横向滚动条。

---

## 🔒 安全与隐私边界

详见 [SECURITY.md](SECURITY.md)。核心承诺如下：

- **白名单入库**：仅写入已在控制台启用的群消息；未监控群聊与所有私聊消息在内存入口即被丢弃。
- **密钥零回传**：`settings.json` 使用 `0o600` 原子写入；`/api/state` 永远只返回 `hasAccessToken` / `hasApiKey` / `hasWebuiToken` 布尔标志，所有报错日志与 WebUI URL 自动剥离 Token 与 Credential。
- **回环网络隔离**：默认仅绑定 `127.0.0.1`；反向 WebSocket 使用 `crypto.timingSafeEqual` 校验 Token；独立 Web 模式启用 Origin 同源校验与每会话 CSRF Token 防护。
- **自动数据清理**：支持按配置天数（默认 14 天）在定时任务与启动时自动清理过期原始群消息。

---

## 🛠️ 环境变量说明

可通过环境变量覆盖默认配置（优先级高于内置默认值，具体配置示例见 [`.env.example`](.env.example)）：

| 变量名 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `AGY_QQ_DIGEST_DATA_DIR` | 持久化数据目录（存放 `settings.json` 与 `messages.db`） | `~/.gemini/config/agy-qq-digest` |
| `PORT` / `--port` | `--standalone` 独立 Web 服务监听端口 | `3948` |
| `HOST` / `--host` | `--standalone` 绑定主机（仅限回环地址） | `127.0.0.1` |
| `NAPCAT_HOME` | NapCat 安装根目录（用于自动探测 `webui.json` 与二维码缓存） | 自动探测（无硬编码） |
| `NAPCAT_WEBUI_URL` | NapCat WebUI 地址（Linux / Docker / 远程端口转发适用） | `http://127.0.0.1:6099/webui` |
| `NAPCAT_WEBUI_CONFIG_PATH` | `webui.json` 完整路径覆盖（亦兼容 `NAPCAT_WEBUI_CONFIG`） | 自动探测 |
| `NAPCAT_WEBUI_TOKEN` | WebUI 访问 Token 覆盖（无需读写本地 `webui.json` 时可用） | `""` |
| `NAPCAT_AUTOSTART_SCRIPT_PATH` | 自定义本地启动脚本路径（亦兼容 `NAPCAT_AUTOSTART_SCRIPT`） | 自动探测 |
| `NAPCAT_QRCODE_PNG_PATH` | 自定义本地二维码 PNG 缓存路径 | 自动探测 |
| `NAPCAT_TARGET_UIN` | 默认显示与快捷登录的目标 QQ 小号 UIN | `""` |

---

## ❓ 常见问题排查

1. **点击「一键启动 NapCat」后面板长期停在离线，但任务管理器多出了普通 QQ 窗口？**
   - 说明启动子进程继承了宿主的 `ELECTRON_RUN_AS_NODE=1`。请升级至最新版 `agy-qq-digest`（已在 `napcat-bridge.mjs` 彻底剥离该环境变量），若使用自启 VBS 脚本请同步参考 `scripts/NapCat-AutoStart.example.vbs` 的环境清洗与僵尸恢复逻辑，并关闭残留的异常 QQ 进程后重试。
2. **扫码后面板状态已显示已登录，但 OneBot 仍提示未连接？**
   - 检查协议端是否同时启用了 **正向 WebSocket (`3001`)** 与 **HTTP (`3000`)**，以及两端 `Access Token` 是否一致；本插件已修复扫码完成瞬间的快速探针竞争问题，通常 1~3 秒内即可自动握手并补录最近 200 条消息。
3. **测试模型报 `401` 或空响应？**
   - 确认 `Base URL` 是否包含 `/v1` 或完整的 `/chat/completions`（插件会自动规范化拼接），若模型为推理模型（带 `<think>` 标签），`summarizer.mjs` 会自动剥离思维链块后提取正文。
4. **如何运行本地完整校验与单测？**
   ```bash
   npm run ci
   ```

---

## 🤝 参与贡献

欢迎提交 Issue 或 Pull Request！提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 并确保本地通过 `npm run ci`（包含语法检查、隐私零泄露扫描与全量单元测试）。

## 📄 开源协议

基于 [MIT License](LICENSE) 开源。
