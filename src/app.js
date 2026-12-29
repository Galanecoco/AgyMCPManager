import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "quick-toggle", version: "1.1.0" }, {});

const summaryEl = document.getElementById("summary-text");
const refreshBtn = document.getElementById("refresh-btn");
const projectBarEl = document.getElementById("project-bar");
const projectNameEl = document.getElementById("project-name");
const projectBadgeEl = document.getElementById("project-badge");
const pluginsListEl = document.getElementById("plugins-list");
const disableAllBtn = document.getElementById("disable-all-btn");
const skillsSectionEl = document.getElementById("skills-section");
const skillsListEl = document.getElementById("skills-list");
const mcpsSectionEl = document.getElementById("mcps-section");
const mcpsListEl = document.getElementById("mcps-list");
const toastEl = document.getElementById("toast");

let currentState = null;
let isLoading = false;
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
    row.classList.add("is-busy");
    toggleBtn.setAttribute("aria-checked", nextEnabled ? "true" : "false");

    try {
      let result;
      if (category === "plugin") {
        result = await app.callServerTool({
          name: "toggle_plugin",
          arguments: {
            pluginName: item.pluginName || item.name,
            enabled: nextEnabled,
          },
        });
      } else if (category === "skill") {
        result = await app.callServerTool({
          name: "toggle_skill",
          arguments: {
            id: item.id,
            enabled: nextEnabled,
          },
        });
      } else {
        result = await app.callServerTool({
          name: "toggle_mcp",
          arguments: {
            id: item.id,
            enabled: nextEnabled,
          },
        });
      }

      const payload = result?.structuredContent;
      if (payload?.state) {
        renderState(payload.state);
      } else {
        await refreshList();
      }
      if (payload && payload.ok === false && payload.error) {
        showToast(payload.error, false);
      }
    } catch (err) {
      showToast(`操作失败：${err?.message || "未知错误"}`, false);
      await refreshList();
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

  const pCount = state.summary?.enabledPlugins ?? 0;
  const sCount = state.summary?.enabledSkills ?? 0;
  const mCount = state.summary?.enabledMcps ?? 0;
  summaryEl.textContent = `已启用：${pCount} 个插件 · ${sCount} 个 Skill · ${mCount} 个 MCP`;

  if (state.project) {
    projectNameEl.textContent = `项目：${state.project.name}`;
    projectBadgeEl.textContent = state.project.hasProfile ? "已自动记忆" : "按项目记忆";
    projectBarEl.classList.remove("hidden");
  } else {
    projectBarEl.classList.add("hidden");
  }

  renderList(pluginsListEl, state.plugins, "plugin", "暂无已安装插件");
  disableAllBtn.disabled = pCount === 0;

  const hasSkills = Array.isArray(state.skills) && state.skills.length > 0;
  skillsSectionEl.classList.toggle("hidden", !hasSkills);
  if (hasSkills) {
    renderList(skillsListEl, state.skills, "skill", "");
  }

  const hasMcps = Array.isArray(state.mcps) && state.mcps.length > 0;
  mcpsSectionEl.classList.toggle("hidden", !hasMcps);
  if (hasMcps) {
    renderList(mcpsListEl, state.mcps, "mcp", "");
  }

  if (state.notice) {
    showToast(state.notice, true);
  }
}

async function refreshList() {
  if (isLoading) return;
  setRefreshing(true);
  try {
    const result = await app.callServerTool({
      name: "list_items",
      arguments: {},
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

refreshBtn.addEventListener("click", () => {
  void refreshList();
});

disableAllBtn.addEventListener("click", async () => {
  if (disableAllBtn.disabled) return;
  disableAllBtn.disabled = true;
  try {
    const result = await app.callServerTool({
      name: "disable_all_plugins",
      arguments: {},
    });
    const payload = result?.structuredContent;
    if (payload?.state) {
      renderState(payload.state);
    }
    if (payload?.ok === false && payload?.error) {
      showToast(payload.error, false);
    } else {
      showToast("已关闭全部插件", true);
    }
  } catch (err) {
    showToast(`操作失败：${err?.message || "未知错误"}`, false);
    await refreshList();
  }
});

app.ontoolinput = () => {
  if (!currentState) {
    summaryEl.textContent = "正在扫描…";
  }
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
      void refreshList();
    }
  }, 180);
}

init().catch((err) => {
  summaryEl.textContent = "初始化失败";
  showToast(err?.message || "无法连接宿主", false);
});
