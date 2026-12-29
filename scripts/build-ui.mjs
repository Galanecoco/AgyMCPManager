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
  format: "iife",
  target: ["es2022"],
  write: false,
});

const jsCode = bundled.outputFiles[0].text;
const safeJs = jsCode.replace(/<\/script>/gi, "<\\/script>");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>快捷开关</title>
  <style>${css}</style>
</head>
<body>
  <main class="app-shell">
    <header class="top-bar">
      <div id="summary-text" class="summary-text">正在扫描…</div>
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
      <select id="scope-select" class="scope-select" aria-label="选择全局或项目">
        <option value="global">全局（默认）</option>
      </select>
    </div>

    <section class="section-card" aria-label="插件列表">
      <div class="section-header">
        <h2 id="plugins-title" class="section-title">全局插件</h2>
        <button id="disable-all-btn" class="section-action" type="button" disabled>全部关闭</button>
      </div>
      <div id="plugins-list" class="item-list">
        <div class="empty-hint">加载中…</div>
      </div>
    </section>

    <section id="skills-section" class="section-card hidden" aria-label="独立 Skills 列表">
      <div class="section-header">
        <h2 class="section-title">独立 Skills</h2>
      </div>
      <div id="skills-list" class="item-list"></div>
    </section>

    <section id="mcps-section" class="section-card hidden" aria-label="独立 MCP 列表">
      <div class="section-header">
        <h2 class="section-title">独立 MCP</h2>
      </div>
      <div id="mcps-list" class="item-list"></div>
    </section>
  </main>

  <div id="toast" class="toast" role="status" aria-live="polite"></div>
  <script>${safeJs}</script>
</body>
</html>
`;

const outPath = path.join(ROOT, "plugin", "assets", "app.html");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, html, "utf8");
console.log(`Built ${outPath} (${Buffer.byteLength(html, "utf8")} bytes)`);
