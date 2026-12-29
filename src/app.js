import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const STATE_VERSION = 2;
const app = new App({ name: "quick-toggle", version: "1.6.0" }, {});

const appShellEl = document.getElementById("app-shell");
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

const mcpsSectionEl = document.getElementById("mcps-section");
const mcpsCountEl = document.getElementById("mcps-count");
const mcpsListEl = document.getElementById("mcps-list");
const toastEl = document.getElementById("toast");

let currentState = null;
let selectedScope = "global";
let lastActiveProjectId = null;
let isLoading = false;
let isSyncingSilent = false;
let toastTimer = null;
let liveStateRendered = false;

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

function revealShell() {
  appShellEl.classList.remove("is-booting");
}

function showToast(message, isInfo = false) {
  if (!message) return;
  toastEl.textContent = message;
  toastEl.classList.toggle("info", isInfo);
  toastEl.classList.add("visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove("visible");
  }, 3600);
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
  disableAllBtn.disabled = pCount === 0;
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
  const row = document.createElement("div");
  row.className = `item-row${item.enabled ? "" : " is-disabled"}`;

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

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "toggle-switch";
  toggleBtn.setAttribute("role", "switch");
  toggleBtn.setAttribute("aria-checked", item.enabled ? "true" : "false");
  toggleBtn.setAttribute("aria-label", `${item.enabled ? "关闭" : "开启"} ${item.name}`);

  const thumb = document.createElement("span");
  thumb.className = "toggle-thumb";
  toggleBtn.appendChild(thumb);

  toggleBtn.addEventListener("click", async () => {
    const nextEnabled = !item.enabled;
    item.enabled = nextEnabled;
    toggleBtn.setAttribute("aria-checked", nextEnabled ? "true" : "false");
    row.classList.toggle("is-disabled", !nextEnabled);
    if (currentState?.summary) {
      const delta = nextEnabled ? 1 : -1;
      if (category === "plugin") currentState.summary.enabledPlugins += delta;
      else if (category === "skill") currentState.summary.enabledSkills += delta;
      else currentState.summary.enabledMcps += delta;
      updateSummaryText(currentState.summary);
    }

    toggleBtn.disabled = true;
    try {
      let result;
      if (category === "plugin") {
        if (selectedScope === "global") {
          result = await app.callServerTool({
            name: "toggle_plugin",
            arguments: {
              pluginName: item.pluginName || item.name,
              enabled: nextEnabled,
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
        renderState(payload.state);
      }
      if (payload && payload.ok === false && payload.error) {
        showToast(payload.error, false);
      }
    } catch (err) {
      showToast(`操作失败：${err?.message || "未知错误"}`, false);
      await refreshList(selectedScope, true, false);
    } finally {
      toggleBtn.disabled = false;
    }
  });

  row.appendChild(main);
  row.appendChild(toggleBtn);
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

function renderState(state) {
  if (!state) return;
  currentState = state;
  liveStateRendered = true;
  if (typeof state.activeProjectId === "string") {
    lastActiveProjectId = state.activeProjectId;
  }

  renderScopeOptions(state);
  updateSummaryText(state.summary);

  renderList(pluginsListEl, state.plugins, "plugin", "暂无插件，点击右上角「+ 添加」导入或新建");
  renderList(skillsListEl, state.skills, "skill", "暂无独立 Skill，点击右上角「+ 添加」导入或新建");

  const hasMcps = Array.isArray(state.mcps) && state.mcps.length > 0;
  mcpsSectionEl.classList.toggle("hidden", !hasMcps);
  if (hasMcps) renderList(mcpsListEl, state.mcps, "mcp", "");

  revealShell();
}

async function refreshList(scope = selectedScope, refreshRoots = false, isMount = false, showSpinner = true) {
  if (isLoading) return;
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
      renderState(result.structuredContent.state);
    }
  } catch (err) {
    revealShell();
    showToast(`刷新失败：${err?.message || "请重试"}`, false);
  } finally {
    setRefreshing(false, showSpinner);
  }
}

/**
 * 毫秒级静默跟随当前项目：无论在新建对话里切换项目工作区下拉框，还是点击不同项目会话，
 * 一旦活动项目变更，立即丝滑切到对应项目列表（无黑屏、无散装加载闪烁）。
 */
async function syncActiveProjectSilently() {
  if (isLoading || isSyncingSilent || document.hidden) return;
  isSyncingSilent = true;
  try {
    const probe = await app.callServerTool({
      name: "list_items",
      arguments: {
        scope: selectedScope,
        refreshRoots: true,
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
    } else if (!liveStateRendered) {
      renderState(nextState);
    }
  } catch {
    // 静默忽略
  } finally {
    isSyncingSilent = false;
  }
}

// -------------------- 手动添加插件 & 手动添加独立 Skill 交互 --------------------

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
        arguments: { kind: "directory", title: "选择插件文件夹（或包含 SKILL.md 的文件夹）" },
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
      if (payload?.state) renderState(payload.state);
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
      if (payload?.state) renderState(payload.state);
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

// -------------------- 顶栏与生命周期绑定 --------------------

refreshBtn.addEventListener("click", () => {
  void refreshList("", true, false, true);
});

scopeSelectEl.addEventListener("change", () => {
  selectedScope = scopeSelectEl.value || "global";
  void refreshList(selectedScope, false, false, false);
});

disableAllBtn.addEventListener("click", async () => {
  if (disableAllBtn.disabled) return;
  disableAllBtn.disabled = true;
  try {
    const result = await app.callServerTool({
      name: "disable_all_plugins",
      arguments: { scope: selectedScope },
    });
    const payload = result?.structuredContent;
    if (payload?.state) renderState(payload.state);
    if (payload?.ok === false && payload?.error) {
      showToast(payload.error, false);
    } else {
      showToast(selectedScope === "global" ? "已关闭全部全局插件" : "已清空该项目启用的插件", true);
    }
  } catch (err) {
    showToast(`操作失败：${err?.message || "未知错误"}`, false);
    await refreshList(selectedScope, true, false, false);
  }
});

setupAddPluginControls();
setupAddSkillControls();

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && liveStateRendered) {
    void syncActiveProjectSilently();
  }
});

window.addEventListener("focus", () => {
  if (liveStateRendered) {
    void syncActiveProjectSilently();
  }
});

setInterval(() => {
  if (!document.hidden && liveStateRendered) {
    void syncActiveProjectSilently();
  }
}, 800);

app.ontoolinput = () => {
  // 保持静默，不弹出闪烁占位文字
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (!sc) return;

  if (typeof sc.panelToken === "string" && sc.panelToken) {
    capturedPanelToken = sc.panelToken;
  }
  capturedPanelSig = computePanelSig(sc);

  // 关键防闪烁保护：仅当该结果是刚刚（1.2秒内）由 v1.6+ 实时生成时才直接渲染；
  // 若是宿主切换会话时回放的历史旧快照（例如旧版散装 Skill 快照），绝不渲染，交由紧随其后的 10ms 实时查询直接呈现！
  const st = sc.state;
  const isFreshLiveResult =
    st &&
    Number(st.stateVersion || sc.stateVersion || 0) >= STATE_VERSION &&
    typeof st.generatedAtMs === "number" &&
    Math.abs(Date.now() - st.generatedAtMs) < 1200;

  if (isFreshLiveResult && !liveStateRendered) {
    renderState(st);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

async function init() {
  // 兜底显示保护，确保任何异常下界面不会隐藏超过 260ms
  const safetyReveal = setTimeout(revealShell, 260);

  await app.connect();
  applyTheme(app.getHostContext());

  // 留 16ms 让宿主同步回放完 ontoolresult（以便捕获 panelToken / panelSig），随后立即拉取毫秒级实时状态
  setTimeout(async () => {
    if (!liveStateRendered) {
      await refreshList("", true, true, false);
    }
    clearTimeout(safetyReveal);
    revealShell();
  }, 16);
}

init().catch((err) => {
  revealShell();
  summaryEl.textContent = "初始化失败";
  showToast(err?.message || "无法连接宿主", false);
});
