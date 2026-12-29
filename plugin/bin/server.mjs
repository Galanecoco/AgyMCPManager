#!/usr/bin/env node
/**
 * Antigravity 快捷开关（quick-toggle）零依赖 MCP Server
 * - 全部工具均设置 _meta.ui.visibility = ["app"]，零 token 占用
 * - 仅注册 aux_pane 与 global 侧边栏入口
 * - 自动识别本机全部 Antigravity 项目（~/.gemini/config/projects/*.json + 当前工作区）
 * - 支持在“全局”及任意“项目”下独立列出并开关本机全部插件：
 *   - 全局视图：调用 agy plugin enable/disable
 *   - 项目视图：直接写入/移除该项目 .agents/plugins/ws-<name>/（使用 ws- 前缀绕过全局禁用覆盖，实现全局默认关闭、各项目独立开启）
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import readline from "node:readline";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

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

// 运行时状态与服务端安全注册表
let clientRoots = [];
let clientSupportsRoots = false;
let nextOutboundId = 1;
const pendingOutbound = new Map();
let cachedAgyBin = null;

let projectRegistry = new Map(); // projectId -> { id, name, path, isCurrent }
let globalPluginRegistry = new Map(); // pluginName -> { name, sourcePath, enabled, skillCount, mcpCount, sourceLabel }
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

function sendClientRequest(method, params = {}, timeoutMs = 1500) {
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

async function refreshClientRoots() {
  if (!clientSupportsRoots) return;
  try {
    const res = await sendClientRequest("roots/list", {}, 1500);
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
    // 宿主不支持或超时时静默忽略
  }
}

// -------------------- 基础工具函数 --------------------

function uriToLocalPath(uri) {
  if (!uri || typeof uri !== "string") return "";
  try {
    if (uri.startsWith("file://")) {
      return fileURLToPath(uri);
    }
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

  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, content, "utf8");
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
      if (nameMatch && nameMatch[1].trim()) {
        return nameMatch[1].trim();
      }
    }
  } catch {
    // 忽略读取失败
  }
  return fallbackName;
}

function execCommand(command, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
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
        resolve({
          ok: true,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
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

// -------------------- 本机 Antigravity 项目识别 --------------------

function detectCurrentWorkspaceRoots() {
  const homeKey = pathKey(os.homedir());
  const pluginRootKey = pathKey(PLUGIN_ROOT);
  const geminiConfigKey = pathKey(path.join(os.homedir(), ".gemini"));
  const candidates = [];

  for (const r of clientRoots) {
    if (r) candidates.push(r);
  }
  for (const envKey of ["ANTIGRAVITY_WORKSPACE", "WORKSPACE_FOLDER", "WORKSPACE_ROOT"]) {
    if (process.env[envKey]) candidates.push(process.env[envKey]);
  }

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
 * 扫描 ~/.gemini/config/projects/*.json 获取所有 Antigravity 项目，并与当前工作区合并
 */
function discoverAntigravityProjects() {
  const currentRoots = detectCurrentWorkspaceRoots();
  const currentKeys = new Set(currentRoots.map(pathKey));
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

        const id = `proj:${doc.id || ent.name.replace(/\.json$/i, "")}`;
        const name = (doc.name && String(doc.name).trim()) || path.basename(folderPath) || folderPath;
        discovered.push({
          id,
          name,
          path: folderPath,
          isCurrent: currentKeys.has(key),
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // 忽略无法解析的项目配置
      }
    }
  }

  // 如果当前打开的工作区不在 projects/*.json 中，也补充进来
  currentRoots.forEach((rootPath, idx) => {
    const key = pathKey(rootPath);
    if (seenPathKeys.has(key)) return;
    seenPathKeys.add(key);
    discovered.push({
      id: `proj:workspace-${idx}`,
      name: path.basename(rootPath) || rootPath,
      path: rootPath,
      isCurrent: true,
      mtimeMs: Date.now(),
    });
  });

  // 当前项目排最前，其余按最近活跃时间倒序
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

// -------------------- 独立 Skills 扫描（不含插件自带） --------------------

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
      if (!isDir && ent.isSymbolicLink()) {
        isDir = existsDir(fullPath);
      }
      if (!isDir) continue;
      const dedupeKey = ent.name.toLowerCase();
      if (seenDirNames.has(dedupeKey)) continue;
      seenDirNames.add(dedupeKey);

      const displayName = readSkillDisplayName(fullPath, ent.name);
      const id = `skill:${rootKey}:${ent.name}`;
      const targetDisabledDir = disabledDirs[0];

      skillRegistry.set(id, {
        kind: "standalone",
        dirName: ent.name,
        currentPath: fullPath,
        activeDir,
        disabledDir: targetDisabledDir,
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
  for (const d of disabledDirs) {
    readEntries(d, false);
  }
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

// -------------------- 独立 MCP 扫描（不含插件自带） --------------------

function readMcpConfigFile(filePath) {
  if (!existsFile(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return { mcpServers: {} };
    const parsed = parseJsonc(raw);
    if (!parsed || typeof parsed !== "object") return { mcpServers: {} };
    return parsed;
  } catch {
    return null;
  }
}

function scanMcpFile({ scope, scopeLabel, scopeKey, filePath }) {
  const data = readMcpConfigFile(filePath);
  if (!data || !data.mcpServers || typeof data.mcpServers !== "object") {
    return [];
  }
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

// -------------------- 本机全部插件扫描（全局库 + 项目 .agents/plugins/ 状态） --------------------

function buildPluginBadgeLabel(skillCount, mcpCount) {
  const parts = [];
  if (skillCount > 0) parts.push(`${skillCount} Skill`);
  if (mcpCount > 0) parts.push(`${mcpCount} MCP`);
  return parts.length > 0 ? parts.join(" · ") : "插件";
}

function normalizeGlobalPluginRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rawPath = raw.path ? uriToLocalPath(raw.path) : "";
  const name = raw.name || raw.id || (rawPath ? path.basename(rawPath) : "");
  if (!name || name === SELF_PLUGIN_NAME) return null;

  const fallbackPath = path.join(os.homedir(), ".gemini", "config", "plugins", name);
  const sourcePath = rawPath && existsDir(rawPath) ? normalizePath(rawPath) : existsDir(fallbackPath) ? fallbackPath : "";

  let enabled = true;
  if (typeof raw.enabled === "boolean") enabled = raw.enabled;
  else if (typeof raw.disabled === "boolean") enabled = !raw.disabled;
  else if (typeof raw.status === "string") enabled = raw.status.toLowerCase() !== "disabled";

  let skillCount = Array.isArray(raw.skills) ? raw.skills.filter(Boolean).length : 0;
  let mcpCount = 0;
  const rawMcps = raw.mcpServers || raw.mcps || raw.mcp;
  if (Array.isArray(rawMcps)) mcpCount = rawMcps.filter(Boolean).length;
  else if (rawMcps && typeof rawMcps === "object") mcpCount = Object.keys(rawMcps).length;

  if (sourcePath && existsDir(sourcePath)) {
    if (skillCount === 0) {
      const pSkillsDir = path.join(sourcePath, "skills");
      if (existsDir(pSkillsDir)) {
        try {
          skillCount = fs
            .readdirSync(pSkillsDir, { withFileTypes: true })
            .filter((ent) => !ent.name.startsWith(".") && ent.isDirectory()).length;
        } catch {
          // 忽略
        }
      }
    }
    if (mcpCount === 0) {
      const cfg = readMcpConfigFile(path.join(sourcePath, "mcp_config.json"));
      if (cfg && cfg.mcpServers && typeof cfg.mcpServers === "object") {
        mcpCount = Object.keys(cfg.mcpServers).length;
      }
    }
  }

  return {
    id: `plugin:${name}`,
    name,
    pluginName: name,
    sourcePath,
    enabled,
    skillCount,
    mcpCount,
    source: "plugin",
    sourceLabel: buildPluginBadgeLabel(skillCount, mcpCount),
    kind: "plugin",
  };
}

async function queryGlobalPluginsViaAgyCli() {
  const res = await runAgy(["plugin", "list", "--json"], 6000);
  if (!res.ok || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.plugins) ? parsed.plugins : null;
    if (!arr) return null;
    return arr.map(normalizeGlobalPluginRecord).filter(Boolean);
  } catch {
    return null;
  }
}

function queryGlobalPluginsViaLanguageServer() {
  return new Promise((resolve) => {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    if (!addr) {
      resolve(null);
      return;
    }
    const [host, portStr] = addr.split(":");
    const port = Number(portStr) || 5387;
    const body = "{}";
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    };
    if (process.env.ANTIGRAVITY_CSRF_TOKEN) {
      headers["x-codeium-csrf-token"] = process.env.ANTIGRAVITY_CSRF_TOKEN;
    }

    const req = http.request(
      {
        hostname: host || "localhost",
        port,
        path: "/exa.language_server_pb.LanguageServerService/GetAllPlugins",
        method: "POST",
        headers,
        timeout: 2500,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(raw);
            const arr = Array.isArray(parsed.plugins) ? parsed.plugins : [];
            resolve(
              arr
                .filter((p) => p && !p.isBuiltin)
                .map(normalizeGlobalPluginRecord)
                .filter(Boolean)
            );
          } catch {
            resolve(null);
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
    req.write(body);
    req.end();
  });
}

function queryGlobalPluginsFromDisk() {
  const pluginDir = path.join(os.homedir(), ".gemini", "config", "plugins");
  if (!existsDir(pluginDir)) return [];
  const records = [];
  let entries = [];
  try {
    entries = fs.readdirSync(pluginDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".") || !ent.isDirectory()) continue;
    const fullPath = path.join(pluginDir, ent.name);
    const manifestPath = path.join(fullPath, "plugin.json");
    if (!existsFile(manifestPath)) continue;
    try {
      const manifest = parseJsonc(fs.readFileSync(manifestPath, "utf8"));
      const name = manifest.name || ent.name;
      if (name === SELF_PLUGIN_NAME) continue;
      const rec = normalizeGlobalPluginRecord({
        name,
        disabled: Boolean(manifest.disabled),
        path: fullPath,
      });
      if (rec) records.push(rec);
    } catch {
      // 忽略损坏清单
    }
  }
  return records;
}

async function scanGlobalPluginCatalog() {
  let plugins = await queryGlobalPluginsViaAgyCli();
  if (!plugins) plugins = await queryGlobalPluginsViaLanguageServer();
  if (!plugins) plugins = queryGlobalPluginsFromDisk();

  globalPluginRegistry = new Map();
  for (const p of plugins) {
    globalPluginRegistry.set(p.name, p);
  }
  return plugins;
}

/**
 * 读取指定项目 .agents/plugins/ 中已启用的插件集合
 */
function readProjectPluginNames(projectPath) {
  const pluginsDir = path.join(projectPath, ".agents", "plugins");
  const enabledNames = new Set();
  if (!existsDir(pluginsDir)) return enabledNames;

  let entries = [];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return enabledNames;
  }

  for (const ent of entries) {
    if (ent.name.startsWith(".") || !ent.isDirectory()) continue;
    const fullPath = path.join(pluginsDir, ent.name);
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
    if (manifestName) enabledNames.add(manifestName);
    if (strippedDir) enabledNames.add(strippedDir);
  }
  return enabledNames;
}

function buildPluginsForProject(project, globalPlugins) {
  const enabledInProject = readProjectPluginNames(project.path);
  return globalPlugins.map((gp) => ({
    id: `proj-plugin:${project.id}:${gp.name}`,
    name: gp.name,
    pluginName: gp.name,
    enabled: enabledInProject.has(gp.name),
    skillCount: gp.skillCount,
    mcpCount: gp.mcpCount,
    source: "project",
    sourceLabel: gp.sourceLabel,
    kind: "project-plugin",
  }));
}

// -------------------- 汇总扫描 --------------------

async function scanAll({ scope = "" } = {}) {
  await refreshClientRoots();
  skillRegistry = new Map();
  mcpRegistry = new Map();

  const projects = discoverAntigravityProjects();
  const globalPlugins = await scanGlobalPluginCatalog();

  // 解析当前选中的范围：若未指定，优先选中当前工作区项目，否则为 global
  let selectedScope = scope;
  if (!selectedScope) {
    const currentProj = projects.find((p) => p.isCurrent);
    selectedScope = currentProj ? currentProj.id : "global";
  }
  if (selectedScope !== "global" && !projectRegistry.has(selectedScope)) {
    selectedScope = "global";
  }

  const targetProject = selectedScope === "global" ? null : projectRegistry.get(selectedScope);

  const plugins = targetProject
    ? buildPluginsForProject(targetProject, globalPlugins)
    : globalPlugins.map(({ sourcePath: _sp, ...rest }) => rest);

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
    projects: projects.map((p) => ({
      id: p.id,
      name: p.name,
      isCurrent: p.isCurrent,
      enabledCount: readProjectPluginNames(p.path).size,
    })),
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
  if (!existsDir(srcPath)) {
    throw new Error("未找到对应目录，请先刷新列表。");
  }
  if (fs.existsSync(destPath)) {
    throw new Error("目标位置已存在同名目录，已中止操作以防止覆盖。");
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      fs.cpSync(srcPath, destPath, { recursive: true, preserveTimestamps: true });
      if (!existsDir(destPath)) {
        throw new Error("跨卷复制失败，原目录已完整保留。");
      }
      fs.rmSync(srcPath, { recursive: true, force: false });
    } else {
      throw err;
    }
  }
}

async function handleToggleSkill(id, enabled, scope) {
  if (skillRegistry.size === 0) {
    await scanAll({ scope });
  }
  const entry = skillRegistry.get(id);
  if (!entry) {
    const state = await scanAll({ scope });
    return { ok: false, error: "未找到该独立 Skill，已自动刷新列表。", state };
  }

  const targetDir = enabled ? entry.activeDir : entry.disabledDir;
  const destPath = path.join(targetDir, entry.dirName);

  if (pathKey(entry.currentPath) === pathKey(destPath)) {
    const state = await scanAll({ scope });
    return { ok: true, state };
  }

  try {
    moveDirectoryLossless(entry.currentPath, destPath);
    const state = await scanAll({ scope });
    return { ok: true, state };
  } catch (err) {
    const state = await scanAll({ scope });
    return { ok: false, error: `切换失败：${err.message}`, state };
  }
}

function saveMcpBackupSnapshot(filePath, serverName, configObj) {
  try {
    const stashFile = path.join(PLUGIN_DATA, "mcp-backup.json");
    let stash = {};
    if (existsFile(stashFile)) {
      stash = parseJsonc(fs.readFileSync(stashFile, "utf8")) || {};
    }
    const key = `${pathKey(filePath)}::${serverName}`;
    stash[key] = {
      updatedAt: new Date().toISOString(),
      filePath,
      serverName,
      config: configObj,
    };
    writeJsonAtomic(stashFile, stash);
  } catch {
    // 备份失败不影响主配置写入
  }
}

async function handleToggleMcp(id, enabled, scope) {
  if (mcpRegistry.size === 0) {
    await scanAll({ scope });
  }
  const entry = mcpRegistry.get(id);
  if (!entry) {
    const state = await scanAll({ scope });
    return { ok: false, error: "未找到该独立 MCP 配置，已自动刷新列表。", state };
  }

  try {
    const configDoc = readMcpConfigFile(entry.filePath);
    if (!configDoc || !configDoc.mcpServers || !configDoc.mcpServers[entry.serverName]) {
      const state = await scanAll({ scope });
      return { ok: false, error: "配置文件中已不存在该 MCP 项。", state };
    }

    const serverCfg = configDoc.mcpServers[entry.serverName];
    saveMcpBackupSnapshot(entry.filePath, entry.serverName, serverCfg);

    if (enabled) delete serverCfg.disabled;
    else serverCfg.disabled = true;

    writeJsonAtomic(entry.filePath, configDoc);
    const state = await scanAll({ scope });
    return { ok: true, state };
  } catch (err) {
    const state = await scanAll({ scope });
    return { ok: false, error: `写入 MCP 配置失败：${err.message}`, state };
  }
}

async function handleToggleGlobalPlugin(pluginName, enabled) {
  if (!pluginName || pluginName === SELF_PLUGIN_NAME) {
    const state = await scanAll({ scope: "global" });
    return { ok: false, error: "不支持切换此插件。", state };
  }

  const subcmd = enabled ? "enable" : "disable";
  const res = await runAgy(["plugin", subcmd, pluginName], 10000);
  const state = await scanAll({ scope: "global" });

  if (!res.ok) {
    if (res.code === "ENOENT") {
      return {
        ok: false,
        error: "未检测到 agy CLI，请确认已加入系统 PATH 后重试。",
        state,
      };
    }
    const detail = (res.stderr || res.stdout || res.message || "").trim();
    return {
      ok: false,
      error: `切换插件失败${detail ? `：${detail}` : ""}`,
      state,
    };
  }

  return { ok: true, state };
}

async function handleDisableAllGlobalPlugins() {
  const plugins = await scanGlobalPluginCatalog();
  const enabledList = plugins.filter((p) => p.enabled);

  for (const p of enabledList) {
    const res = await runAgy(["plugin", "disable", p.name], 10000);
    if (!res.ok && res.code === "ENOENT") {
      const state = await scanAll({ scope: "global" });
      return {
        ok: false,
        error: "未检测到 agy CLI，请确认已加入系统 PATH 后重试。",
        state,
      };
    }
  }

  const state = await scanAll({ scope: "global" });
  return { ok: true, state };
}

/**
 * 项目级插件开关：直接写入/移除 <项目目录>/.agents/plugins/ws-<pluginName>/
 * 使用 ws- 前缀目录名，使 Antigravity 在全局关闭该插件时，仍能在此项目内正常启用该插件。
 */
function copyPluginDirClean(srcDir, destDir) {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  const tmpDir = `${destDir}.tmp.${process.pid}.${Date.now()}`;
  fs.cpSync(srcDir, tmpDir, {
    recursive: true,
    preserveTimestamps: true,
    filter: (src) => {
      const base = path.basename(src);
      if (base === ".git" || base.endsWith(".install.lock")) return false;
      return true;
    },
  });
  if (fs.existsSync(destDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
  }
  fs.renameSync(tmpDir, destDir);
}

async function handleToggleProjectPlugin(projectId, pluginName, enabled) {
  if (projectRegistry.size === 0) discoverAntigravityProjects();
  if (globalPluginRegistry.size === 0) await scanGlobalPluginCatalog();

  const project = projectRegistry.get(projectId);
  if (!project || !existsDir(project.path)) {
    const state = await scanAll({ scope: "global" });
    return { ok: false, error: "未找到该项目目录，已自动刷新。", state };
  }

  const pluginInfo = globalPluginRegistry.get(pluginName);
  if (!pluginInfo || pluginName === SELF_PLUGIN_NAME) {
    const state = await scanAll({ scope: projectId });
    return { ok: false, error: "未找到该插件。", state };
  }

  const pluginsDir = path.join(project.path, ".agents", "plugins");
  const wsDestDir = path.join(pluginsDir, `${WS_PLUGIN_PREFIX}${pluginName}`);
  const plainDestDir = path.join(pluginsDir, pluginName);

  try {
    if (enabled) {
      if (!pluginInfo.sourcePath || !existsDir(pluginInfo.sourcePath)) {
        const state = await scanAll({ scope: projectId });
        return { ok: false, error: `未找到插件 ${pluginName} 的本地源目录。`, state };
      }
      // 如果旧的无前缀目录存在，先移除以避免被全局禁用状态覆盖
      if (existsDir(plainDestDir)) {
        fs.rmSync(plainDestDir, { recursive: true, force: true });
      }
      copyPluginDirClean(pluginInfo.sourcePath, wsDestDir);
    } else {
      if (fs.existsSync(wsDestDir)) {
        fs.rmSync(wsDestDir, { recursive: true, force: true });
      }
      if (fs.existsSync(plainDestDir)) {
        // 对非 ws- 前缀的项目内目录，若全局有同名源则安全移除，否则无损移至 plugins-disabled
        if (pluginInfo.sourcePath && existsDir(pluginInfo.sourcePath)) {
          fs.rmSync(plainDestDir, { recursive: true, force: true });
        } else {
          const disabledDir = path.join(project.path, ".agents", "plugins-disabled", pluginName);
          moveDirectoryLossless(plainDestDir, disabledDir);
        }
      }
    }

    const state = await scanAll({ scope: projectId });
    return { ok: true, state };
  } catch (err) {
    const state = await scanAll({ scope: projectId });
    return { ok: false, error: `写入项目插件失败：${err.message}`, state };
  }
}

async function handleDisableAllProjectPlugins(projectId) {
  if (projectRegistry.size === 0) discoverAntigravityProjects();
  if (globalPluginRegistry.size === 0) await scanGlobalPluginCatalog();

  const project = projectRegistry.get(projectId);
  if (!project || !existsDir(project.path)) {
    const state = await scanAll({ scope: "global" });
    return { ok: false, error: "未找到该项目目录，已自动刷新。", state };
  }

  const pluginsDir = path.join(project.path, ".agents", "plugins");
  try {
    if (existsDir(pluginsDir)) {
      const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const fullPath = path.join(pluginsDir, ent.name);
        if (ent.name.startsWith(WS_PLUGIN_PREFIX) || globalPluginRegistry.has(ent.name)) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      }
    }
    const state = await scanAll({ scope: projectId });
    return { ok: true, state };
  } catch (err) {
    const state = await scanAll({ scope: projectId });
    return { ok: false, error: `清空项目插件失败：${err.message}`, state };
  }
}

// -------------------- MCP 工具与资源定义（全部 app-only，零 token 占用） --------------------

const TOOLS = [
  {
    name: "open_panel",
    title: "快捷开关",
    description: "打开本地插件、Skills 与 MCP 快捷开关面板。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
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
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "toggle_plugin",
    title: "切换全局插件",
    description: "调用 agy plugin enable/disable 切换全局插件状态。",
    inputSchema: {
      type: "object",
      properties: {
        pluginName: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["pluginName", "enabled"],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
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
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "disable_all_plugins",
    title: "全部关闭插件",
    description: "一键关闭当前视图（全局或指定项目）下的全部插件。",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "toggle_skill",
    title: "切换独立 Skill",
    description: "在 skills/ 与同级 skills-disabled/ 之间无损移动目录。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        enabled: { type: "boolean" },
        scope: { type: "string" },
      },
      required: ["id", "enabled"],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "toggle_mcp",
    title: "切换独立 MCP",
    description: "无损切换 mcp_config.json 中对应服务的 disabled 字段。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        enabled: { type: "boolean" },
        scope: { type: "string" },
      },
      required: ["id", "enabled"],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
];

function readAppHtml() {
  const htmlPath = process.env.QUICK_TOGGLE_APP_HTML || path.join(PLUGIN_ROOT, "assets", "app.html");
  return fs.readFileSync(htmlPath, "utf8");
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
        serverInfo: {
          name: SELF_PLUGIN_NAME,
          version: "1.2.0",
        },
      });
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
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
      return;
    }

    case "resources/read": {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        sendError(id, -32602, `未知资源：${uri}`);
        return;
      }
      try {
        const html = readAppHtml();
        sendResult(id, {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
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
      try {
        if (name === "open_panel") {
          const state = await scanAll({ scope: "" });
          sendResult(id, {
            content: [{ type: "text", text: "已加载快捷开关数据" }],
            structuredContent: { ok: true, state },
          });
          return;
        }
        if (name === "list_items") {
          const scope = typeof args.scope === "string" ? args.scope : "";
          const state = await scanAll({ scope });
          sendResult(id, {
            content: [{ type: "text", text: "已刷新状态" }],
            structuredContent: { ok: true, state },
          });
          return;
        }
        if (name === "toggle_plugin") {
          const result = await handleToggleGlobalPlugin(String(args.pluginName || ""), Boolean(args.enabled));
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "已切换" : result.error || "切换失败" }],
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
            content: [{ type: "text", text: result.ok ? "已写入项目插件" : result.error || "切换失败" }],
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
            content: [{ type: "text", text: result.ok ? "已全部关闭" : result.error || "操作失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_skill") {
          const scope = typeof args.scope === "string" ? args.scope : "global";
          const result = await handleToggleSkill(String(args.id || ""), Boolean(args.enabled), scope);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "已切换" : result.error || "切换失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_mcp") {
          const scope = typeof args.scope === "string" ? args.scope : "global";
          const result = await handleToggleMcp(String(args.id || ""), Boolean(args.enabled), scope);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "已切换" : result.error || "切换失败" }],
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
  if (msg.method === "notifications/initialized") {
    void refreshClientRoots();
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
