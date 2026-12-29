import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const PLUGIN_DIR = path.join(ROOT, "plugin");

const ALLOWED_MANIFEST_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

function checkStaticPluginStructure() {
  const manifestPath = path.join(PLUGIN_DIR, "plugin.json");
  assert.ok(fs.existsSync(manifestPath), "plugin.json 必须存在");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  for (const key of Object.keys(manifest)) {
    assert.ok(ALLOWED_MANIFEST_KEYS.has(key), `plugin.json 包含未允许字段: ${key}`);
  }
  assert.equal(manifest.name, "quick-toggle");
  assert.ok(manifest.description && manifest.description.length > 0);

  if (manifest.logo) {
    const logoPath = path.join(PLUGIN_DIR, manifest.logo);
    assert.ok(fs.existsSync(logoPath), `logo 文件缺失: ${manifest.logo}`);
  }

  for (const forbidden of ["skills", "rules", "agents", "hooks.json", "node_modules"]) {
    assert.ok(!fs.existsSync(path.join(PLUGIN_DIR, forbidden)), `插件不应包含 ${forbidden}`);
  }

  const mcpConfigPath = path.join(PLUGIN_DIR, "mcp_config.json");
  assert.ok(fs.existsSync(mcpConfigPath), "mcp_config.json 必须存在");
  const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  assert.ok(mcpConfig.mcpServers && mcpConfig.mcpServers["quick-toggle"]);

  const htmlPath = path.join(PLUGIN_DIR, "assets", "app.html");
  assert.ok(fs.existsSync(htmlPath), "assets/app.html 必须存在");
  const html = fs.readFileSync(htmlPath, "utf8");
  assert.ok(html.length > 500 && Buffer.byteLength(html, "utf8") < 10 * 1024 * 1024);
  assert.ok(!/<script[^>]+src=/i.test(html), "HTML 不得引用外部脚本");
  assert.ok(!/<link[^>]+rel=["']stylesheet["']/i.test(html), "HTML 不得引用外部样式表");
  assert.ok(html.includes("独立 Skill") && html.includes("确认添加"), "HTML 应包含插件与独立 Skill 双分区及手动添加入口");
  console.log("[PASS] 静态插件结构与零依赖校验通过");
}

function createMcpClient(serverPath, args, env) {
  const proc = spawn(process.execPath, [serverPath, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    windowsHide: true,
  });

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;

  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const notify = (method, params = {}) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };

  const close = () => {
    proc.stdin.end();
    proc.kill();
  };

  return { request, notify, close };
}

async function checkRuntimeProtocolAndLosslessToggles() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qt-test-"));
  const dataDir = path.join(tmpDir, "plugin-data");
  const projDir = path.join(tmpDir, "sample-project");
  const skillDir = path.join(projDir, ".agents", "skills", "demo-skill");
  const mcpFile = path.join(projDir, ".agents", "mcp_config.json");
  const importSkillFile = path.join(tmpDir, "imported-note.md");

  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: demo-skill\ndescription: test\n---\n# Demo\n",
    "utf8"
  );
  fs.writeFileSync(importSkillFile, "# Imported Skill Body\nFollow these steps.\n", "utf8");
  fs.writeFileSync(
    mcpFile,
    JSON.stringify(
      {
        mcpServers: {
          "demo-mcp": {
            command: "node",
            args: ["index.js"],
            env: { API_KEY: "sk-secret-preserve-me" },
          },
        },
      },
      null,
      2
    ),
    "utf8"
  );

  const client = createMcpClient(
    path.join(PLUGIN_DIR, "bin", "server.mjs"),
    [`--data-dir=${dataDir}`],
    { ...process.env, ANTIGRAVITY_WORKSPACE: projDir }
  );

  try {
    const initRes = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "validator", version: "1.0.0" },
    });
    assert.equal(initRes.serverInfo.name, "quick-toggle");
    assert.ok(initRes.capabilities.tools);
    assert.ok(initRes.capabilities.resources);
    client.notify("notifications/initialized", {});

    // 校验所有工具均为 app-only（零 token 占用）
    const { tools } = await client.request("tools/list");
    assert.ok(tools.length >= 10);
    for (const t of tools) {
      assert.deepEqual(
        t._meta?.ui?.visibility,
        ["app"],
        `工具 ${t.name} 必须设置 _meta.ui.visibility = ["app"]`
      );
    }

    const openTool = tools.find((t) => t.name === "open_panel");
    assert.ok(openTool, "缺少 open_panel 入口工具");
    assert.equal(openTool._meta.ui.resourceUri, "ui://quick-toggle/app.html");
    const entrypoints = openTool._meta["com.google.antigravity/ui"]?.entrypoints || [];
    const types = entrypoints.map((e) => e.type).sort();
    assert.deepEqual(types, ["aux_pane", "global"], "必须仅注册 aux_pane 和 global 入口");
    console.log("[PASS] MCP 协议、全部 10 个工具零 token 可见性及双入口校验通过");

    // 校验资源读取
    const { resources } = await client.request("resources/list");
    assert.equal(resources.length, 1);
    assert.equal(resources[0].mimeType, "text/html;profile=mcp-app");
    const readRes = await client.request("resources/read", { uri: "ui://quick-toggle/app.html" });
    assert.equal(readRes.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(readRes.contents[0].text.includes("已启用"));
    console.log("[PASS] UI 资源 MIME 与内容校验通过");

    // 校验 open_panel 带有防闪烁版本号与唯一 panelToken
    const openRes = await client.request("tools/call", { name: "open_panel", arguments: {} });
    assert.ok(openRes.structuredContent.panelToken?.startsWith("pt-"), "open_panel 应生成唯一 panelToken");
    assert.equal(openRes.structuredContent.stateVersion, 2);

    // 校验扫描结果（自动识别本机项目 + 默认选中当前项目 + 全机汇聚插件列表）
    const listRes = await client.request("tools/call", { name: "list_items", arguments: {} });
    const state1 = listRes.structuredContent.state;
    assert.ok(Array.isArray(state1.projects) && state1.projects.length >= 1, "应识别到项目列表");
    const currentProj = state1.projects.find((p) => p.name === "sample-project" && p.isCurrent);
    assert.ok(currentProj, "应识别当前工作区项目");
    assert.equal(state1.selectedScope, currentProj.id, "在项目内打开时应默认选中当前项目");
    assert.ok(Array.isArray(state1.plugins), "应返回该项目视图下的本机全部插件列表");
    assert.ok(
      state1.skills.every((s) => s.kind === "standalone"),
      "独立 Skill 列表不应混入插件自带的 Skill"
    );
    assert.ok(
      state1.mcps.every((m) => m.kind === "standalone"),
      "独立 MCP 列表不应混入插件自带的 MCP"
    );
    const demoSkill = state1.skills.find((s) => s.name === "demo-skill" && s.source === "project");
    const demoMcp = state1.mcps.find((m) => m.name === "demo-mcp" && m.source === "project");
    assert.ok(demoSkill && demoSkill.enabled === true && demoSkill.sourceLabel === "当前项目");
    assert.ok(demoMcp && demoMcp.enabled === true && demoMcp.sourceLabel === "当前项目");

    // 校验项目级插件写入 .agents/plugins/ws-<name>/ 与关闭移除
    if (state1.plugins.length > 0) {
      const targetPlugin = state1.plugins[0];
      const enProjPlugin = await client.request("tools/call", {
        name: "toggle_project_plugin",
        arguments: { projectId: currentProj.id, pluginName: targetPlugin.pluginName, enabled: true },
      });
      assert.equal(enProjPlugin.structuredContent.ok, true);
      const wsPluginManifest = path.join(
        projDir,
        ".agents",
        "plugins",
        `ws-${targetPlugin.pluginName}`,
        "plugin.json"
      );
      assert.ok(fs.existsSync(wsPluginManifest), "项目开启插件后应写入 .agents/plugins/ws-<name>/");
      const enabledEntry = enProjPlugin.structuredContent.state.plugins.find(
        (p) => p.pluginName === targetPlugin.pluginName
      );
      assert.equal(enabledEntry.enabled, true);

      const disProjPlugin = await client.request("tools/call", {
        name: "toggle_project_plugin",
        arguments: { projectId: currentProj.id, pluginName: targetPlugin.pluginName, enabled: false },
      });
      assert.equal(disProjPlugin.structuredContent.ok, true);
      assert.ok(!fs.existsSync(wsPluginManifest), "项目关闭插件后应移除项目内副本");
      console.log("[PASS] 项目级 .agents/plugins/ 独立写入与关闭校验通过");
    }

    // 校验独立 Skill 无损关闭与重新开启
    const disSkill = await client.request("tools/call", {
      name: "toggle_skill",
      arguments: { id: demoSkill.id, enabled: false, scope: currentProj.id },
    });
    assert.equal(disSkill.structuredContent.ok, true);
    const disabledPath = path.join(projDir, ".agents", "skills-disabled", "demo-skill", "SKILL.md");
    assert.ok(fs.existsSync(disabledPath), "关闭后目录应移动到 skills-disabled/");
    assert.ok(!fs.existsSync(skillDir), "关闭后原目录应已移走");

    const enSkill = await client.request("tools/call", {
      name: "toggle_skill",
      arguments: { id: demoSkill.id, enabled: true, scope: currentProj.id },
    });
    assert.equal(enSkill.structuredContent.ok, true);
    assert.ok(fs.existsSync(path.join(skillDir, "SKILL.md")), "重新开启后目录应无损移回 skills/");
    console.log("[PASS] 独立 Skill 无损目录迁移校验通过");

    // 校验手动新建独立 Skill 与本地导入独立 Skill
    const createSkillRes = await client.request("tools/call", {
      name: "add_skill",
      arguments: {
        mode: "create",
        name: "custom-created-skill",
        description: "用于单元测试的自定义独立技能",
        content: "# Custom Rule\nDo things cleanly.",
        enableNow: true,
        scope: currentProj.id,
      },
    });
    assert.equal(createSkillRes.structuredContent.ok, true);
    assert.ok(
      fs.existsSync(path.join(projDir, ".agents", "skills", "custom-created-skill", "SKILL.md")),
      "新建独立 Skill 应写入对应目录"
    );

    const importSkillRes = await client.request("tools/call", {
      name: "add_skill",
      arguments: {
        mode: "import",
        sourcePath: `"${importSkillFile}"`,
        enableNow: false,
        scope: currentProj.id,
      },
    });
    assert.equal(importSkillRes.structuredContent.ok, true);
    assert.ok(
      fs.existsSync(path.join(projDir, ".agents", "skills-disabled", "imported-note", "SKILL.md")),
      "导入独立 .md 并设为未启用时应写入 skills-disabled/"
    );
    console.log("[PASS] 手动新建与本地导入独立 Skill 校验通过");

    // 校验独立 MCP 无损关闭与重新开启（保留 API Key）
    const disMcp = await client.request("tools/call", {
      name: "toggle_mcp",
      arguments: { id: demoMcp.id, enabled: false, scope: currentProj.id },
    });
    assert.equal(disMcp.structuredContent.ok, true);
    const afterDisable = JSON.parse(fs.readFileSync(mcpFile, "utf8"));
    assert.equal(afterDisable.mcpServers["demo-mcp"].disabled, true);
    assert.equal(afterDisable.mcpServers["demo-mcp"].env.API_KEY, "sk-secret-preserve-me");
    assert.ok(fs.existsSync(path.join(dataDir, "mcp-backup.json")), "应在 PLUGIN_DATA 留存备份");

    const enMcp = await client.request("tools/call", {
      name: "toggle_mcp",
      arguments: { id: demoMcp.id, enabled: true, scope: currentProj.id },
    });
    assert.equal(enMcp.structuredContent.ok, true);
    const afterEnable = JSON.parse(fs.readFileSync(mcpFile, "utf8"));
    assert.equal(afterEnable.mcpServers["demo-mcp"].disabled, undefined);
    assert.equal(afterEnable.mcpServers["demo-mcp"].env.API_KEY, "sk-secret-preserve-me");
    console.log("[PASS] 独立 MCP 无损开关与密钥保留校验通过");
  } finally {
    client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

checkStaticPluginStructure();
await checkRuntimeProtocolAndLosslessToggles();
console.log("ALL VALIDATIONS PASSED");
