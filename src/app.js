import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

const STATE_VERSION = 3;
const app = new App({ name: "quick-toggle", version: "1.9.0" }, {});
const LOCK_ICON_SVG =
  '<svg class="toggle-lock-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="3"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
const DELETE_ICON_SVG =
  '<svg class="delete-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';

const summaryEl = document.getElementById("summary-text");
const refreshBtn = document.getElementById("refresh-btn");
const scopeSelectEl = document.getElementById("scope-select");
const searchInputEl = document.getElementById("search-input");
const searchClearBtn = document.getElementById("search-clear-btn");

const pluginsCountEl = document.getElementById("plugins-count");
const pluginsListEl = document.getElementById("plugins-list");
const disableAllBtn = document.getElementById("disable-all-btn");
const toggleAddPluginBtn = document.getElementById("toggle-add-plugin-btn");
const addPluginDrawerEl = document.getElementById("add-plugin-drawer");

const skillsCountEl = document.getElementById("skills-count");
const skillsListEl = document.getElementById("skills-list");
const toggleAddSkillBtn = document.getElementById("toggle-add-skill-btn");
const addSkillDrawerEl = document.getElementById("add-skill-drawer");
const togglePackSkillsBtn = document.getElementById("toggle-pack-skills-btn");
const packSkillsDrawerEl = document.getElementById("pack-skills-drawer");
const packSkillsChecklistEl = document.getElementById("pack-skills-checklist");

const mcpsSectionEl = document.getElementById("mcps-section");
const mcpsCountEl = document.getElementById("mcps-count");
const mcpsListEl = document.getElementById("mcps-list");
const confirmModalEl = document.getElementById("confirm-modal");
const confirmTitleEl = document.getElementById("confirm-title");
const confirmDescEl = document.getElementById("confirm-desc");
const confirmCancelBtn = document.getElementById("confirm-cancel-btn");
const confirmOkBtn = document.getElementById("confirm-ok-btn");
const toastEl = document.getElementById("toast");

let currentState = null;
let lastRenderedFingerprint = "";
let selectedScope = "global";
let lastActiveProjectId = null;
let isLoading = false;
let isSyncingSilent = false;
let isAppConnected = false;
let toastTimer = null;
let liveStateConfirmed = false;
let pendingDeleteTarget = null;
let pendingHostTheme = "";
let pendingHostVars = null;
let hostThemeSyncedSig = "";
let searchQuery = "";

// 宿主回放的面板标识（仅用于给后端定位当前属于哪个会话/项目面板，绝不渲染过期旧快照）
let capturedPanelToken = "";
let capturedPanelSig = "";

let pluginAddMode = "import";
let skillAddMode = "import";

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

function stateFingerprint(st) {
  if (!st || typeof st !== "object") return "";
  const scope = String(st.selectedScope || "");
  const active = String(st.activeProjectId || "");
  const projs = Array.isArray(st.projects)
    ? st.projects.map((p) => `${p.id}:${p.name}:${p.isCurrent ? 1 : 0}:${p.enabledCount}`).join("|")
    : "";
  const plugins = Array.isArray(st.plugins)
    ? st.plugins
        .map((p) => `${p.id}:${p.name}:${p.enabled ? 1 : 0}:${p.globalEnabled ? 1 : 0}:${p.sourceLabel}`)
        .join("|")
    : "";
  const skills = Array.isArray(st.skills)
    ? st.skills
        .map((s) => `${s.id}:${s.name}:${s.enabled ? 1 : 0}:${s.globalEnabled ? 1 : 0}:${s.sourceLabel}`)
        .join("|")
    : "";
  const mcps = Array.isArray(st.mcps)
    ? st.mcps.map((m) => `${m.id}:${m.name}:${m.enabled ? 1 : 0}:${m.sourceLabel}`).join("|")
    : "";
  return `${scope}@@${active}@@${projs}@@${plugins}@@${skills}@@${mcps}`;
}

function showToast(message, isInfo = false) {
  if (!message) return;
  toastEl.textContent = message;
  toastEl.classList.toggle("info", isInfo);
  toastEl.classList.add("visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove("visible");
  }, 3400);
}

function setRefreshing(loading, showSpinner = true) {
  isLoading = loading;
  refreshBtn.disabled = loading;
  if (showSpinner) {
    refreshBtn.classList.toggle("spinning", loading);
  } else if (!loading) {
    refreshBtn.classList.remove("spinning");
  }
}

function applyTheme(ctx) {
  if (!ctx) return;
  let changed = false;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
    pendingHostTheme = ctx.theme;
    changed = true;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
    pendingHostVars = ctx.styles.variables;
    changed = true;
  }
  if (changed) {
    const nextSig = `${pendingHostTheme}|${JSON.stringify(pendingHostVars || {})}`;
    if (nextSig === hostThemeSyncedSig) {
      pendingHostTheme = "";
      pendingHostVars = null;
    }
  }
}

function consumeHostThemeSyncArgs() {
  if (!pendingHostTheme && !pendingHostVars) return {};
  const out = {};
  if (pendingHostTheme) out.hostTheme = pendingHostTheme;
  if (pendingHostVars) out.hostVars = pendingHostVars;
  hostThemeSyncedSig = `${pendingHostTheme}|${JSON.stringify(pendingHostVars || {})}`;
  pendingHostTheme = "";
  pendingHostVars = null;
  return out;
}

function updateSummaryText(summary) {
  const pCount = Math.max(0, summary?.enabledPlugins ?? 0);
  const pTotal = Math.max(0, summary?.totalPlugins ?? 0);
  const sCount = Math.max(0, summary?.enabledSkills ?? 0);
  const sTotal = Math.max(0, summary?.totalSkills ?? 0);
  const mCount = Math.max(0, summary?.enabledMcps ?? 0);
  const mTotal = Math.max(0, summary?.totalMcps ?? 0);

  if (mTotal === 0) {
    summaryEl.textContent = `已启用：${pCount} 插件 · ${sCount} 独立 Skill`;
  } else {
    summaryEl.textContent = `已启用：${pCount} 插件 · ${sCount} Skill · ${mCount} MCP`;
  }

  pluginsCountEl.textContent = `${pCount}/${pTotal}`;
  skillsCountEl.textContent = `${sCount}/${sTotal}`;
  if (mcpsCountEl) mcpsCountEl.textContent = `${mCount}/${mTotal}`;
  const canDisableAll =
    typeof summary?.canDisableAllPlugins === "boolean" ? summary.canDisableAllPlugins : pCount > 0;
  disableAllBtn.disabled = !canDisableAll;
  togglePackSkillsBtn.classList.toggle("hidden", sTotal === 0);
  if (sTotal === 0) {
    packSkillsDrawerEl.classList.add("hidden");
    togglePackSkillsBtn.textContent = "打包为插件";
  }
}

function getItemRowKey(item, category) {
  if (item.rowKey) return item.rowKey;
  const base =
    category === "plugin"
      ? item.pluginName || item.name
      : category === "skill"
        ? item.dirName || item.name
        : item.name;
  return `${category}:${String(base || "").toLowerCase()}`;
}

/**
 * 原位差量更新范围下拉选项（绝不 replaceChildren，避免闪烁或丢失焦点）
 */
function reconcileScopeOptions(state) {
  selectedScope = state.selectedScope || selectedScope || "global";

  const desired = [{ value: "global", label: "全局（普通对话默认）" }];
  const projects = Array.isArray(state.projects) ? state.projects : [];
  for (const proj of projects) {
    const suffixes = [];
    if (proj.isCurrent) suffixes.push("当前");
    if (proj.enabledCount > 0) suffixes.push(`已开 ${proj.enabledCount}`);
    desired.push({
      value: proj.id,
      label: suffixes.length > 0 ? `项目：${proj.name}（${suffixes.join(" · ")}）` : `项目：${proj.name}`,
    });
  }

  const existingByVal = new Map();
  for (const opt of [...scopeSelectEl.options]) {
    existingByVal.set(opt.value, opt);
  }
  const desiredVals = new Set(desired.map((d) => d.value));
  for (const [val, opt] of existingByVal.entries()) {
    if (!desiredVals.has(val)) {
      opt.remove();
      existingByVal.delete(val);
    }
  }

  for (let i = 0; i < desired.length; i++) {
    const { value, label } = desired[i];
    let opt = existingByVal.get(value);
    if (!opt) {
      opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
    } else if (opt.textContent !== label) {
      opt.textContent = label;
    }
    const currentAt = scopeSelectEl.options[i];
    if (currentAt !== opt) {
      scopeSelectEl.insertBefore(opt, currentAt || null);
    }
  }

  if (scopeSelectEl.value !== selectedScope) {
    scopeSelectEl.value = selectedScope;
  }
}

function patchItemRow(row, item, category) {
  const isGlobalScope = selectedScope === "global";
  const isGlobalLocked =
    !isGlobalScope && (category === "plugin" || category === "skill") && Boolean(item.globalEnabled);
  const isChecked = isGlobalLocked || Boolean(item.enabled);
  const rowKey = getItemRowKey(item, category);

  row.dataset.id = item.id || "";
  row.dataset.key = rowKey;
  row.dataset.category = category;
  row.classList.toggle("is-disabled", !isChecked);

  const nameSpan = row.querySelector(".item-name");
  if (nameSpan && nameSpan.textContent !== item.name) {
    nameSpan.textContent = item.name;
    nameSpan.title = item.name;
  }

  const tagSpan = row.querySelector(".source-tag");
  if (tagSpan) {
    const nextTagCls = `source-tag source-${item.source || "plugin"}`;
    if (tagSpan.className !== nextTagCls) tagSpan.className = nextTagCls;
    if (tagSpan.textContent !== item.sourceLabel) tagSpan.textContent = item.sourceLabel;
  }

  const deleteBtn = row.querySelector(".delete-btn");
  if (deleteBtn) {
    deleteBtn.dataset.id = item.id || "";
    deleteBtn.dataset.key = rowKey;
    deleteBtn.dataset.category = category;
    deleteBtn.setAttribute("aria-label", `删除 ${item.name}`);
    deleteBtn.title = `删除 ${item.name}`;
  }

  const toggleBtn = row.querySelector(".toggle-switch");
  if (toggleBtn) {
    const nextCheckedStr = isChecked ? "true" : "false";
    toggleBtn.dataset.id = item.id || "";
    toggleBtn.dataset.key = rowKey;
    toggleBtn.dataset.category = category;
    toggleBtn.classList.toggle("is-locked", isGlobalLocked);
    toggleBtn.disabled = isGlobalLocked;
    if (toggleBtn.getAttribute("aria-checked") !== nextCheckedStr) {
      toggleBtn.setAttribute("aria-checked", nextCheckedStr);
    }
    if (isGlobalLocked) {
      toggleBtn.setAttribute("aria-disabled", "true");
      toggleBtn.setAttribute("aria-label", `${item.name} 已全局开启并锁定`);
      toggleBtn.title = "已在全局开启并锁定（如需关闭请将范围切换至「全局」）";
    } else {
      toggleBtn.removeAttribute("aria-disabled");
      toggleBtn.setAttribute("aria-label", `${isChecked ? "关闭" : "开启"} ${item.name}`);
      toggleBtn.title = isGlobalScope
        ? `${isChecked ? "关闭" : "开启"} ${item.name}`
        : `${isChecked ? "在当前项目关闭" : "仅在当前项目开启"} ${item.name}`;
    }
  }
}

function createItemRow(item, category) {
  const rowKey = getItemRowKey(item, category);
  const row = document.createElement("div");
  row.className = "item-row";
  row.dataset.id = item.id || "";
  row.dataset.key = rowKey;
  row.dataset.category = category;

  const main = document.createElement("div");
  main.className = "item-main";

  const nameSpan = document.createElement("span");
  nameSpan.className = "item-name";
  nameSpan.textContent = item.name;
  nameSpan.title = item.name;

  const tagSpan = document.createElement("span");
  tagSpan.className = `source-tag source-${item.source || "plugin"}`;
  tagSpan.textContent = item.sourceLabel;

  main.appendChild(nameSpan);
  main.appendChild(tagSpan);

  const controls = document.createElement("div");
  controls.className = "item-controls";

  if ((category === "plugin" || category === "skill") && item.deletable !== false) {
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "delete-btn";
    deleteBtn.dataset.action = "delete-item";
    deleteBtn.dataset.id = item.id || "";
    deleteBtn.dataset.key = rowKey;
    deleteBtn.dataset.category = category;
    deleteBtn.innerHTML = DELETE_ICON_SVG;
    controls.appendChild(deleteBtn);
  }

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "toggle-switch";
  toggleBtn.dataset.action = "toggle-scope";
  toggleBtn.dataset.id = item.id || "";
  toggleBtn.dataset.key = rowKey;
  toggleBtn.dataset.category = category;
  toggleBtn.setAttribute("role", "switch");

  const thumb = document.createElement("span");
  thumb.className = "toggle-thumb";
  thumb.innerHTML = LOCK_ICON_SVG;
  toggleBtn.appendChild(thumb);

  controls.appendChild(toggleBtn);
  row.appendChild(main);
  row.appendChild(controls);

  patchItemRow(row, item, category);
  return row;
}

/**
 * 原位差量更新列表（绝不重建已有行，切换项目时所有开关原地平滑滑行过渡）
 */
function reconcileList(container, items, category, emptyText) {
  if (!items || items.length === 0) {
    const onlyChild = container.children.length === 1 ? container.children[0] : null;
    if (onlyChild && onlyChild.classList.contains("empty-hint") && onlyChild.textContent === (emptyText || "")) {
      return;
    }
    container.replaceChildren();
    if (emptyText) {
      const empty = document.createElement("div");
      empty.className = "empty-hint";
      empty.textContent = emptyText;
      container.appendChild(empty);
    }
    return;
  }

  for (const hint of [...container.querySelectorAll(":scope > .empty-hint")]) {
    hint.remove();
  }

  const existingByKey = new Map();
  for (const el of [...container.querySelectorAll(":scope > .item-row")]) {
    const key = el.dataset.key;
    if (key) existingByKey.set(key, el);
    else el.remove();
  }

  const nextKeys = new Set(items.map((it) => getItemRowKey(it, category)));
  for (const [key, el] of existingByKey.entries()) {
    if (!nextKeys.has(key)) {
      el.remove();
      existingByKey.delete(key);
    }
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const key = getItemRowKey(item, category);
    let row = existingByKey.get(key);
    if (row) {
      patchItemRow(row, item, category);
    } else {
      row = createItemRow(item, category);
      existingByKey.set(key, row);
    }
    const currentAt = container.children[i];
    if (currentAt !== row) {
      container.insertBefore(row, currentAt || null);
    }
  }
}

function populatePackSkillsChecklist() {
  packSkillsChecklistEl.replaceChildren();
  const skills = Array.isArray(currentState?.skills) ? currentState.skills : [];
  if (skills.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-hint";
    empty.textContent = "当前没有可打包的独立 Skill";
    packSkillsChecklistEl.appendChild(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const s of skills) {
    const label = document.createElement("label");
    label.className = "pack-skill-item";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = true;
    cb.value = s.dirName || s.name;
    const span = document.createElement("span");
    span.className = "pack-skill-name";
    span.textContent = `${s.name}（${s.sourceLabel}）`;
    label.appendChild(cb);
    label.appendChild(span);
    frag.appendChild(label);
  }
  packSkillsChecklistEl.appendChild(frag);
}

function renderState(state, { force = false } = {}) {
  if (!state) return;
  const nextFp = stateFingerprint(state);
  currentState = state;
  if (typeof state.activeProjectId === "string") {
    lastActiveProjectId = state.activeProjectId;
  }
  selectedScope = state.selectedScope || selectedScope || "global";

  // 内容完全一致时跳过整表重建，避免切换瞬间多余重绘或闪烁
  if (!force && nextFp === lastRenderedFingerprint) {
    return;
  }
  lastRenderedFingerprint = nextFp;

  reconcileScopeOptions(state);
  updateSummaryText(state.summary);

  reconcileList(pluginsListEl, state.plugins, "plugin", "暂无插件，点击右上角「+ 添加」导入或新建");
  reconcileList(skillsListEl, state.skills, "skill", "暂无独立 Skill，点击右上角「+ 添加」导入或新建");

  const hasMcps = Array.isArray(state.mcps) && state.mcps.length > 0;
  mcpsSectionEl.classList.toggle("hidden", !hasMcps);
  if (hasMcps) reconcileList(mcpsListEl, state.mcps, "mcp", "");

  applySearchFilter();

  if (!packSkillsDrawerEl.classList.contains("hidden")) {
    populatePackSkillsChecklist();
  }
}

function matchesSearchQuery(item, q) {
  if (!q) return true;
  const hay = `${item?.name || ""} ${item?.pluginName || ""} ${item?.dirName || ""} ${item?.sourceLabel || ""}`.toLowerCase();
  return hay.includes(q);
}

function filterListContainer(container, items, category, q, emptyMatchText, countEl, enabledCount) {
  const arr = Array.isArray(items) ? items : [];
  const existingHint = container.querySelector(":scope > .search-empty-hint");

  if (!q) {
    for (const row of container.querySelectorAll(":scope > .item-row.is-filtered-out")) {
      row.classList.remove("is-filtered-out");
    }
    if (existingHint) existingHint.remove();
    if (countEl) countEl.textContent = `${Math.max(0, enabledCount ?? 0)}/${arr.length}`;
    return;
  }

  const itemByKey = new Map();
  for (const it of arr) {
    itemByKey.set(getItemRowKey(it, category), it);
  }

  let matched = 0;
  for (const row of container.querySelectorAll(":scope > .item-row")) {
    const it = itemByKey.get(row.dataset.key || "");
    const ok = it ? matchesSearchQuery(it, q) : (row.textContent || "").toLowerCase().includes(q);
    row.classList.toggle("is-filtered-out", !ok);
    if (ok) matched++;
  }

  if (countEl) {
    countEl.textContent = `${matched}/${arr.length}`;
  }

  if (arr.length > 0 && matched === 0) {
    if (!existingHint) {
      const hint = document.createElement("div");
      hint.className = "empty-hint search-empty-hint";
      hint.textContent = emptyMatchText;
      container.appendChild(hint);
    }
  } else if (existingHint) {
    existingHint.remove();
  }
}

function applySearchFilter() {
  const q = searchQuery.trim().toLowerCase();
  if (searchClearBtn) {
    searchClearBtn.classList.toggle("hidden", q.length === 0);
  }
  const s = currentState?.summary || {};
  filterListContainer(
    pluginsListEl,
    currentState?.plugins,
    "plugin",
    q,
    "未找到匹配的插件",
    pluginsCountEl,
    s.enabledPlugins
  );
  filterListContainer(
    skillsListEl,
    currentState?.skills,
    "skill",
    q,
    "未找到匹配的独立 Skill",
    skillsCountEl,
    s.enabledSkills
  );
  if (currentState?.mcps?.length) {
    filterListContainer(
      mcpsListEl,
      currentState.mcps,
      "mcp",
      q,
      "未找到匹配的独立 MCP",
      mcpsCountEl,
      s.enabledMcps
    );
  }
}

function findItemInState(category, id, rowKey = "") {
  if (!currentState) return null;
  const list =
    category === "plugin"
      ? currentState.plugins
      : category === "skill"
        ? currentState.skills
        : currentState.mcps;
  if (!Array.isArray(list)) return null;
  return (
    list.find((it) => it.id === id) ||
    (rowKey ? list.find((it) => getItemRowKey(it, category) === rowKey) : null) ||
    null
  );
}

function openDeleteConfirm(item, category) {
  pendingDeleteTarget = { item, category };
  const isPlugin = category === "plugin";
  confirmTitleEl.textContent = isPlugin ? `删除插件「${item.name}」` : `删除独立 Skill「${item.name}」`;
  if (isPlugin) {
    confirmDescEl.textContent =
      item.origin === "project" && item.originProjectName
        ? `确定永久删除项目插件「${item.name}」（位于 ${item.originProjectName}）吗？此操作将移除本地文件且不可撤销。`
        : `确定永久删除插件「${item.name}」吗？将移除本地插件文件并清理各项目中的启用副本，此操作不可撤销。`;
  } else {
    confirmDescEl.textContent = `确定永久删除独立 Skill「${item.name}」吗？将移除本地 Skill 目录且不可撤销。`;
  }
  confirmOkBtn.disabled = false;
  confirmOkBtn.textContent = "确认删除";
  confirmModalEl.classList.remove("hidden");
  confirmCancelBtn.focus();
}

function closeDeleteConfirm() {
  pendingDeleteTarget = null;
  confirmModalEl.classList.add("hidden");
}

async function executeConfirmedDelete() {
  if (!pendingDeleteTarget || !isAppConnected) return;
  const { item, category } = pendingDeleteTarget;
  confirmOkBtn.disabled = true;
  confirmOkBtn.textContent = "删除中…";
  try {
    const res =
      category === "plugin"
        ? await app.callServerTool({
            name: "delete_plugin",
            arguments: {
              pluginName: item.pluginName || item.name,
              scope: selectedScope,
            },
          })
        : await app.callServerTool({
            name: "delete_skill",
            arguments: {
              id: item.id,
              dirName: item.dirName || item.name,
              scope: selectedScope,
            },
          });
    const payload = res?.structuredContent;
    closeDeleteConfirm();
    if (payload?.state) {
      renderState(payload.state, { force: true });
    }
    if (payload?.ok) {
      showToast(payload.message || `已删除「${item.name}」`, true);
    } else {
      showToast(payload?.error || "删除失败", false);
    }
  } catch (err) {
    closeDeleteConfirm();
    showToast(`删除失败：${err?.message || "未知错误"}`, false);
    await refreshList(selectedScope, false, false, false);
  }
}

async function handleRowAction(btn) {
  const action = btn.dataset.action;
  const category = btn.dataset.category;
  const id = btn.dataset.id;
  const rowKey = btn.dataset.key || "";
  if (!action || !category || (!id && !rowKey)) return;
  if (!isAppConnected) {
    showToast("正在连接面板，请稍候半秒再试", true);
    return;
  }

  const item = findItemInState(category, id, rowKey);
  if (!item) return;

  if (action === "delete-item") {
    if (item.deletable === false) {
      showToast("内置插件不支持删除", false);
      return;
    }
    openDeleteConfirm(item, category);
    return;
  }

  const row = btn.closest(".item-row");
  btn.disabled = true;

  try {
    if (action === "toggle-scope") {
      if (selectedScope !== "global" && Boolean(item.globalEnabled)) {
        return;
      }
      const nextEnabled = !item.enabled;
      item.enabled = nextEnabled;
      if (selectedScope === "global") item.globalEnabled = nextEnabled;
      if (row) {
        patchItemRow(row, item, category);
      }
      if (currentState?.summary) {
        const delta = nextEnabled ? 1 : -1;
        if (category === "plugin") currentState.summary.enabledPlugins += delta;
        else if (category === "skill") currentState.summary.enabledSkills += delta;
        else currentState.summary.enabledMcps += delta;
        updateSummaryText(currentState.summary);
      }

      let result;
      if (category === "plugin") {
        if (selectedScope === "global") {
          result = await app.callServerTool({
            name: "toggle_plugin",
            arguments: {
              pluginName: item.pluginName || item.name,
              enabled: nextEnabled,
              returnScope: "global",
            },
          });
        } else {
          result = await app.callServerTool({
            name: "toggle_project_plugin",
            arguments: {
              projectId: selectedScope,
              pluginName: item.pluginName || item.name,
              enabled: nextEnabled,
            },
          });
        }
      } else if (category === "skill") {
        result = await app.callServerTool({
          name: "toggle_skill",
          arguments: { id: item.id, enabled: nextEnabled, scope: selectedScope },
        });
      } else {
        result = await app.callServerTool({
          name: "toggle_mcp",
          arguments: { id: item.id, enabled: nextEnabled, scope: selectedScope },
        });
      }

      const payload = result?.structuredContent;
      if (payload?.state) {
        renderState(payload.state, { force: true });
      }
      if (payload && payload.ok === false && payload.error) {
        showToast(payload.error, false);
      }
    }
  } catch (err) {
    showToast(`操作失败：${err?.message || "未知错误"}`, false);
    await refreshList(selectedScope, false, false, false);
  } finally {
    if (!btn.classList.contains("is-locked")) {
      btn.disabled = false;
    }
  }
}

function attachDelegatedListEvents(container) {
  container.addEventListener("click", (e) => {
    const btn = e.target instanceof Element ? e.target.closest("button[data-action]") : null;
    if (!btn || btn.disabled) return;
    void handleRowAction(btn);
  });
}

attachDelegatedListEvents(pluginsListEl);
attachDelegatedListEvents(skillsListEl);
attachDelegatedListEvents(mcpsListEl);

async function refreshList(scope = selectedScope, refreshRoots = false, isMount = false, showSpinner = true) {
  if (isLoading || !isAppConnected) return;
  setRefreshing(true, showSpinner);
  try {
    const result = await app.callServerTool({
      name: "list_items",
      arguments: {
        scope: scope || "",
        refreshRoots,
        isMount,
        panelToken: capturedPanelToken,
        panelSig: capturedPanelSig,
        ...consumeHostThemeSyncArgs(),
      },
    });
    if (result?.structuredContent?.state) {
      liveStateConfirmed = true;
      renderState(result.structuredContent.state);
    }
  } catch (err) {
    showToast(`刷新失败：${err?.message || "请重试"}`, false);
  } finally {
    setRefreshing(false, showSpinner);
  }
}

/**
 * 单次往返静默跟随当前项目（不重建列表 DOM，所有开关原位平滑过渡）
 */
async function syncActiveProjectSilently() {
  if (isLoading || isSyncingSilent || !isAppConnected || document.hidden || pendingDeleteTarget) return;
  isSyncingSilent = true;
  try {
    const res = await app.callServerTool({
      name: "list_items",
      arguments: {
        scope: selectedScope,
        refreshRoots: false,
        isMount: false,
        followActive: true,
        lastActiveProjectId: lastActiveProjectId || "",
        panelToken: capturedPanelToken,
        panelSig: capturedPanelSig,
        ...consumeHostThemeSyncArgs(),
      },
    });
    const nextState = res?.structuredContent?.state;
    if (nextState) {
      renderState(nextState);
    }
  } catch {
    // 静默忽略
  } finally {
    isSyncingSilent = false;
  }
}

// -------------------- 手动添加插件 & 手动添加独立 Skill & 打包为插件交互 --------------------

function toggleDrawer(drawerEl, triggerBtn, openLabel, forceClose = false) {
  const willOpen = forceClose ? false : drawerEl.classList.contains("hidden");
  drawerEl.classList.toggle("hidden", !willOpen);
  triggerBtn.textContent = willOpen ? "收起" : openLabel;
}

function setupAddPluginControls() {
  const modeImportBtn = document.getElementById("plugin-mode-import");
  const modeCreateBtn = document.getElementById("plugin-mode-create");
  const panelImport = document.getElementById("plugin-panel-import");
  const panelCreate = document.getElementById("plugin-panel-create");

  const pathInput = document.getElementById("plugin-import-path");
  const browseBtn = document.getElementById("plugin-browse-btn");
  const importNameInput = document.getElementById("plugin-import-name");

  const createNameInput = document.getElementById("plugin-create-name");
  const createDescInput = document.getElementById("plugin-create-desc");
  const createSkillContent = document.getElementById("plugin-create-skill");

  const enableCheck = document.getElementById("plugin-enable-now");
  const cancelBtn = document.getElementById("plugin-cancel-btn");
  const submitBtn = document.getElementById("plugin-submit-btn");

  const switchMode = (mode) => {
    pluginAddMode = mode;
    modeImportBtn.classList.toggle("active", mode === "import");
    modeCreateBtn.classList.toggle("active", mode === "create");
    panelImport.classList.toggle("hidden", mode !== "import");
    panelCreate.classList.toggle("hidden", mode !== "create");
  };

  modeImportBtn.addEventListener("click", () => switchMode("import"));
  modeCreateBtn.addEventListener("click", () => switchMode("create"));

  toggleAddPluginBtn.addEventListener("click", () => {
    toggleDrawer(addPluginDrawerEl, toggleAddPluginBtn, "+ 添加");
  });

  cancelBtn.addEventListener("click", () => {
    toggleDrawer(addPluginDrawerEl, toggleAddPluginBtn, "+ 添加", true);
  });

  browseBtn.addEventListener("click", async () => {
    browseBtn.disabled = true;
    try {
      const res = await app.callServerTool({
        name: "pick_local_path",
        arguments: { kind: "directory", title: "选择插件文件夹（或包含多个 SKILL.md 的文件夹）" },
      });
      const payload = res?.structuredContent;
      if (payload?.ok && !payload.cancelled && payload.path) {
        pathInput.value = payload.path;
      } else if (payload && payload.ok === false && payload.error) {
        showToast(payload.error, false);
      }
    } catch (err) {
      showToast(`无法打开选择器：${err?.message || "请直接粘贴路径"}`, false);
    } finally {
      browseBtn.disabled = false;
    }
  });

  submitBtn.addEventListener("click", async () => {
    submitBtn.disabled = true;
    try {
      const args =
        pluginAddMode === "import"
          ? {
              mode: "import",
              sourcePath: pathInput.value.trim(),
              name: importNameInput.value.trim(),
              enableNow: enableCheck.checked,
              scope: selectedScope,
            }
          : {
              mode: "create",
              name: createNameInput.value.trim(),
              description: createDescInput.value.trim(),
              skillName: createNameInput.value.trim(),
              skillContent: createSkillContent.value.trim(),
              enableNow: enableCheck.checked,
              scope: selectedScope,
            };

      const res = await app.callServerTool({ name: "add_plugin", arguments: args });
      const payload = res?.structuredContent;
      if (payload?.state) renderState(payload.state, { force: true });
      if (payload?.ok) {
        pathInput.value = "";
        importNameInput.value = "";
        createNameInput.value = "";
        createDescInput.value = "";
        createSkillContent.value = "";
        toggleDrawer(addPluginDrawerEl, toggleAddPluginBtn, "+ 添加", true);
        showToast(payload.message || "插件添加成功", true);
      } else {
        showToast(payload?.error || "添加插件失败", false);
      }
    } catch (err) {
      showToast(`添加插件失败：${err?.message || "未知错误"}`, false);
    } finally {
      submitBtn.disabled = false;
    }
  });
}

function setupAddSkillControls() {
  const modeImportBtn = document.getElementById("skill-mode-import");
  const modeCreateBtn = document.getElementById("skill-mode-create");
  const panelImport = document.getElementById("skill-panel-import");
  const panelCreate = document.getElementById("skill-panel-create");

  const pathInput = document.getElementById("skill-import-path");
  const browseDirBtn = document.getElementById("skill-browse-dir-btn");
  const browseFileBtn = document.getElementById("skill-browse-file-btn");
  const importNameInput = document.getElementById("skill-import-name");

  const createNameInput = document.getElementById("skill-create-name");
  const createDescInput = document.getElementById("skill-create-desc");
  const createContentInput = document.getElementById("skill-create-content");

  const enableCheck = document.getElementById("skill-enable-now");
  const cancelBtn = document.getElementById("skill-cancel-btn");
  const submitBtn = document.getElementById("skill-submit-btn");

  const switchMode = (mode) => {
    skillAddMode = mode;
    modeImportBtn.classList.toggle("active", mode === "import");
    modeCreateBtn.classList.toggle("active", mode === "create");
    panelImport.classList.toggle("hidden", mode !== "import");
    panelCreate.classList.toggle("hidden", mode !== "create");
  };

  modeImportBtn.addEventListener("click", () => switchMode("import"));
  modeCreateBtn.addEventListener("click", () => switchMode("create"));

  toggleAddSkillBtn.addEventListener("click", () => {
    toggleDrawer(packSkillsDrawerEl, togglePackSkillsBtn, "打包为插件", true);
    toggleDrawer(addSkillDrawerEl, toggleAddSkillBtn, "+ 添加");
  });

  cancelBtn.addEventListener("click", () => {
    toggleDrawer(addSkillDrawerEl, toggleAddSkillBtn, "+ 添加", true);
  });

  const pickForSkill = async (kind, btn) => {
    btn.disabled = true;
    try {
      const res = await app.callServerTool({
        name: "pick_local_path",
        arguments: {
          kind,
          title: kind === "file" ? "选择独立 Skill Markdown (.md) 文件" : "选择独立 Skill 文件夹",
        },
      });
      const payload = res?.structuredContent;
      if (payload?.ok && !payload.cancelled && payload.path) {
        pathInput.value = payload.path;
      } else if (payload && payload.ok === false && payload.error) {
        showToast(payload.error, false);
      }
    } catch (err) {
      showToast(`无法打开选择器：${err?.message || "请直接粘贴路径"}`, false);
    } finally {
      btn.disabled = false;
    }
  };

  browseDirBtn.addEventListener("click", () => void pickForSkill("directory", browseDirBtn));
  browseFileBtn.addEventListener("click", () => void pickForSkill("file", browseFileBtn));

  submitBtn.addEventListener("click", async () => {
    submitBtn.disabled = true;
    try {
      const args =
        skillAddMode === "import"
          ? {
              mode: "import",
              sourcePath: pathInput.value.trim(),
              name: importNameInput.value.trim(),
              enableNow: enableCheck.checked,
              scope: selectedScope,
            }
          : {
              mode: "create",
              name: createNameInput.value.trim(),
              description: createDescInput.value.trim(),
              content: createContentInput.value.trim(),
              enableNow: enableCheck.checked,
              scope: selectedScope,
            };

      const res = await app.callServerTool({ name: "add_skill", arguments: args });
      const payload = res?.structuredContent;
      if (payload?.state) renderState(payload.state, { force: true });
      if (payload?.ok) {
        pathInput.value = "";
        importNameInput.value = "";
        createNameInput.value = "";
        createDescInput.value = "";
        createContentInput.value = "";
        toggleDrawer(addSkillDrawerEl, toggleAddSkillBtn, "+ 添加", true);
        showToast(payload.message || "独立 Skill 添加成功", true);
      } else {
        showToast(payload?.error || "添加独立 Skill 失败", false);
      }
    } catch (err) {
      showToast(`添加独立 Skill 失败：${err?.message || "未知错误"}`, false);
    } finally {
      submitBtn.disabled = false;
    }
  });
}

function setupPackSkillsControls() {
  const nameInput = document.getElementById("pack-plugin-name");
  const enableCheck = document.getElementById("pack-enable-now");
  const cancelBtn = document.getElementById("pack-cancel-btn");
  const submitBtn = document.getElementById("pack-submit-btn");

  togglePackSkillsBtn.addEventListener("click", () => {
    toggleDrawer(addSkillDrawerEl, toggleAddSkillBtn, "+ 添加", true);
    const willOpen = packSkillsDrawerEl.classList.contains("hidden");
    toggleDrawer(packSkillsDrawerEl, togglePackSkillsBtn, "打包为插件");
    if (willOpen) {
      populatePackSkillsChecklist();
    }
  });

  cancelBtn.addEventListener("click", () => {
    toggleDrawer(packSkillsDrawerEl, togglePackSkillsBtn, "打包为插件", true);
  });

  submitBtn.addEventListener("click", async () => {
    const checked = [...packSkillsChecklistEl.querySelectorAll('input[type="checkbox"]:checked')].map(
      (el) => el.value
    );
    if (checked.length === 0) {
      showToast("请至少勾选 1 个独立 Skill 进行打包", false);
      return;
    }
    submitBtn.disabled = true;
    try {
      const res = await app.callServerTool({
        name: "pack_skills_to_plugin",
        arguments: {
          pluginName: nameInput.value.trim(),
          skillNames: checked,
          enableNow: enableCheck.checked,
          scope: selectedScope,
        },
      });
      const payload = res?.structuredContent;
      if (payload?.state) renderState(payload.state, { force: true });
      if (payload?.ok) {
        nameInput.value = "";
        toggleDrawer(packSkillsDrawerEl, togglePackSkillsBtn, "打包为插件", true);
        showToast(payload.message || "已成功打包整合为插件", true);
      } else {
        showToast(payload?.error || "打包插件失败", false);
      }
    } catch (err) {
      showToast(`打包插件失败：${err?.message || "未知错误"}`, false);
    } finally {
      submitBtn.disabled = false;
    }
  });
}

// -------------------- 顶栏与生命周期绑定 --------------------

refreshBtn.addEventListener("click", () => {
  void refreshList("", true, false, true);
});

scopeSelectEl.addEventListener("change", () => {
  selectedScope = scopeSelectEl.value || "global";
  void refreshList(selectedScope, false, false, false);
});

disableAllBtn.addEventListener("click", async () => {
  if (disableAllBtn.disabled || !isAppConnected) return;
  disableAllBtn.disabled = true;
  try {
    const result = await app.callServerTool({
      name: "disable_all_plugins",
      arguments: { scope: selectedScope },
    });
    const payload = result?.structuredContent;
    if (payload?.state) renderState(payload.state, { force: true });
    if (payload?.ok === false && payload?.error) {
      showToast(payload.error, false);
    } else {
      showToast(selectedScope === "global" ? "已关闭全部全局插件" : "已清空该项目启用的插件", true);
    }
  } catch (err) {
    showToast(`操作失败：${err?.message || "未知错误"}`, false);
    await refreshList(selectedScope, false, false, false);
  }
});

searchInputEl.addEventListener("input", () => {
  searchQuery = searchInputEl.value || "";
  applySearchFilter();
});

searchInputEl.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && searchInputEl.value) {
    e.stopPropagation();
    searchInputEl.value = "";
    searchQuery = "";
    applySearchFilter();
  }
});

searchClearBtn.addEventListener("click", () => {
  searchInputEl.value = "";
  searchQuery = "";
  applySearchFilter();
  searchInputEl.focus();
});

confirmCancelBtn.addEventListener("click", () => {
  closeDeleteConfirm();
});

confirmOkBtn.addEventListener("click", () => {
  void executeConfirmedDelete();
});

confirmModalEl.addEventListener("click", (e) => {
  if (e.target === confirmModalEl) closeDeleteConfirm();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && pendingDeleteTarget) {
    closeDeleteConfirm();
  }
});

setupAddPluginControls();
setupAddSkillControls();
setupPackSkillsControls();

// 零延迟水合：服务端 resources/read 已在首帧直接输出完整 DOM + window.__QT_SSR_STATE__
if (window.__QT_SSR_STATE__ && typeof window.__QT_SSR_STATE__ === "object") {
  const ssrState = window.__QT_SSR_STATE__;
  currentState = ssrState;
  selectedScope = ssrState.selectedScope || "global";
  lastActiveProjectId = typeof ssrState.activeProjectId === "string" ? ssrState.activeProjectId : "global";
  lastRenderedFingerprint = stateFingerprint(ssrState);
  scopeSelectEl.value = selectedScope;
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && isAppConnected) {
    void syncActiveProjectSilently();
  }
});

window.addEventListener("focus", () => {
  if (isAppConnected) {
    void syncActiveProjectSilently();
  }
});

setInterval(() => {
  if (!document.hidden && isAppConnected) {
    void syncActiveProjectSilently();
  }
}, 400);

app.ontoolinput = () => {
  // 保持静默，绝不覆盖首帧 SSR 画面
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (!sc) return;

  if (typeof sc.panelToken === "string" && sc.panelToken) {
    capturedPanelToken = sc.panelToken;
  }
  capturedPanelSig = computePanelSig(sc);

  // 防闪烁保护：仅当该结果是刚刚（1.2秒内）由 v1.7+ 实时生成时才直接更新；
  // 历史旧快照绝不渲染，首帧继续无损保留 SSR 实时画面，再静默核对一次即可
  const st = sc.state;
  const isFreshLiveResult =
    st &&
    Number(st.stateVersion || sc.stateVersion || 0) >= STATE_VERSION &&
    typeof st.generatedAtMs === "number" &&
    Math.abs(Date.now() - st.generatedAtMs) < 1200;

  if (isFreshLiveResult) {
    liveStateConfirmed = true;
    renderState(st);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

async function init() {
  await app.connect();
  isAppConnected = true;
  applyTheme(app.getHostContext());

  // 立即做一次非阻塞实时校验（2~3ms）：若宿主通过 panelToken 指向某个特定项目标签页，无缝差量更新
  setTimeout(() => {
    if (!liveStateConfirmed) {
      void refreshList("", false, true, false);
    }
  }, 8);
}

init().catch((err) => {
  showToast(err?.message || "无法连接宿主", false);
});
