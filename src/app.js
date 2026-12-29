import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "quick-toggle", version: "1.5.0" }, {});

const summaryEl = document.getElementById("summary-text");
const refreshBtn = document.getElementById("refresh-btn");
const scopeSelectEl = document.getElementById("scope-select");
const pluginsTitleEl = document.getElementById("plugins-title");
const pluginsListEl = document.getElementById("plugins-list");
const disableAllBtn = document.getElementById("disable-all-btn");
const skillsSectionEl = document.getElementById("skills-section");
const skillsListEl = document.getElementById("skills-list");
const mcpsSectionEl = document.getElementById("mcps-section");
const mcpsListEl = document.getElementById("mcps-list");
const toastEl = document.getElementById("toast");

let currentState = null;
let selectedScope = "global";
let lastActiveProjectId = null;
let isLoading = false;
let isSyncingSilent = false;
let toastTimer = null;
let initialDataReceived = false;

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

function setRefreshing(loading) {
  isLoading = loading;
  refreshBtn.disabled = loading;
  scopeSelectEl.disabled = loading;
  refreshBtn.classList.toggle("spinning", loading);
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

  if (sTotal === 0 && mTotal === 0) {
    summaryEl.textContent = `已启用：${pCount} / ${pTotal} 个插件`;
  } else {
    summaryEl.textContent = `已启用：${pCount} 插件 · ${sCount} Skill · ${mCount} MCP`;
  }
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
      await refreshList(selectedScope, true);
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
  initialDataReceived = true;
  if (typeof state.activeProjectId === "string") {
    lastActiveProjectId = state.activeProjectId;
  }

  renderScopeOptions(state);
  updateSummaryText(state.summary);

  pluginsTitleEl.textContent = "插件";
  renderList(pluginsListEl, state.plugins, "plugin", "暂无已安装插件");

  const hasSkills = Array.isArray(state.skills) && state.skills.length > 0;
  skillsSectionEl.classList.toggle("hidden", !hasSkills);
  if (hasSkills) renderList(skillsListEl, state.skills, "skill", "");

  const hasMcps = Array.isArray(state.mcps) && state.mcps.length > 0;
  mcpsSectionEl.classList.toggle("hidden", !hasMcps);
  if (hasMcps) renderList(mcpsListEl, state.mcps, "mcp", "");
}

async function refreshList(scope = selectedScope, refreshRoots = false) {
  if (isLoading) return;
  setRefreshing(true);
  try {
    const result = await app.callServerTool({
      name: "list_items",
      arguments: { scope: scope || "", refreshRoots },
    });
    if (result?.structuredContent?.state) {
      renderState(result.structuredContent.state);
    }
  } catch (err) {
    showToast(`刷新失败：${err?.message || "请重试"}`, false);
  } finally {
    setRefreshing(false);
  }
}

/**
 * 静默监测当前活动对话是否切换了项目（例如切进 KeyFlow / Pickupwidght，或切回普通非项目对话）。
 * 一旦检测到活动项目变化，自动将「范围」下拉框切到该项目并展示对应插件列表。
 */
async function syncActiveProjectSilently() {
  if (isLoading || isSyncingSilent || document.hidden) return;
  isSyncingSilent = true;
  try {
    const probe = await app.callServerTool({
      name: "list_items",
      arguments: { scope: selectedScope, refreshRoots: true },
    });
    const nextState = probe?.structuredContent?.state;
    if (!nextState) return;

    const nextActive = nextState.activeProjectId || "global";
    if (lastActiveProjectId !== null && nextActive !== lastActiveProjectId) {
      lastActiveProjectId = nextActive;
      selectedScope = nextActive;
      const switched = await app.callServerTool({
        name: "list_items",
        arguments: { scope: nextActive, refreshRoots: false },
      });
      if (switched?.structuredContent?.state) {
        renderState(switched.structuredContent.state);
      }
    } else if (lastActiveProjectId === null) {
      renderState(nextState);
    }
  } catch {
    // 静默忽略
  } finally {
    isSyncingSilent = false;
  }
}

refreshBtn.addEventListener("click", () => {
  void refreshList("", true);
});

scopeSelectEl.addEventListener("change", () => {
  selectedScope = scopeSelectEl.value || "global";
  void refreshList(selectedScope, false);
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
      showToast(selectedScope === "global" ? "已关闭全部全局插件" : "已清空该项目插件", true);
    }
  } catch (err) {
    showToast(`操作失败：${err?.message || "未知错误"}`, false);
    await refreshList(selectedScope, true);
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && initialDataReceived) {
    void syncActiveProjectSilently();
  }
});

window.addEventListener("focus", () => {
  if (initialDataReceived) {
    void syncActiveProjectSilently();
  }
});

setInterval(() => {
  if (!document.hidden && initialDataReceived) {
    void syncActiveProjectSilently();
  }
}, 1500);

app.ontoolinput = () => {
  if (!currentState) summaryEl.textContent = "加载中…";
};

app.ontoolresult = (result) => {
  if (result?.structuredContent?.state) {
    renderState(result.structuredContent.state);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

async function init() {
  await app.connect();
  applyTheme(app.getHostContext());

  setTimeout(() => {
    if (!initialDataReceived) {
      void refreshList("", true);
    }
  }, 1200);
}

init().catch((err) => {
  summaryEl.textContent = "初始化失败";
  showToast(err?.message || "无法连接宿主", false);
});
