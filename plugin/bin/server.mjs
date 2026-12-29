#!/usr/bin/env node
/**
 * Antigravity 快捷开关（quick-toggle）零依赖 MCP Server
 * - 全部工具均设置 _meta.ui.visibility = ["app"]，零 token 占用
 * - 仅注册 aux_pane 与 global 侧边栏入口
 * - 无损开关本地 Skills / MCP 及已安装插件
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
const APP_URI = "ui://quick-toggle/app.html";
const APP_MIME = "text/html;profile=mcp-app";

// 解析命令行参数 (--data-dir=...)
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
// 服务端维护当前可操作项映射，防止前端传入任意路径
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
        try {
          if (r.uri.startsWith("file://")) {
            parsed.push(fileURLToPath(r.uri));
          } else {
            parsed.push(r.uri);
          }
        } catch {
          // 忽略无法解析的 URI
        }
      }
      clientRoots = parsed;
    }
  } catch {
    // 宿主不支持或超时时静默忽略
  }
}

// -------------------- 工具函数 --------------------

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

/**
 * 解析 JSON / JSONC（支持注释和尾逗号，空文件返回 {}）
 */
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
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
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

/**
 * 原子写入 JSON，避免中途崩溃损坏配置文件
 */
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

function execCommand(command, args, timeoutMs = 6000) {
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

// -------------------- 工作区探测 --------------------

function detectProjectRoots() {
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
    if (!norm || seen.has(key) || key === homeKey) continue;
    if (!existsDir(norm)) continue;
    seen.add(key);
    unique.push(norm);
  }
  return unique;
}

// -------------------- 独立 Skills 扫描 --------------------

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

function scanStandaloneSkills(projectRoots) {
  const home = os.homedir();
  const list = [];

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

  projectRoots.forEach((projRoot, idx) => {
    list.push(
      ...scanSkillPair({
        scope: "project",
        scopeLabel: "当前项目",
        rootKey: `project-${idx}`,
        activeDir: path.join(projRoot, ".agents", "skills"),
        disabledDirs: [path.join(projRoot, ".agents", "skills-disabled")],
      })
    );
  });

  return list;
}

// -------------------- 独立 MCP 扫描 --------------------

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

function scanStandaloneMcps(projectRoots) {
  const home = os.homedir();
  const list = [];

  list.push(
    ...scanMcpFile({
      scope: "global",
      scopeLabel: "全局",
      scopeKey: "global",
      filePath: path.join(home, ".gemini", "config", "mcp_config.json"),
    })
  );

  projectRoots.forEach((projRoot, idx) => {
    list.push(
      ...scanMcpFile({
        scope: "project",
        scopeLabel: "当前项目",
        scopeKey: `project-${idx}`,
        filePath: path.join(projRoot, ".agents", "mcp_config.json"),
      })
    );
  });

  return list;
}

// -------------------- 插件扫描（agy CLI -> Language Server -> 磁盘兜底） --------------------

function normalizePluginRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = raw.name || raw.id || (raw.path ? path.basename(raw.path) : "");
  if (!name || name === SELF_PLUGIN_NAME) return null;

  let enabled = true;
  if (typeof raw.enabled === "boolean") {
    enabled = raw.enabled;
  } else if (typeof raw.disabled === "boolean") {
    enabled = !raw.disabled;
  } else if (typeof raw.status === "string") {
    enabled = raw.status.toLowerCase() !== "disabled";
  }

  const skills = [];
  if (Array.isArray(raw.skills)) {
    for (const s of raw.skills) {
      if (typeof s === "string" && s.trim()) {
        skills.push(s.trim());
      } else if (s && typeof s === "object" && s.name) {
        skills.push(String(s.name));
      }
    }
  }

  const mcps = [];
  const rawMcps = raw.mcpServers || raw.mcps || raw.mcp || [];
  if (Array.isArray(rawMcps)) {
    for (const m of rawMcps) {
      if (typeof m === "string" && m.trim()) {
        mcps.push(m.trim());
      } else if (m && typeof m === "object") {
        const mName = m.serverName || m.name || m.id;
        if (mName) mcps.push(String(mName));
      }
    }
  } else if (rawMcps && typeof rawMcps === "object") {
    for (const mName of Object.keys(rawMcps)) {
      mcps.push(mName);
    }
  }

  // 如果 agy list 输出中没有展开 skills / mcps，但提供了 path，则从磁盘补齐名称
  if (raw.path && existsDir(raw.path)) {
    if (skills.length === 0) {
      const pSkillsDir = path.join(raw.path, "skills");
      if (existsDir(pSkillsDir)) {
        try {
          for (const ent of fs.readdirSync(pSkillsDir, { withFileTypes: true })) {
            if (!ent.name.startsWith(".") && ent.isDirectory()) {
              skills.push(readSkillDisplayName(path.join(pSkillsDir, ent.name), ent.name));
            }
          }
        } catch {
          // 忽略
        }
      }
    }
    if (mcps.length === 0) {
      const pMcpFile = path.join(raw.path, "mcp_config.json");
      const cfg = readMcpConfigFile(pMcpFile);
      if (cfg && cfg.mcpServers && typeof cfg.mcpServers === "object") {
        for (const mName of Object.keys(cfg.mcpServers)) {
          mcps.push(mName);
        }
      }
    }
  }

  return {
    name,
    enabled,
    isBuiltin: Boolean(raw.isBuiltin),
    skills,
    mcps,
  };
}

async function queryPluginsViaAgyCli() {
  const res = await execCommand("agy", ["plugin", "list", "--json"], 5000);
  if (!res.ok || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.plugins) ? parsed.plugins : null;
    if (!arr) return null;
    return arr.map(normalizePluginRecord).filter(Boolean);
  } catch {
    return null;
  }
}

function queryPluginsViaLanguageServer(projectRoots) {
  return new Promise((resolve) => {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    if (!addr) {
      resolve(null);
      return;
    }
    const [host, portStr] = addr.split(":");
    const port = Number(portStr) || 5387;
    const workspaceUris = projectRoots.map((p) => {
      const normalized = p.replace(/\\/g, "/");
      return normalized.startsWith("/") ? `file://${normalized}` : `file:///${normalized}`;
    });
    const body = JSON.stringify(workspaceUris.length ? { workspaceUris } : {});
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
            resolve(arr.map(normalizePluginRecord).filter(Boolean));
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

function queryPluginsFromDisk(projectRoots) {
  const roots = [path.join(os.homedir(), ".gemini", "config", "plugins")];
  for (const p of projectRoots) {
    roots.push(path.join(p, ".agents", "plugins"));
  }
  const records = [];
  const seen = new Set();

  for (const pluginDir of roots) {
    if (!existsDir(pluginDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(pluginDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") || !ent.isDirectory()) continue;
      const fullPath = path.join(pluginDir, ent.name);
      const manifestPath = path.join(fullPath, "plugin.json");
      if (!existsFile(manifestPath)) continue;
      try {
        const manifest = parseJsonc(fs.readFileSync(manifestPath, "utf8"));
        const name = manifest.name || ent.name;
        if (name === SELF_PLUGIN_NAME || seen.has(name)) continue;
        seen.add(name);
        const rec = normalizePluginRecord({
          name,
          disabled: Boolean(manifest.disabled),
          path: fullPath,
        });
        if (rec) records.push(rec);
      } catch {
        // 忽略损坏的清单
      }
    }
  }
  return records;
}

async function scanPluginItems(projectRoots) {
  let plugins = await queryPluginsViaAgyCli();
  if (!plugins) {
    plugins = await queryPluginsViaLanguageServer(projectRoots);
  }
  if (!plugins) {
    plugins = queryPluginsFromDisk(projectRoots);
  }

  const pluginSkills = [];
  const pluginMcps = [];

  for (const p of plugins) {
    for (const sName of p.skills) {
      pluginSkills.push({
        id: `plugin-skill:${p.name}:${sName}`,
        name: sName,
        source: "plugin",
        sourceLabel: "插件",
        kind: "plugin",
        pluginName: p.name,
        enabled: p.enabled,
      });
    }
    for (const mName of p.mcps) {
      pluginMcps.push({
        id: `plugin-mcp:${p.name}:${mName}`,
        name: mName,
        source: "plugin",
        sourceLabel: "插件",
        kind: "plugin",
        pluginName: p.name,
        enabled: p.enabled,
      });
    }
  }

  return { pluginSkills, pluginMcps };
}

// -------------------- 汇总扫描 --------------------

async function scanAll() {
  await refreshClientRoots();
  skillRegistry = new Map();
  mcpRegistry = new Map();

  const projectRoots = detectProjectRoots();
  const standaloneSkills = scanStandaloneSkills(projectRoots);
  const standaloneMcps = scanStandaloneMcps(projectRoots);
  const { pluginSkills, pluginMcps } = await scanPluginItems(projectRoots);

  const sortItems = (arr) =>
    arr.sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });

  const skills = sortItems([...standaloneSkills, ...pluginSkills]);
  const mcps = sortItems([...standaloneMcps, ...pluginMcps]);

  const enabledSkills = skills.filter((s) => s.enabled).length;
  const enabledMcps = mcps.filter((m) => m.enabled).length;

  return {
    summary: {
      enabledSkills,
      totalSkills: skills.length,
      enabledMcps,
      totalMcps: mcps.length,
    },
    skills,
    mcps,
  };
}

// -------------------- 无损开关实现 --------------------

function moveDirectoryLossless(srcPath, destPath) {
  if (!existsDir(srcPath)) {
    throw new Error("未找到对应的 Skill 目录，请先刷新列表。");
  }
  if (fs.existsSync(destPath)) {
    throw new Error("目标位置已存在同名 Skill 目录，已中止操作以防止覆盖。");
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

async function handleToggleSkill(id, enabled) {
  if (skillRegistry.size === 0) {
    await scanAll();
  }
  const entry = skillRegistry.get(id);
  if (!entry) {
    const state = await scanAll();
    return { ok: false, error: "未找到该独立 Skill，已自动刷新列表。", state };
  }

  const targetDir = enabled ? entry.activeDir : entry.disabledDir;
  const destPath = path.join(targetDir, entry.dirName);

  if (pathKey(entry.currentPath) === pathKey(destPath)) {
    const state = await scanAll();
    return { ok: true, state };
  }

  try {
    moveDirectoryLossless(entry.currentPath, destPath);
    const state = await scanAll();
    return { ok: true, state };
  } catch (err) {
    const state = await scanAll();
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

async function handleToggleMcp(id, enabled) {
  if (mcpRegistry.size === 0) {
    await scanAll();
  }
  const entry = mcpRegistry.get(id);
  if (!entry) {
    const state = await scanAll();
    return { ok: false, error: "未找到该独立 MCP 配置，已自动刷新列表。", state };
  }

  try {
    const configDoc = readMcpConfigFile(entry.filePath);
    if (!configDoc || !configDoc.mcpServers || !configDoc.mcpServers[entry.serverName]) {
      const state = await scanAll();
      return { ok: false, error: "配置文件中已不存在该 MCP 项。", state };
    }

    const serverCfg = configDoc.mcpServers[entry.serverName];
    saveMcpBackupSnapshot(entry.filePath, entry.serverName, serverCfg);

    if (enabled) {
      delete serverCfg.disabled;
    } else {
      serverCfg.disabled = true;
    }

    writeJsonAtomic(entry.filePath, configDoc);
    const state = await scanAll();
    return { ok: true, state };
  } catch (err) {
    const state = await scanAll();
    return { ok: false, error: `写入 MCP 配置失败：${err.message}`, state };
  }
}

async function handleTogglePlugin(pluginName, enabled) {
  if (!pluginName || pluginName === SELF_PLUGIN_NAME) {
    const state = await scanAll();
    return { ok: false, error: "不支持切换此插件。", state };
  }

  const subcmd = enabled ? "enable" : "disable";
  const res = await execCommand("agy", ["plugin", subcmd, pluginName], 10000);
  const state = await scanAll();

  if (!res.ok) {
    if (res.code === "ENOENT") {
      return {
        ok: false,
        error: "未检测到 agy CLI，请在安装 agy 后重试，或在 Antigravity 插件页手动切换。",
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

// -------------------- MCP 工具与资源定义 --------------------

const TOOLS = [
  {
    name: "open_panel",
    title: "快捷开关",
    description: "打开本地 Skills 与 MCP 快捷开关面板。",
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
    description: "重新扫描本地与插件中的 Skills 和 MCP 状态。",
    inputSchema: {
      type: "object",
      properties: {},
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
    name: "toggle_plugin",
    title: "切换插件状态",
    description: "调用 agy plugin enable/disable 切换已安装插件状态。",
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
          version: "1.0.0",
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
            description: "本地 Skills 与 MCP 极简开关面板",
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
        if (name === "open_panel" || name === "list_items") {
          const state = await scanAll();
          sendResult(id, {
            content: [{ type: "text", text: "已刷新本地 Skills 与 MCP 状态" }],
            structuredContent: { ok: true, state },
          });
          return;
        }
        if (name === "toggle_skill") {
          const result = await handleToggleSkill(String(args.id || ""), Boolean(args.enabled));
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "已切换" : result.error || "切换失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_mcp") {
          const result = await handleToggleMcp(String(args.id || ""), Boolean(args.enabled));
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "已切换" : result.error || "切换失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_plugin") {
          const result = await handleTogglePlugin(String(args.pluginName || ""), Boolean(args.enabled));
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

  // 响应我方发出的请求（如 roots/list）
  if (msg.id !== undefined && !msg.method) {
    const pending = pendingOutbound.get(msg.id);
    if (pending) {
      clearTimeout(pending.timer);
      pendingOutbound.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(msg.error.message || "RPC error"));
      } else {
        pending.resolve(msg.result);
      }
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
