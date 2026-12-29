#!/usr/bin/env node
/**
 * Antigravity 快捷开关（quick-toggle）零依赖 MCP Server v1.5.0
 * - 全部工具均设置 _meta.ui.visibility = ["app"]，零 token 占用
 * - 纯本地直读（无子进程冷启动），冷启动 < 10ms
 * - 自动识别当前活动对话所属项目（MCP roots/_meta -> 本地会话索引 conversation_summaries.db + presence），
 *   进入项目对话自动选中该项目，非项目对话自动选中「全局（普通对话默认）」
 * - 完整识别用户插件、内置插件（含 Swarm）及项目自定义插件，项目开关直接写入 .agents/plugins/ws-<name>/
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const SELF_PLUGIN_NAME = "quick-toggle";
const WS_PLUGIN_PREFIX = "ws-";
const APP_URI = "ui://quick-toggle/app.html";
const APP_MIME = "text/html;profile=mcp-app";

function parseArgs(argv) {
  let dataDir = "";
  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length).trim();
    }
  }
  if (!dataDir || dataDir === "${PLUGIN_DATA}") {
    dataDir = path.join(os.homedir(), ".gemini", "config", "plugin-data", SELF_PLUGIN_NAME);
  }
  return { dataDir };
}

const { dataDir: PLUGIN_DATA } = parseArgs(process.argv);

// 运行时状态
let clientRoots = [];
let clientSupportsRoots = false;
let nextOutboundId = 1;
const pendingOutbound = new Map();
let cachedAgyBin = null;
let cachedHtml = null;

let projectRegistry = new Map(); // proj:<id> -> { id, rawId, name, path, isCurrent }
let globalPluginRegistry = new Map(); // pluginName -> { ... }
let skillRegistry = new Map();
let mcpRegistry = new Map();

// -------------------- JSON-RPC 2.0 传输层 --------------------

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendMessage({ jsonrpc: "2.0", id, error: err });
}

function sendClientRequest(method, params = {}, timeoutMs = 150) {
  return new Promise((resolve, reject) => {
    const id = `srv-${nextOutboundId++}`;
    const timer = setTimeout(() => {
      pendingOutbound.delete(id);
      reject(new Error(`Client request ${method} timed out`));
    }, timeoutMs);
    pendingOutbound.set(id, { resolve, reject, timer });
    sendMessage({ jsonrpc: "2.0", id, method, params });
  });
}

async function refreshClientRootsFast() {
  if (!clientSupportsRoots) return;
  try {
    const res = await sendClientRequest("roots/list", {}, 150);
    if (res && Array.isArray(res.roots)) {
      const parsed = [];
      for (const r of res.roots) {
        if (!r || typeof r.uri !== "string") continue;
        const p = uriToLocalPath(r.uri);
        if (p) parsed.push(p);
      }
      clientRoots = parsed;
    }
  } catch {
    // 150ms 内无响应则直接跳过，绝不阻塞
  }
}

// -------------------- 基础工具函数 --------------------

function uriToLocalPath(uri) {
  if (!uri || typeof uri !== "string") return "";
  try {
    if (uri.startsWith("file://")) return fileURLToPath(uri);
    return uri;
  } catch {
    return "";
  }
}

function normalizePath(p) {
  if (!p) return "";
  try {
    return path.resolve(p);
  } catch {
    return p;
  }
}

function pathKey(p) {
  const norm = normalizePath(p);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function existsDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function existsFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function parseJsonc(raw) {
  if (!raw || !raw.trim()) return {};
  let out = "";
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    out += ch;
  }

  return JSON.parse(out.replace(/,\s*([}\]])/g, "$1"));
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function readSkillDisplayName(skillDir, fallbackName) {
  const skillMd = path.join(skillDir, "SKILL.md");
  if (!existsFile(skillMd)) return fallbackName;
  try {
    const text = fs.readFileSync(skillMd, "utf8").slice(0, 2048);
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fm) {
      const nameMatch = fm[1].match(/^name\s*:\s*["']?([^"'\r\n]+)["']?/m);
      if (nameMatch && nameMatch[1].trim()) return nameMatch[1].trim();
    }
  } catch {
    // 忽略
  }
  return fallbackName;
}

function execCommand(command, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            code: error.code,
            message: error.message,
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
          });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    );
  });
}

function resolveAgyCandidates() {
  if (cachedAgyBin) return [cachedAgyBin];
  const list = ["agy"];
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const extras = [
      path.join(localAppData, "agy", "bin", "agy.exe"),
      path.join(os.homedir(), ".local", "bin", "agy.exe"),
      path.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
    ];
    for (const p of extras) {
      if (existsFile(p)) list.push(p);
    }
  }
  return list;
}

async function runAgy(args, timeoutMs = 10000) {
  const candidates = resolveAgyCandidates();
  let lastRes = null;
  for (const bin of candidates) {
    const res = await execCommand(bin, args, timeoutMs);
    if (res.ok || res.code !== "ENOENT") {
      cachedAgyBin = bin;
      return res;
    }
    lastRes = res;
  }
  return lastRes || { ok: false, code: "ENOENT", message: "agy not found", stdout: "", stderr: "" };
}

// -------------------- 本机 Antigravity 项目识别 + 当前活动会话归属检测 --------------------

function detectExplicitWorkspaceRoots(callMeta = null) {
  const homeKey = pathKey(os.homedir());
  const pluginRootKey = pathKey(PLUGIN_ROOT);
  const geminiConfigKey = pathKey(path.join(os.homedir(), ".gemini"));
  const candidates = [];

  // 1. MCP call _meta（若宿主附带工作区信息）
  if (callMeta && typeof callMeta === "object") {
    const metaUris = [];
    if (typeof callMeta.workspaceUri === "string") metaUris.push(callMeta.workspaceUri);
    if (Array.isArray(callMeta.workspaceUris)) metaUris.push(...callMeta.workspaceUris);
    if (typeof callMeta.cwd === "string") candidates.push(callMeta.cwd);
    for (const u of metaUris) {
      const p = uriToLocalPath(u);
      if (p) candidates.push(p);
    }
  }

  // 2. MCP roots/list
  for (const r of clientRoots) {
    if (r) candidates.push(r);
  }

  // 3. 环境变量
  for (const envKey of ["ANTIGRAVITY_WORKSPACE", "WORKSPACE_FOLDER", "WORKSPACE_ROOT"]) {
    if (process.env[envKey]) candidates.push(process.env[envKey]);
  }

  // 4. process.cwd（仅在明显为项目目录时采纳）
  const cwd = process.cwd();
  if (cwd) {
    const cwdKey = pathKey(cwd);
    const isNoiseDir =
      cwdKey === homeKey ||
      cwdKey === pluginRootKey ||
      cwdKey.startsWith(geminiConfigKey) ||
      cwdKey === pathKey(path.parse(cwd).root);
    if (!isNoiseDir && (existsDir(path.join(cwd, ".agents")) || existsDir(path.join(cwd, ".git")))) {
      candidates.push(cwd);
    }
  }

  const unique = [];
  const seen = new Set();
  for (const c of candidates) {
    const norm = normalizePath(c);
    const key = pathKey(norm);
    if (!norm || seen.has(key) || key === homeKey || !existsDir(norm)) continue;
    seen.add(key);
    unique.push(norm);
  }
  return unique;
}

/**
 * 通过只读查询 ~/.gemini/antigravity/conversation_summaries.db（约 1ms）
 * 结合 presence/*.lock 时间戳，判断当前最近活跃的对话属于哪个项目（或普通非项目对话）。
 */
function detectActiveConversationProjectFromHostDb() {
  const agyDir = path.join(os.homedir(), ".gemini", "antigravity");
  const dbPath = path.join(agyDir, "conversation_summaries.db");
  if (!existsFile(dbPath)) return null;

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 150 });
    const rows = db
      .prepare(
        `SELECT conversation_id, project_id, workspace_uris, last_modified_time
         FROM conversation_summaries
         WHERE coalesce(parent_conversation_id, '') = ''
           AND coalesce(killed, 0) = 0
         ORDER BY last_modified_time DESC
         LIMIT 20`
      )
      .all();

    if (!rows || rows.length === 0) return null;

    const byId = new Map();
    for (const row of rows) {
      byId.set(String(row.conversation_id), row);
    }

    // 默认取最近修改的顶层会话
    let winner = rows[0];
    let winnerMs = Date.parse(String(winner.last_modified_time || "")) || 0;

    // 若某个会话的 presence/*.lock 更新时间比 last_modified_time 更近，说明刚打开或切换到了该会话
    const presenceDir = path.join(agyDir, "presence");
    if (existsDir(presenceDir)) {
      try {
        for (const ent of fs.readdirSync(presenceDir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".lock")) continue;
          const cid = ent.name.slice(0, -".lock".length);
          const matchedRow = byId.get(cid);
          if (!matchedRow) continue;
          const st = fs.statSync(path.join(presenceDir, ent.name));
          if (st.mtimeMs > winnerMs + 1000) {
            winner = matchedRow;
            winnerMs = st.mtimeMs;
          }
        }
      } catch {
        // 忽略
      }
    }

    const rawProjectId = String(winner.project_id || "").trim();
    let workspacePath = "";
    if (winner.workspace_uris) {
      try {
        const uris = JSON.parse(String(winner.workspace_uris));
        if (Array.isArray(uris) && typeof uris[0] === "string") {
          const local = uriToLocalPath(uris[0]);
          if (local && existsDir(local)) workspacePath = normalizePath(local);
        }
      } catch {
        // 忽略
      }
    }

    if (!rawProjectId || rawProjectId === "outside-of-project") {
      if (!workspacePath) {
        return { isGlobal: true, rawProjectId: "", workspacePath: "" };
      }
    }
    return { isGlobal: false, rawProjectId, workspacePath };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // 忽略
      }
    }
  }
}

function discoverAntigravityProjects(callMeta = null) {
  const explicitRoots = detectExplicitWorkspaceRoots(callMeta);
  const explicitProjectId =
    (callMeta && typeof callMeta.projectId === "string" && callMeta.projectId.trim()) ||
    (process.env.ANTIGRAVITY_PROJECT_ID || "").trim();

  // 若宿主未显式传 roots/env，则用 1ms 本地会话索引识别当前活动对话所属项目
  let dbActive = null;
  if (explicitRoots.length === 0 && !explicitProjectId) {
    dbActive = detectActiveConversationProjectFromHostDb();
  }

  const activeRoots = [...explicitRoots];
  if (dbActive && !dbActive.isGlobal && dbActive.workspacePath) {
    activeRoots.push(dbActive.workspacePath);
  }
  const activePathKeys = new Set(activeRoots.map(pathKey));
  const activeRawProjectId =
    explicitProjectId || (dbActive && !dbActive.isGlobal ? dbActive.rawProjectId : "");

  const projectsDir = path.join(os.homedir(), ".gemini", "config", "projects");
  const discovered = [];
  const seenPathKeys = new Set();

  if (existsDir(projectsDir)) {
    let files = [];
    try {
      files = fs
        .readdirSync(projectsDir, { withFileTypes: true })
        .filter((ent) => ent.isFile() && ent.name.endsWith(".json"));
    } catch {
      files = [];
    }

    for (const ent of files) {
      const fullFile = path.join(projectsDir, ent.name);
      try {
        const stat = fs.statSync(fullFile);
        const doc = parseJsonc(fs.readFileSync(fullFile, "utf8"));
        const resources = doc?.projectResources?.resources;
        if (!Array.isArray(resources)) continue;

        let folderPath = "";
        for (const r of resources) {
          const uri = r?.folderUri || r?.gitFolder?.folderUri || "";
          const local = uriToLocalPath(uri);
          if (local && existsDir(local)) {
            folderPath = normalizePath(local);
            break;
          }
        }
        if (!folderPath) continue;

        const key = pathKey(folderPath);
        if (seenPathKeys.has(key)) continue;
        seenPathKeys.add(key);

        const rawId = String(doc.id || ent.name.replace(/\.json$/i, "")).trim();
        const id = `proj:${rawId}`;
        const name = (doc.name && String(doc.name).trim()) || path.basename(folderPath) || folderPath;
        const isCurrent =
          activePathKeys.has(key) || (Boolean(activeRawProjectId) && rawId === activeRawProjectId);

        discovered.push({
          id,
          rawId,
          name,
          path: folderPath,
          isCurrent,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // 忽略
      }
    }
  }

  // 若当前工作区不在 projects/*.json 中，也补充进项目列表
  activeRoots.forEach((rootPath, idx) => {
    const key = pathKey(rootPath);
    if (seenPathKeys.has(key)) return;
    seenPathKeys.add(key);
    discovered.push({
      id: `proj:workspace-${idx}`,
      rawId: `workspace-${idx}`,
      name: path.basename(rootPath) || rootPath,
      path: rootPath,
      isCurrent: true,
      mtimeMs: Date.now(),
    });
  });

  discovered.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  projectRegistry = new Map();
  for (const p of discovered) {
    projectRegistry.set(p.id, p);
  }

  return discovered.map(({ id, name, path: pPath, isCurrent }) => ({
    id,
    name,
    path: pPath,
    isCurrent,
  }));
}

// -------------------- 独立 Skills / MCP 扫描 --------------------

function scanSkillPair({ scope, scopeLabel, rootKey, activeDir, disabledDirs }) {
  const results = [];
  const seenDirNames = new Set();

  const readEntries = (dirPath, enabled) => {
    if (!existsDir(dirPath)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const fullPath = path.join(dirPath, ent.name);
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) isDir = existsDir(fullPath);
      if (!isDir) continue;

      const dedupeKey = ent.name.toLowerCase();
      if (seenDirNames.has(dedupeKey)) continue;
      seenDirNames.add(dedupeKey);

      const displayName = readSkillDisplayName(fullPath, ent.name);
      const id = `skill:${rootKey}:${ent.name}`;

      skillRegistry.set(id, {
        kind: "standalone",
        dirName: ent.name,
        currentPath: fullPath,
        activeDir,
        disabledDir: disabledDirs[0],
        enabled,
      });

      results.push({
        id,
        name: displayName,
        source: scope,
        sourceLabel: scopeLabel,
        kind: "standalone",
        enabled,
      });
    }
  };

  readEntries(activeDir, true);
  for (const d of disabledDirs) readEntries(d, false);
  return results;
}

function scanStandaloneSkillsForScope(targetProject) {
  const list = [];
  if (!targetProject) {
    const home = os.homedir();
    list.push(
      ...scanSkillPair({
        scope: "global",
        scopeLabel: "全局",
        rootKey: "gemini-global",
        activeDir: path.join(home, ".gemini", "config", "skills"),
        disabledDirs: [path.join(home, ".gemini", "config", "skills-disabled")],
      })
    );
    list.push(
      ...scanSkillPair({
        scope: "global",
        scopeLabel: "全局",
        rootKey: "agents-global",
        activeDir: path.join(home, ".agents", "skills"),
        disabledDirs: [
          path.join(home, ".agents", "skills-disabled"),
          path.join(home, ".agents", "skills.disabled"),
        ],
      })
    );
  } else {
    list.push(
      ...scanSkillPair({
        scope: "project",
        scopeLabel: "当前项目",
        rootKey: targetProject.id,
        activeDir: path.join(targetProject.path, ".agents", "skills"),
        disabledDirs: [path.join(targetProject.path, ".agents", "skills-disabled")],
      })
    );
  }
  return list;
}

function readMcpConfigFile(filePath) {
  if (!existsFile(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return { mcpServers: {} };
    const parsed = parseJsonc(raw);
    return parsed && typeof parsed === "object" ? parsed : { mcpServers: {} };
  } catch {
    return null;
  }
}

function scanMcpFile({ scope, scopeLabel, scopeKey, filePath }) {
  const data = readMcpConfigFile(filePath);
  if (!data || !data.mcpServers || typeof data.mcpServers !== "object") return [];
  const items = [];
  for (const [serverName, cfg] of Object.entries(data.mcpServers)) {
    if (!cfg || typeof cfg !== "object") continue;
    const enabled = !Boolean(cfg.disabled);
    const id = `mcp:${scopeKey}:${serverName}`;

    mcpRegistry.set(id, {
      kind: "standalone",
      serverName,
      filePath,
      enabled,
    });

    items.push({
      id,
      name: serverName,
      source: scope,
      sourceLabel: scopeLabel,
      kind: "standalone",
      enabled,
    });
  }
  return items;
}

function scanStandaloneMcpsForScope(targetProject) {
  if (!targetProject) {
    return scanMcpFile({
      scope: "global",
      scopeLabel: "全局",
      scopeKey: "global",
      filePath: path.join(os.homedir(), ".gemini", "config", "mcp_config.json"),
    });
  }
  return scanMcpFile({
    scope: "project",
    scopeLabel: "当前项目",
    scopeKey: targetProject.id,
    filePath: path.join(targetProject.path, ".agents", "mcp_config.json"),
  });
}

// -------------------- 2ms 级纯本地插件扫描（含 Swarm 与项目自定义插件） --------------------

function buildPluginBadgeLabel(skillCount, mcpCount, isBuiltin, isProjectOnly = false) {
  const parts = [];
  if (skillCount > 0) parts.push(`${skillCount} Skill`);
  if (mcpCount > 0) parts.push(`${mcpCount} MCP`);
  if (parts.length > 0) return parts.join(" · ");
  if (isProjectOnly) return "项目插件";
  return isBuiltin ? "内置插件" : "插件";
}

function countPluginContents(pluginDir) {
  let skillCount = 0;
  const pSkillsDir = path.join(pluginDir, "skills");
  if (existsDir(pSkillsDir)) {
    try {
      skillCount = fs
        .readdirSync(pSkillsDir, { withFileTypes: true })
        .filter((d) => !d.name.startsWith(".") && d.isDirectory()).length;
    } catch {
      // 忽略
    }
  }
  let mcpCount = 0;
  const cfg = readMcpConfigFile(path.join(pluginDir, "mcp_config.json"));
  if (cfg && cfg.mcpServers && typeof cfg.mcpServers === "object") {
    mcpCount = Object.keys(cfg.mcpServers).length;
  }
  return { skillCount, mcpCount };
}

function readPluginEnablementOverrides() {
  const overrides = new Map();
  const cfgPath = path.join(os.homedir(), ".gemini", "config", "config.json");
  if (!existsFile(cfgPath)) return overrides;
  try {
    const doc = parseJsonc(fs.readFileSync(cfgPath, "utf8"));
    const pluginsMap = doc?.plugins;
    if (pluginsMap && typeof pluginsMap === "object") {
      for (const [dirName, entry] of Object.entries(pluginsMap)) {
        if (entry && typeof entry.enabled === "boolean") {
          overrides.set(dirName, entry.enabled);
        } else if (entry && typeof entry.disabled === "boolean") {
          overrides.set(dirName, !entry.disabled);
        }
      }
    }
  } catch {
    // 忽略
  }
  return overrides;
}

function scanGlobalPluginCatalogSync() {
  const overrides = readPluginEnablementOverrides();
  const scanRoots = [
    { dirPath: path.join(os.homedir(), ".gemini", "config", "plugins"), isBuiltin: false },
    { dirPath: path.join(os.homedir(), ".gemini", "antigravity", "builtin", "plugins"), isBuiltin: true },
  ];

  const records = [];
  const seen = new Set();

  for (const { dirPath, isBuiltin } of scanRoots) {
    if (!existsDir(dirPath)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (ent.name.startsWith(".") || !ent.isDirectory()) continue;
      const fullPath = path.join(dirPath, ent.name);
      const manifestPath = path.join(fullPath, "plugin.json");
      if (!existsFile(manifestPath)) continue;

      try {
        const manifest = parseJsonc(fs.readFileSync(manifestPath, "utf8"));
        const name = (manifest.name && String(manifest.name).trim()) || ent.name;
        if (name === SELF_PLUGIN_NAME || seen.has(name)) continue;
        seen.add(name);

        const { skillCount, mcpCount } = countPluginContents(fullPath);

        let enabled = !Boolean(manifest.disabled);
        if (overrides.has(ent.name)) enabled = overrides.get(ent.name);
        else if (overrides.has(name)) enabled = overrides.get(name);

        records.push({
          id: `plugin:${name}`,
          name,
          pluginName: name,
          dirName: ent.name,
          sourcePath: fullPath,
          isBuiltin,
          enabled,
          skillCount,
          mcpCount,
          source: "plugin",
          sourceLabel: buildPluginBadgeLabel(skillCount, mcpCount, isBuiltin),
          kind: "plugin",
        });
      } catch {
        // 忽略
      }
    }
  }

  globalPluginRegistry = new Map();
  for (const p of records) {
    globalPluginRegistry.set(p.name, p);
  }
  return records;
}

function scanProjectLocalPlugins(projectPath) {
  const activeNames = new Set();
  const extraPlugins = new Map();

  const scanDir = (dirPath, enabled) => {
    if (!existsDir(dirPath)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") || !ent.isDirectory()) continue;
      const fullPath = path.join(dirPath, ent.name);
      const manifestPath = path.join(fullPath, "plugin.json");
      let manifestName = "";
      if (existsFile(manifestPath)) {
        try {
          const manifest = parseJsonc(fs.readFileSync(manifestPath, "utf8"));
          if (manifest && typeof manifest.name === "string" && manifest.name.trim()) {
            manifestName = manifest.name.trim();
          }
        } catch {
          // 忽略
        }
      }
      const strippedDir = ent.name.startsWith(WS_PLUGIN_PREFIX)
        ? ent.name.slice(WS_PLUGIN_PREFIX.length)
        : ent.name;
      const resolvedName = manifestName || strippedDir;
      if (!resolvedName || resolvedName === SELF_PLUGIN_NAME) continue;

      if (enabled) {
        activeNames.add(resolvedName);
        if (strippedDir) activeNames.add(strippedDir);
      }

      if (!globalPluginRegistry.has(resolvedName) && !extraPlugins.has(resolvedName)) {
        const { skillCount, mcpCount } = countPluginContents(fullPath);
        extraPlugins.set(resolvedName, {
          name: resolvedName,
          dirName: ent.name,
          enabled,
          skillCount,
          mcpCount,
          sourceLabel: buildPluginBadgeLabel(skillCount, mcpCount, false, true),
        });
      }
    }
  };

  scanDir(path.join(projectPath, ".agents", "plugins"), true);
  scanDir(path.join(projectPath, ".agents", "plugins-disabled"), false);
  return { activeNames, extraPlugins };
}

function buildPluginsForProject(project, globalPlugins) {
  const { activeNames, extraPlugins } = scanProjectLocalPlugins(project.path);

  const list = globalPlugins.map((gp) => ({
    id: `proj-plugin:${project.id}:${gp.name}`,
    name: gp.name,
    pluginName: gp.name,
    enabled: activeNames.has(gp.name),
    skillCount: gp.skillCount,
    mcpCount: gp.mcpCount,
    source: "project",
    sourceLabel: gp.sourceLabel,
    kind: "project-plugin",
  }));

  for (const extra of extraPlugins.values()) {
    list.push({
      id: `proj-plugin:${project.id}:${extra.name}`,
      name: extra.name,
      pluginName: extra.name,
      enabled: extra.enabled,
      skillCount: extra.skillCount,
      mcpCount: extra.mcpCount,
      source: "project",
      sourceLabel: extra.sourceLabel,
      kind: "project-plugin",
    });
  }

  return list;
}

// -------------------- 汇总扫描（毫秒级返回 + 自动跟随当前项目） --------------------

async function scanAll({ scope = "", refreshRoots = false, callMeta = null } = {}) {
  if (refreshRoots) {
    await refreshClientRootsFast();
  }

  skillRegistry = new Map();
  mcpRegistry = new Map();

  const globalPlugins = scanGlobalPluginCatalogSync();
  const projects = discoverAntigravityProjects(callMeta);

  const currentProj = projects.find((p) => p.isCurrent) || null;
  const activeProjectId = currentProj ? currentProj.id : "global";

  let selectedScope = scope;
  if (!selectedScope) {
    selectedScope = activeProjectId;
  }
  if (selectedScope !== "global" && !projectRegistry.has(selectedScope)) {
    selectedScope = "global";
  }

  const targetProject = selectedScope === "global" ? null : projectRegistry.get(selectedScope);

  const plugins = targetProject
    ? buildPluginsForProject(targetProject, globalPlugins)
    : globalPlugins.map(({ sourcePath: _sp, dirName: _dn, ...rest }) => rest);

  const skills = scanStandaloneSkillsForScope(targetProject);
  const mcps = scanStandaloneMcpsForScope(targetProject);

  const sortItems = (arr) =>
    arr.sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });

  sortItems(plugins);
  sortItems(skills);
  sortItems(mcps);

  const enabledPlugins = plugins.filter((p) => p.enabled).length;
  const enabledSkills = skills.filter((s) => s.enabled).length;
  const enabledMcps = mcps.filter((m) => m.enabled).length;

  return {
    selectedScope,
    activeProjectId,
    projects: projects.map((p) => {
      const { activeNames } = scanProjectLocalPlugins(p.path);
      return {
        id: p.id,
        name: p.name,
        isCurrent: p.isCurrent,
        enabledCount: activeNames.size,
      };
    }),
    summary: {
      enabledPlugins,
      totalPlugins: plugins.length,
      enabledSkills,
      totalSkills: skills.length,
      enabledMcps,
      totalMcps: mcps.length,
    },
    plugins,
    skills,
    mcps,
  };
}

// -------------------- 无损开关实现 --------------------

function moveDirectoryLossless(srcPath, destPath) {
  if (!existsDir(srcPath)) throw new Error("未找到对应目录，请先刷新列表。");
  if (fs.existsSync(destPath)) throw new Error("目标位置已存在同名目录，已中止操作以防止覆盖。");
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      fs.cpSync(srcPath, destPath, { recursive: true, preserveTimestamps: true });
      if (!existsDir(destPath)) throw new Error("跨卷复制失败，原目录已完整保留。");
      fs.rmSync(srcPath, { recursive: true, force: false });
    } else {
      throw err;
    }
  }
}

async function handleToggleSkill(id, enabled, scope) {
  if (skillRegistry.size === 0) await scanAll({ scope });
  const entry = skillRegistry.get(id);
  if (!entry) {
    return { ok: false, error: "未找到该独立 Skill，已自动刷新。", state: await scanAll({ scope }) };
  }

  const targetDir = enabled ? entry.activeDir : entry.disabledDir;
  const destPath = path.join(targetDir, entry.dirName);
  if (pathKey(entry.currentPath) === pathKey(destPath)) {
    return { ok: true, state: await scanAll({ scope }) };
  }

  try {
    moveDirectoryLossless(entry.currentPath, destPath);
    return { ok: true, state: await scanAll({ scope }) };
  } catch (err) {
    return { ok: false, error: `切换失败：${err.message}`, state: await scanAll({ scope }) };
  }
}

function saveMcpBackupSnapshot(filePath, serverName, configObj) {
  try {
    const stashFile = path.join(PLUGIN_DATA, "mcp-backup.json");
    let stash = {};
    if (existsFile(stashFile)) stash = parseJsonc(fs.readFileSync(stashFile, "utf8")) || {};
    stash[`${pathKey(filePath)}::${serverName}`] = {
      updatedAt: new Date().toISOString(),
      filePath,
      serverName,
      config: configObj,
    };
    writeJsonAtomic(stashFile, stash);
  } catch {
    // 忽略
  }
}

async function handleToggleMcp(id, enabled, scope) {
  if (mcpRegistry.size === 0) await scanAll({ scope });
  const entry = mcpRegistry.get(id);
  if (!entry) {
    return { ok: false, error: "未找到该独立 MCP 配置，已自动刷新。", state: await scanAll({ scope }) };
  }

  try {
    const configDoc = readMcpConfigFile(entry.filePath);
    if (!configDoc || !configDoc.mcpServers || !configDoc.mcpServers[entry.serverName]) {
      return { ok: false, error: "配置文件中已不存在该 MCP 项。", state: await scanAll({ scope }) };
    }

    const serverCfg = configDoc.mcpServers[entry.serverName];
    saveMcpBackupSnapshot(entry.filePath, entry.serverName, serverCfg);
    if (enabled) delete serverCfg.disabled;
    else serverCfg.disabled = true;

    writeJsonAtomic(entry.filePath, configDoc);
    return { ok: true, state: await scanAll({ scope }) };
  } catch (err) {
    return { ok: false, error: `写入 MCP 配置失败：${err.message}`, state: await scanAll({ scope }) };
  }
}

async function handleToggleGlobalPlugin(pluginName, enabled) {
  if (!pluginName || pluginName === SELF_PLUGIN_NAME) {
    return { ok: false, error: "不支持切换此插件。", state: await scanAll({ scope: "global" }) };
  }

  const subcmd = enabled ? "enable" : "disable";
  const res = await runAgy(["plugin", subcmd, pluginName], 10000);
  const state = await scanAll({ scope: "global" });

  if (!res.ok) {
    if (res.code === "ENOENT") {
      return { ok: false, error: "未检测到 agy CLI，请确认已加入系统 PATH。", state };
    }
    const detail = (res.stderr || res.stdout || res.message || "").trim();
    return { ok: false, error: `切换插件失败${detail ? `：${detail}` : ""}`, state };
  }
  return { ok: true, state };
}

async function handleDisableAllGlobalPlugins() {
  const plugins = scanGlobalPluginCatalogSync();
  const enabledList = plugins.filter((p) => p.enabled);
  const failedNames = [];

  await Promise.all(
    enabledList.map(async (p) => {
      const res = await runAgy(["plugin", "disable", p.name], 10000);
      if (!res.ok) failedNames.push(p.name);
    })
  );

  const state = await scanAll({ scope: "global" });
  if (failedNames.length > 0) {
    return { ok: false, error: `内置插件需在插件页手动关闭：${failedNames.join("、")}`, state };
  }
  return { ok: true, state };
}

function copyPluginDirClean(srcDir, destDir) {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  const tmpDir = `${destDir}.tmp.${process.pid}.${Date.now()}`;
  fs.cpSync(srcDir, tmpDir, {
    recursive: true,
    preserveTimestamps: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== ".git" && !base.endsWith(".install.lock");
    },
  });
  if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
  fs.renameSync(tmpDir, destDir);
}

async function handleToggleProjectPlugin(projectId, pluginName, enabled) {
  if (globalPluginRegistry.size === 0) scanGlobalPluginCatalogSync();
  if (projectRegistry.size === 0) discoverAntigravityProjects();

  const project = projectRegistry.get(projectId);
  if (!project || !existsDir(project.path)) {
    return { ok: false, error: "未找到该项目目录，已自动刷新。", state: await scanAll({ scope: "global" }) };
  }
  if (!pluginName || pluginName === SELF_PLUGIN_NAME) {
    return { ok: false, error: "不支持切换此插件。", state: await scanAll({ scope: projectId }) };
  }

  const pluginInfo = globalPluginRegistry.get(pluginName);
  const pluginsDir = path.join(project.path, ".agents", "plugins");
  const disabledPluginsDir = path.join(project.path, ".agents", "plugins-disabled");
  const wsDestDir = path.join(pluginsDir, `${WS_PLUGIN_PREFIX}${pluginName}`);
  const plainDestDir = path.join(pluginsDir, pluginName);
  const disabledPlainDir = path.join(disabledPluginsDir, pluginName);

  try {
    if (enabled) {
      if (pluginInfo && pluginInfo.sourcePath && existsDir(pluginInfo.sourcePath)) {
        if (existsDir(plainDestDir)) fs.rmSync(plainDestDir, { recursive: true, force: true });
        copyPluginDirClean(pluginInfo.sourcePath, wsDestDir);
      } else if (existsDir(disabledPlainDir)) {
        moveDirectoryLossless(disabledPlainDir, plainDestDir);
      } else {
        return { ok: false, error: `未找到插件 ${pluginName} 的源目录。`, state: await scanAll({ scope: projectId }) };
      }
    } else {
      if (fs.existsSync(wsDestDir)) fs.rmSync(wsDestDir, { recursive: true, force: true });
      if (fs.existsSync(plainDestDir)) {
        if (pluginInfo && pluginInfo.sourcePath && existsDir(pluginInfo.sourcePath)) {
          fs.rmSync(plainDestDir, { recursive: true, force: true });
        } else {
          moveDirectoryLossless(plainDestDir, disabledPlainDir);
        }
      }
    }
    return { ok: true, state: await scanAll({ scope: projectId }) };
  } catch (err) {
    return { ok: false, error: `写入项目插件失败：${err.message}`, state: await scanAll({ scope: projectId }) };
  }
}

async function handleDisableAllProjectPlugins(projectId) {
  if (globalPluginRegistry.size === 0) scanGlobalPluginCatalogSync();
  if (projectRegistry.size === 0) discoverAntigravityProjects();

  const project = projectRegistry.get(projectId);
  if (!project || !existsDir(project.path)) {
    return { ok: false, error: "未找到该项目目录，已自动刷新。", state: await scanAll({ scope: "global" }) };
  }

  const pluginsDir = path.join(project.path, ".agents", "plugins");
  const disabledPluginsDir = path.join(project.path, ".agents", "plugins-disabled");
  try {
    if (existsDir(pluginsDir)) {
      for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        const fullPath = path.join(pluginsDir, ent.name);
        if (ent.name.startsWith(WS_PLUGIN_PREFIX) || globalPluginRegistry.has(ent.name)) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } else {
          moveDirectoryLossless(fullPath, path.join(disabledPluginsDir, ent.name));
        }
      }
    }
    return { ok: true, state: await scanAll({ scope: projectId }) };
  } catch (err) {
    return { ok: false, error: `清空项目插件失败：${err.message}`, state: await scanAll({ scope: projectId }) };
  }
}

// -------------------- MCP 工具与资源定义（全部 app-only，零 token 占用） --------------------

const TOOLS = [
  {
    name: "open_panel",
    title: "快捷开关",
    description: "打开本地插件、Skills 与 MCP 快捷开关面板。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: {
      ui: { resourceUri: APP_URI, visibility: ["app"] },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "快捷开关" },
          { type: "global", title: "快捷开关" },
        ],
      },
    },
  },
  {
    name: "list_items",
    title: "刷新状态",
    description: "扫描本机项目及指定范围内的插件、独立 Skills 与独立 MCP 状态。",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        refreshRoots: { type: "boolean" },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "toggle_plugin",
    title: "切换全局插件",
    description: "调用 agy plugin enable/disable 切换全局插件状态。",
    inputSchema: {
      type: "object",
      properties: { pluginName: { type: "string" }, enabled: { type: "boolean" } },
      required: ["pluginName", "enabled"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "toggle_project_plugin",
    title: "切换项目插件",
    description: "直接写入或移除指定项目 .agents/plugins/ 下的插件副本。",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        pluginName: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["projectId", "pluginName", "enabled"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "disable_all_plugins",
    title: "全部关闭插件",
    description: "一键关闭当前视图（全局或指定项目）下的全部插件。",
    inputSchema: {
      type: "object",
      properties: { scope: { type: "string" } },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "toggle_skill",
    title: "切换独立 Skill",
    description: "在 skills/ 与同级 skills-disabled/ 之间无损移动目录。",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, enabled: { type: "boolean" }, scope: { type: "string" } },
      required: ["id", "enabled"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "toggle_mcp",
    title: "切换独立 MCP",
    description: "无损切换 mcp_config.json 中对应服务的 disabled 字段。",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, enabled: { type: "boolean" }, scope: { type: "string" } },
      required: ["id", "enabled"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

function readAppHtml() {
  if (process.env.QUICK_TOGGLE_APP_HTML) {
    return fs.readFileSync(process.env.QUICK_TOGGLE_APP_HTML, "utf8");
  }
  if (!cachedHtml) {
    cachedHtml = fs.readFileSync(path.join(PLUGIN_ROOT, "assets", "app.html"), "utf8");
  }
  return cachedHtml;
}

// -------------------- 请求分发 --------------------

async function handleRequest(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case "initialize": {
      clientSupportsRoots = Boolean(params?.capabilities?.roots);
      const protocolVersion =
        typeof params?.protocolVersion === "string" && params.protocolVersion
          ? params.protocolVersion
          : "2025-03-26";
      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: { name: SELF_PLUGIN_NAME, version: "1.5.0" },
      });
      try {
        readAppHtml();
      } catch {
        // 忽略
      }
      return;
    }

    case "ping": {
      sendResult(id, {});
      return;
    }

    case "tools/list": {
      sendResult(id, { tools: TOOLS });
      return;
    }

    case "resources/list": {
      sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: "快捷开关",
            description: "本地插件、Skills 与 MCP 极简开关面板",
            mimeType: APP_MIME,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    case "resources/read": {
      if (params?.uri !== APP_URI) {
        sendError(id, -32602, `未知资源：${params?.uri}`);
        return;
      }
      try {
        sendResult(id, {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: readAppHtml(),
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        });
      } catch (err) {
        sendError(id, -32603, `无法读取界面资源：${err.message}`);
      }
      return;
    }

    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments || {};
      const callMeta = params?._meta || msg?._meta || null;
      try {
        if (name === "open_panel") {
          const state = await scanAll({ scope: "", refreshRoots: true, callMeta });
          sendResult(id, {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { ok: true, state },
          });
          return;
        }
        if (name === "list_items") {
          const scope = typeof args.scope === "string" ? args.scope : "";
          const refreshRoots = Boolean(args.refreshRoots);
          const state = await scanAll({ scope, refreshRoots, callMeta });
          sendResult(id, {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { ok: true, state },
          });
          return;
        }
        if (name === "toggle_plugin") {
          const result = await handleToggleGlobalPlugin(String(args.pluginName || ""), Boolean(args.enabled));
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "ok" : result.error || "切换失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_project_plugin") {
          const result = await handleToggleProjectPlugin(
            String(args.projectId || ""),
            String(args.pluginName || ""),
            Boolean(args.enabled)
          );
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "ok" : result.error || "切换失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "disable_all_plugins") {
          const scope = typeof args.scope === "string" && args.scope ? args.scope : "global";
          const result =
            scope === "global"
              ? await handleDisableAllGlobalPlugins()
              : await handleDisableAllProjectPlugins(scope);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "ok" : result.error || "操作失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_skill") {
          const scope = typeof args.scope === "string" ? args.scope : "global";
          const result = await handleToggleSkill(String(args.id || ""), Boolean(args.enabled), scope);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "ok" : result.error || "切换失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_mcp") {
          const scope = typeof args.scope === "string" ? args.scope : "global";
          const result = await handleToggleMcp(String(args.id || ""), Boolean(args.enabled), scope);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "ok" : result.error || "切换失败" }],
            structuredContent: result,
          });
          return;
        }
        sendError(id, -32602, `未知工具：${name}`);
      } catch (err) {
        sendResult(id, {
          isError: true,
          content: [{ type: "text", text: err.message || "执行失败" }],
          structuredContent: { ok: false, error: err.message || "执行失败" },
        });
      }
      return;
    }

    default: {
      sendError(id, -32601, `不支持的方法：${method}`);
    }
  }
}

function handleNotification(msg) {
  if (msg.method === "notifications/initialized" || msg.method === "notifications/roots/list_changed") {
    void refreshClientRootsFast();
  }
}

// -------------------- 主循环 --------------------

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id !== undefined && !msg.method) {
    const pending = pendingOutbound.get(msg.id);
    if (pending) {
      clearTimeout(pending.timer);
      pendingOutbound.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || "RPC error"));
      else pending.resolve(msg.result);
    }
    return;
  }

  if (msg.id === undefined) {
    handleNotification(msg);
    return;
  }

  handleRequest(msg).catch((err) => {
    sendError(msg.id, -32603, err?.message || "内部错误");
  });
});

process.stdin.on("end", () => {
  process.exit(0);
});
