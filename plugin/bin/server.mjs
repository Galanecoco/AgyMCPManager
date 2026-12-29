#!/usr/bin/env node
/**
 * Antigravity 快捷开关（quick-toggle）零依赖 MCP Server v1.9.0
 * - 全部工具均设置 _meta.ui.visibility = ["app"]，零 token 占用
 * - 固定 A-Z 首字母排序，支持实时搜索与安全删除
 * - 一切以用户鼠标点击为最高优先级：点击项目即切该项目，点击对话即跟随该对话所属（项目或全局）
 * - 服务端缓存宿主主题与上次开关状态，跨 iframe 切换也执行两阶段「先滑动、到底再变色」平滑过渡
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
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
const STATE_VERSION = 3;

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

// 运行时状态与轻量缓存
let clientRoots = [];
let clientSupportsRoots = false;
let nextOutboundId = 1;
const pendingOutbound = new Map();
let cachedAgyBin = null;
let cachedHtml = null;

let projectRegistry = new Map(); // proj:<id> -> { id, rawId, name, path, isCurrent }
let projectByRawId = new Map(); // <rawId> -> proj:<id>
let globalPluginRegistry = new Map(); // pluginName -> { ... }
let globalSkillCatalog = new Map(); // dirNameLower -> { dirName, name, sourcePath, originScope, originLabel }
let globalActiveSkillLowers = new Set(); // dirNameLower -> globally active standalone skills
let skillRegistry = new Map(); // id -> { ... }
let mcpRegistry = new Map(); // id -> { ... }
let cachedSummariesDb = null;
let cachedSummariesDbPath = "";
let cachedHostTheme = "";
let cachedHostVars = {};
let lastPresentedState = {
  scope: "",
  atMs: 0,
  switches: new Map(), // rowKey -> { checked: boolean, locked: boolean }
};

// app_storage.json 与 annotations 增量状态追踪（用于毫秒级捕捉新建对话切换项目工作区）
let appStorageCache = {
  mtimeMs: -1,
  size: -1,
  parsed: null,
};
let prevAppStorageTracker = {
  initialized: false,
  newConvoLastProject: null,
  paneSet: new Set(),
  draftMap: new Map(),
  collapsedSet: new Set(),
  lastTransitionProjRawId: "",
  lastTransitionMs: 0,
};
const annotationTimeCache = new Map(); // filename -> { mtimeMs, viewMs, archived }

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

function sendClientRequest(method, params = {}, timeoutMs = 120) {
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
    const res = await sendClientRequest("roots/list", {}, 120);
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
    // 无响应立即跳过，绝不阻塞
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

function cleanInputPath(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return "";
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    s = path.join(os.homedir(), s.slice(2));
  }
  try {
    return path.resolve(s);
  } catch {
    return s;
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

function compareAlphaAZ(aName, bName) {
  const a = String(aName || "").trim();
  const b = String(bName || "").trim();
  const aAscii = /^[A-Za-z0-9]/.test(a);
  const bAscii = /^[A-Za-z0-9]/.test(b);
  if (aAscii !== bAscii) return aAscii ? -1 : 1;
  const locale = aAscii ? "en" : "zh-CN";
  const cmp = a.localeCompare(b, locale, { sensitivity: "base", numeric: true });
  if (cmp !== 0) return cmp;
  return a.localeCompare(b, "en");
}

function isPathInsideDir(targetPath, parentDir) {
  if (!targetPath || !parentDir) return false;
  const normTarget = normalizePath(targetPath);
  const normParent = normalizePath(parentDir);
  if (!normTarget || !normParent || pathKey(normTarget) === pathKey(normParent)) return false;
  const rel = path.relative(normParent, normTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function updateHostThemeCache(hostTheme, hostVars) {
  if (hostTheme === "dark" || hostTheme === "light") {
    cachedHostTheme = hostTheme;
  }
  if (hostVars && typeof hostVars === "object" && !Array.isArray(hostVars)) {
    const clean = {};
    for (const [k, v] of Object.entries(hostVars)) {
      if (typeof k !== "string" || typeof v !== "string") continue;
      if (!/^--[a-zA-Z0-9-]+$/.test(k)) continue;
      const val = v.trim();
      if (!val || val.length > 200 || /[;{}<>]/.test(val)) continue;
      clean[k] = val;
    }
    if (Object.keys(clean).length > 0) {
      cachedHostVars = clean;
    }
  }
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

function computePanelSig(sc) {
  if (!sc || typeof sc !== "object") return "";
  const st = sc.state;
  if (!st || typeof st !== "object") return "";
  const gen = st.generatedAtMs || sc.generatedAtMs || "";
  const scope = String(st.selectedScope || "");
  const projPart = Array.isArray(st.projects)
    ? st.projects.map((p) => `${p.id || ""}:${p.isCurrent ? 1 : 0}:${p.enabledCount ?? ""}`).join(",")
    : "";
  const pPart = Array.isArray(st.plugins)
    ? st.plugins.map((p) => `${p.name || ""}:${p.enabled ? 1 : 0}`).join(",")
    : "";
  const sPart = Array.isArray(st.skills)
    ? st.skills.map((s) => `${s.name || ""}:${s.enabled ? 1 : 0}`).join(",")
    : "";
  const mPart = Array.isArray(st.mcps)
    ? st.mcps.map((m) => `${m.name || ""}:${m.enabled ? 1 : 0}`).join(",")
    : "";
  return `${gen}|${scope}#J[${projPart}]#P[${pPart}]#S[${sPart}]#M[${mPart}]`;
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
  if (process.env.QUICK_TOGGLE_AGY_MOCK_SCRIPT && existsFile(process.env.QUICK_TOGGLE_AGY_MOCK_SCRIPT)) {
    return execCommand(process.execPath, [process.env.QUICK_TOGGLE_AGY_MOCK_SCRIPT, ...args], timeoutMs);
  }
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

// -------------------- 本机项目列表读取 + 精准活动项目/新建对话工作区检测 --------------------

function getAntigravityAppStoragePath() {
  const home = os.homedir();
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Antigravity", "app_storage.json");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Antigravity", "app_storage.json");
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "Antigravity", "app_storage.json");
}

function readAppStorageSnapshot() {
  const filePath = getAntigravityAppStoragePath();
  let st;
  try {
    st = fs.statSync(filePath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  if (appStorageCache.parsed && appStorageCache.mtimeMs === st.mtimeMs && appStorageCache.size === st.size) {
    return appStorageCache.parsed;
  }

  try {
    const doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const newConvoLastProject = String(doc["new-convo-last-selected-project"] || "").trim();
    let collapsedList = [];
    try {
      if (doc["sidebar_collapsed_sections"]) {
        const parsedCol = JSON.parse(doc["sidebar_collapsed_sections"]);
        if (Array.isArray(parsedCol)) collapsedList = parsedCol.map(String);
      }
    } catch {
      // 忽略
    }

    const draftMap = new Map(); // rawProjId -> draftCid
    const draftReverse = new Map(); // draftCid -> rawProjId
    const paneOrder = [];
    const paneTokens = new Map(); // cid -> { panelToken, panelSig }

    if (doc["aux-pane-v2-session"]) {
      try {
        const v2 = JSON.parse(doc["aux-pane-v2-session"]);
        if (v2 && v2.draftCascadeIds && typeof v2.draftCascadeIds === "object") {
          for (const [rawProjId, draftCid] of Object.entries(v2.draftCascadeIds)) {
            if (!draftCid) continue;
            draftMap.set(String(rawProjId), String(draftCid));
            draftReverse.set(String(draftCid), String(rawProjId));
          }
        }
        if (v2 && v2.conversationPanes && typeof v2.conversationPanes === "object") {
          for (const [cid, pane] of Object.entries(v2.conversationPanes)) {
            paneOrder.push(cid);
            const tabs = Array.isArray(pane?.tabs) ? pane.tabs : [];
            const qtTab = tabs.find(
              (t) =>
                t?.content?.mcpAppView?.serverName === "quick-toggle_quick-toggle" ||
                String(t?.id || "").includes("quick-toggle")
            );
            const rawJson = qtTab?.content?.mcpAppView?.invocation?.callToolResultJson;
            if (typeof rawJson === "string" && rawJson.length > 0) {
              try {
                const parsedRes = JSON.parse(rawJson);
                const sc = parsedRes?.structuredContent;
                paneTokens.set(cid, {
                  panelToken: String(sc?.panelToken || ""),
                  panelSig: computePanelSig(sc),
                });
              } catch {
                // 忽略单条解析异常
              }
            }
          }
        }
      } catch {
        // 忽略
      }
    }

    const collapsedSet = new Set(collapsedList);
    const paneSet = new Set(paneOrder);

    // 增量检测刚发生的 UI 项目切换动作
    if (!prevAppStorageTracker.initialized) {
      prevAppStorageTracker.initialized = true;
      prevAppStorageTracker.newConvoLastProject = newConvoLastProject;
      prevAppStorageTracker.paneSet = paneSet;
      prevAppStorageTracker.draftMap = draftMap;
      prevAppStorageTracker.collapsedSet = collapsedSet;
    } else {
      let detectedRawProj = "";

      // 1) 新建对话面板刚切换了项目工作区选择器
      if (newConvoLastProject !== prevAppStorageTracker.newConvoLastProject) {
        detectedRawProj = newConvoLastProject || "outside-of-project";
      }

      // 2) 新增了某个项目的草稿会话面板（首次点进该项目或该草稿挂载侧边栏）
      if (!detectedRawProj) {
        for (const cid of paneOrder) {
          if (!prevAppStorageTracker.paneSet.has(cid) && draftReverse.has(cid)) {
            detectedRawProj = draftReverse.get(cid);
          }
        }
      }

      // 3) draftCascadeIds 新增或更新了某个项目的草稿 ID
      if (!detectedRawProj) {
        for (const [projRaw, dCid] of draftMap.entries()) {
          if (prevAppStorageTracker.draftMap.get(projRaw) !== dCid) {
            detectedRawProj = projRaw;
          }
        }
      }

      // 4) 左侧边栏刚点开（展开）了某个原本折叠的项目
      if (!detectedRawProj) {
        for (const prevColId of prevAppStorageTracker.collapsedSet) {
          if (!collapsedSet.has(prevColId)) {
            detectedRawProj = prevColId;
            break;
          }
        }
      }

      if (detectedRawProj) {
        prevAppStorageTracker.lastTransitionProjRawId = detectedRawProj;
        prevAppStorageTracker.lastTransitionMs = st.mtimeMs;
      }

      prevAppStorageTracker.newConvoLastProject = newConvoLastProject;
      prevAppStorageTracker.paneSet = paneSet;
      prevAppStorageTracker.draftMap = draftMap;
      prevAppStorageTracker.collapsedSet = collapsedSet;
    }

    const snapshot = {
      mtimeMs: st.mtimeMs,
      newConvoLastProject,
      draftMap,
      draftReverse,
      paneOrder,
      paneTokens,
      lastTransitionProjRawId: prevAppStorageTracker.lastTransitionProjRawId,
      lastTransitionMs: prevAppStorageTracker.lastTransitionMs,
    };

    appStorageCache = { mtimeMs: st.mtimeMs, size: st.size, parsed: snapshot };
    return snapshot;
  } catch {
    return null;
  }
}

function readLatestAnnotationViews() {
  const annDir = path.join(os.homedir(), ".gemini", "antigravity", "annotations");
  const result = new Map(); // cid -> { mtimeMs, viewMs, hasExplicitViewTime, archived }
  if (!existsDir(annDir)) return result;

  let entries = [];
  try {
    entries = fs.readdirSync(annDir, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith(".pbtxt")) continue;
    const cid = ent.name.slice(0, -".pbtxt".length);
    const fullPath = path.join(annDir, ent.name);
    try {
      const st = fs.statSync(fullPath);
      const cached = annotationTimeCache.get(ent.name);
      if (cached && cached.mtimeMs === st.mtimeMs) {
        result.set(cid, cached);
        continue;
      }
      const text = fs.readFileSync(fullPath, "utf8");
      const archived = /\barchived\s*:\s*true\b/.test(text);
      let viewMs = 0;
      let hasExplicitViewTime = false;
      const viewMatch = text.match(/last_user_view_time\s*:\s*\{\s*seconds\s*:\s*(\d+)(?:\s+nanos\s*:\s*(\d+))?/);
      if (viewMatch) {
        const sec = Number(viewMatch[1] || 0);
        const nanos = Number(viewMatch[2] || 0);
        if (sec > 0) {
          viewMs = sec * 1000 + Math.floor(nanos / 1e6);
          hasExplicitViewTime = true;
        }
      }
      const record = { mtimeMs: st.mtimeMs, viewMs, hasExplicitViewTime, archived };
      annotationTimeCache.set(ent.name, record);
      result.set(cid, record);
    } catch {
      // 忽略
    }
  }
  return result;
}

function detectExplicitWorkspaceRoots(callMeta = null) {
  const homeKey = pathKey(os.homedir());
  const pluginRootKey = pathKey(PLUGIN_ROOT);
  const geminiConfigKey = pathKey(path.join(os.homedir(), ".gemini"));
  const candidates = [];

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

function getSummariesDb() {
  const dbPath = path.join(os.homedir(), ".gemini", "antigravity", "conversation_summaries.db");
  if (!existsFile(dbPath)) {
    if (cachedSummariesDb) {
      try {
        cachedSummariesDb.close();
      } catch {
        // 忽略
      }
      cachedSummariesDb = null;
      cachedSummariesDbPath = "";
    }
    return null;
  }
  if (cachedSummariesDb && cachedSummariesDbPath === dbPath) {
    return cachedSummariesDb;
  }
  if (cachedSummariesDb) {
    try {
      cachedSummariesDb.close();
    } catch {
      // 忽略
    }
    cachedSummariesDb = null;
  }
  try {
    cachedSummariesDb = new DatabaseSync(dbPath, { readOnly: true, timeout: 150 });
    cachedSummariesDbPath = dbPath;
    return cachedSummariesDb;
  } catch {
    cachedSummariesDb = null;
    cachedSummariesDbPath = "";
    return null;
  }
}

function queryConversationSummariesInfo(extraIds = []) {
  const byId = new Map();

  const runQuery = (db) => {
    const recentRows = db
      .prepare(
        `SELECT conversation_id, project_id, workspace_uris, last_modified_time, parent_conversation_id, killed
         FROM conversation_summaries
         WHERE coalesce(parent_conversation_id, '') = ''
           AND coalesce(killed, 0) = 0
         ORDER BY last_modified_time DESC
         LIMIT 30`
      )
      .all();

    for (const r of recentRows) {
      byId.set(String(r.conversation_id), r);
    }

    const stmtById = db.prepare(
      `SELECT conversation_id, project_id, workspace_uris, last_modified_time, parent_conversation_id, killed
       FROM conversation_summaries
       WHERE conversation_id = ?`
    );
    for (const cid of extraIds) {
      if (!cid || byId.has(cid)) continue;
      const row = stmtById.get(cid);
      if (row) byId.set(String(row.conversation_id), row);
    }
    return { byId, recentRows };
  };

  let db = getSummariesDb();
  if (!db) return { byId, recentRows: [] };
  try {
    return runQuery(db);
  } catch {
    try {
      db.close();
    } catch {
      // 忽略
    }
    cachedSummariesDb = null;
    cachedSummariesDbPath = "";
    db = getSummariesDb();
    if (!db) return { byId, recentRows: [] };
    try {
      return runQuery(db);
    } catch {
      return { byId, recentRows: [] };
    }
  }
}

function resolveRowToProjectTarget(row) {
  if (!row) return null;
  const rawProjectId = String(row.project_id || "").trim();
  let workspacePath = "";
  if (row.workspace_uris) {
    try {
      const uris = JSON.parse(String(row.workspace_uris));
      if (Array.isArray(uris) && typeof uris[0] === "string") {
        const local = uriToLocalPath(uris[0]);
        if (local && existsDir(local)) workspacePath = normalizePath(local);
      }
    } catch {
      // 忽略
    }
  }
  if ((!rawProjectId || rawProjectId === "outside-of-project") && !workspacePath) {
    return { isGlobal: true, rawProjectId: "", workspacePath: "" };
  }
  return {
    isGlobal: false,
    rawProjectId: rawProjectId === "outside-of-project" ? "" : rawProjectId,
    workspacePath,
  };
}

/**
 * 严格以「用户鼠标最近一次点击」为最高优先级：
 * - 点击某个项目（无论该项目下有没有未归档对话）-> 立即显示该项目
 * - 点击某个对话框 -> 属于项目就显示该项目，独立对话就显示全局
 * - 绝不被后台 AI 正在生成的其他对话的 last_modified_time 抢占焦点
 */
function detectActiveProjectTarget({ panelToken = "", panelSig = "", isMount = false } = {}) {
  const appSnap = readAppStorageSnapshot();
  const annViews = readLatestAnnotationViews();

  // 取最近被鼠标点击查看过的前 10 个会话（含归档会话，只要刚被点击查看就会刷新 last_user_view_time）
  const topViewedEntries = [...annViews.entries()]
    .filter(([, info]) => info.hasExplicitViewTime && info.viewMs > 0)
    .sort((a, b) => b[1].viewMs - a[1].viewMs)
    .slice(0, 10);
  const extraLookupIds = topViewedEntries.map(([cid]) => cid);
  if (appSnap) {
    for (const cid of appSnap.paneOrder) {
      if (!appSnap.draftReverse.has(cid)) extraLookupIds.push(cid);
    }
  }

  const { byId } = queryConversationSummariesInfo(extraLookupIds);

  // 严格分离「用户鼠标点击查看的对话（last_user_view_time）」与「后台修改兜底（last_modified_time）」
  let bestClickConvoRow = null;
  let bestClickConvoMs = 0;
  let bestFallbackModRow = null;
  let bestFallbackModMs = 0;

  for (const [cid, row] of byId.entries()) {
    if (row.parent_conversation_id || Number(row.killed || 0) !== 0) continue;
    const ann = annViews.get(cid);
    if (ann && ann.hasExplicitViewTime && ann.viewMs > bestClickConvoMs) {
      bestClickConvoMs = ann.viewMs;
      bestClickConvoRow = row;
    }
    if (!ann?.archived) {
      const modMs = Date.parse(String(row.last_modified_time || "")) || 0;
      if (modMs > bestFallbackModMs) {
        bestFallbackModMs = modMs;
        bestFallbackModRow = row;
      }
    }
  }

  const rawProjToTarget = (rawP) => {
    if (!rawP || rawP === "outside-of-project") {
      return { isGlobal: true, rawProjectId: "", workspacePath: "" };
    }
    return { isGlobal: false, rawProjectId: rawP, workspacePath: "" };
  };

  const cidToTarget = (cid) => {
    if (appSnap && appSnap.draftReverse.has(cid)) {
      return rawProjToTarget(appSnap.draftReverse.get(cid));
    }
    const row = byId.get(cid);
    if (row) return resolveRowToProjectTarget(row);
    return null;
  };

  // 1) 若当前右侧面板携带了唯一 panelToken / panelSig，直接精确锁定用户当前点中的会话或项目草稿
  if (appSnap && (panelToken || panelSig)) {
    let matchingCids = [];
    if (panelToken) {
      for (const [cid, info] of appSnap.paneTokens.entries()) {
        if (info.panelToken && info.panelToken === panelToken) matchingCids.push(cid);
      }
    }
    if (matchingCids.length === 0 && panelSig) {
      for (const [cid, info] of appSnap.paneTokens.entries()) {
        if (info.panelSig && info.panelSig === panelSig) matchingCids.push(cid);
      }
    }

    if (matchingCids.length === 1) {
      const exactCid = matchingCids[0];
      // 若是在新建对话草稿面板中刚刚通过下拉框切换了目标项目，优先响应本次点击切换
      if (
        appSnap.draftReverse.has(exactCid) &&
        appSnap.lastTransitionMs > 0 &&
        appSnap.lastTransitionMs >= appSnap.mtimeMs - 50 &&
        appSnap.lastTransitionProjRawId
      ) {
        return rawProjToTarget(appSnap.lastTransitionProjRawId);
      }
      const target = cidToTarget(exactCid);
      if (target) return target;
    }

    if (matchingCids.length > 1) {
      const nonArchived = matchingCids.filter((cid) => {
        if (appSnap.draftReverse.has(cid)) return true;
        const cachedAnn = annotationTimeCache.get(`${cid}.pbtxt`);
        return !(cachedAnn && cachedAnn.archived);
      });
      const candidates = nonArchived.length > 0 ? nonArchived : matchingCids;

      const candidateTargets = candidates.map((cid) => ({ cid, target: cidToTarget(cid) })).filter((x) => x.target);
      if (candidateTargets.length > 0) {
        const uniqKeys = new Set(
          candidateTargets.map((x) => (x.target.isGlobal ? "global" : `proj:${x.target.rawProjectId}`))
        );
        if (uniqKeys.size === 1) {
          return candidateTargets[0].target;
        }
      }

      // 在多个历史无 token 候选中，严格比较「项目点击时间」与「对话点击查看时间（last_user_view_time）」
      let bestCandClickCid = null;
      let bestCandClickMs = 0;
      for (const cid of candidates) {
        if (appSnap.draftReverse.has(cid)) continue;
        const ann = annViews.get(cid);
        if (ann && ann.hasExplicitViewTime && ann.viewMs > bestCandClickMs) {
          bestCandClickMs = ann.viewMs;
          bestCandClickCid = cid;
        }
      }

      if (appSnap.lastTransitionProjRawId && appSnap.lastTransitionMs > bestCandClickMs) {
        return rawProjToTarget(appSnap.lastTransitionProjRawId);
      }
      if (bestCandClickCid && bestCandClickMs >= bestClickConvoMs - 2000) {
        const t = cidToTarget(bestCandClickCid);
        if (t) return t;
      }
      if (isMount && appSnap.newConvoLastProject) {
        const draftForNewConvo = appSnap.draftMap.get(appSnap.newConvoLastProject);
        if (draftForNewConvo && candidates.includes(draftForNewConvo) && appSnap.mtimeMs > bestClickConvoMs) {
          return rawProjToTarget(appSnap.newConvoLastProject);
        }
      }
    }
  }

  // 2) 全局统一鼠标点击仲裁（用于 SSR 首帧、左侧固定面板以及无 token 旧面板）：
  //    明确比较「最近一次点击项目（lastTransitionMs）」与「最近一次点击对话（last_user_view_time）」
  if (appSnap && appSnap.lastTransitionProjRawId && appSnap.lastTransitionMs > bestClickConvoMs) {
    return rawProjToTarget(appSnap.lastTransitionProjRawId);
  }

  if (bestClickConvoRow) {
    return resolveRowToProjectTarget(bestClickConvoRow);
  }

  // 3) 首次冷启动且尚无任何点击记录时的兜底
  if (appSnap && appSnap.newConvoLastProject) {
    return rawProjToTarget(appSnap.newConvoLastProject);
  }
  if (bestFallbackModRow) {
    return resolveRowToProjectTarget(bestFallbackModRow);
  }

  return null;
}

function discoverAntigravityProjects({ callMeta = null, panelToken = "", panelSig = "", isMount = false } = {}) {
  const explicitRoots = detectExplicitWorkspaceRoots(callMeta);
  const explicitProjectId =
    (callMeta && typeof callMeta.projectId === "string" && callMeta.projectId.trim()) ||
    (process.env.ANTIGRAVITY_PROJECT_ID || "").trim();

  let detectedTarget = null;
  if (explicitRoots.length === 0 && !explicitProjectId) {
    detectedTarget = detectActiveProjectTarget({ panelToken, panelSig, isMount });
  }

  const activeRoots = [...explicitRoots];
  if (detectedTarget && !detectedTarget.isGlobal && detectedTarget.workspacePath) {
    activeRoots.push(detectedTarget.workspacePath);
  }
  const activePathKeys = new Set(activeRoots.map(pathKey));
  const activeRawProjectId =
    explicitProjectId || (detectedTarget && !detectedTarget.isGlobal ? detectedTarget.rawProjectId : "");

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

  discovered.sort((a, b) => compareAlphaAZ(a.name, b.name));

  projectRegistry = new Map();
  projectByRawId = new Map();
  for (const p of discovered) {
    projectRegistry.set(p.id, p);
    projectByRawId.set(p.rawId, p.id);
  }

  return discovered.map(({ id, rawId, name, path: pPath, isCurrent }) => ({
    id,
    rawId,
    name,
    path: pPath,
    isCurrent,
  }));
}

// -------------------- 全机插件目录汇聚（含全局插件 + 内置插件 Swarm + 各项目自定义插件如 AWS） --------------------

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

function buildPluginBadgeLabel(skillCount, mcpCount, isBuiltin, isProjectOrigin = false) {
  const parts = [];
  if (skillCount > 0) parts.push(`${skillCount} Skill`);
  if (mcpCount > 0) parts.push(`${mcpCount} MCP`);
  if (parts.length > 0) return parts.join(" · ");
  if (isProjectOrigin) return "项目插件";
  return isBuiltin ? "内置插件" : "插件";
}

function collectSkillDirsRecursive(rootDir, maxDepth = 4) {
  const found = [];
  const seen = new Set();

  const walk = (dir, depth) => {
    if (depth > maxDepth || !existsDir(dir)) return;
    if (existsFile(path.join(dir, "SKILL.md"))) {
      const k = pathKey(dir);
      if (!seen.has(k)) {
        seen.add(k);
        found.push(dir);
      }
      return;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "dist" || ent.name === "build") continue;
      // 允许深入 .agents / .claude 等常见技能包隐藏目录，跳过其他无关隐藏目录
      if (ent.name.startsWith(".") && ![".agents", ".claude", ".gemini", ".cursor"].includes(ent.name)) continue;
      walk(path.join(dir, ent.name), depth + 1);
    }
  };

  walk(rootDir, 0);
  return found;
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
  } else {
    skillCount = collectSkillDirsRecursive(pluginDir, 3).length;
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

function scanUnifiedPluginCatalog(projects = []) {
  const overrides = readPluginEnablementOverrides();
  const scanRoots = [
    { dirPath: path.join(os.homedir(), ".gemini", "config", "plugins"), isBuiltin: false, origin: "global" },
    { dirPath: path.join(os.homedir(), ".gemini", "antigravity", "builtin", "plugins"), isBuiltin: true, origin: "builtin" },
  ];

  const records = [];
  const seen = new Set();

  for (const { dirPath, isBuiltin, origin } of scanRoots) {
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
      let manifest = {};
      if (existsFile(manifestPath)) {
        try {
          manifest = parseJsonc(fs.readFileSync(manifestPath, "utf8")) || {};
        } catch {
          continue;
        }
      } else {
        const probe = countPluginContents(fullPath);
        if (probe.skillCount === 0 && probe.mcpCount === 0) continue;
      }

      try {
        const name = (manifest.name && String(manifest.name).trim()) || ent.name;
        if (name === SELF_PLUGIN_NAME || seen.has(name)) continue;
        seen.add(name);

        const { skillCount, mcpCount } = countPluginContents(fullPath);

        let enabled = !Boolean(manifest.disabled);
        if (overrides.has(ent.name)) enabled = overrides.get(ent.name);
        else if (overrides.has(name)) enabled = overrides.get(name);

        records.push({
          id: `plugin:${name}`,
          rowKey: `plugin:${name.toLowerCase()}`,
          name,
          pluginName: name,
          dirName: ent.name,
          sourcePath: fullPath,
          origin,
          isGlobalInstalled: true,
          isBuiltin,
          deletable: !isBuiltin,
          enabled,
          globalEnabled: enabled,
          skillCount,
          mcpCount,
          source: "plugin",
          sourceLabel: buildPluginBadgeLabel(skillCount, mcpCount, isBuiltin, false),
          kind: "plugin",
        });
      } catch {
        // 忽略
      }
    }
  }

  // 同时汇聚所有本地项目 .agents/plugins 与 .agents/plugins-disabled 中的独有插件（例如 AWS 项目下的 aws-skills-project）
  for (const proj of projects) {
    const subDirs = [
      path.join(proj.path, ".agents", "plugins"),
      path.join(proj.path, ".agents", "plugins-disabled"),
    ];
    for (const sDir of subDirs) {
      if (!existsDir(sDir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(sDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (ent.name.startsWith(".") || !ent.isDirectory()) continue;
        const stripped = ent.name.startsWith(WS_PLUGIN_PREFIX)
          ? ent.name.slice(WS_PLUGIN_PREFIX.length)
          : ent.name;
        if (seen.has(stripped)) continue;

        const fullPath = path.join(sDir, ent.name);
        const manifestPath = path.join(fullPath, "plugin.json");
        if (!existsFile(manifestPath)) continue;

        try {
          const manifest = parseJsonc(fs.readFileSync(manifestPath, "utf8"));
          const name = (manifest.name && String(manifest.name).trim()) || stripped;
          if (!name || name === SELF_PLUGIN_NAME || seen.has(name)) continue;
          seen.add(name);

          const { skillCount, mcpCount } = countPluginContents(fullPath);
          records.push({
            id: `plugin:${name}`,
            rowKey: `plugin:${name.toLowerCase()}`,
            name,
            pluginName: name,
            dirName: ent.name,
            sourcePath: fullPath,
            origin: "project",
            originProjectId: proj.id,
            originProjectName: proj.name,
            isGlobalInstalled: false,
            isBuiltin: false,
            deletable: true,
            enabled: false, // 仅存在于项目目录时，全局默认视为未开启
            globalEnabled: false,
            skillCount,
            mcpCount,
            source: "plugin",
            sourceLabel: buildPluginBadgeLabel(skillCount, mcpCount, false, true),
            kind: "plugin",
          });
        } catch {
          // 忽略
        }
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
    rowKey: gp.rowKey || `plugin:${gp.name.toLowerCase()}`,
    name: gp.name,
    pluginName: gp.name,
    origin: gp.origin,
    originProjectName: gp.originProjectName || "",
    isBuiltin: Boolean(gp.isBuiltin),
    deletable: !gp.isBuiltin,
    enabled: activeNames.has(gp.name),
    globalEnabled: Boolean(gp.enabled),
    skillCount: gp.skillCount,
    mcpCount: gp.mcpCount,
    source: "project",
    sourceLabel: gp.sourceLabel,
    kind: "project-plugin",
  }));

  for (const extra of extraPlugins.values()) {
    list.push({
      id: `proj-plugin:${project.id}:${extra.name}`,
      rowKey: `plugin:${extra.name.toLowerCase()}`,
      name: extra.name,
      pluginName: extra.name,
      origin: "project",
      originProjectName: project.name,
      isBuiltin: false,
      deletable: true,
      enabled: extra.enabled,
      globalEnabled: false,
      skillCount: extra.skillCount,
      mcpCount: extra.mcpCount,
      source: "project",
      sourceLabel: extra.sourceLabel,
      kind: "project-plugin",
    });
  }

  return list;
}

// -------------------- 独立 Skill 全机汇聚扫描 + 独立 MCP 扫描 --------------------

function scanUnifiedStandaloneSkillCatalog(projects = []) {
  globalSkillCatalog = new Map();
  globalActiveSkillLowers = new Set();
  const home = os.homedir();

  const collectFrom = (dirPath, originScope, originLabel, globalEnabled = false) => {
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

      const key = ent.name.toLowerCase();
      if (globalEnabled) {
        globalActiveSkillLowers.add(key);
      }
      if (globalSkillCatalog.has(key)) continue;

      globalSkillCatalog.set(key, {
        dirName: ent.name,
        name: readSkillDisplayName(fullPath, ent.name),
        sourcePath: fullPath,
        originScope, // "global" | "project"
        originLabel,
        isGlobalBacked: originScope === "global",
        globalEnabled,
      });
    }
  };

  collectFrom(path.join(home, ".gemini", "config", "skills"), "global", "全局", true);
  collectFrom(path.join(home, ".gemini", "config", "skills-disabled"), "global", "全局", false);
  collectFrom(path.join(home, ".agents", "skills"), "global", "全局", true);
  collectFrom(path.join(home, ".agents", "skills-disabled"), "global", "全局", false);
  collectFrom(path.join(home, ".agents", "skills.disabled"), "global", "全局", false);

  for (const proj of projects) {
    collectFrom(path.join(proj.path, ".agents", "skills"), "project", proj.name, false);
    collectFrom(path.join(proj.path, ".agents", "skills-disabled"), "project", proj.name, false);
  }
}

function scanSkillPair({ scope, scopeLabel, rootKey, activeDir, disabledDirs, seenLower }) {
  const results = [];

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
      if (seenLower.has(dedupeKey)) continue;
      seenLower.add(dedupeKey);

      const displayName = readSkillDisplayName(fullPath, ent.name);
      const id = `skill:${rootKey}:${ent.name}`;

      skillRegistry.set(id, {
        kind: "standalone",
        mode: "local-pair",
        dirName: ent.name,
        currentPath: fullPath,
        activeDir,
        disabledDir: disabledDirs[0],
        enabled,
      });

      results.push({
        id,
        rowKey: `skill:${dedupeKey}`,
        dirName: ent.name,
        name: displayName,
        source: scope,
        sourceLabel: scopeLabel,
        kind: "standalone",
        deletable: true,
        enabled,
        globalEnabled: globalActiveSkillLowers.has(dedupeKey),
      });
    }
  };

  readEntries(activeDir, true);
  for (const d of disabledDirs) readEntries(d, false);
  return results;
}

function scanStandaloneSkillsForScope(targetProject) {
  const list = [];
  const seenLower = new Set();
  const home = os.homedir();

  if (!targetProject) {
    list.push(
      ...scanSkillPair({
        scope: "global",
        scopeLabel: "全局",
        rootKey: "gemini-global",
        activeDir: path.join(home, ".gemini", "config", "skills"),
        disabledDirs: [path.join(home, ".gemini", "config", "skills-disabled")],
        seenLower,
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
        seenLower,
      })
    );

    // 将仅保存在某个项目目录中的独立 Skill 也展示在全局列表中（未启用状态，可一键开启到全局）
    const globalActiveDir = path.join(home, ".gemini", "config", "skills");
    const globalDisabledDir = path.join(home, ".gemini", "config", "skills-disabled");
    for (const [key, cat] of globalSkillCatalog.entries()) {
      if (seenLower.has(key)) continue;
      seenLower.add(key);
      const id = `skill:catalog-global:${cat.dirName}`;
      skillRegistry.set(id, {
        kind: "standalone",
        mode: "catalog-copy",
        dirName: cat.dirName,
        sourcePath: cat.sourcePath,
        activeDir: globalActiveDir,
        disabledDir: globalDisabledDir,
        removeOnDisable: false,
        enabled: false,
      });
      list.push({
        id,
        rowKey: `skill:${key}`,
        dirName: cat.dirName,
        name: cat.name,
        source: "global",
        sourceLabel: `来自 ${cat.originLabel}`,
        kind: "standalone",
        deletable: true,
        enabled: false,
        globalEnabled: globalActiveSkillLowers.has(key),
      });
    }
  } else {
    const projActiveDir = path.join(targetProject.path, ".agents", "skills");
    const projDisabledDir = path.join(targetProject.path, ".agents", "skills-disabled");

    list.push(
      ...scanSkillPair({
        scope: "project",
        scopeLabel: "当前项目",
        rootKey: targetProject.id,
        activeDir: projActiveDir,
        disabledDirs: [projDisabledDir],
        seenLower,
      })
    );

    // 同时展示全局或其他项目中的独立 Skill，方便在当前项目一键单独开启
    for (const [key, cat] of globalSkillCatalog.entries()) {
      if (seenLower.has(key)) continue;
      seenLower.add(key);
      const id = `skill:catalog-${targetProject.id}:${cat.dirName}`;
      skillRegistry.set(id, {
        kind: "standalone",
        mode: "catalog-copy",
        dirName: cat.dirName,
        sourcePath: cat.sourcePath,
        activeDir: projActiveDir,
        disabledDir: projDisabledDir,
        removeOnDisable: true,
        enabled: false,
      });
      list.push({
        id,
        rowKey: `skill:${key}`,
        dirName: cat.dirName,
        name: cat.name,
        source: "project",
        sourceLabel: cat.originScope === "global" ? "全局库" : `来自 ${cat.originLabel}`,
        kind: "standalone",
        deletable: true,
        enabled: false,
        globalEnabled: globalActiveSkillLowers.has(key),
      });
    }
  }

  return list;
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
      rowKey: `mcp:${serverName.toLowerCase()}`,
      name: serverName,
      source: scope,
      sourceLabel: scopeLabel,
      kind: "standalone",
      deletable: false,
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

// -------------------- 汇总扫描（毫秒级返回 + 自动跟随当前项目） --------------------

async function scanAll({
  scope = "",
  refreshRoots = false,
  callMeta = null,
  panelToken = "",
  panelSig = "",
  isMount = false,
  followActive = false,
  lastActiveProjectId = "",
} = {}) {
  // 绝不阻塞等待 roots/list（避免每次切换面板空等 120ms 超时），后台静默刷新即可
  if (refreshRoots) {
    void refreshClientRootsFast();
  }

  skillRegistry = new Map();
  mcpRegistry = new Map();

  const projects = discoverAntigravityProjects({ callMeta, panelToken, panelSig, isMount });
  const globalPlugins = scanUnifiedPluginCatalog(projects);
  scanUnifiedStandaloneSkillCatalog(projects);

  const currentProj = projects.find((p) => p.isCurrent) || null;
  const activeProjectId = currentProj ? currentProj.id : "global";

  let selectedScope = scope;
  if (followActive && lastActiveProjectId && activeProjectId !== lastActiveProjectId) {
    selectedScope = activeProjectId;
  }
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

  const isProjectView = Boolean(targetProject);
  // 严格固定按首字母 A-Z 排序，不随开启/关闭状态上下跳动，确保跨项目切换时各行原位平滑过渡
  const sortItems = (arr) => arr.sort((a, b) => compareAlphaAZ(a.name, b.name));

  sortItems(plugins);
  sortItems(skills);
  sortItems(mcps);

  const enabledPlugins = plugins.filter((p) => p.enabled || (isProjectView && p.globalEnabled)).length;
  const enabledSkills = skills.filter((s) => s.enabled || (isProjectView && s.globalEnabled)).length;
  const enabledMcps = mcps.filter((m) => m.enabled).length;
  const canDisableAllPlugins = isProjectView
    ? plugins.some((p) => p.enabled && !p.globalEnabled)
    : enabledPlugins > 0;

  return {
    stateVersion: STATE_VERSION,
    generatedAtMs: Date.now(),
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
      canDisableAllPlugins,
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

function copyDirClean(srcDir, destDir) {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  const tmpDir = `${destDir}.tmp.${process.pid}.${Date.now()}`;
  fs.cpSync(srcDir, tmpDir, {
    recursive: true,
    preserveTimestamps: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== ".git" && base !== "node_modules" && !base.endsWith(".install.lock");
    },
  });
  if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
  fs.renameSync(tmpDir, destDir);
}

async function handleToggleSkill(id, enabled, scope) {
  if (skillRegistry.size === 0) await scanAll({ scope });
  const entry = skillRegistry.get(id);
  if (!entry) {
    return { ok: false, error: "未找到该独立 Skill，已自动刷新。", state: await scanAll({ scope }) };
  }

  try {
    if (entry.mode === "catalog-copy") {
      const destActive = path.join(entry.activeDir, entry.dirName);
      if (enabled) {
        if (!existsDir(entry.sourcePath)) {
          return { ok: false, error: "未找到该 Skill 的源目录。", state: await scanAll({ scope }) };
        }
        copyDirClean(entry.sourcePath, destActive);
      }
      return { ok: true, state: await scanAll({ scope }) };
    }

    // 若在项目视图下关闭一个「在全局独立库中已有主备份」的项目副本，直接清理该项目副本即可；
    // 若仅存在于该项目目录（如项目自有独立 Skill），则无损移动到该项目的 skills-disabled/。
    const cat = globalSkillCatalog.get(entry.dirName.toLowerCase());
    if (
      !enabled &&
      scope &&
      scope !== "global" &&
      cat &&
      cat.isGlobalBacked &&
      pathKey(cat.sourcePath) !== pathKey(entry.currentPath) &&
      existsDir(cat.sourcePath)
    ) {
      if (existsDir(entry.currentPath)) {
        fs.rmSync(entry.currentPath, { recursive: true, force: true });
      }
      return { ok: true, state: await scanAll({ scope }) };
    }

    const targetDir = enabled ? entry.activeDir : entry.disabledDir;
    const destPath = path.join(targetDir, entry.dirName);
    if (pathKey(entry.currentPath) === pathKey(destPath)) {
      return { ok: true, state: await scanAll({ scope }) };
    }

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

function cleanupProjectCopiesForGlobalPlugin(pluginName, projects = []) {
  if (!pluginName || !Array.isArray(projects) || projects.length === 0) return;
  const globalDest = path.join(os.homedir(), ".gemini", "config", "plugins", pluginName);
  const globalDestKey = pathKey(globalDest);
  const wsDirName = `${WS_PLUGIN_PREFIX}${pluginName}`;

  for (const proj of projects) {
    if (!proj || !proj.path || !existsDir(proj.path)) continue;
    const pluginsDir = path.join(proj.path, ".agents", "plugins");
    if (!existsDir(pluginsDir)) continue;
    const disabledPluginsDir = path.join(proj.path, ".agents", "plugins-disabled");

    let entries = [];
    try {
      entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const fullPath = path.join(pluginsDir, ent.name);
      if (pathKey(fullPath) === globalDestKey) continue;

      let matched = ent.name === wsDirName || ent.name === pluginName;
      if (!matched) {
        const manifestPath = path.join(fullPath, "plugin.json");
        if (existsFile(manifestPath)) {
          try {
            const manifest = parseJsonc(fs.readFileSync(manifestPath, "utf8"));
            if (manifest && typeof manifest.name === "string" && manifest.name.trim() === pluginName) {
              matched = true;
            }
          } catch {
            // 忽略单个损坏的 manifest
          }
        }
      }
      if (!matched) continue;

      try {
        if (ent.name.startsWith(WS_PLUGIN_PREFIX)) {
          // Windows 上若插件子进程暂占目录句柄，先移除 manifest/mcp_config 确保立即失效，再带重试清理目录
          for (const keyFile of ["plugin.json", "mcp_config.json"]) {
            const kf = path.join(fullPath, keyFile);
            if (fs.existsSync(kf)) {
              try {
                fs.rmSync(kf, { force: true });
              } catch {
                // 忽略
              }
            }
          }
          fs.rmSync(fullPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 60 });
        } else {
          const disabledTarget = path.join(disabledPluginsDir, ent.name);
          if (fs.existsSync(disabledTarget)) {
            fs.rmSync(disabledTarget, { recursive: true, force: true });
          }
          moveDirectoryLossless(fullPath, disabledTarget);
        }
      } catch {
        // 单个项目清理失败不阻断全局切换主流程
      }
    }
  }
}

async function handleToggleGlobalPlugin(pluginName, enabled, returnScope = "global") {
  const finalScope = returnScope || "global";
  if (!pluginName || pluginName === SELF_PLUGIN_NAME) {
    return { ok: false, error: "不支持切换此插件。", state: await scanAll({ scope: finalScope }) };
  }

  const projs = discoverAntigravityProjects();
  scanUnifiedPluginCatalog(projs);

  const pluginInfo = globalPluginRegistry.get(pluginName);
  if (pluginInfo && pluginInfo.isBuiltin) {
    return {
      ok: false,
      error: `内置插件（${pluginName}）请在左侧「插件」管理页开关，状态会自动同步。`,
      state: await scanAll({ scope: finalScope }),
    };
  }

  // 若该插件原先仅存在于某个项目的 .agents/plugins 中（如 aws-skills-project），全局开启时先同步安装到全局插件库
  if (enabled && pluginInfo && !pluginInfo.isGlobalInstalled && existsDir(pluginInfo.sourcePath)) {
    const globalDest = path.join(os.homedir(), ".gemini", "config", "plugins", pluginName);
    if (!existsDir(globalDest)) {
      try {
        copyDirClean(pluginInfo.sourcePath, globalDest);
      } catch (err) {
        return {
          ok: false,
          error: `同步插件到全局目录失败：${err.message}`,
          state: await scanAll({ scope: finalScope }),
        };
      }
    }
  }

  const subcmd = enabled ? "enable" : "disable";
  const res = await runAgy(["plugin", subcmd, pluginName], 10000);

  // 开启全局生效时，自动清理各项目下已生效的同名副本，确保只生效全局这一份
  if (res.ok && enabled) {
    cleanupProjectCopiesForGlobalPlugin(pluginName, projs);
  }

  const state = await scanAll({ scope: finalScope });

  if (!res.ok) {
    if (res.code === "ENOENT") {
      return { ok: false, error: "未检测到 agy CLI，请确认已加入系统 PATH。", state };
    }
    const detail = (res.stderr || res.stdout || res.message || "").trim();
    return { ok: false, error: `切换插件失败${detail ? `：${detail}` : ""}`, state };
  }
  return { ok: true, state };
}

async function handleToggleGlobalSkill({ id = "", dirName = "", enabled = true, scope = "global" } = {}) {
  const finalScope = scope || "global";
  const projs = discoverAntigravityProjects();
  scanUnifiedStandaloneSkillCatalog(projs);

  let resolvedDirName = String(dirName || "").trim();
  if (!resolvedDirName && id) {
    const reg = skillRegistry.get(id);
    if (reg?.dirName) resolvedDirName = reg.dirName;
  }
  if (!resolvedDirName) {
    return { ok: false, error: "未找到该独立 Skill，请先刷新列表。", state: await scanAll({ scope: finalScope }) };
  }

  const home = os.homedir();
  const geminiActive = path.join(home, ".gemini", "config", "skills", resolvedDirName);
  const geminiDisabled = path.join(home, ".gemini", "config", "skills-disabled", resolvedDirName);
  const agentsActive = path.join(home, ".agents", "skills", resolvedDirName);
  const agentsDisabled = path.join(home, ".agents", "skills-disabled", resolvedDirName);
  const agentsDisabledDot = path.join(home, ".agents", "skills.disabled", resolvedDirName);

  try {
    if (enabled) {
      if (existsDir(geminiActive) || existsDir(agentsActive)) {
        return { ok: true, state: await scanAll({ scope: finalScope }) };
      }
      if (existsDir(geminiDisabled)) {
        moveDirectoryLossless(geminiDisabled, geminiActive);
      } else if (existsDir(agentsDisabled)) {
        moveDirectoryLossless(agentsDisabled, agentsActive);
      } else if (existsDir(agentsDisabledDot)) {
        moveDirectoryLossless(agentsDisabledDot, agentsActive);
      } else {
        const cat = globalSkillCatalog.get(resolvedDirName.toLowerCase());
        if (!cat || !existsDir(cat.sourcePath)) {
          return {
            ok: false,
            error: `未找到独立 Skill「${resolvedDirName}」的源目录。`,
            state: await scanAll({ scope: finalScope }),
          };
        }
        copyDirClean(cat.sourcePath, geminiActive);
      }
    } else {
      if (existsDir(geminiActive)) {
        if (existsDir(geminiDisabled)) {
          fs.rmSync(geminiDisabled, { recursive: true, force: true });
        }
        moveDirectoryLossless(geminiActive, geminiDisabled);
      }
      if (existsDir(agentsActive)) {
        if (existsDir(agentsDisabled)) {
          fs.rmSync(agentsDisabled, { recursive: true, force: true });
        }
        moveDirectoryLossless(agentsActive, agentsDisabled);
      }
    }
    return { ok: true, state: await scanAll({ scope: finalScope }) };
  } catch (err) {
    return { ok: false, error: `全局切换独立 Skill 失败：${err.message}`, state: await scanAll({ scope: finalScope }) };
  }
}

async function handleDisableAllGlobalPlugins() {
  const projs = discoverAntigravityProjects();
  const plugins = scanUnifiedPluginCatalog(projs);
  const enabledList = plugins.filter((p) => p.enabled);
  const failedNames = [];

  await Promise.all(
    enabledList.map(async (p) => {
      if (p.isBuiltin) {
        failedNames.push(p.name);
        return;
      }
      const res = await runAgy(["plugin", "disable", p.name], 10000);
      if (!res.ok) failedNames.push(p.name);
    })
  );

  const state = await scanAll({ scope: "global" });
  if (failedNames.length > 0) {
    return { ok: false, error: `内置插件需在左侧「插件」页手动关闭：${failedNames.join("、")}`, state };
  }
  return { ok: true, state };
}

async function handleToggleProjectPlugin(projectId, pluginName, enabled) {
  const projs = discoverAntigravityProjects();
  scanUnifiedPluginCatalog(projs);

  const project = projectRegistry.get(projectId);
  if (!project || !existsDir(project.path)) {
    return { ok: false, error: "未找到该项目目录，已自动刷新。", state: await scanAll({ scope: "global" }) };
  }
  if (!pluginName || pluginName === SELF_PLUGIN_NAME) {
    return { ok: false, error: "不支持切换此插件。", state: await scanAll({ scope: projectId }) };
  }

  const pluginInfo = globalPluginRegistry.get(pluginName);
  // 若该插件已在全局生效，则不再往项目内复制第二份，并清理可能残留的项目副本
  if (enabled && pluginInfo && pluginInfo.enabled) {
    cleanupProjectCopiesForGlobalPlugin(pluginName, [project]);
    return { ok: true, state: await scanAll({ scope: projectId }) };
  }
  const pluginsDir = path.join(project.path, ".agents", "plugins");
  const disabledPluginsDir = path.join(project.path, ".agents", "plugins-disabled");
  const wsDestDir = path.join(pluginsDir, `${WS_PLUGIN_PREFIX}${pluginName}`);
  const plainDestDir = path.join(pluginsDir, pluginName);
  const disabledPlainDir = path.join(disabledPluginsDir, pluginName);

  try {
    if (enabled) {
      if (existsDir(disabledPlainDir)) {
        // 若该项目下已有无损暂存的原生插件目录（如 aws-skills-project），优先无损恢复
        if (pluginInfo && pluginInfo.isGlobalInstalled) {
          copyDirClean(pluginInfo.sourcePath, wsDestDir);
          fs.rmSync(disabledPlainDir, { recursive: true, force: true });
        } else {
          moveDirectoryLossless(disabledPlainDir, plainDestDir);
        }
      } else if (pluginInfo && pluginInfo.sourcePath && existsDir(pluginInfo.sourcePath)) {
        if (
          existsDir(plainDestDir) &&
          pluginInfo.isGlobalInstalled &&
          pathKey(plainDestDir) !== pathKey(pluginInfo.sourcePath)
        ) {
          fs.rmSync(plainDestDir, { recursive: true, force: true });
        }
        if (!existsDir(plainDestDir)) {
          copyDirClean(pluginInfo.sourcePath, wsDestDir);
        }
      } else {
        return { ok: false, error: `未找到插件 ${pluginName} 的源目录。`, state: await scanAll({ scope: projectId }) };
      }
    } else {
      if (fs.existsSync(wsDestDir)) {
        fs.rmSync(wsDestDir, { recursive: true, force: true });
      }
      if (fs.existsSync(plainDestDir)) {
        // 安全保护：仅当全局插件目录已持有独立主副本时才清理同名副本，否则一律无损移至 plugins-disabled/
        if (
          pluginInfo &&
          pluginInfo.isGlobalInstalled &&
          existsDir(pluginInfo.sourcePath) &&
          pathKey(plainDestDir) !== pathKey(pluginInfo.sourcePath)
        ) {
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
  const projs = discoverAntigravityProjects();
  if (globalPluginRegistry.size === 0) scanUnifiedPluginCatalog(projs);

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
        const info = globalPluginRegistry.get(ent.name);
        if (
          ent.name.startsWith(WS_PLUGIN_PREFIX) ||
          (info && info.isGlobalInstalled && pathKey(info.sourcePath) !== pathKey(fullPath))
        ) {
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

// -------------------- 手动添加插件 & 手动添加独立 Skill & 原生路径选择器 --------------------

function toKebabSlug(raw, fallbackPrefix = "custom-plugin") {
  const ascii = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (ascii && /^[a-z0-9]/.test(ascii)) return ascii;
  const hash = crypto.createHash("sha1").update(String(raw || Date.now())).digest("hex").slice(0, 6);
  return `${fallbackPrefix}-${hash}`;
}

function toSafeDirName(raw, fallbackPrefix = "custom-skill") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (cleaned) return cleaned;
  const hash = crypto.createHash("sha1").update(String(raw || Date.now())).digest("hex").slice(0, 6);
  return `${fallbackPrefix}-${hash}`;
}

function ensureSkillMarkdown(rawContent, skillName, description = "") {
  const trimmed = String(rawContent || "").trim();
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(trimmed)) {
    return `${trimmed}\n`;
  }
  const safeName = String(skillName || "custom-skill").replace(/[\r\n"']/g, "").trim();
  const safeDesc = String(description || `${safeName} 自定义技能`).replace(/[\r\n"']/g, "").trim();
  const body = trimmed || `# ${safeName}\n\n请在此编写该 Skill 的执行规范与说明。`;
  return `---\nname: "${safeName}"\ndescription: "${safeDesc}"\n---\n\n${body}\n`;
}

async function handlePickLocalPath({ kind = "directory", title = "" } = {}) {
  if (process.platform !== "win32") {
    return { ok: false, error: "当前系统暂不支持弹窗浏览，请直接粘贴本地路径。" };
  }

  const dialogTitle = String(title || (kind === "file" ? "选择 Skill Markdown 文件" : "选择本地文件夹")).replace(
    /'/g,
    "''"
  );

  const psScript =
    kind === "file"
      ? `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Width = 0; Height = 0; WindowState = 'Minimized' }
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = '${dialogTitle}'
$dlg.Filter = 'Skill / 插件清单 (*.md;plugin.json)|*.md;plugin.json|所有文件 (*.*)|*.*'
$res = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.FileName }
`
      : `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Width = 0; Height = 0; WindowState = 'Minimized' }
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '${dialogTitle}'
$dlg.ShowNewFolderButton = $true
$res = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }
`;

  const res = await execCommand(
    "powershell.exe",
    ["-NoProfile", "-Sta", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    120000
  );
  if (!res.ok) {
    return { ok: false, error: "无法打开系统文件夹选择器，请直接粘贴路径。" };
  }
  const picked = res.stdout.trim().split(/\r?\n/).pop()?.trim() || "";
  if (!picked) {
    return { ok: true, cancelled: true, path: "" };
  }
  return { ok: true, cancelled: false, path: picked };
}

async function handleAddPlugin(args = {}) {
  const mode = args.mode === "create" ? "create" : "import";
  const scope = typeof args.scope === "string" && args.scope ? args.scope : "global";
  const enableNow = args.enableNow !== false;
  const isProjectScope = scope !== "global";

  const projs = discoverAntigravityProjects();
  scanUnifiedPluginCatalog(projs);

  const globalPluginsRoot = path.join(os.homedir(), ".gemini", "config", "plugins");
  fs.mkdirSync(globalPluginsRoot, { recursive: true });

  let pluginSlug = "";
  let destGlobalDir = "";

  if (mode === "import") {
    let srcPath = cleanInputPath(args.sourcePath);
    if (!srcPath) {
      return { ok: false, error: "请输入或浏览选择本地文件夹路径。", state: await scanAll({ scope }) };
    }
    if (existsFile(srcPath)) {
      const baseLower = path.basename(srcPath).toLowerCase();
      if (baseLower === "plugin.json" || baseLower.endsWith(".md") || baseLower === "mcp_config.json") {
        srcPath = path.dirname(srcPath);
      }
    }
    if (!existsDir(srcPath)) {
      return { ok: false, error: `路径不存在或不是有效目录：${srcPath}`, state: await scanAll({ scope }) };
    }

    const srcManifestPath = path.join(srcPath, "plugin.json");
    const customRawName = String(args.name || "").trim();

    if (existsFile(srcManifestPath)) {
      let manifest;
      try {
        manifest = parseJsonc(fs.readFileSync(srcManifestPath, "utf8"));
      } catch (err) {
        return { ok: false, error: `plugin.json 解析失败：${err.message}`, state: await scanAll({ scope }) };
      }

      pluginSlug = toKebabSlug(customRawName || manifest.name || path.basename(srcPath));
      if (pluginSlug === SELF_PLUGIN_NAME) {
        return { ok: false, error: "不能覆盖快捷开关自身插件。", state: await scanAll({ scope }) };
      }

      destGlobalDir = path.join(globalPluginsRoot, pluginSlug);
      if (pathKey(srcPath) !== pathKey(destGlobalDir)) {
        if (existsDir(destGlobalDir)) {
          return {
            ok: false,
            error: `已存在同名插件「${pluginSlug}」，可在名称栏指定新名称后重试。`,
            state: await scanAll({ scope }),
          };
        }
        copyDirClean(srcPath, destGlobalDir);
      }

      const updatedManifest = {
        ...manifest,
        name: pluginSlug,
      };
      if (customRawName && customRawName !== pluginSlug && !updatedManifest.displayName) {
        updatedManifest.displayName = customRawName;
      }
      if (isProjectScope || !enableNow) {
        updatedManifest.disabled = true;
      } else {
        delete updatedManifest.disabled;
      }
      writeJsonAtomic(path.join(destGlobalDir, "plugin.json"), updatedManifest);
    } else {
      // 自动把含 SKILL.md / 子技能目录 / mcp_config.json 的普通文件夹打包为标准插件
      const baseTitle = customRawName || path.basename(srcPath);
      pluginSlug = toKebabSlug(baseTitle);
      if (pluginSlug === SELF_PLUGIN_NAME) {
        return { ok: false, error: "插件名称不可使用 quick-toggle。", state: await scanAll({ scope }) };
      }
      destGlobalDir = path.join(globalPluginsRoot, pluginSlug);
      if (existsDir(destGlobalDir)) {
        return {
          ok: false,
          error: `已存在同名插件「${pluginSlug}」，请填写一个不同的插件名称。`,
          state: await scanAll({ scope }),
        };
      }

      const tmpBuildDir = `${destGlobalDir}.tmp.${process.pid}.${Date.now()}`;
      fs.mkdirSync(tmpBuildDir, { recursive: true });
      let packedCount = 0;

      try {
        const usedSkillNames = new Set();
        const allocSkillDirName = (base) => {
          const safe = toSafeDirName(base);
          let cand = safe;
          let idx = 2;
          while (usedSkillNames.has(cand.toLowerCase())) {
            cand = `${safe}-${idx++}`;
          }
          usedSkillNames.add(cand.toLowerCase());
          return cand;
        };

        // 递归收集目录内所有包含 SKILL.md 的技能目录（支持 skills/、.agents/skills/、.claude/skills/ 及多级嵌套分类目录）
        const recursiveSkillDirs = collectSkillDirsRecursive(srcPath, 4);
        if (recursiveSkillDirs.length > 0) {
          for (const sSrc of recursiveSkillDirs) {
            const targetSubName = allocSkillDirName(path.basename(sSrc));
            copyDirClean(sSrc, path.join(tmpBuildDir, "skills", targetSubName));
            packedCount++;
          }
        } else if (existsDir(path.join(srcPath, "skills"))) {
          copyDirClean(path.join(srcPath, "skills"), path.join(tmpBuildDir, "skills"));
          packedCount++;
        } else {
          const children = fs.readdirSync(srcPath, { withFileTypes: true });
          for (const ch of children) {
            if (ch.name.startsWith(".")) continue;
            const chFull = path.join(srcPath, ch.name);
            if (
              ch.isFile() &&
              ch.name.toLowerCase().endsWith(".md") &&
              !["readme.md", "license.md", "changelog.md"].includes(ch.name.toLowerCase())
            ) {
              const stem = path.basename(ch.name, path.extname(ch.name));
              const sDir = path.join(tmpBuildDir, "skills", allocSkillDirName(stem));
              fs.mkdirSync(sDir, { recursive: true });
              const rawMd = fs.readFileSync(chFull, "utf8");
              fs.writeFileSync(path.join(sDir, "SKILL.md"), ensureSkillMarkdown(rawMd, stem), "utf8");
              packedCount++;
            }
          }
        }

        if (existsFile(path.join(srcPath, "mcp_config.json"))) {
          fs.copyFileSync(path.join(srcPath, "mcp_config.json"), path.join(tmpBuildDir, "mcp_config.json"));
          packedCount++;
        }

        if (packedCount === 0) {
          fs.rmSync(tmpBuildDir, { recursive: true, force: true });
          return {
            ok: false,
            error: "所选文件夹中未找到 plugin.json、SKILL.md、Markdown 技能或 mcp_config.json。",
            state: await scanAll({ scope }),
          };
        }

        const newManifest = {
          name: pluginSlug,
          displayName: baseTitle,
          version: "1.0.0",
          description: String(args.description || "").trim() || `从本地目录 ${path.basename(srcPath)} 导入整合的插件。`,
          disabled: isProjectScope || !enableNow,
        };
        writeJsonAtomic(path.join(tmpBuildDir, "plugin.json"), newManifest);
        fs.renameSync(tmpBuildDir, destGlobalDir);
      } catch (err) {
        if (fs.existsSync(tmpBuildDir)) fs.rmSync(tmpBuildDir, { recursive: true, force: true });
        return { ok: false, error: `打包导入插件失败：${err.message}`, state: await scanAll({ scope }) };
      }
    }
  } else {
    // mode === "create"：直接新建自定义插件
    const rawName = String(args.name || "").trim();
    if (!rawName) {
      return { ok: false, error: "请填写新插件名称。", state: await scanAll({ scope }) };
    }
    pluginSlug = toKebabSlug(rawName);
    if (pluginSlug === SELF_PLUGIN_NAME) {
      return { ok: false, error: "插件名称不可使用 quick-toggle。", state: await scanAll({ scope }) };
    }
    destGlobalDir = path.join(globalPluginsRoot, pluginSlug);
    if (existsDir(destGlobalDir)) {
      return { ok: false, error: `已存在同名插件「${pluginSlug}」，请换一个名称。`, state: await scanAll({ scope }) };
    }

    const desc = String(args.description || "").trim() || `${rawName} 自定义插件`;
    const skillNameRaw = String(args.skillName || rawName).trim();
    const skillContentRaw = String(args.skillContent || "").trim();

    fs.mkdirSync(destGlobalDir, { recursive: true });
    if (skillContentRaw || skillNameRaw) {
      const sDirName = toSafeDirName(skillNameRaw);
      const sDir = path.join(destGlobalDir, "skills", sDirName);
      fs.mkdirSync(sDir, { recursive: true });
      fs.writeFileSync(
        path.join(sDir, "SKILL.md"),
        ensureSkillMarkdown(skillContentRaw, skillNameRaw, desc),
        "utf8"
      );
    }

    const manifest = {
      name: pluginSlug,
      displayName: rawName,
      version: "1.0.0",
      description: desc,
      disabled: isProjectScope || !enableNow,
    };
    writeJsonAtomic(path.join(destGlobalDir, "plugin.json"), manifest);
  }

  // 根据当前所在范围设置全局/项目启用状态
  if (isProjectScope) {
    // 保持全局默认关闭，避免影响普通对话与其他项目
    await runAgy(["plugin", "disable", pluginSlug], 8000);
    scanUnifiedPluginCatalog(projs);
    if (enableNow) {
      await handleToggleProjectPlugin(scope, pluginSlug, true);
    }
  } else {
    const res = await runAgy(["plugin", enableNow ? "enable" : "disable", pluginSlug], 8000);
    if (res.ok && enableNow) {
      cleanupProjectCopiesForGlobalPlugin(pluginSlug, projs);
    }
  }

  return {
    ok: true,
    message: `已添加插件「${pluginSlug}」`,
    state: await scanAll({ scope }),
  };
}

async function handleAddSkill(args = {}) {
  const mode = args.mode === "create" ? "create" : "import";
  const scope = typeof args.scope === "string" && args.scope ? args.scope : "global";
  const enableNow = args.enableNow !== false;

  discoverAntigravityProjects();
  const targetProject = scope === "global" ? null : projectRegistry.get(scope);
  if (scope !== "global" && (!targetProject || !existsDir(targetProject.path))) {
    return { ok: false, error: "未找到当前选中的项目目录。", state: await scanAll({ scope: "global" }) };
  }

  const activeBase = targetProject
    ? path.join(targetProject.path, ".agents", "skills")
    : path.join(os.homedir(), ".gemini", "config", "skills");
  const disabledBase = targetProject
    ? path.join(targetProject.path, ".agents", "skills-disabled")
    : path.join(os.homedir(), ".gemini", "config", "skills-disabled");
  const destRoot = enableNow ? activeBase : disabledBase;
  fs.mkdirSync(destRoot, { recursive: true });

  const existsInTargetPair = (dirName) =>
    existsDir(path.join(activeBase, dirName)) || existsDir(path.join(disabledBase, dirName));

  if (mode === "create") {
    const rawName = String(args.name || "").trim();
    if (!rawName) {
      return { ok: false, error: "请填写独立 Skill 名称。", state: await scanAll({ scope }) };
    }
    const dirName = toSafeDirName(rawName);
    if (existsInTargetPair(dirName)) {
      return { ok: false, error: `当前范围已存在同名独立 Skill「${dirName}」。`, state: await scanAll({ scope }) };
    }

    const destSkillDir = path.join(destRoot, dirName);
    fs.mkdirSync(destSkillDir, { recursive: true });
    const mdText = ensureSkillMarkdown(args.content || "", rawName, args.description || "");
    fs.writeFileSync(path.join(destSkillDir, "SKILL.md"), mdText, "utf8");

    return {
      ok: true,
      message: `已新建独立 Skill「${rawName}」`,
      state: await scanAll({ scope }),
    };
  }

  // mode === "import"
  const srcPath = cleanInputPath(args.sourcePath);
  if (!srcPath) {
    return { ok: false, error: "请输入或浏览选择 Skill 文件夹或 .md 文件路径。", state: await scanAll({ scope }) };
  }

  const customName = String(args.name || "").trim();

  // 情况 1：直接选择了单个 .md 文件（包括某个目录下的 SKILL.md 或独立提示词 .md）
  if (existsFile(srcPath)) {
    if (!srcPath.toLowerCase().endsWith(".md")) {
      return { ok: false, error: "所选文件不是 Markdown (.md) 文件。", state: await scanAll({ scope }) };
    }
    if (path.basename(srcPath).toLowerCase() === "skill.md") {
      const parentDir = path.dirname(srcPath);
      const dirName = toSafeDirName(customName || path.basename(parentDir));
      if (existsInTargetPair(dirName)) {
        return { ok: false, error: `已存在同名独立 Skill「${dirName}」。`, state: await scanAll({ scope }) };
      }
      copyDirClean(parentDir, path.join(destRoot, dirName));
      return {
        ok: true,
        message: `已导入独立 Skill「${dirName}」`,
        state: await scanAll({ scope }),
      };
    }

    const stem = customName || path.basename(srcPath, path.extname(srcPath));
    const dirName = toSafeDirName(stem);
    if (existsInTargetPair(dirName)) {
      return { ok: false, error: `已存在同名独立 Skill「${dirName}」。`, state: await scanAll({ scope }) };
    }
    const destDir = path.join(destRoot, dirName);
    fs.mkdirSync(destDir, { recursive: true });
    const rawMd = fs.readFileSync(srcPath, "utf8");
    fs.writeFileSync(path.join(destDir, "SKILL.md"), ensureSkillMarkdown(rawMd, stem, args.description || ""), "utf8");
    return {
      ok: true,
      message: `已导入独立 Skill「${stem}」`,
      state: await scanAll({ scope }),
    };
  }

  // 情况 2：选择了一个目录
  if (!existsDir(srcPath)) {
    return { ok: false, error: `路径不存在：${srcPath}`, state: await scanAll({ scope }) };
  }

  if (existsFile(path.join(srcPath, "SKILL.md"))) {
    const dirName = toSafeDirName(customName || path.basename(srcPath));
    if (existsInTargetPair(dirName)) {
      return { ok: false, error: `已存在同名独立 Skill「${dirName}」。`, state: await scanAll({ scope }) };
    }
    copyDirClean(srcPath, path.join(destRoot, dirName));
    return {
      ok: true,
      message: `已导入独立 Skill「${dirName}」`,
      state: await scanAll({ scope }),
    };
  }

  // 检查是否包含多个子 Skill 目录或 Markdown 文件
  let imported = 0;
  const subScanRoot = existsDir(path.join(srcPath, "skills")) ? path.join(srcPath, "skills") : srcPath;
  const entries = fs.readdirSync(subScanRoot, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue;
    const full = path.join(subScanRoot, ent.name);
    if (ent.isDirectory() && existsFile(path.join(full, "SKILL.md"))) {
      const dName = toSafeDirName(ent.name);
      if (!existsInTargetPair(dName)) {
        copyDirClean(full, path.join(destRoot, dName));
        imported++;
      }
    } else if (
      ent.isFile() &&
      ent.name.toLowerCase().endsWith(".md") &&
      !["readme.md", "license.md", "changelog.md"].includes(ent.name.toLowerCase())
    ) {
      const stem = path.basename(ent.name, path.extname(ent.name));
      const dName = toSafeDirName(stem);
      if (!existsInTargetPair(dName)) {
        const sDir = path.join(destRoot, dName);
        fs.mkdirSync(sDir, { recursive: true });
        const rawMd = fs.readFileSync(full, "utf8");
        fs.writeFileSync(path.join(sDir, "SKILL.md"), ensureSkillMarkdown(rawMd, stem), "utf8");
        imported++;
      }
    }
  }

  if (imported === 0) {
    return {
      ok: false,
      error: "所选目录中未检测到可导入的 SKILL.md（或该 Skill 已存在）。",
      state: await scanAll({ scope }),
    };
  }

  return {
    ok: true,
    message: `已成功导入 ${imported} 个独立 Skill`,
    state: await scanAll({ scope }),
  };
}

async function handlePackSkillsToPlugin(args = {}) {
  const scope = typeof args.scope === "string" && args.scope ? args.scope : "global";
  const enableNow = args.enableNow !== false;
  const isProjectScope = scope !== "global";
  const rawPluginName = String(args.pluginName || "").trim();
  const skillNames = Array.isArray(args.skillNames)
    ? args.skillNames.map((s) => String(s || "").trim()).filter(Boolean)
    : [];

  if (!rawPluginName) {
    return { ok: false, error: "请填写打包后的插件名称。", state: await scanAll({ scope }) };
  }
  if (skillNames.length === 0) {
    return { ok: false, error: "请至少勾选 1 个独立 Skill。", state: await scanAll({ scope }) };
  }

  const pluginSlug = toKebabSlug(rawPluginName, "skill-pack");
  if (pluginSlug === SELF_PLUGIN_NAME) {
    return { ok: false, error: "插件名称不可使用 quick-toggle。", state: await scanAll({ scope }) };
  }

  const projs = discoverAntigravityProjects();
  scanUnifiedPluginCatalog(projs);
  scanUnifiedStandaloneSkillCatalog(projs);

  const globalPluginsRoot = path.join(os.homedir(), ".gemini", "config", "plugins");
  fs.mkdirSync(globalPluginsRoot, { recursive: true });
  const destPluginDir = path.join(globalPluginsRoot, pluginSlug);
  if (existsDir(destPluginDir)) {
    return {
      ok: false,
      error: `已存在同名插件「${pluginSlug}」，请更换一个插件名称。`,
      state: await scanAll({ scope }),
    };
  }

  const tmpDir = `${destPluginDir}.tmp.${process.pid}.${Date.now()}`;
  fs.mkdirSync(path.join(tmpDir, "skills"), { recursive: true });

  const home = os.homedir();
  const candidateRoots = [
    path.join(home, ".gemini", "config", "skills"),
    path.join(home, ".gemini", "config", "skills-disabled"),
    path.join(home, ".agents", "skills"),
    path.join(home, ".agents", "skills-disabled"),
    path.join(home, ".agents", "skills.disabled"),
    ...projs.flatMap((p) => [
      path.join(p.path, ".agents", "skills"),
      path.join(p.path, ".agents", "skills-disabled"),
    ]),
  ];

  const packedDirs = [];
  const sourceDirsToClean = [];

  try {
    for (const rawKey of skillNames) {
      const cat = globalSkillCatalog.get(rawKey.toLowerCase());
      const dirName = cat ? cat.dirName : rawKey;
      let srcDir = cat && existsDir(cat.sourcePath) ? cat.sourcePath : "";
      if (!srcDir) {
        for (const root of candidateRoots) {
          const cand = path.join(root, dirName);
          if (existsDir(cand)) {
            srcDir = cand;
            break;
          }
        }
      }
      if (!srcDir) continue;

      const destSub = path.join(tmpDir, "skills", toSafeDirName(dirName));
      copyDirClean(srcDir, destSub);
      packedDirs.push({ dirName, destSub });

      // 收集本机各独立目录中的同名散装副本，待插件落盘校验后再清理，确保全程无损
      for (const root of candidateRoots) {
        const cand = path.join(root, dirName);
        if (existsDir(cand)) {
          sourceDirsToClean.push(cand);
        }
      }
    }

    if (packedDirs.length === 0) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return { ok: false, error: "未找到可打包的独立 Skill 目录。", state: await scanAll({ scope }) };
    }

    const manifest = {
      name: pluginSlug,
      displayName: rawPluginName,
      version: "1.0.0",
      description: `由快捷开关一键打包整合的 ${packedDirs.length} 个 Skill 插件。`,
      disabled: isProjectScope || !enableNow,
    };
    writeJsonAtomic(path.join(tmpDir, "plugin.json"), manifest);
    fs.renameSync(tmpDir, destPluginDir);

    // 确认打包插件已落盘且子目录完整后，再清理原散装独立目录，避免在独立 Skill 列表重复出现
    if (existsFile(path.join(destPluginDir, "plugin.json"))) {
      for (const oldDir of sourceDirsToClean) {
        try {
          if (existsDir(oldDir)) fs.rmSync(oldDir, { recursive: true, force: true });
        } catch {
          // 忽略单个锁定目录
        }
      }
    }
  } catch (err) {
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    return { ok: false, error: `打包整合插件失败：${err.message}`, state: await scanAll({ scope }) };
  }

  if (isProjectScope) {
    await runAgy(["plugin", "disable", pluginSlug], 8000);
    scanUnifiedPluginCatalog(projs);
    if (enableNow) {
      await handleToggleProjectPlugin(scope, pluginSlug, true);
    }
  } else {
    const res = await runAgy(["plugin", enableNow ? "enable" : "disable", pluginSlug], 8000);
    if (res.ok && enableNow) {
      cleanupProjectCopiesForGlobalPlugin(pluginSlug, projs);
    }
  }

  return {
    ok: true,
    message: `已将 ${packedDirs.length} 个独立 Skill 整合为插件「${pluginSlug}」`,
    state: await scanAll({ scope }),
  };
}

// -------------------- 安全删除插件与独立 Skill --------------------

async function handleDeletePlugin({ pluginName = "", scope = "global" } = {}) {
  const finalScope = scope || "global";
  const targetName = String(pluginName || "").trim();
  if (!targetName || targetName === SELF_PLUGIN_NAME) {
    return { ok: false, error: "不支持删除快捷开关自身插件。", state: await scanAll({ scope: finalScope }) };
  }
  if (/[\\/]/.test(targetName) || targetName === "." || targetName === "..") {
    return { ok: false, error: "无效的插件名称。", state: await scanAll({ scope: finalScope }) };
  }

  const projs = discoverAntigravityProjects();
  scanUnifiedPluginCatalog(projs);
  const pluginInfo = globalPluginRegistry.get(targetName);

  if (pluginInfo && pluginInfo.isBuiltin) {
    return {
      ok: false,
      error: `内置插件（${targetName}）随系统提供，不支持删除。`,
      state: await scanAll({ scope: finalScope }),
    };
  }

  const home = os.homedir();
  const globalPluginsRoot = path.join(home, ".gemini", "config", "plugins");
  let removedAny = false;

  try {
    // 1) 若为全局已安装插件，先尝试通过官方 agy CLI 卸载，再清理残余本地插件目录
    if (pluginInfo && pluginInfo.isGlobalInstalled) {
      await runAgy(["plugin", "disable", targetName], 8000);
      const unRes = await runAgy(["plugin", "uninstall", targetName], 10000);
      if (unRes.ok) removedAny = true;

      const globalCandidates = [
        pluginInfo.sourcePath,
        path.join(globalPluginsRoot, pluginInfo.dirName || targetName),
        path.join(globalPluginsRoot, targetName),
      ];
      for (const cand of globalCandidates) {
        if (cand && isPathInsideDir(cand, globalPluginsRoot) && existsDir(cand)) {
          fs.rmSync(cand, { recursive: true, force: true });
          removedAny = true;
        }
      }
    } else if (pluginInfo && pluginInfo.sourcePath && existsDir(pluginInfo.sourcePath)) {
      // 仅存于项目目录的自有插件（例如 AWS 项目下的 aws-skills-project）
      const allowedProjParents = projs.flatMap((p) => [
        path.join(p.path, ".agents", "plugins"),
        path.join(p.path, ".agents", "plugins-disabled"),
      ]);
      if (allowedProjParents.some((parent) => isPathInsideDir(pluginInfo.sourcePath, parent))) {
        fs.rmSync(pluginInfo.sourcePath, { recursive: true, force: true });
        removedAny = true;
      }
    }

    // 2) 同步清理各项目 .agents/plugins/ 与 .agents/plugins-disabled/ 下的镜像副本或同名项目插件目录
    for (const proj of projs) {
      const projPluginsDir = path.join(proj.path, ".agents", "plugins");
      const projDisabledDir = path.join(proj.path, ".agents", "plugins-disabled");
      const dirsToCheck = [
        { parent: projPluginsDir, child: path.join(projPluginsDir, `${WS_PLUGIN_PREFIX}${targetName}`) },
        { parent: projPluginsDir, child: path.join(projPluginsDir, targetName) },
        { parent: projDisabledDir, child: path.join(projDisabledDir, `${WS_PLUGIN_PREFIX}${targetName}`) },
        { parent: projDisabledDir, child: path.join(projDisabledDir, targetName) },
      ];
      if (pluginInfo && pluginInfo.dirName && pluginInfo.dirName !== targetName) {
        dirsToCheck.push(
          { parent: projPluginsDir, child: path.join(projPluginsDir, pluginInfo.dirName) },
          { parent: projDisabledDir, child: path.join(projDisabledDir, pluginInfo.dirName) }
        );
      }
      for (const { parent, child } of dirsToCheck) {
        if (isPathInsideDir(child, parent) && existsDir(child)) {
          fs.rmSync(child, { recursive: true, force: true });
          removedAny = true;
        }
      }
    }

    if (!removedAny) {
      return {
        ok: false,
        error: `未找到可删除的插件「${targetName}」，已自动刷新列表。`,
        state: await scanAll({ scope: finalScope }),
      };
    }

    return {
      ok: true,
      message: `已删除插件「${targetName}」`,
      state: await scanAll({ scope: finalScope }),
    };
  } catch (err) {
    return {
      ok: false,
      error: `删除插件失败：${err.message}`,
      state: await scanAll({ scope: finalScope }),
    };
  }
}

async function handleDeleteSkill({ id = "", dirName = "", scope = "global" } = {}) {
  const finalScope = scope || "global";
  const projs = discoverAntigravityProjects();
  scanUnifiedStandaloneSkillCatalog(projs);

  let resolvedDirName = String(dirName || "").trim();
  if (!resolvedDirName && id) {
    const reg = skillRegistry.get(id);
    if (reg?.dirName) resolvedDirName = reg.dirName;
  }
  if (!resolvedDirName || /[\\/]/.test(resolvedDirName) || resolvedDirName === "." || resolvedDirName === "..") {
    return {
      ok: false,
      error: "未找到该独立 Skill，请先刷新列表。",
      state: await scanAll({ scope: finalScope }),
    };
  }

  const home = os.homedir();
  const allowedRoots = [
    path.join(home, ".gemini", "config", "skills"),
    path.join(home, ".gemini", "config", "skills-disabled"),
    path.join(home, ".agents", "skills"),
    path.join(home, ".agents", "skills-disabled"),
    path.join(home, ".agents", "skills.disabled"),
    ...projs.flatMap((p) => [
      path.join(p.path, ".agents", "skills"),
      path.join(p.path, ".agents", "skills-disabled"),
    ]),
  ];

  let removedCount = 0;
  try {
    const targetLower = resolvedDirName.toLowerCase();
    for (const root of allowedRoots) {
      if (!existsDir(root)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (ent.name.toLowerCase() !== targetLower) continue;
        const cand = path.join(root, ent.name);
        if (!isPathInsideDir(cand, root)) continue;
        fs.rmSync(cand, { recursive: true, force: true });
        removedCount++;
      }
    }

    if (removedCount === 0) {
      return {
        ok: false,
        error: `未找到独立 Skill「${resolvedDirName}」，已自动刷新列表。`,
        state: await scanAll({ scope: finalScope }),
      };
    }

    return {
      ok: true,
      message: `已删除独立 Skill「${resolvedDirName}」`,
      state: await scanAll({ scope: finalScope }),
    };
  } catch (err) {
    return {
      ok: false,
      error: `删除独立 Skill 失败：${err.message}`,
      state: await scanAll({ scope: finalScope }),
    };
  }
}

// -------------------- 服务端首帧预渲染（SSR）：0ms 直出真实画面，零黑屏闪烁 --------------------

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderSsrSummaryText(summary) {
  const pCount = Math.max(0, summary?.enabledPlugins ?? 0);
  const sCount = Math.max(0, summary?.enabledSkills ?? 0);
  const mCount = Math.max(0, summary?.enabledMcps ?? 0);
  const mTotal = Math.max(0, summary?.totalMcps ?? 0);
  return mTotal === 0
    ? `已启用：${pCount} 插件 · ${sCount} 独立 Skill`
    : `已启用：${pCount} 插件 · ${sCount} Skill · ${mCount} MCP`;
}

function renderSsrScopeOptions(state) {
  const selected = state.selectedScope || "global";
  const opts = [
    `<option value="global"${selected === "global" ? " selected" : ""}>全局（普通对话默认）</option>`,
  ];
  for (const proj of state.projects || []) {
    const suffixes = [];
    if (proj.isCurrent) suffixes.push("当前");
    if (proj.enabledCount > 0) suffixes.push(`已开 ${proj.enabledCount}`);
    const label =
      suffixes.length > 0 ? `项目：${proj.name}（${suffixes.join(" · ")}）` : `项目：${proj.name}`;
    opts.push(
      `<option value="${escapeHtml(proj.id)}"${selected === proj.id ? " selected" : ""}>${escapeHtml(label)}</option>`
    );
  }
  return opts.join("");
}

const SSR_LOCK_ICON_SVG =
  '<svg class="toggle-lock-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="3"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

const SSR_DELETE_ICON_SVG =
  '<svg class="delete-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';

function extractStateSwitchMap(state) {
  const map = new Map();
  if (!state) return map;
  const isGlobal = (state.selectedScope || "global") === "global";
  const record = (list, category) => {
    for (const item of list || []) {
      const key = item.rowKey || `${category}:${String(item.name || "").toLowerCase()}`;
      const locked = !isGlobal && (category === "plugin" || category === "skill") && Boolean(item.globalEnabled);
      const checked = locked || Boolean(item.enabled);
      map.set(key, { checked, locked });
    }
  };
  record(state.plugins, "plugin");
  record(state.skills, "skill");
  record(state.mcps, "mcp");
  return map;
}

function rememberPresentedState(state) {
  if (!state) return;
  lastPresentedState = {
    scope: String(state.selectedScope || "global"),
    atMs: Date.now(),
    switches: extractStateSwitchMap(state),
  };
}

function renderSsrItemRows(items, category, selectedScope, emptyText, prevSwitchMap = null) {
  if (!Array.isArray(items) || items.length === 0) {
    return emptyText ? `<div class="empty-hint">${escapeHtml(emptyText)}</div>` : "";
  }
  const isGlobalScope = selectedScope === "global";
  return items
    .map((item) => {
      const rowKey = item.rowKey || `${category}:${String(item.name || "").toLowerCase()}`;
      const targetLocked =
        !isGlobalScope && (category === "plugin" || category === "skill") && Boolean(item.globalEnabled);
      const targetChecked = targetLocked || Boolean(item.enabled);
      const prev = prevSwitchMap ? prevSwitchMap.get(rowKey) : null;
      const isGlobalLocked = prev ? Boolean(prev.locked) : targetLocked;
      const isChecked = prev ? Boolean(prev.checked) : targetChecked;

      const rowCls = isChecked ? "item-row" : "item-row is-disabled";
      const safeId = escapeHtml(item.id || "");
      const safeKey = escapeHtml(rowKey);
      const safeName = escapeHtml(item.name || "");
      const safeSource = escapeHtml(item.source || "plugin");
      const safeLabel = escapeHtml(item.sourceLabel || "");
      const canDelete = (category === "plugin" || category === "skill") && item.deletable !== false;
      const deleteBtnHtml = canDelete
        ? `<button type="button" class="delete-btn" data-action="delete-item" data-id="${safeId}" data-key="${safeKey}" data-category="${category}" aria-label="${escapeHtml(
            `删除 ${item.name}`
          )}" title="${escapeHtml(`删除 ${item.name}`)}">${SSR_DELETE_ICON_SVG}</button>`
        : "";
      const switchTitle = targetLocked
        ? "已在全局开启并锁定（如需关闭请将范围切换至「全局」）"
        : isGlobalScope
          ? `${targetChecked ? "关闭" : "开启"} ${item.name}`
          : `${targetChecked ? "在当前项目关闭" : "仅在当前项目开启"} ${item.name}`;
      const switchCls = isGlobalLocked ? "toggle-switch is-locked" : "toggle-switch";
      const lockedAttrs = isGlobalLocked ? ' disabled aria-disabled="true"' : "";
      const ariaLabel = targetLocked
        ? `${item.name} 已全局开启并锁定`
        : `${targetChecked ? "关闭" : "开启"} ${item.name}`;

      return `<div class="${rowCls}" data-id="${safeId}" data-key="${safeKey}" data-category="${category}"><div class="item-main"><span class="item-name" title="${safeName}">${safeName}</span><span class="source-tag source-${safeSource}">${safeLabel}</span></div><div class="item-controls">${deleteBtnHtml}<button type="button" class="${switchCls}" data-action="toggle-scope" data-id="${safeId}" data-key="${safeKey}" data-category="${category}" role="switch" aria-checked="${isChecked ? "true" : "false"}"${lockedAttrs} aria-label="${escapeHtml(
        ariaLabel
      )}" title="${escapeHtml(switchTitle)}"><span class="toggle-thumb">${SSR_LOCK_ICON_SVG}</span></button></div></div>`;
    })
    .join("");
}

function renderSsrHostVarsCss() {
  const entries = Object.entries(cachedHostVars);
  if (entries.length === 0) return "";
  return `:root{${entries.map(([k, v]) => `${k}:${v}`).join(";")}}`;
}

function renderSsrAppHtml(templateHtml, state, prevSwitchMap = null) {
  if (!state) return templateHtml;
  const s = state.summary || {};
  const scope = state.selectedScope || "global";
  const hasMcps = Array.isArray(state.mcps) && state.mcps.length > 0;
  const canDisableAll =
    typeof s.canDisableAllPlugins === "boolean" ? s.canDisableAllPlugins : (s.enabledPlugins ?? 0) > 0;
  const safeJson = JSON.stringify(state).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const htmlThemeAttr = cachedHostTheme ? ` data-theme="${escapeHtml(cachedHostTheme)}"` : "";
  const animateFlag = prevSwitchMap ? "true" : "false";

  return templateHtml
    .replace("<!--QT_SSR_HTML_ATTR-->", () => htmlThemeAttr)
    .replace("/*QT_SSR_HOST_VARS*/", () => renderSsrHostVarsCss())
    .replace("<!--QT_SSR_SUMMARY-->", () => escapeHtml(renderSsrSummaryText(s)))
    .replace("<!--QT_SSR_SCOPE_OPTIONS-->", () => renderSsrScopeOptions(state))
    .replace("<!--QT_SSR_PLUGINS_COUNT-->", () => `${Math.max(0, s.enabledPlugins ?? 0)}/${Math.max(0, s.totalPlugins ?? 0)}`)
    .replace("<!--QT_SSR_DISABLE_ALL_ATTR-->", () => (canDisableAll ? "" : " disabled"))
    .replace("<!--QT_SSR_PLUGINS-->", () =>
      renderSsrItemRows(state.plugins, "plugin", scope, "暂无插件，点击右上角「+ 添加」导入或新建", prevSwitchMap)
    )
    .replace("<!--QT_SSR_SKILLS_COUNT-->", () => `${Math.max(0, s.enabledSkills ?? 0)}/${Math.max(0, s.totalSkills ?? 0)}`)
    .replace("<!--QT_SSR_PACK_BTN_CLASS-->", () => ((s.totalSkills ?? 0) === 0 ? " hidden" : ""))
    .replace("<!--QT_SSR_SKILLS-->", () =>
      renderSsrItemRows(state.skills, "skill", scope, "暂无独立 Skill，点击右上角「+ 添加」导入或新建", prevSwitchMap)
    )
    .replace("<!--QT_SSR_MCPS_CLASS-->", () => (hasMcps ? "" : " hidden"))
    .replace("<!--QT_SSR_MCPS_COUNT-->", () => `${Math.max(0, s.enabledMcps ?? 0)}/${Math.max(0, s.totalMcps ?? 0)}`)
    .replace("<!--QT_SSR_MCPS-->", () => (hasMcps ? renderSsrItemRows(state.mcps, "mcp", scope, "", prevSwitchMap) : ""))
    .replace("/*QT_SSR_ANIMATE*/false", () => animateFlag)
    .replace("/*QT_SSR_STATE*/null", () => safeJson);
}

// -------------------- MCP 工具与资源定义（全部 app-only，零 token 占用） --------------------

const TOOLS = [
  {
    name: "open_panel",
    title: "快捷开关",
    description: "打开本地插件、独立 Skill 与 MCP 快捷开关面板。",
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
    description: "扫描本机项目及指定范围内的插件、独立 Skill 与独立 MCP 状态。",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        refreshRoots: { type: "boolean" },
        isMount: { type: "boolean" },
        followActive: { type: "boolean" },
        lastActiveProjectId: { type: "string" },
        panelToken: { type: "string" },
        panelSig: { type: "string" },
        hostTheme: { type: "string" },
        hostVars: { type: "object", additionalProperties: { type: "string" } },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "toggle_plugin",
    title: "切换全局插件",
    description: "一键全局开启或关闭指定插件，支持保持当前项目视图不跳转。",
    inputSchema: {
      type: "object",
      properties: {
        pluginName: { type: "string" },
        enabled: { type: "boolean" },
        returnScope: { type: "string" },
      },
      required: ["pluginName", "enabled"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "toggle_project_plugin",
    title: "切换项目插件",
    description: "直接写入或无损移出指定项目 .agents/plugins/ 下的插件。",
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
    description: "在 skills/ 与同级 skills-disabled/ 之间无损切换独立 Skill。",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, enabled: { type: "boolean" }, scope: { type: "string" } },
      required: ["id", "enabled"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "toggle_global_skill",
    title: "一键全局切换独立 Skill",
    description: "一键将任意独立 Skill 全局开启或关闭全局生效。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        dirName: { type: "string" },
        enabled: { type: "boolean" },
        scope: { type: "string" },
      },
      required: ["enabled"],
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
  {
    name: "add_plugin",
    title: "手动添加插件",
    description: "从本地文件夹导入（支持递归自动打包多 Skill）或直接新建自定义插件。",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["import", "create"] },
        sourcePath: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        skillName: { type: "string" },
        skillContent: { type: "string" },
        enableNow: { type: "boolean" },
        scope: { type: "string" },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "add_skill",
    title: "手动添加独立 Skill",
    description: "从本地文件夹/Markdown 文件导入或直接新建独立 Skill。",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["import", "create"] },
        sourcePath: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        content: { type: "string" },
        enableNow: { type: "boolean" },
        scope: { type: "string" },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "pack_skills_to_plugin",
    title: "打包独立 Skill 为插件",
    description: "将勾选的多个散装独立 Skill 无损整合打包为一个标准插件。",
    inputSchema: {
      type: "object",
      properties: {
        pluginName: { type: "string" },
        skillNames: { type: "array", items: { type: "string" } },
        enableNow: { type: "boolean" },
        scope: { type: "string" },
      },
      required: ["pluginName", "skillNames"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "pick_local_path",
    title: "浏览选择本地路径",
    description: "调用系统原生对话框选择本地文件夹或 Markdown 文件。",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["directory", "file"] },
        title: { type: "string" },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "delete_plugin",
    title: "删除插件",
    description: "删除指定用户插件及其在各项目中的启用副本（内置插件受保护）。",
    inputSchema: {
      type: "object",
      properties: {
        pluginName: { type: "string" },
        scope: { type: "string" },
      },
      required: ["pluginName"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "delete_skill",
    title: "删除独立 Skill",
    description: "删除指定的独立 Skill 本地目录。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        dirName: { type: "string" },
        scope: { type: "string" },
      },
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
        serverInfo: { name: SELF_PLUGIN_NAME, version: "1.9.0" },
      });
      try {
        readAppHtml();
        readAppStorageSnapshot();
        getSummariesDb();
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
            description: "本地插件、独立 Skill 与 MCP 极简开关面板",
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
        const templateHtml = readAppHtml();
        const ssrState = await scanAll({ scope: "", refreshRoots: false, isMount: true });
        const canAnimateFromPrev =
          Boolean(lastPresentedState.scope) &&
          lastPresentedState.scope !== String(ssrState.selectedScope || "global") &&
          Date.now() - lastPresentedState.atMs < 90000;
        const renderedHtml = renderSsrAppHtml(
          templateHtml,
          ssrState,
          canAnimateFromPrev ? lastPresentedState.switches : null
        );
        rememberPresentedState(ssrState);
        sendResult(id, {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: renderedHtml,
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
          const panelToken = `pt-${crypto.randomUUID()}`;
          const state = await scanAll({ scope: "", refreshRoots: false, callMeta, isMount: true });
          rememberPresentedState(state);
          sendResult(id, {
            content: [{ type: "text", text: "ok" }],
            structuredContent: {
              ok: true,
              panelToken,
              stateVersion: STATE_VERSION,
              generatedAtMs: state.generatedAtMs,
              state,
            },
          });
          return;
        }
        if (name === "list_items") {
          const scope = typeof args.scope === "string" ? args.scope : "";
          const refreshRoots = Boolean(args.refreshRoots);
          const isMount = Boolean(args.isMount);
          const followActive = Boolean(args.followActive);
          const lastActiveProjectId = typeof args.lastActiveProjectId === "string" ? args.lastActiveProjectId : "";
          const panelToken = typeof args.panelToken === "string" ? args.panelToken : "";
          const panelSig = typeof args.panelSig === "string" ? args.panelSig : "";
          if (args.hostTheme || args.hostVars) {
            updateHostThemeCache(args.hostTheme, args.hostVars);
          }
          const state = await scanAll({
            scope,
            refreshRoots,
            callMeta,
            panelToken,
            panelSig,
            isMount,
            followActive,
            lastActiveProjectId,
          });
          rememberPresentedState(state);
          sendResult(id, {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { ok: true, state },
          });
          return;
        }
        if (name === "toggle_plugin") {
          const returnScope = typeof args.returnScope === "string" && args.returnScope ? args.returnScope : "global";
          const result = await handleToggleGlobalPlugin(
            String(args.pluginName || ""),
            Boolean(args.enabled),
            returnScope
          );
          if (result?.state) rememberPresentedState(result.state);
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
          if (result?.state) rememberPresentedState(result.state);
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
          if (result?.state) rememberPresentedState(result.state);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "ok" : result.error || "操作失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_skill") {
          const scope = typeof args.scope === "string" ? args.scope : "global";
          const result = await handleToggleSkill(String(args.id || ""), Boolean(args.enabled), scope);
          if (result?.state) rememberPresentedState(result.state);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "ok" : result.error || "切换失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_global_skill") {
          const result = await handleToggleGlobalSkill({
            id: String(args.id || ""),
            dirName: String(args.dirName || ""),
            enabled: Boolean(args.enabled),
            scope: typeof args.scope === "string" && args.scope ? args.scope : "global",
          });
          if (result?.state) rememberPresentedState(result.state);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "ok" : result.error || "全局切换失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "toggle_mcp") {
          const scope = typeof args.scope === "string" ? args.scope : "global";
          const result = await handleToggleMcp(String(args.id || ""), Boolean(args.enabled), scope);
          if (result?.state) rememberPresentedState(result.state);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? "ok" : result.error || "切换失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "add_plugin") {
          const result = await handleAddPlugin(args);
          if (result?.state) rememberPresentedState(result.state);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? result.message || "ok" : result.error || "添加失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "add_skill") {
          const result = await handleAddSkill(args);
          if (result?.state) rememberPresentedState(result.state);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? result.message || "ok" : result.error || "添加失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "pack_skills_to_plugin") {
          const result = await handlePackSkillsToPlugin(args);
          if (result?.state) rememberPresentedState(result.state);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? result.message || "ok" : result.error || "打包失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "pick_local_path") {
          const result = await handlePickLocalPath(args);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? result.path || "cancelled" : result.error || "选择失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "delete_plugin") {
          const result = await handleDeletePlugin({
            pluginName: String(args.pluginName || ""),
            scope: typeof args.scope === "string" && args.scope ? args.scope : "global",
          });
          if (result?.state) rememberPresentedState(result.state);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? result.message || "ok" : result.error || "删除失败" }],
            structuredContent: result,
          });
          return;
        }
        if (name === "delete_skill") {
          const result = await handleDeleteSkill({
            id: String(args.id || ""),
            dirName: String(args.dirName || ""),
            scope: typeof args.scope === "string" && args.scope ? args.scope : "global",
          });
          if (result?.state) rememberPresentedState(result.state);
          sendResult(id, {
            content: [{ type: "text", text: result.ok ? result.message || "ok" : result.error || "删除失败" }],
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
