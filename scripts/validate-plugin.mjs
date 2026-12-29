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
  assert.ok(html.includes("独立 Skill") && html.includes("确认添加") && html.includes("打包为插件"), "HTML 应包含插件与独立 Skill 双分区、手动添加及一键打包入口");
  assert.ok(html.includes("search-input") && html.includes("搜索插件或独立 Skill"), "HTML 应包含搜索栏");
  assert.ok(!html.includes("global-pill-btn"), "HTML 应已移除全局启用按钮");
  assert.ok(
    html.includes("transform 180ms ease-out 0ms") && html.includes("background-color 80ms ease 180ms"),
    "开关 CSS 必须实现两阶段动效（180ms ease-out 先滑动，延迟 180ms 后 80ms 变色）"
  );
  assert.ok(!html.includes("is-booting"), "HTML 不应再使用 opacity:0 黑屏遮罩");
  console.log("[PASS] 静态插件结构与零依赖校验通过");
}

function createMcpClient(serverPath, args, env, cwd) {
  const proc = spawn(process.execPath, [serverPath, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    cwd,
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

  const close = () =>
    new Promise((resolve) => {
      if (proc.exitCode !== null) {
        resolve();
        return;
      }
      proc.once("exit", () => resolve());
      proc.stdin.end();
      proc.kill();
    });

  return { request, notify, close };
}

async function checkRuntimeProtocolAndLosslessToggles() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qt-test-"));
  const fakeHome = path.join(tmpDir, "home");
  const dataDir = path.join(tmpDir, "plugin-data");
  const projDir = path.join(tmpDir, "sample-project");
  const skillDir = path.join(projDir, ".agents", "skills", "demo-skill");
  const mcpFile = path.join(projDir, ".agents", "mcp_config.json");
  const importSkillFile = path.join(tmpDir, "imported-note.md");
  const multiSkillPackDir = path.join(tmpDir, "multi-skill-pack");
  const mockAgyScript = path.join(tmpDir, "mock-agy.mjs");

  // 准备隔离的 mock agy 脚本，用于在临时 fakeHome 中安全模拟 agy plugin enable/disable
  fs.writeFileSync(
    mockAgyScript,
    `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const cfgPath = path.join(process.env.USERPROFILE || process.env.HOME, ".gemini", "config", "config.json");
let doc = {};
if (fs.existsSync(cfgPath)) {
  try { doc = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch {}
}
if (!doc.plugins || typeof doc.plugins !== "object") doc.plugins = {};
if (args[0] === "plugin" && (args[1] === "enable" || args[1] === "disable") && args[2]) {
  const name = args[2];
  doc.plugins[name] = { ...(doc.plugins[name] || {}), enabled: args[1] === "enable" };
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(doc, null, 2), "utf8");
}
process.exit(0);
`,
    "utf8"
  );

  // 准备隔离的测试插件库（含 alpha-plugin 未启用 + zeta-plugin 启用，验证严格 A-Z 排序不随开关跳动）
  const alphaPluginDir = path.join(fakeHome, ".gemini", "config", "plugins", "alpha-plugin");
  fs.mkdirSync(path.join(alphaPluginDir, "skills", "alpha-s1"), { recursive: true });
  fs.writeFileSync(
    path.join(alphaPluginDir, "plugin.json"),
    JSON.stringify({ name: "alpha-plugin", description: "alpha", disabled: true }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(alphaPluginDir, "skills", "alpha-s1", "SKILL.md"),
    "---\nname: alpha-s1\ndescription: alpha\n---\n# Alpha\n",
    "utf8"
  );

  const seedPluginDir = path.join(fakeHome, ".gemini", "config", "plugins", "zeta-plugin");
  fs.mkdirSync(path.join(seedPluginDir, "skills", "seed-s1"), { recursive: true });
  fs.writeFileSync(
    path.join(seedPluginDir, "plugin.json"),
    JSON.stringify({ name: "zeta-plugin", description: "zeta", disabled: true }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(seedPluginDir, "skills", "seed-s1", "SKILL.md"),
    "---\nname: seed-s1\ndescription: seed\n---\n# Seed\n",
    "utf8"
  );

  // 准备嵌套多 Skill 文件夹用于测试递归自动打包导入
  fs.mkdirSync(path.join(multiSkillPackDir, ".agents", "skills", "alpha-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(multiSkillPackDir, ".agents", "skills", "alpha-skill", "SKILL.md"),
    "---\nname: alpha-skill\ndescription: alpha\n---\n# Alpha\n",
    "utf8"
  );
  fs.mkdirSync(path.join(multiSkillPackDir, "nested", "group", "beta-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(multiSkillPackDir, "nested", "group", "beta-skill", "SKILL.md"),
    "---\nname: beta-skill\ndescription: beta\n---\n# Beta\n",
    "utf8"
  );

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
    {
      ...process.env,
      USERPROFILE: fakeHome,
      HOME: fakeHome,
      ANTIGRAVITY_WORKSPACE: projDir,
      QUICK_TOGGLE_AGY_MOCK_SCRIPT: mockAgyScript,
    },
    projDir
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
    assert.ok(tools.length >= 14, "应包含全部 14 个工具（含 delete_plugin 与 delete_skill）");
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
    console.log(`[PASS] MCP 协议、全部 ${tools.length} 个工具零 token 可见性及双入口校验通过`);

    // 校验资源读取与首帧 SSR 预渲染直出（零空骨架、零黑屏占位）
    const { resources } = await client.request("resources/list");
    assert.equal(resources.length, 1);
    assert.equal(resources[0].mimeType, "text/html;profile=mcp-app");
    const readRes = await client.request("resources/read", { uri: "ui://quick-toggle/app.html" });
    const ssrHtml = readRes.contents[0].text;
    assert.equal(readRes.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(ssrHtml.includes("已启用") && ssrHtml.includes("alpha-plugin") && ssrHtml.includes("zeta-plugin") && ssrHtml.includes("demo-skill"));
    assert.ok(!ssrHtml.includes("global-pill-btn"), "项目视图不应再渲染全局启用按钮");
    assert.ok(ssrHtml.includes("search-input") && ssrHtml.includes("data-key=") && ssrHtml.includes("delete-btn") && ssrHtml.includes("confirm-modal"), "SSR 应包含搜索框、稳定 rowKey、删除按钮与确认弹窗");
    assert.ok(!ssrHtml.includes("<!--QT_SSR_"), "SSR 渲染后不应残留未替换占位符");
    console.log("[PASS] UI 资源 MIME、搜索栏、移除全局按钮与首帧 SSR 预渲染校验通过");

    // 校验 open_panel 带有防闪烁版本号与唯一 panelToken
    const openRes = await client.request("tools/call", { name: "open_panel", arguments: {} });
    assert.ok(openRes.structuredContent.panelToken?.startsWith("pt-"), "open_panel 应生成唯一 panelToken");
    assert.equal(openRes.structuredContent.stateVersion, 3);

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

    // 校验宿主主题缓存同步到 SSR HTML（零背景色跳变）
    await client.request("tools/call", {
      name: "list_items",
      arguments: {
        scope: currentProj.id,
        hostTheme: "dark",
        hostVars: { "--color-background-primary": "#121512" },
      },
    });
    const themedSsr = (await client.request("resources/read", { uri: "ui://quick-toggle/app.html" })).contents[0].text;
    assert.ok(
      themedSsr.includes('data-theme="dark"') && themedSsr.includes("--color-background-primary:#121512"),
      "服务端应将宿主主题变量直出到首帧 SSR HTML，避免挂载变色闪烁"
    );

    // 校验严格 A-Z 固定排序：即便开启排名靠后的 zeta-plugin，alpha-plugin 仍稳居其上方，且跨范围 rowKey 一致
    const globalState = (
      await client.request("tools/call", { name: "list_items", arguments: { scope: "global" } })
    ).structuredContent.state;
    const globalAlpha = globalState.plugins.find((p) => p.pluginName === "alpha-plugin");
    const projAlpha = state1.plugins.find((p) => p.pluginName === "alpha-plugin");
    assert.equal(globalAlpha.rowKey, projAlpha.rowKey, "同一插件在全局与项目视图下的 rowKey 必须一致以支持原位平滑过渡");

    // 校验跨范围 SSR（上次是 global，这次 resources/read 是 sample-project）自动开启 __QT_ANIMATE_SSR__=true
    const crossScopeSsr = (await client.request("resources/read", { uri: "ui://quick-toggle/app.html" })).contents[0].text;
    assert.ok(
      crossScopeSsr.includes("window.__QT_ANIMATE_SSR__=true"),
      "跨范围重载 SSR 时应启用首帧到次帧的两阶段开关平滑过渡"
    );

    const enZeta = await client.request("tools/call", {
      name: "toggle_project_plugin",
      arguments: { projectId: currentProj.id, pluginName: "zeta-plugin", enabled: true },
    });
    assert.equal(enZeta.structuredContent.ok, true);
    const namesAfterEnableZeta = enZeta.structuredContent.state.plugins.map((p) => p.pluginName);
    assert.ok(
      namesAfterEnableZeta.indexOf("alpha-plugin") < namesAfterEnableZeta.indexOf("zeta-plugin"),
      "开启 zeta-plugin 后顺序不得跳动，alpha-plugin 仍应按 A-Z 排在 zeta-plugin 之前"
    );
    const wsPluginManifest = path.join(projDir, ".agents", "plugins", "ws-zeta-plugin", "plugin.json");
    assert.ok(fs.existsSync(wsPluginManifest), "项目开启插件后应写入 .agents/plugins/ws-<name>/");

    const disZeta = await client.request("tools/call", {
      name: "toggle_project_plugin",
      arguments: { projectId: currentProj.id, pluginName: "zeta-plugin", enabled: false },
    });
    assert.equal(disZeta.structuredContent.ok, true);
    assert.ok(!fs.existsSync(wsPluginManifest), "项目关闭插件后应移除项目内副本");
    console.log("[PASS] 固定 A-Z 排序、跨范围稳定 rowKey、宿主主题 SSR 缓存及项目插件写入校验通过");

    // 校验：插件已在项目下开启时，再开启全局生效，应自动清理项目副本，确保只生效全局这一份
    const enZetaProjAgain = await client.request("tools/call", {
      name: "toggle_project_plugin",
      arguments: { projectId: currentProj.id, pluginName: "zeta-plugin", enabled: true },
    });
    assert.equal(enZetaProjAgain.structuredContent.ok, true);
    assert.ok(fs.existsSync(wsPluginManifest), "前置条件：项目内应存在 ws-zeta-plugin 副本");

    const enZetaGlobal = await client.request("tools/call", {
      name: "toggle_plugin",
      arguments: { pluginName: "zeta-plugin", enabled: true, scope: "global" },
    });
    assert.equal(enZetaGlobal.structuredContent.ok, true);
    assert.ok(
      !fs.existsSync(path.join(projDir, ".agents", "plugins", "ws-zeta-plugin")),
      "开启全局生效后，应自动清理项目内的 ws-zeta-plugin 副本，避免重复生效两份"
    );
    const projStateAfterGlobal = (
      await client.request("tools/call", { name: "list_items", arguments: { scope: currentProj.id } })
    ).structuredContent.state;
    const zetaInProj = projStateAfterGlobal.plugins.find((p) => p.pluginName === "zeta-plugin");
    assert.equal(zetaInProj.globalEnabled, true, "项目视图下应标记为全局已启用");
    assert.equal(zetaInProj.enabled, false, "项目目录本身不应再残留重复开启副本");

    // 校验反向防护：全局已生效时，再次在项目侧请求开启，不得重新复制项目副本
    const dupProjEnable = await client.request("tools/call", {
      name: "toggle_project_plugin",
      arguments: { projectId: currentProj.id, pluginName: "zeta-plugin", enabled: true },
    });
    assert.equal(dupProjEnable.structuredContent.ok, true);
    assert.ok(
      !fs.existsSync(path.join(projDir, ".agents", "plugins", "ws-zeta-plugin")),
      "全局已生效时，项目侧不得再创建重复副本"
    );

    // 还原全局关闭状态，并回到项目视图不影响后续断言
    const disZetaGlobal = await client.request("tools/call", {
      name: "toggle_plugin",
      arguments: { pluginName: "zeta-plugin", enabled: false, returnScope: currentProj.id },
    });
    assert.equal(disZetaGlobal.structuredContent.ok, true);
    console.log("[PASS] 全局生效自动清理项目重复副本及防重复双开校验通过");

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

    // 校验独立 Skill 一键全局开启 / 关闭（保持停留在项目视图）
    const globOnSkill = await client.request("tools/call", {
      name: "toggle_global_skill",
      arguments: { dirName: "demo-skill", enabled: true, scope: currentProj.id },
    });
    assert.equal(globOnSkill.structuredContent.ok, true);
    assert.equal(globOnSkill.structuredContent.state.selectedScope, currentProj.id);
    assert.ok(
      fs.existsSync(path.join(fakeHome, ".gemini", "config", "skills", "demo-skill", "SKILL.md")),
      "一键全局开启独立 Skill 后应同步写入全局 skills 目录"
    );
    const globDemoSkill = globOnSkill.structuredContent.state.skills.find((s) => s.dirName === "demo-skill");
    assert.equal(globDemoSkill.globalEnabled, true);

    // 校验已全局开启后，项目视图 SSR 直接把开关锁死在开启态且不再出现“全局已开”文字
    const lockedRead = await client.request("resources/read", { uri: "ui://quick-toggle/app.html" });
    const lockedHtml = lockedRead.contents[0].text;
    assert.ok(!lockedHtml.includes("全局已开"), "不应显示「全局已开」文字提示");
    assert.ok(lockedHtml.includes("toggle-switch is-locked") && lockedHtml.includes("toggle-lock-icon"), "全局已开启条目应将开关锁定在开启状态并显示锁图标");

    const globOffSkill = await client.request("tools/call", {
      name: "toggle_global_skill",
      arguments: { dirName: "demo-skill", enabled: false, scope: currentProj.id },
    });
    assert.equal(globOffSkill.structuredContent.ok, true);
    assert.ok(
      fs.existsSync(path.join(fakeHome, ".gemini", "config", "skills-disabled", "demo-skill", "SKILL.md")),
      "关闭全局独立 Skill 后应无损移至全局 skills-disabled/"
    );
    console.log("[PASS] 独立 Skill 一键全局开启与无损关闭校验通过");

    // 校验嵌套多 Skill 文件夹自动递归整合打包为单个插件
    const importMultiRes = await client.request("tools/call", {
      name: "add_plugin",
      arguments: {
        mode: "import",
        sourcePath: multiSkillPackDir,
        name: "nested-pack",
        enableNow: true,
        scope: currentProj.id,
      },
    });
    assert.equal(importMultiRes.structuredContent.ok, true);
    const nestedEntry = importMultiRes.structuredContent.state.plugins.find((p) => p.pluginName === "nested-pack");
    assert.ok(nestedEntry && nestedEntry.skillCount === 2 && nestedEntry.enabled === true, "嵌套多 Skill 应自动打包为 1 个含 2 Skill 的插件");
    console.log("[PASS] 嵌套多 Skill 文件夹递归自动打包为插件校验通过");

    // 校验一键将多个散装独立 Skill 无损整合打包为标准插件
    const packRes = await client.request("tools/call", {
      name: "pack_skills_to_plugin",
      arguments: {
        pluginName: "bundled-loose",
        skillNames: ["custom-created-skill", "imported-note"],
        enableNow: true,
        scope: currentProj.id,
      },
    });
    assert.equal(packRes.structuredContent.ok, true);
    const bundledEntry = packRes.structuredContent.state.plugins.find((p) => p.pluginName === "bundled-loose");
    assert.ok(bundledEntry && bundledEntry.skillCount === 2 && bundledEntry.enabled === true, "散装独立 Skill 应打包为 1 个含 2 Skill 的插件");
    assert.ok(
      !fs.existsSync(path.join(projDir, ".agents", "skills", "custom-created-skill")),
      "打包完成后原散装独立目录应已清理，不再重复刷屏"
    );
    console.log("[PASS] 散装独立 Skill 一键打包整合为插件校验通过");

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

    // 校验删除插件（含同步清理项目副本）与拒绝删除自身
    const delSelfRes = await client.request("tools/call", {
      name: "delete_plugin",
      arguments: { pluginName: "quick-toggle", scope: currentProj.id },
    });
    assert.equal(delSelfRes.structuredContent.ok, false, "不得允许删除 quick-toggle 自身");

    const delPluginRes = await client.request("tools/call", {
      name: "delete_plugin",
      arguments: { pluginName: "nested-pack", scope: currentProj.id },
    });
    assert.equal(delPluginRes.structuredContent.ok, true);
    assert.ok(
      !fs.existsSync(path.join(fakeHome, ".gemini", "config", "plugins", "nested-pack")),
      "删除插件后全局目录应已移除"
    );
    assert.ok(
      !fs.existsSync(path.join(projDir, ".agents", "plugins", "ws-nested-pack")),
      "删除插件后项目内 ws- 副本应同步清理"
    );
    assert.ok(
      !delPluginRes.structuredContent.state.plugins.some((p) => p.pluginName === "nested-pack"),
      "删除后插件列表不应再包含 nested-pack"
    );

    // 校验删除独立 Skill
    const delSkillRes = await client.request("tools/call", {
      name: "delete_skill",
      arguments: { dirName: "demo-skill", scope: currentProj.id },
    });
    assert.equal(delSkillRes.structuredContent.ok, true);
    assert.ok(!fs.existsSync(skillDir), "删除独立 Skill 后项目目录应已移除");
    assert.ok(
      !fs.existsSync(path.join(fakeHome, ".gemini", "config", "skills-disabled", "demo-skill")),
      "删除独立 Skill 后全局禁用目录中的同名副本也应清理"
    );
    assert.ok(
      !delSkillRes.structuredContent.state.skills.some((s) => s.dirName === "demo-skill"),
      "删除后独立 Skill 列表不应再包含 demo-skill"
    );
    console.log("[PASS] 安全删除插件与独立 Skill（含自身保护与项目副本清理）校验通过");
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

checkStaticPluginStructure();
await checkRuntimeProtocolAndLosslessToggles();
console.log("ALL VALIDATIONS PASSED");
