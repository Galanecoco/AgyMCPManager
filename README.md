# AgyMCPManager — 快捷开关 (Quick Toggle)

[中文说明](#中文说明) | [English](#english)

---

<a id="中文说明"></a>

## 中文说明

**AgyMCPManager（插件名：`quick-toggle` / 快捷开关）** 是一个极简、纯中文、**零 Token 占用**的 Antigravity 本地侧边栏插件。它帮助你按「全局 / 指定项目」统一管理 **插件（Plugins）**、**独立 Skill** 与 **独立 MCP 服务** 的启用和关闭，避免在普通对话或无关项目中加载多余工具，保持上下文清爽高效。

> 当前版本：`v1.9.0` · 运行时零 npm 依赖 · 支持深浅色主题自适应

### 核心特性

- **零 Token 占用**：所有 MCP 工具均设置为 `_meta.ui.visibility = ["app"]`，不会向 AI 模型暴露任何工具，插件本身也不包含任何额外的 Skills、Rules、Agents 或 Hooks。
- **按项目独立管理**：
  - 顶部「范围」下拉框支持在 **全局（普通对话默认）** 与本机识别的 **全部 Antigravity 项目** 之间切换。
  - 在某个项目下开启或关闭插件，会直接写入该项目自己的 `.agents/plugins/` 目录，实现“全局默认关闭、项目按需开启”。
  - 全局已启用的项目在项目视图中会显示为**锁定开启状态（带小锁图标）**，防止误关。
- **鼠标点击最高优先级自动跟随**：
  - 点击某个项目（即使项目下没有对话或只有已归档对话），右侧面板会自动切换到该项目。
  - 点击某个对话，面板会自动切换到该对话所属的项目；独立对话则切回全局视图。
  - 不会被后台自动更新的对话时间或无关面板调整抢走焦点。
- **统一汇聚与自动打包**：
  - 自动汇总全局插件、内置插件（如 Swarm）及项目来源插件，并按「插件 / 独立 Skill / 独立 MCP」分区展示。
  - 支持手动点击 **+ 添加** 导入本地插件、单个 Skill 文件或整个 Skill 文件夹（多 Skill 文件夹可自动打包为标准插件）。
  - 支持将多个散装的独立 Skill 一键打包成插件进行统一开关。
- **丝滑视觉与固定顺序**：
  - **固定 A–Z 排序**：英文/数字按 A–Z 自然排序，中文按拼音 A–Z 排序，拨动开关后位置绝不会跳动。
  - **两阶段开关动画**：点击后圆形滑块先平滑位移（`180ms`），到达终点后再利落变色（`80ms`）。
  - **原地更新与首屏预渲染**：切换范围时直接原地更新现有列表与开关状态，避免无谓重绘与闪烁。
  - **Material Design 3 极简界面**：低饱和度鼠尾草绿配色，自动适配深浅色主题，无厚重阴影和硬边框。
- **实时搜索与安全删除**：
  - 内置即时搜索栏（支持按 `Escape` 清空），可同时筛选插件、独立 Skill 与独立 MCP。
  - 支持在面板内通过二次确认弹窗安全删除插件和独立 Skill（自动保护内置插件与本插件自身，防止误删）。
- **无损开关机制**：
  - 独立 Skill 在 `skills/` 与同级 `skills-disabled/` 目录之间无损移动，不删除文件。
  - 独立 MCP 切换配置中的 `disabled` 状态并备份到插件数据目录，完整保留原有 API Key 等配置。
  - 全局插件通过 `agy plugin enable / disable` 切换状态。

### 安装与使用

#### 1. 环境要求

- Windows / macOS / Linux（本机路径选择对话框当前针对 Windows 优化）
- 已安装 **Node.js**（18+ 推荐）
- 已安装 **Antigravity CLI（`agy`）** 并加入系统 `PATH`

#### 2. 本地安装插件

将本仓库中的 `plugin/` 目录安装（或复制到）Antigravity 插件目录：

```powershell
# PowerShell 示例（Windows）
agy plugin install ".\plugin"
```

或者直接复制到本地插件目录：

```powershell
Copy-Item -Path ".\plugin\*" -Destination "$env:USERPROFILE\.gemini\config\plugins\quick-toggle" -Recurse -Force
```

安装完成后，在 Antigravity 左侧边栏或右侧辅助面板（aux_pane）中打开 **快捷开关** 即可使用。

#### 3. 日常使用流程

1. 打开 **快捷开关** 面板。
2. 在顶部 **范围** 下拉框中选择 **全局（普通对话默认）** 或任意具体项目（面板也会根据你的鼠标点击自动切换）。
3. 在搜索框中输入关键词可快速定位插件、独立 Skill 或独立 MCP。
4. 直接拨动右侧开关即可启用或关闭对应项目；全局已开启的项目会锁定在开启状态。
5. 点击 **+ 添加** 可导入本地插件/Skill 或将多 Skill 文件夹自动打包为插件；点击垃圾桶图标可在确认后安全删除自定义插件或独立 Skill。

#### 4. 从源码构建与校验（开发者）

```powershell
# 安装开发依赖（仅构建/测试需要，插件运行时零依赖）
npm install

# 重新构建单文件前端界面 plugin/assets/app.html
npm run build:ui

# 运行全链路自动化校验脚本
npm test

# 运行 Antigravity 官方严格校验
agy plugin validate --strict ".\plugin"
```

### 目录结构

```text
AgyMCPManager/
├── plugin/                  # 可直接安装/部署的标准 Antigravity 插件目录
│   ├── plugin.json          # 插件元信息与版本号
│   ├── mcp_config.json      # 本地 MCP 服务配置
│   ├── bin/server.mjs       # 零依赖 Node.js MCP 服务端
│   └── assets/              # 打包后的单文件界面 app.html 与图标 logo.svg
├── src/                     # 前端源码（app.js / styles.css）
├── scripts/                 # 构建脚本 build-ui.mjs 与验证脚本 validate-plugin.mjs
├── package.json             # 开发依赖与脚本入口
└── README.md                # 中英双语使用说明
```

### 已知说明

- 由于 Antigravity 宿主会为不同对话的右侧辅助面板分配独立的沙箱 iframe，在切换至尚未缓存的对话时，宿主层可能会出现短暂黑屏或加载延迟（插件服务端本身响应时间仅为数毫秒）。使用面板顶部的「范围」下拉框切换项目，或在左侧边栏打开全局 **快捷开关** 视图，可避免宿主重建视图。

---

<a id="english"></a>

## English

**AgyMCPManager (plugin name: `quick-toggle` / 快捷开关)** is a minimal, zero-token-overhead local sidebar plugin for Antigravity. It lets you manage **Plugins**, **standalone Skills**, and **standalone MCP servers** per scope (**Global** vs. **individual Projects**) with a clean Material Design 3 interface—so you only load what you need for each project.

> Current Version: `v1.9.0` · Zero runtime npm dependencies · Adaptive dark/light theme

### Key Features

- **Zero Token Overhead**: Every MCP tool sets `_meta.ui.visibility = ["app"]`. No tools are exposed to AI models, and the plugin itself ships zero extra Skills, Rules, Agents, or Hooks.
- **Per-Project Management**:
  - Switch between **Global (default for standalone conversations)** and any recognized local **Antigravity project** using the top Scope selector.
  - Toggling a plugin inside a project writes directly to that project's `.agents/plugins/` directory, enabling a "disabled globally, enabled per project" workflow.
  - Items already enabled globally appear **locked ON** (with a padlock icon inside the switch thumb) in project views to prevent accidental disabling.
- **Mouse-Click Priority Auto-Follow**:
  - Clicking a project (even with zero or only archived conversations) switches the right pane to that project.
  - Clicking a conversation switches to that conversation's project (or back to Global for standalone chats).
  - Background timestamp updates or unrelated layout saves never steal focus.
- **Unified Catalog & Multi-Skill Bundling**:
  - Consolidates global plugins, built-in plugins (e.g., Swarm), and project-origin plugins alongside standalone Skills and standalone MCP servers.
  - Click **+ 添加** to import local plugins, single Skill files, or folders of Skills (multi-Skill folders can be automatically bundled into a standard plugin).
  - Bundle multiple loose standalone Skills into a single plugin for one-click management.
- **Smooth Motion & Fixed A–Z Order**:
  - **Strict A–Z Sorting**: ASCII/numeric names sort A–Z naturally, followed by Chinese names sorted by Pinyin A–Z. Toggling an item never shifts row positions.
  - **Two-Stage Toggle Animation**: The circular thumb slides smoothly across the track first (`180ms` ease-out), then transitions color after arriving (`80ms` ease).
  - **In-Place DOM Patching & SSR First Paint**: Switching scopes updates existing nodes in place to prevent jarring reloads and preserve animations.
  - **Material Design 3 UI**: Tonal elevation, soft sage-green accents, full dark/light mode adaptation, zero drop shadows, and zero harsh borders.
- **Instant Search & Safe Deletion**:
  - Built-in real-time search bar (`Escape` to clear) filters Plugins, standalone Skills, and standalone MCPs instantly without destroying DOM rows.
  - Delete custom plugins and standalone Skills via an in-app confirmation modal. Built-in plugins and `quick-toggle` itself are protected against accidental removal.
- **Lossless Toggling**:
  - Standalone Skills are moved losslessly between `skills/` and `skills-disabled/` without deleting files.
  - Standalone MCP servers toggle the `disabled` flag with backups stored in plugin data, preserving API keys and environment variables.
  - Global plugins are toggled via `agy plugin enable / disable`.

### Installation & Usage

#### 1. Prerequisites

- Windows / macOS / Linux (native path picker dialogs are currently optimized for Windows)
- **Node.js** (18+ recommended)
- **Antigravity CLI (`agy`)** installed and available in `PATH`

#### 2. Install Locally

Install the `plugin/` directory directly with `agy`:

```powershell
# PowerShell example (Windows)
agy plugin install ".\plugin"
```

Or copy it into your local Antigravity plugins directory:

```powershell
Copy-Item -Path ".\plugin\*" -Destination "$env:USERPROFILE\.gemini\config\plugins\quick-toggle" -Recurse -Force
```

Then open **快捷开关** from the left sidebar or right auxiliary pane (`aux_pane`).

#### 3. Daily Workflow

1. Open the **快捷开关** panel.
2. Select **Global** or any project from the top **范围 (Scope)** dropdown (the right pane also follows your mouse clicks automatically).
3. Use the search bar to quickly filter plugins, standalone Skills, or standalone MCPs.
4. Flip switches to enable or disable items for the active scope. Globally enabled items remain locked ON inside project scopes.
5. Use **+ 添加** to import plugins/Skills or bundle multi-Skill folders; use the trash icon to safely remove custom plugins or standalone Skills after confirmation.

#### 4. Build & Validate from Source (Developers)

```powershell
# Install dev dependencies (only needed for building/testing; plugin runtime has zero dependencies)
npm install

# Rebuild single-file UI bundle plugin/assets/app.html
npm run build:ui

# Run automated validation suite
npm test

# Run strict Antigravity plugin validation
agy plugin validate --strict ".\plugin"
```

### Project Structure

```text
AgyMCPManager/
├── plugin/                  # Ready-to-install Antigravity plugin package
│   ├── plugin.json          # Plugin manifest & version
│   ├── mcp_config.json      # Local MCP server configuration
│   ├── bin/server.mjs       # Zero-dependency Node.js MCP server
│   └── assets/              # Bundled single-file UI (app.html) & icon (logo.svg)
├── src/                     # UI source files (app.js / styles.css)
├── scripts/                 # UI build script & automated validation suite
├── package.json             # Dev dependencies & npm scripts
└── README.md                # Bilingual documentation (ZH / EN)
```

### Known Behavior

- Antigravity Desktop assigns an isolated sandboxed iframe per conversation for right-pane (`aux_pane`) tabs. When switching to a conversation whose iframe is not yet cached, the host may briefly show a dark screen while spawning the frame (even though the plugin server itself responds in a few milliseconds). Switching scopes via the top dropdown or keeping the global left-sidebar view open avoids iframe teardown.
