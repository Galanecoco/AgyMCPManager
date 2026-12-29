import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const css = fs.readFileSync(path.join(ROOT, "src", "styles.css"), "utf8");

const bundled = await esbuild.build({
  entryPoints: [path.join(ROOT, "src", "app.js")],
  bundle: true,
  minify: true,
  treeShaking: true,
  format: "esm",
  target: ["es2022"],
  write: false,
});

const jsCode = bundled.outputFiles[0].text;
const safeJs = jsCode.replace(/<\/script>/gi, "<\\/script>");

const html = `<!doctype html>
<html lang="zh-CN"<!--QT_SSR_HTML_ATTR-->>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>快捷开关</title>
  <style>${css}/*QT_SSR_HOST_VARS*/</style>
</head>
<body>
  <main id="app-shell" class="app-shell">
    <header class="top-bar">
      <div id="summary-text" class="summary-text"><!--QT_SSR_SUMMARY--></div>
      <button id="refresh-btn" class="refresh-btn" type="button" title="刷新列表">
        <svg class="refresh-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <polyline points="21 3 21 9 15 9" />
        </svg>
        <span>刷新</span>
      </button>
    </header>

    <div class="scope-bar">
      <label class="scope-label" for="scope-select">范围</label>
      <select id="scope-select" class="scope-select" aria-label="选择全局或项目"><!--QT_SSR_SCOPE_OPTIONS--></select>
    </div>

    <div class="search-bar">
      <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <line x1="21" y1="21" x2="16.65" y2="16.65" />
      </svg>
      <input id="search-input" class="search-input" type="search" placeholder="搜索插件或独立 Skill…" autocomplete="off" spellcheck="false" aria-label="搜索插件或独立 Skill" />
      <button id="search-clear-btn" class="search-clear-btn hidden" type="button" aria-label="清空搜索" title="清空搜索">×</button>
    </div>

    <section class="section-card" aria-label="插件列表">
      <div class="section-header">
        <div class="section-title-wrap">
          <h2 id="plugins-title" class="section-title">插件</h2>
          <span id="plugins-count" class="section-count"><!--QT_SSR_PLUGINS_COUNT--></span>
        </div>
        <div class="section-actions">
          <button id="toggle-add-plugin-btn" class="section-action add-trigger" type="button">+ 添加</button>
          <button id="disable-all-btn" class="section-action" type="button"<!--QT_SSR_DISABLE_ALL_ATTR-->>全部关闭</button>
        </div>
      </div>

      <div id="add-plugin-drawer" class="add-drawer hidden">
        <div class="mode-group" role="tablist" aria-label="添加插件方式">
          <button id="plugin-mode-import" class="mode-btn active" type="button">本地导入</button>
          <button id="plugin-mode-create" class="mode-btn" type="button">新建插件</button>
        </div>

        <div id="plugin-panel-import" class="form-panel">
          <div class="input-row">
            <input id="plugin-import-path" class="qt-input" type="text" placeholder="粘贴插件目录或含多个 Skill 的文件夹路径…" />
            <button id="plugin-browse-btn" class="browse-btn" type="button">浏览</button>
          </div>
          <input id="plugin-import-name" class="qt-input" type="text" placeholder="自定义插件名称（选填，留空自动识别）" />
          <div class="form-hint">自动递归整合文件夹内的多个 Skill 与 MCP，打包为一个标准插件</div>
        </div>

        <div id="plugin-panel-create" class="form-panel hidden">
          <input id="plugin-create-name" class="qt-input" type="text" placeholder="插件名称（如 my-tools）" />
          <input id="plugin-create-desc" class="qt-input" type="text" placeholder="插件功能简述（选填）" />
          <textarea id="plugin-create-skill" class="qt-textarea" placeholder="内置 Skill 指令内容（选填，支持 Markdown）"></textarea>
        </div>

        <div class="drawer-footer">
          <label class="check-label">
            <input id="plugin-enable-now" type="checkbox" checked />
            <span>在当前范围启用</span>
          </label>
          <div class="drawer-btns">
            <button id="plugin-cancel-btn" class="btn-cancel" type="button">取消</button>
            <button id="plugin-submit-btn" class="btn-submit" type="button">确认添加</button>
          </div>
        </div>
      </div>

      <div id="plugins-list" class="item-list"><!--QT_SSR_PLUGINS--></div>
    </section>

    <section id="skills-section" class="section-card" aria-label="独立 Skill 列表">
      <div class="section-header">
        <div class="section-title-wrap">
          <h2 class="section-title">独立 Skill</h2>
          <span id="skills-count" class="section-count"><!--QT_SSR_SKILLS_COUNT--></span>
        </div>
        <div class="section-actions">
          <button id="toggle-pack-skills-btn" class="section-action pack-trigger<!--QT_SSR_PACK_BTN_CLASS-->" type="button">打包为插件</button>
          <button id="toggle-add-skill-btn" class="section-action add-trigger" type="button">+ 添加</button>
        </div>
      </div>

      <div id="pack-skills-drawer" class="add-drawer hidden">
        <input id="pack-plugin-name" class="qt-input" type="text" placeholder="打包后的插件名称（如 my-skill-pack）" />
        <div id="pack-skills-checklist" class="pack-skill-list"></div>
        <div class="form-hint">将勾选的独立 Skill 无损整合为一个标准插件，不再散落刷屏</div>
        <div class="drawer-footer">
          <label class="check-label">
            <input id="pack-enable-now" type="checkbox" checked />
            <span>在当前范围启用</span>
          </label>
          <div class="drawer-btns">
            <button id="pack-cancel-btn" class="btn-cancel" type="button">取消</button>
            <button id="pack-submit-btn" class="btn-submit" type="button">一键打包</button>
          </div>
        </div>
      </div>

      <div id="add-skill-drawer" class="add-drawer hidden">
        <div class="mode-group" role="tablist" aria-label="添加独立 Skill 方式">
          <button id="skill-mode-import" class="mode-btn active" type="button">本地导入</button>
          <button id="skill-mode-create" class="mode-btn" type="button">直接新建</button>
        </div>

        <div id="skill-panel-import" class="form-panel">
          <div class="input-row">
            <input id="skill-import-path" class="qt-input" type="text" placeholder="粘贴 Skill 文件夹或 .md 文件路径…" />
            <button id="skill-browse-dir-btn" class="browse-btn" type="button">选目录</button>
            <button id="skill-browse-file-btn" class="browse-btn" type="button">选文件</button>
          </div>
          <input id="skill-import-name" class="qt-input" type="text" placeholder="自定义 Skill 名称（选填，留空自动识别）" />
        </div>

        <div id="skill-panel-create" class="form-panel hidden">
          <input id="skill-create-name" class="qt-input" type="text" placeholder="独立 Skill 名称（如 code-style）" />
          <input id="skill-create-desc" class="qt-input" type="text" placeholder="触发说明（选填，何时使用此技能）" />
          <textarea id="skill-create-content" class="qt-textarea" placeholder="填写该独立 Skill 的具体规范或提示词（Markdown）…"></textarea>
        </div>

        <div class="drawer-footer">
          <label class="check-label">
            <input id="skill-enable-now" type="checkbox" checked />
            <span>在当前范围启用</span>
          </label>
          <div class="drawer-btns">
            <button id="skill-cancel-btn" class="btn-cancel" type="button">取消</button>
            <button id="skill-submit-btn" class="btn-submit" type="button">确认添加</button>
          </div>
        </div>
      </div>

      <div id="skills-list" class="item-list"><!--QT_SSR_SKILLS--></div>
    </section>

    <section id="mcps-section" class="section-card<!--QT_SSR_MCPS_CLASS-->" aria-label="独立 MCP 列表">
      <div class="section-header">
        <div class="section-title-wrap">
          <h2 class="section-title">独立 MCP</h2>
          <span id="mcps-count" class="section-count"><!--QT_SSR_MCPS_COUNT--></span>
        </div>
      </div>
      <div id="mcps-list" class="item-list"><!--QT_SSR_MCPS--></div>
    </section>
  </main>

  <div id="confirm-modal" class="confirm-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
    <div class="confirm-card">
      <div id="confirm-title" class="confirm-title">确认删除</div>
      <div id="confirm-desc" class="confirm-desc"></div>
      <div class="confirm-actions">
        <button id="confirm-cancel-btn" class="btn-cancel" type="button">取消</button>
        <button id="confirm-ok-btn" class="btn-danger" type="button">确认删除</button>
      </div>
    </div>
  </div>

  <div id="toast" class="toast" role="status" aria-live="polite"></div>
  <script>window.__QT_SSR_STATE__=/*QT_SSR_STATE*/null;window.__QT_ANIMATE_SSR__=/*QT_SSR_ANIMATE*/false;if(window.__QT_ANIMATE_SSR__&&window.__QT_SSR_STATE__){requestAnimationFrame(function(){requestAnimationFrame(function(){var st=window.__QT_SSR_STATE__,isG=(st.selectedScope||"global")==="global";var apply=function(arr,cat){if(!arr)return;for(var i=0;i<arr.length;i++){var it=arr[i],k=it.rowKey||(cat+":"+(it.name||"").toLowerCase());var row=document.querySelector('.item-row[data-key="'+k.replace(/"/g,'\\"')+'"]');if(!row)continue;var lk=!isG&&(cat==="plugin"||cat==="skill")&&!!it.globalEnabled;var ck=lk||!!it.enabled;row.classList.toggle("is-disabled",!ck);var sw=row.querySelector(".toggle-switch");if(sw){sw.classList.toggle("is-locked",lk);sw.disabled=lk;if(lk)sw.setAttribute("aria-disabled","true");else sw.removeAttribute("aria-disabled");sw.setAttribute("aria-checked",ck?"true":"false");}}};apply(st.plugins,"plugin");apply(st.skills,"skill");apply(st.mcps,"mcp");});});}</script>
  <script type="module">${safeJs}</script>
</body>
</html>
`;

const outPath = path.join(ROOT, "plugin", "assets", "app.html");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, html, "utf8");
console.log(`Built ${outPath} (${Buffer.byteLength(html, "utf8")} bytes)`);
