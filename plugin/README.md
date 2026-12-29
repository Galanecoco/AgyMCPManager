# 快捷开关 (quick-toggle)

极简、纯中文、零 Token 占用的 Antigravity 本地侧边栏插件与独立 Skill 开关面板（当前版本：`v1.9.0`）。

A minimal, zero-token-overhead Antigravity local sidebar plugin for managing Plugins, standalone Skills, and standalone MCP servers per scope (Global & per-Project).

## 核心特性 / Key Features

- **零 Token 占用 / Zero Token Overhead**：所有 MCP 工具均设置 `_meta.ui.visibility = ["app"]`，不向 AI 模型暴露任何工具。
- **按项目独立开关 / Per-Project Toggling**：全局与各项目视图统一汇聚，项目开关直接写入 `.agents/plugins/`；全局已开启项在项目视图中锁定为开启状态（带小锁图标）。
- **鼠标点击优先跟随 / Click-Priority Auto-Follow**：点击项目切到该项目（即使无对话或仅归档对话），点击对话切到所属项目或全局。
- **固定 A–Z 排序与两阶段动效 / Fixed A–Z Order & Two-Stage Switch**：固定排序不跳动；滑块先平滑位移 `180ms`，到达终点后再变色 `80ms`。
- **实时搜索与安全删除 / Instant Search & Safe Deletion**：内置实时搜索栏，支持二次确认弹窗安全删除自定义插件与独立 Skill。
- **无损开关与手动导入 / Lossless Toggles & Manual Import**：支持导入本地插件、独立 Skill 及多 Skill 自动打包，独立 Skill 与 MCP 开关均为无损操作。
