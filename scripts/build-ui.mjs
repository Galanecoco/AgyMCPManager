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
// 防止内联脚本中出现 </script> 提前闭合标签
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

    <section class="section-card" aria-label="Skills 列表">
      <h2 class="section-title">Skills</h2>
      <div id="skills-list" class="item-list">
        <div class="empty-hint">加载中…</div>
      </div>
    </section>

    <section class="section-card" aria-label="MCP 列表">
      <h2 class="section-title">MCP</h2>
      <div id="mcps-list" class="item-list">
        <div class="empty-hint">加载中…</div>
      </div>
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
