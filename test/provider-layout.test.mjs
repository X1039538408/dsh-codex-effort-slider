/**
 * 供应商栏几何回归（真浏览器排版）：
 *   ① 竖轨刻度 / 旋钮与供应商名字**逐行对齐**（滚动前后都要对齐）；
 *   ② 宽屏**不再为了显示全部供应商而撑高菜单**（那会在左栏留一大片空白）；
 *   ③ 高度不够时右栏可滚动；滚到底能到最后一家，且滚动时刻度/名字一起走（对齐不丢）。
 *
 * 为什么单独一个文件：这些是真机截图里暴露的问题，离线单元测试（假 DOM 没有排版）
 * 和之前的 render.test（自造简化骨架、没有官方 max-height / 绝对定位右栏）都测不出来：
 *   · 右栏是 `position:absolute; top:0; bottom:0`，高度跟着官方菜单走；
 *   · 竖轨刻度用百分比定位（(i+0.5)/n），容器一旦 ≠ n×行高，刻度就被按比例摊开；
 *   · 供应商多时右栏高度不够，要么被菜单裁掉、要么把菜单撑高（左栏留白）。
 *
 * 所以这里**复刻官方菜单外壳的真实 CSS**（width:max-content / max-height /
 * min-width / overflow:hidden，逐字取自 app.asar 的 dsh-client-ui-model-selection），
 * 把插件真渲染出来的 DOM 塞进去，用 Edge 排版后量几何，并模拟「列表滚到底」再量一次。
 *
 * 用法：node test/provider-layout.test.mjs
 */
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createDocument, createFakeHost, createOfficialMenu, loadBundle, settle } from "./harness.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUNDLE = join(HERE, "..", "lib", "client.js");
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

/** 真机上的供应商（名字长度覆盖最长的那几种）。 */
const PROVIDERS = [
  "DeepSeek Account", "DeepSeek", "minimax-cn", "Pixel Codex", "WOYAO · Claude",
  "WOYAO · GPT", "WOYAO · 通用", "ChatGPT subscription", "Kimi subscription",
];
const EFFORTS = [
  { id: "off", name: "Off" }, { id: "low", name: "Low" },
  { id: "high", name: "High" }, { id: "max", name: "Max" },
];
const SELECTED = 3; // Pixel Codex

const ROW_H = 22; // 供应商名字行高（与插件 CSS 一致）

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function serialize(node) {
  if (node.nodeType === 3) return escapeHtml(node.textContent);
  const tag = node.tagName.toLowerCase();
  const attrs = [];
  if (node.className) attrs.push('class="' + escapeHtml(node.className) + '"');
  for (const [k, v] of node.attributes) {
    if (k === "class") continue;
    attrs.push(k + '="' + escapeHtml(String(v)) + '"');
  }
  let styleText = "";
  if (node.style && typeof node.style === "object") {
    const parts = [];
    for (const k of Object.keys(node.style)) {
      const v = node.style[k];
      if (v === undefined || v === null || v === "") continue;
      parts.push((k.startsWith("--") ? k : k.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())) + ":" + v);
    }
    if (parts.length) styleText = parts.join(";");
  }
  if (styleText) attrs.push('style="' + escapeHtml(styleText) + '"');
  const childHtml = (node.children || []).map(serialize).join("");
  const textHtml = childHtml === "" && typeof node.textContent === "string" ? escapeHtml(node.textContent) : childHtml;
  return "<" + tag + (attrs.length ? " " + attrs.join(" ") : "") + ">" + textHtml + "</" + tag + ">";
}

/**
 * 渲染一次并交给真浏览器排版，量「滚动前 / 滚到底」两组几何。
 * @param {{viewport:number, hostWidth:number, providers:string[]}} scenario
 */
async function measure(scenario) {
  const groups = scenario.providers.map((name, gi) => ({
    id: "prov" + gi,
    name,
    models: [{ id: "prov" + gi + "-m0", name: "Model-A", reasoning: { defaultEffort: "high", efforts: EFFORTS } }],
  }));
  const target = groups[Math.min(SELECTED, groups.length - 1)];
  const document = createDocument();
  const menu = createOfficialMenu(document, {});
  menu.menu.rect = { left: 40, top: 60, right: 40 + scenario.hostWidth, bottom: 360, width: scenario.hostWidth, height: 300 };
  const rowW = scenario.hostWidth - 8;
  menu.modelRow.rect = { left: 44, top: 64, right: 44 + rowW, bottom: 98, width: rowW, height: 34 };
  if (menu.effortRow) menu.effortRow.rect = { left: 44, top: 100, right: 44 + rowW, bottom: 134, width: rowW, height: 34 };
  const bundle = loadBundle(BUNDLE, document, {});
  bundle.window.innerWidth = scenario.viewport;
  bundle.window.innerHeight = 900;
  const host = createFakeHost({
    snapshot: {
      current: { provider: target.id, model: target.models[0].id, reasoningEffort: "high" },
      groups,
      status: "ready",
      failures: [],
      pending: null,
      error: null,
    },
  });
  bundle.plugin.apply(host.ctx);
  bundle.react.mount(host.registered[0].Component, { sessionId: "session-abcdef" }, menu.composer);
  await settle();

  const rawCss = bundle.plugin.__internals.CSS;
  const css = Array.isArray(rawCss) ? rawCss.join("\n") : String(rawCss);
  let menuHtml = serialize(menu.menu);
  if (menuHtml.startsWith("<div ")) menuHtml = menuHtml.replace("<div ", '<div class="menu" ');

  const vw = scenario.viewport;
  const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
html,body{margin:0;height:100%;width:${vw}px;background:#f3f4f7;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
body{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f5f5f5;--dsw-alias-bg-layer-3:#fff;--dsw-menu-surface-fill:#f8f9fa;--dsw-alias-border-l1:rgb(15 17 21 / 8%);--dsw-alias-border-l2:#0000001a;--dsw-alias-label-primary:#0f1115;--dsw-alias-label-secondary:#65676b;--dsw-alias-label-tertiary:#81858c;--dsw-alias-label-caption:#a2a4a6;--dsw-alias-interactive-bg-hover:#2631480f;--dsw-alias-state-business-primary:#4d93f8;--dsw-alias-menu-icon:#979da6;--dsw-radius-sm:8px;--dsw-radius-md:12px;--dsw-radius-lg:16px;--dsw-elevation-prominent:0 12px 32px rgb(0 0 0 / 18%);--dsw-focus-ring-width:2px;--dsw-focus-ring-color:#4d93f8;color-scheme:light}
${css}
/* ── 官方菜单外壳：逐字取自 app.asar（dsh-client-ui-model-selection）── */
.menu{z-index:1100;width:max-content;min-width:min(240px,${vw - 32}px);max-width:min(420px,${vw - 32}px);max-height:min(360px,804px);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);border:0;flex-direction:column;padding:4px;display:flex;position:fixed;overflow:hidden;top:40px;left:40px;box-sizing:border-box;background:var(--dsw-menu-surface-fill);border-radius:var(--dsw-radius-lg)}
.cell{box-sizing:border-box;border-radius:var(--dsw-radius-md);width:auto;min-width:100%;height:34px;color:var(--dsw-alias-label-primary);text-align:left;background:0 0;border:none;outline:none;display:flex;align-items:center;gap:6px;padding:0 8px;font-size:13px;line-height:20px;font-family:inherit}
.cellLabel{white-space:nowrap;flex:none}
.cellValue{text-overflow:ellipsis;white-space:nowrap;text-align:right;min-width:0;color:var(--dsw-alias-label-tertiary);flex:auto;overflow:hidden}
.cellChevron{width:12px;height:12px;color:var(--dsw-alias-menu-icon);flex:none}
</style></head>
<body>${menuHtml}
<script>
window.__probe = function () {
  function r(el){ if(!el) return null; var b=el.getBoundingClientRect(); return {x:+b.x.toFixed(2),y:+b.y.toFixed(2),w:+b.width.toFixed(2),h:+b.height.toFixed(2),bottom:+b.bottom.toFixed(2),right:+b.right.toFixed(2)}; }
  var menu = document.querySelector(".menu");
  var body = document.querySelector(".ces-provider-sidebar__body");
  return {
    layout: menu.getAttribute("data-ces-provider-layout"),
    menu: r(menu),
    body: r(body),
    bodyScrollH: body ? body.scrollHeight : 0,
    bodyClientH: body ? body.clientHeight : 0,
    bodyScrollTop: body ? body.scrollTop : 0,
    vhit: r(document.querySelector(".ces-provider-vhit")),
    rows: Array.from(document.querySelectorAll(".ces-provider-list .ces-named-label")).map(function (el) {
      var b = r(el); b.text = (el.textContent || "").slice(0, 26); b.sel = el.getAttribute("data-selected"); return b;
    }),
    ticks: Array.from(document.querySelectorAll(".ces-provider-tick--vertical")).map(r),
    knob: r(document.querySelector(".ces-provider-knob--vertical")),
  };
};
window.__run = function () {
  var before = window.__probe();
  var body = document.querySelector(".ces-provider-sidebar__body");
  var scrollable = !!body && body.scrollHeight > body.clientHeight + 1;
  var after = null;
  if (scrollable) {
    body.scrollTop = body.scrollHeight - body.clientHeight;
    after = window.__probe();
  }
  window.__result = { before: before, scrollable: scrollable, after: after };
  document.title = JSON.stringify(window.__result);
};
setTimeout(window.__run, 60);
</script></body></html>`;

  const dir = mkdtempSync(join(tmpdir(), "ces-provider-layout-"));
  const file = join(dir, "page.html");
  writeFileSync(file, page, "utf8");
  const dom = execFileSync(EDGE, [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
    "--window-size=" + vw + ",900", "--virtual-time-budget=2500", "--dump-dom",
    "file:///" + file.replace(/\\/g, "/"),
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 90000 });
  const m = dom.match(/<title>([\s\S]*?)<\/title>/);
  if (!m) throw new Error("浏览器没有返回探针结果");
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
}

/* ── 主流程 ── */
let checks = 0;
let failures = 0;
function check(label, ok, detail) {
  checks += 1;
  if (ok) return;
  failures += 1;
  console.log("  FAIL " + label + (detail ? " — " + detail : ""));
}
function centerY(rect) { return rect.y + rect.h / 2; }

function alignmentError(probe) {
  let error = null;
  for (let i = 0; i < Math.min(probe.ticks.length, probe.rows.length); i += 1) {
    const delta = centerY(probe.ticks[i]) - centerY(probe.rows[i]);
    if (Math.abs(delta) > 1) { error = "第 " + i + " 家刻度偏差 " + delta.toFixed(1) + "px"; break; }
  }
  return error;
}
function knobError(probe) {
  const selected = probe.rows.findIndex((row) => row.sel === "1");
  if (selected < 0 || !probe.knob) return "找不到选中行或旋钮";
  const delta = centerY(probe.knob) - centerY(probe.rows[selected]);
  return Math.abs(delta) <= 1 ? null : "偏差 " + delta.toFixed(1) + "px";
}

const SCENARIOS = [
  {
    title: "宽屏 1440（两栏 / 9 家供应商）",
    viewport: 1440, hostWidth: 620, providers: PROVIDERS,
    expectLayout: "side",
  },
  {
    title: "宽屏很窄的窗口 900（两栏 / 9 家供应商）",
    viewport: 900, hostWidth: 420, providers: PROVIDERS,
    expectLayout: "side",
  },
  {
    title: "手机 390（堆叠 / 9 家供应商）",
    viewport: 390, hostWidth: 240, providers: PROVIDERS,
    expectLayout: "stacked",
  },
  {
    title: "宽屏 1440（两栏 / 20 家供应商）",
    viewport: 1440, hostWidth: 620,
    providers: Array.from({ length: 20 }, (_, i) => "Provider " + String(i + 1).padStart(2, "0")),
    expectLayout: "side",
  },
];

console.log("供应商栏几何回归（真浏览器排版 · 官方菜单外壳）");
console.log(SCENARIOS.length + " 个场景\n");

const menuHeights = [];
for (const scenario of SCENARIOS) {
  console.log("=== " + scenario.title + " ===");
  const before = failures;
  let data;
  try {
    data = await measure(scenario);
  } catch (error) {
    failures += 1;
    console.log("  FAIL 渲染失败：" + String(error && error.message || error).slice(0, 160));
    continue;
  }
  const n = scenario.providers.length;
  const probe = data.before;
  menuHeights.push(probe.menu.h);

  check("布局模式是 " + scenario.expectLayout, probe.layout === scenario.expectLayout, "实际 " + probe.layout);
  check("供应商行全部渲染", probe.rows.length === n, "实际 " + probe.rows.length + " / " + n);

  /* ① 竖轨高度 = 家数 × 行高（刻度百分比定位的几何前提） */
  check("竖轨高度 = 家数 × 行高", Math.abs(probe.vhit.h - n * ROW_H) <= 1,
    "实际 " + probe.vhit.h + " / 期望 " + n * ROW_H);

  /* ② 滚动前：刻度逐行对齐、旋钮落在选中行 */
  check("滚动前：刻度与供应商名字逐行对齐", alignmentError(probe) === null, alignmentError(probe) || "");
  check("滚动前：旋钮对准当前供应商行", knobError(probe) === null, knobError(probe) || "");

  /* ③ 高度不够时：右栏可滚，滚到底能到最后一家，滚动后对齐不丢 */
  if (data.scrollable) {
    const after = data.after;
    check("右栏可滚动（高度不够时）", after !== null, "没有拿到滚动后的几何");
    if (after) {
      check("滚到底：最后一家供应商完整可见",
        after.rows[after.rows.length - 1].bottom <= after.body.bottom + 1,
        "末家底 " + after.rows[after.rows.length - 1].bottom + " / 可视区底 " + after.body.bottom);
      check("滚动后：刻度仍与名字逐行对齐", alignmentError(after) === null, alignmentError(after) || "");
      check("滚动后：旋钮仍对准选中行", knobError(after) === null, knobError(after) || "");
      /* 刻度和名字都在同一个滚动容器里 → 滚动时一起走 */
      const movedTick = Math.abs(centerY(after.ticks[0]) - centerY(probe.ticks[0]));
      const movedRow = Math.abs(centerY(after.rows[0]) - centerY(probe.rows[0]));
      check("滚动时刻度与供应商一起走", Math.abs(movedTick - movedRow) <= 1,
        "刻度移动 " + movedTick.toFixed(1) + " / 名字移动 " + movedRow.toFixed(1));
    }
  }

  const failed = failures - before;
  console.log("  " + (failed === 0 ? "ok" : "FAIL") + " " + scenario.title + (failed === 0 ? "" : "  ← " + failed + " 项失败"));
}

/* ④ 宽屏不许为了装供应商把菜单撑高（左栏会留一大片空白） */
{
  const sideHeights = [menuHeights[0], menuHeights[1], menuHeights[3]];
  const grown = sideHeights.some((h) => h > 230);
  check("宽屏菜单没有被供应商栏撑高（左栏不留大片空白）", !grown, "菜单高度 " + sideHeights.join(" / "));
  check("宽屏菜单高度与供应商家数无关", Math.abs(sideHeights[0] - sideHeights[2]) <= 1,
    "9 家 " + sideHeights[0] + " / 20 家 " + sideHeights[2]);
}

console.log("\n共 " + checks + " 项检查");
if (failures > 0) { console.log("有失败 ❌（" + failures + " 项）"); process.exit(1); }
console.log("全部通过 ✅ 刻度逐行对齐、宽屏不撑高、滚动时一起走");
