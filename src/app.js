import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

const STATE_VERSION = 3;
const app = new App({ name: "quick-toggle", version: "1.7.1" }, {});
const LOCK_ICON_SVG =
  '<svg class="toggle-lock-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="3"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

const summaryEl = document.getElementById("summary-text");
const refreshBtn = document.getElementById("refresh-btn");
const scopeSelectEl = document.getElementById("scope-select");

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
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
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

function renderScopeOptions(state) {
  selectedScope = state.selectedScope || selectedScope || "global";

  scopeSelectEl.replaceChildren();

  const globalOpt = document.createElement("option");
  globalOpt.value = "global";
  globalOpt.textContent = "全局（普通对话默认）";
  scopeSelectEl.appendChild(globalOpt);

  const projects = Array.isArray(state.projects) ? state.projects : [];
  for (const proj of projects) {
    const opt = document.createElement("option");
    opt.value = proj.id;
    const suffixes = [];
    if (proj.isCurrent) suffixes.push("当前");
    if (proj.enabledCount > 0) suffixes.push(`已开 ${proj.enabledCount}`);
    opt.textContent =
      suffixes.length > 0 ? `项目：${proj.name}（${suffixes.join(" · ")}）` : `项目：${proj.name}`;
    scopeSelectEl.appendChild(opt);
  }

  scopeSelectEl.value = selectedScope;
}

function createItemRow(item, category) {
  const isGlobalScope = selectedScope === "global";
  const isGlobalLocked =
    !isGlobalScope && (category === "plugin" || category === "skill") && Boolean(item.globalEnabled);
  const isChecked = isGlobalLocked || Boolean(item.enabled);

  const row = document.createElement("div");
  row.className = `item-row${isChecked ? "" : " is-disabled"}`;
  row.dataset.id = item.id || "";
  row.dataset.category = category;

  const main = document.createElement("div");
  main.className = "item-main";

  const nameSpan = document.createElement("span");
  nameSpan.className = "item-name";
  nameSpan.textContent = item.name;
  nameSpan.title = item.name;

  const tagSpan = document.createElement("span");
  tagSpan.className = `source-tag source-${item.source}`;
  tagSpan.textContent = item.sourceLabel;

  main.appendChild(nameSpan);
  main.appendChild(tagSpan);

  const controls = document.createElement("div");
  controls.className = "item-controls";

  // 在项目视图下，仅对尚未全局开启的插件/独立 Skill 显示「全局」一键开启按钮；
  // 已全局开启的条目不展示文字提示，直接将右侧开关锁定在开启状态。
  if (!isGlobalScope && (category === "plugin" || category === "skill") && !isGlobalLocked) {
    const globalBtn = document.createElement("button");
    globalBtn.type = "button";
    globalBtn.className = "global-pill-btn";
    globalBtn.dataset.action = "toggle-global";
    globalBtn.dataset.id = item.id || "";
    globalBtn.dataset.category = category;
    globalBtn.textContent = "全局";
    globalBtn.title = `一键全局开启 ${item.name}（所有对话与项目生效）`;
    controls.appendChild(globalBtn);
  }

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = `toggle-switch${isGlobalLocked ? " is-locked" : ""}`;
  toggleBtn.dataset.action = "toggle-scope";
  toggleBtn.dataset.id = item.id || "";
  toggleBtn.dataset.category = category;
  toggleBtn.setAttribute("role", "switch");
  toggleBtn.setAttribute("aria-checked", isChecked ? "true" : "false");
  if (isGlobalLocked) {
    toggleBtn.disabled = true;
    toggleBtn.setAttribute("aria-disabled", "true");
    toggleBtn.setAttribute("aria-label", `${item.name} 已全局开启并锁定`);
    toggleBtn.title = `已在全局开启并锁定（如需关闭请将范围切换至「全局」）`;
  } else {
    toggleBtn.setAttribute("aria-label", `${isChecked ? "关闭" : "开启"} ${item.name}`);
    toggleBtn.title = isGlobalScope
      ? `${isChecked ? "关闭" : "一键全局开启"} ${item.name}`
      : `${isChecked ? "在当前项目关闭" : "仅在当前项目开启"} ${item.name}`;
  }

  const thumb = document.createElement("span");
  thumb.className = "toggle-thumb";
  if (isGlobalLocked) {
    thumb.innerHTML = LOCK_ICON_SVG;
  }
  toggleBtn.appendChild(thumb);

  controls.appendChild(toggleBtn);
  row.appendChild(main);
  row.appendChild(controls);
  return row;
}

function renderList(container, items, category, emptyText) {
  container.replaceChildren();
  if (!items || items.length === 0) {
    if (emptyText) {
      const empty = document.createElement("div");
      empty.className = "empty-hint";
      empty.textContent = emptyText;
      container.appendChild(empty);
    }
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of items) {
    frag.appendChild(createItemRow(item, category));
  }
  container.appendChild(frag);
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

  renderScopeOptions(state);
  updateSummaryText(state.summary);

  renderList(pluginsListEl, state.plugins, "plugin", "暂无插件，点击右上角「+ 添加」导入或新建");
  renderList(skillsListEl, state.skills, "skill", "暂无独立 Skill，点击右上角「+ 添加」导入或新建");

  const hasMcps = Array.isArray(state.mcps) && state.mcps.length > 0;
  mcpsSectionEl.classList.toggle("hidden", !hasMcps);
  if (hasMcps) renderList(mcpsListEl, state.mcps, "mcp", "");

  if (!packSkillsDrawerEl.classList.contains("hidden")) {
    populatePackSkillsChecklist();
  }
}

function findItemInState(category, id) {
  if (!currentState) return null;
  const list =
    category === "plugin"
      ? currentState.plugins
      : category === "skill"
        ? currentState.skills
        : currentState.mcps;
  if (!Array.isArray(list)) return null;
  return list.find((it) => it.id === id) || null;
}

async function handleRowAction(btn) {
  const action = btn.dataset.action;
  const category = btn.dataset.category;
  const id = btn.dataset.id;
  if (!action || !category || !id) return;
  if (!isAppConnected) {
    showToast("正在连接面板，请稍候半秒再试", true);
    return;
  }

  const item = findItemInState(category, id);
  if (!item) return;

  const row = btn.closest(".item-row");
  btn.disabled = true;

  try {
    if (action === "toggle-global") {
      if (Boolean(item.globalEnabled)) return;
      item.globalEnabled = true;
      if (row) {
        row.classList.remove("is-disabled");
        const sw = row.querySelector(".toggle-switch");
        if (sw) {
          sw.classList.add("is-locked");
          sw.disabled = true;
          sw.setAttribute("aria-checked", "true");
          sw.setAttribute("aria-disabled", "true");
          const thumb = sw.querySelector(".toggle-thumb");
          if (thumb) thumb.innerHTML = LOCK_ICON_SVG;
        }
      }
      btn.remove();

      let result;
      if (category === "plugin") {
        result = await app.callServerTool({
          name: "toggle_plugin",
          arguments: {
            pluginName: item.pluginName || item.name,
            enabled: true,
            returnScope: selectedScope,
          },
        });
      } else {
        result = await app.callServerTool({
          name: "toggle_global_skill",
          arguments: {
            id: item.id,
            dirName: item.dirName || item.name,
            enabled: true,
            scope: selectedScope,
          },
        });
      }

      const payload = result?.structuredContent;
      if (payload?.state) {
        renderState(payload.state, { force: true });
      }
      if (payload && payload.ok === false && payload.error) {
        showToast(payload.error, false);
      } else {
        showToast(`已一键全局开启「${item.name}」`, true);
      }
      return;
    }

    if (action === "toggle-scope") {
      if (selectedScope !== "global" && Boolean(item.globalEnabled)) {
        return;
      }
      const nextEnabled = !item.enabled;
      item.enabled = nextEnabled;
      if (selectedScope === "global") item.globalEnabled = nextEnabled;
      btn.setAttribute("aria-checked", nextEnabled ? "true" : "false");
      if (row) {
        const effOn = nextEnabled || (selectedScope !== "global" && Boolean(item.globalEnabled));
        row.classList.toggle("is-disabled", !effOn);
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
    btn.disabled = false;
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
 * 毫秒级静默跟随当前项目（绝不阻塞 roots/list，零闪烁）：
 * 无论在新建对话里切换项目工作区，还是点击不同项目会话，立即丝滑切到对应项目列表。
 */
async function syncActiveProjectSilently() {
  if (isLoading || isSyncingSilent || !isAppConnected || document.hidden) return;
  isSyncingSilent = true;
  try {
    const probe = await app.callServerTool({
      name: "list_items",
      arguments: {
        scope: selectedScope,
        refreshRoots: false,
        isMount: false,
        panelToken: capturedPanelToken,
        panelSig: capturedPanelSig,
      },
    });
    const nextState = probe?.structuredContent?.state;
    if (!nextState) return;

    const nextActive = nextState.activeProjectId || "global";
    if (lastActiveProjectId !== null && nextActive !== lastActiveProjectId) {
      lastActiveProjectId = nextActive;
      selectedScope = nextActive;
      const switched = await app.callServerTool({
        name: "list_items",
        arguments: {
          scope: nextActive,
          refreshRoots: false,
          isMount: false,
          panelToken: capturedPanelToken,
          panelSig: capturedPanelSig,
        },
      });
      if (switched?.structuredContent?.state) {
        renderState(switched.structuredContent.state);
      }
    } else {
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
}, 800);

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
