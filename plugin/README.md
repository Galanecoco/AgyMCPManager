# 快捷开关（quick-toggle）

极简、纯中文、零 token 占用的 Antigravity 本地侧边栏插件，用于快速查看与无损切换本地及已安装插件的 Skills 与 MCP。

## 特性

- **零 token 占用**：所有工具均声明 `_meta.ui.visibility = ["app"]`，不向 AI 模型暴露任何工具，不包含额外 Skills 或 Rules。
- **极简界面**：仅提供左侧边栏与右侧辅助面板入口，自动适配深浅色主题。
- **无损切换**：
  - 独立 Skill 在 `skills/` 与同级 `skills-disabled/` 之间移动目录，绝不删除文件。
  - 独立 MCP 仅切换 `mcp_config.json` 中的 `disabled` 字段，完整保留原有配置与 API Key，并在插件数据目录留存备份。
  - 插件自带项调用 `agy plugin enable/disable` 切换插件状态。
