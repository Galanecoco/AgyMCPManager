import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "quick-toggle", version: "1.0.0" }, {});

const summaryEl = document.getElementById("summary-text");
const refreshBtn = document.getElementById("refresh-btn");
const skillsListEl = document.getElementById("skills-list");
const mcpsListEl = document.getElementById("mcps-list");
const toastEl = document.getElementById("toast");

let currentState = null;
let isLoading = false;
let toastTimer = null;
let initialDataReceived = false;

function showToast(message) {
  if (!message) return;
  toastEl.textContent = message;
  toastEl.classList.add("visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove("visible");
  }, 4200);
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
      if (item.kind === "plugin") {
        result = await app.callServerTool({
          name: "toggle_plugin",
          arguments: {
            pluginName: item.pluginName,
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
        showToast(payload.error);
      }
    } catch (err) {
      showToast(`操作失败：${err?.message || "未知错误"}`);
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
    const empty = document.createElement("div");
    empty.className = "empty-hint";
    empty.textContent = emptyText;
    container.appendChild(empty);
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

  const sCount = state.summary?.enabledSkills ?? 0;
  const mCount = state.summary?.enabledMcps ?? 0;
  summaryEl.textContent = `已启用：${sCount} 个 Skill · ${mCount} 个 MCP`;

  renderList(skillsListEl, state.skills, "skill", "暂无可管理的 Skill");
  renderList(mcpsListEl, state.mcps, "mcp", "暂无可管理的 MCP");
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
    showToast(`刷新失败：${err?.message || "请重试"}`);
  } finally {
    setRefreshing(false);
  }
}

refreshBtn.addEventListener("click", () => {
  void refreshList();
});

// 先注册所有回调再 connect，避免遗漏宿主通知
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

  // 若打开视图后未收到初始 toolresult，则主动拉取一次
  setTimeout(() => {
    if (!initialDataReceived) {
      void refreshList();
    }
  }, 180);
}

init().catch((err) => {
  summaryEl.textContent = "初始化失败";
  showToast(err?.message || "无法连接宿主");
});
