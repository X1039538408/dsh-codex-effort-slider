/**
 * 生成观感预览页：`preview/panel.html`
 *
 * 存在的理由：真插件要重启 DSH Desktop 才看得见。这个页面把**官方模型菜单**也一起复刻出来，
 * 并且用与插件 DOM 桥**同样的 4 个内联样式 + 同样的 append** 把滑条注入到「推理等级」那一行里，
 * 所以看到的加高、折行、能量层就是真东西。
 *
 * 防漂移的两条硬措施（否则预览页会慢慢变成一张骗人的图）：
 *   1. CSS 直接从 `lib/client.js` 里**抽出来**，不是复制一份；
 *   2. 拖动数学（indexFromPct / pctFromIndex / energyFor / 粒子参数）也是从产物里
 *      **抽函数体**内联进页面 —— 抽取失败就抛错，绝不悄悄生成一个数学不一样的预览。
 *
 * 明确它不是什么：静态复刻，不接宿主、不发生任何档位写回。
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUNDLE = join(ROOT, "lib", "client.js");
const OUT = join(ROOT, "preview", "panel.html");

const source = readFileSync(BUNDLE, "utf8");

/**
 * 取 `var CSS = [ ... ].join("\n");` —— **真求值**，不做文本抽取。
 *
 * 为什么必须求值：有几条规则用了字符串拼接（`"...height:" + TRACK_HEIGHT + "px;..."`），
 * 纯文本抽取会在拼接处断掉，把 `.ces-track` 的 height 截成空值 —— 轨道就变成 0px 高、
 * 预览页上根本看不见（这个 bug 真实发生过：实测 `track rect=254x0`）。
 */
function extractCss(text, constantsSource) {
  const start = text.search(/^[ \t]*var CSS = \[/m);
  if (start < 0) throw new Error("产物里找不到 CSS 数组");
  const end = text.indexOf('].join("\\n");', start);
  if (end < 0) throw new Error("产物里 CSS 数组的结尾形状变了");
  const expression = text.slice(text.indexOf("[", start), end + '].join("\\n")'.length);
  const css = Function(`"use strict";\n${constantsSource}\nreturn ${expression};`)();
  if (typeof css !== "string" || css.length === 0) throw new Error("CSS 数组求值结果异常");
  if (css.includes('" +') || css.includes('+ "')) throw new Error("CSS 里残留拼接片段（求值没走对）");
  return css;
}

/**
 * 按名字抽出一个函数（含 `function name(...) { ... }` 整体）。
 * 扫描器会跳过字符串与注释里的花括号，所以函数体里写字面量 `{` 不会被算错。
 */
function extractFunction(text, name) {
  const head = `function ${name}(`;
  const start = text.indexOf(head);
  if (start < 0) throw new Error(`产物里找不到函数 ${name}（预览页必须用真函数，不能自己复制一份）`);
  let depth = 0;
  const i = text.indexOf("{", start);
  if (i < 0) throw new Error(`${name} 没有函数体`);
  for (let j = i; j < text.length; j += 1) {
    const ch = text[j];
    const next = text[j + 1];
    if (ch === "/" && next === "/") { j = text.indexOf("\n", j); continue; }
    if (ch === "/" && next === "*") { j = text.indexOf("*/", j) + 1; continue; }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      j += 1;
      while (j < text.length && text[j] !== quote) {
        if (text[j] === "\\") j += 1;
        j += 1;
      }
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, j + 1);
    }
  }
  throw new Error(`${name} 的函数体没有闭合`);
}

/**
 * 抽一组 `var NAME = <表达式>;` 并**在同一个作用域里按顺序求值**（因为常量之间会互相引用，
 * 例如 `KNOB_SIZE = TRACK_HEIGHT`）。求值的是产物里我自己的常量声明，不涉及外部输入。
 */
function extractConstants(text, names) {
  const declarations = names.map((name) => {
    const match = new RegExp(`var ${name} = ([^;]+);`).exec(text);
    if (!match) throw new Error(`产物里找不到常量 ${name}`);
    return `var ${name} = ${match[1]};`;
  });
  const source = declarations.join("\n");
  const body = `${source}\nreturn { ${names.join(", ")} };`;
  return { values: Function(`"use strict";\n${body}`)(), source };
}

const fns = [
  "clamp01",
  "pctFromIndex",
  "indexFromPct",
  "mixColor",
  "rgbOf",
  "fillColorFor",
  "fillBackgroundFor",
  "energyFor",
  "speedFor",
  "particleCountFor",
  "starCountFor",
  "starLayerOpacityFor",
  "starDepthFor",
  "starBrightnessFor",
  "starDurationFor",
  "starDelayFor",
  "starHash01",
  "offsetOfPct",
  "knobOffsetOf",
  "buildParticles",
  "isOffLevel",
  "valueColorFor",
  // 连续运动引擎：预览页用**同一份**函数跑，观感才与真插件逐帧一致
  "clampAbs",
  "motionStep",
  "motionSettled",
  "decayPointerSpeed",
  "releaseIndexFor",
  // 设置模块：预览页按模式取参数/校验设置
  "readSettings",
  "normalizeSettings",
  "schemaDefaults",
  // readSettings 的依赖链（缺一个就 ReferenceError → 页面里 motionMode() 抛错 → 拖不动）
  "cacheGet",
  "cacheSet",
  "settingsKey",
  "settingsEventName",
  "motionMode",
  "motionParamsForMode",
  // 快速动画（Codex 手感）的"一档一格"判定：预览页也要按同一规则走
  "detentTargetIndex",
].map((name) => extractFunction(source, name)).join("\n\n");
const constantNames = [
  "PROVIDER_COLUMN_WIDTH",
  "PROVIDER_RAIL_HEIGHT",
  "PROVIDER_RAIL_KNOB",
  "PROVIDER_RAIL_RADIUS",
  "NAMED_BAND_ROW",
  "STAGGER_CELL_FLOOR",
  "ROW_PADDING_BLOCK",
  "TRACK_HEIGHT",
  "KNOB_SIZE",
  "KNOB_RADIUS",
  // PR #1：CSS 数组里用到（左端 = 旋钮半径的真半圆 + 右端直角），必须排在 KNOB_RADIUS 之后。
  "FILL_RADIUS",
  // 连续运动引擎的参数（预览页的拖动逻辑要用同一套，否则观感与真插件不一致）
  // 设置 schema 与版本号（normalizeSettings / readSettings 依赖）
  "SETTINGS_SCHEMA",
  "SETTINGS_VERSION",
  // readSettings 用到的常量/可变缓存（缺了同样会 ReferenceError）
  "SETTINGS_KEY",
  "SETTINGS_EVENT",
  "settingsCache",
  "MOTION",
  "MOTION_REDUCED",
  // 快速动画（Codex 手感）：不跟手 + 一档一格，需与插件同一套参数
  "MOTION_FAST",
  "DETENT_THIRD",
  "RELEASE_PROJECT_S",
  "POINTER_SPEED_EMA",
  "POINTER_STALE_S",
  "POINTER_SPEED_TAU",
  "MAX_FRAME_DT",
  "BASE_SPEEDUP",
  "STARFIELD_DURATION_MEAN",
  "STARFIELD_DURATION_SPREAD",
  "STARFIELD_MIN",
  "GOLDEN_RATIO",
  "MAX_SPEED_FACTOR",
  "REDUCED_MOTION_SLOWDOWN",
  "MIN_HEIGHT_SLOTS",
  "ENERGY_START",
  "ENERGY_END",
  "COLOR_BLUE",
  "COLOR_VIOLET",
  "COLOR_DEEP",
  "COLOR_TEXT_VIOLET",
];
const { values: constants, source: constantsSource } = extractConstants(source, constantNames);
const css = extractCss(source, constantsSource);
if (constants.KNOB_SIZE !== constants.TRACK_HEIGHT) {
  throw new Error("产物里旋钮直径 ≠ 轨道高度（用户要求「与滑条同宽」）");
}
if (!css.includes(".ces-energy") || !css.includes(".ces-star__dot")) {
  throw new Error("抽出来的 CSS 里没有能量层/星空规则（产物结构变了）");
}

/* ── 生成期守卫：抽出来的函数引用到的每个大写常量，预览页里都必须声明过 ──
   漏一个就是 `ReferenceError`，而它会让**整个页面脚本**挂掉（滑条都不出现）。
   这个 bug 真的发生过一次（COLOR_BLUE 没发出去），所以在这里钉死。 */
{
  const declared = new Set([
    ...constantNames,
    "PARTICLES",
  ]);
  const BUILTINS = new Set([
    "Math", "JSON", "Object", "String", "Array", "Number", "Boolean", "Date", "RegExp",
    "Error", "Infinity", "NaN", "Function", "Set", "Map", "WeakMap", "URLSearchParams", "DOMMatrixReadOnly",
  ]);
  const referenced = new Set();
  for (const match of fns.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)) referenced.add(match[1]);
  const missing = [...referenced].filter((name) => !declared.has(name) && !BUILTINS.has(name));
  if (missing.length > 0) {
    throw new Error(`预览页缺常量声明：${missing.join("、")} —— 会 ReferenceError 让整页脚本挂掉`);
  }
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>dsh-codex-effort-slider — 观感预览（官方菜单那一行）</title>
<style>
/* ── 预览页自带的最小主题令牌（取自 DSH 官方 ui-theme 的真实取值）──
   真插件在 DSH 里直接用官方令牌，这里只是为了在浏览器里还原同一套观感。 */
body{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f5f5f5;--dsw-alias-bg-layer-3:#fff;--dsw-menu-surface-fill:#f8f9fa94;--dsw-alias-border-l1:rgb(15 17 21 / 8%);--dsw-alias-border-l2:#0000001a;--dsw-alias-label-primary:#0f1115;--dsw-alias-label-secondary:#65676b;--dsw-alias-label-tertiary:#81858c;--dsw-alias-label-caption:#a2a4a6;--dsw-alias-interactive-bg-hover:#2631480f;--dsw-alias-state-business-primary:#4d93f8;--dsw-alias-state-error-primary:#e5484d;--dsw-alias-menu-icon:#979da6;--dsw-radius-md:12px;--dsw-radius-lg:16px;--dsw-menu-backdrop-filter:blur(20px);--dsw-elevation-prominent:0 12px 32px rgb(0 0 0 / 18%);--dsw-focus-ring-width:2px;--dsw-focus-ring-color:#4d93f8;color-scheme:light}
body[data-ds-dark-theme]{--dsw-alias-bg-layer-1:#212123;--dsw-alias-bg-layer-2:#17171a;--dsw-alias-bg-layer-3:#292929;--dsw-menu-surface-fill:#43454a73;--dsw-alias-border-l1:rgb(255 255 255 / 6%);--dsw-alias-border-l2:#ffffff1f;--dsw-alias-label-primary:#ebeef2;--dsw-alias-label-secondary:#cfd3d6;--dsw-alias-label-tertiary:#adb2b8;--dsw-alias-label-caption:#979da6;--dsw-alias-interactive-bg-hover:#ffffff14;--dsw-alias-state-business-primary:#7aaaff;--dsw-alias-state-error-primary:#ff6b6b;--dsw-elevation-prominent:0 12px 32px rgb(0 0 0 / 45%);color-scheme:dark}
*{box-sizing:border-box}
body{--mock-pick:var(--dsw-alias-state-business-primary,#4d93f8)}
body{margin:0;min-height:100vh;display:grid;grid-template-columns:minmax(0,1fr);place-items:center;gap:18px;padding:16px;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.stage{width:min(1060px,calc(100vw - 32px));max-width:100%;min-width:0}
.note{font-size:12px;line-height:1.7;color:var(--dsw-alias-label-tertiary);margin-bottom:14px}
.note b{color:var(--dsw-alias-label-secondary)}
/* 复刻官方模型菜单外壳（.menu / .cell 的真实取值：flex 行、34px 高、padding 0 8px、gap 6px） */
.mock-menu{z-index:1100;width:100%;min-width:0;max-width:1060px;border-radius:var(--dsw-radius-lg);background:var(--dsw-menu-surface-fill);backdrop-filter:var(--dsw-menu-backdrop-filter);box-shadow:var(--dsw-elevation-prominent);border:1px solid var(--dsw-alias-border-l2);display:flex;flex-direction:row;align-items:stretch;padding:4px}
.mock-menu-left{flex:1;min-width:0;display:flex;flex-direction:column}
.mock-provider-column{box-sizing:border-box;flex:none;width:220px;min-width:0;padding:8px 10px;border-left:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:4px}
.mock-cell{box-sizing:border-box;border-radius:var(--dsw-radius-md);width:auto;min-width:100%;height:34px;color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left;background:0 0;border:none;outline:none;align-items:center;gap:6px;padding:0 8px;font-size:13px;line-height:20px;display:flex;font-family:inherit}
.mock-cell:hover{background:var(--dsw-alias-interactive-bg-hover)}
.mock-cellLabel{white-space:nowrap;flex:none}
.mock-cellValue{text-overflow:ellipsis;white-space:nowrap;text-align:right;min-width:0;color:var(--dsw-alias-label-tertiary);flex:auto;overflow:hidden}
.mock-chev{width:12px;height:12px;color:var(--dsw-alias-menu-icon);flex:none}
.mock-composer{margin-top:18px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-tertiary);font-size:13px;display:flex;align-items:center;justify-content:space-between;gap:10px}
/* 复刻官方**收起态**模型席按钮（triggerLabel / triggerEffort 两个 span） */
.mock-trigger{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}
.mock-triggerLabel{font-weight:600}
.mock-triggerEffort{color:var(--dsw-alias-label-caption);font-weight:500}
.mock-trigger .mock-chev{width:14px;height:14px}
.mock-send{width:26px;height:26px;border-radius:50%;background:var(--dsw-alias-state-business-primary);opacity:.85;flex:none}
.controls{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}
.controls select,.controls button{font:inherit;font-size:12px;padding:6px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.controls button:hover{background:var(--dsw-alias-interactive-bg-hover)}
/* ── 以下是**从 lib/client.js 抽取的真 CSS** ── */
${css}
/* ── 提供商右栏：状态文字（预览/错误时显示）── */
.mock-provider-status{display:none;margin:0 0 1px;font-size:10px;line-height:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mock-provider-status[data-visible='1']{display:block}
.mock-provider-status[data-preview='1']{color:var(--dsw-alias-label-secondary)}
/* 三层菜单中的紧凑命名轨：按选项数等分宽度，名称完整换行 */
.mock-named-viewport{width:100%;min-width:0;overflow:visible}
.mock-name-stack{display:block;width:100%}
.mock-named-content{box-sizing:border-box;width:100%;container-type:inline-size;container-name:mock-rail}
.mock-named-labels{display:grid;grid-template-columns:repeat(var(--mock-count),minmax(0,1fr));align-items:stretch;width:100%}
/* 跨滑轨两层交错（模型数多、单层一格放不下一个词时启用）：偶数档在上、奇数档在下。
   名字按内容自适应宽度（最多两格），对准自己的刻度；不画连接线（会挤窄文字、增加高度）。 */
.mock-named-labels--band{display:block;position:relative;box-sizing:border-box;width:100%;height:34px}
.mock-named-viewport[data-scroll='1']{overflow-x:auto;overflow-y:hidden}
  .mock-named-labels--band .mock-named-label{position:absolute;top:0;transform:translateX(-50%);width:max-content;max-width:calc(200% / var(--mock-count));min-height:34px;padding:0 4px;overflow-wrap:normal;word-break:keep-all;hyphens:none;box-sizing:border-box;display:flex;align-items:center;justify-content:center;font-size:9px;line-height:11px}
.mock-named-labels--band .mock-named-label[data-selected='1']{border-radius:6px;color:var(--mock-pick);font-weight:600;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--mock-pick) 42%,transparent);background:color-mix(in srgb,var(--mock-pick) 18%,transparent)}
.mock-named-viewport[data-narrow='1']{overflow-x:auto;overflow-y:hidden;scrollbar-width:thin}
.mock-named-content[data-narrow='1']{width:calc(var(--mock-count) * 52px);min-width:100%}
.mock-named-content[data-narrow='1'] .mock-named-labels--band{width:calc(var(--mock-count) * 52px)}
.mock-named-content[data-narrow='1'] .mock-model-hit{width:calc(var(--mock-count) * 52px)}
.mock-name-text{display:block;width:100%;min-width:0;text-align:center;word-break:keep-all;overflow-wrap:break-word}
.mock-name-token{white-space:nowrap}
.mock-named-labels[data-overflow='long'] .mock-named-label{overflow-wrap:anywhere}
.mock-named-label{box-sizing:border-box;width:100%;min-width:0;max-width:100%;min-height:18px;padding:0 2px 1px;display:flex;align-items:center;justify-content:center;text-align:center;white-space:normal;word-break:keep-all;overflow-wrap:break-word;hyphens:none;font-size:10px;line-height:11px;color:var(--dsw-alias-label-secondary);cursor:pointer;border-radius:4px;transition:background-color .12s ease,color .12s ease}
.mock-named-labels[data-density='compact'] .mock-named-label:not([data-band]){font-size:10px;line-height:10px}
.mock-named-labels[data-density='dense'] .mock-named-label{font-size:9px;line-height:9px}
@container mock-rail (max-width:600px){.mock-named-labels[data-density='compact'] .mock-named-label{font-size:9px;line-height:10px}.mock-named-labels[data-density='dense'] .mock-named-label{font-size:8px;line-height:9px}}
@container mock-rail (max-width:400px){.mock-named-labels[data-density='compact'] .mock-named-label{font-size:8px;line-height:9px}.mock-named-labels[data-density='dense'] .mock-named-label{font-size:8px;line-height:9px}}
.mock-named-label[data-selected='1']{width:calc(100% - 4px);justify-self:center;border-radius:6px;color:var(--mock-pick);font-weight:600;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--mock-pick) 42%,transparent);background:color-mix(in srgb,var(--mock-pick) 18%,transparent)}
.mock-named-label:hover{background:color-mix(in srgb,var(--mock-pick) 7%,transparent)}
.mock-model-hit{position:relative;display:block;height:20px;touch-action:none;user-select:none;border-radius:6px}
.mock-model-block{padding:1px 8px 3px}
.mock-model-hit[aria-disabled='true']{opacity:.55;cursor:default}
.mock-model-hit:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color);outline-offset:1px}
.mock-model-rail{position:relative;top:3px;box-sizing:border-box;width:100%;height:14px;border-radius:999px;background:var(--dsw-alias-border-l1)}
.mock-model-fill{position:absolute;top:0;bottom:0;left:0;border-radius:999px;background:color-mix(in srgb,var(--mock-pick) 22%,transparent);pointer-events:none}
.mock-model-tick{position:absolute;top:50%;width:2px;height:6px;margin:-3px 0 0 -1px;border-radius:1px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 26%,transparent);pointer-events:none}
.mock-model-tick[data-on='1']{width:3px;height:8px;margin:-4px 0 0 -1.5px;background:var(--mock-pick)}
.mock-model-knob{position:absolute;top:50%;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.18),0 0 0 1px var(--mock-pick);pointer-events:none}
.mock-provider-heading{margin:0;font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary)}
.mock-provider-body{position:relative;display:grid;grid-template-columns:22px minmax(0,1fr);grid-template-rows:minmax(0,1fr);align-items:stretch;gap:6px;flex:1;min-height:0;padding-block:2px}
.mock-provider-hit{position:relative;min-height:0;touch-action:none;user-select:none;cursor:ns-resize;border-radius:6px}
.mock-provider-rail{position:absolute;top:0;bottom:0;left:50%;width:10px;transform:translateX(-50%);border-radius:999px;background:var(--dsw-alias-border-l1)}
.mock-provider-fill{position:absolute;top:0;left:0;right:0;border-radius:999px;background:color-mix(in srgb,var(--mock-pick) 24%,transparent);pointer-events:none}
.mock-provider-tick{position:absolute;left:50%;width:6px;height:2px;margin:-1px 0 0 -3px;border-radius:1px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 26%,transparent);pointer-events:none}
.mock-provider-tick[data-on='1']{width:10px;height:3px;margin:-1.5px 0 0 -5px;background:var(--mock-pick)}
.mock-provider-knob{position:absolute;left:50%;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.18),0 0 0 1px var(--mock-pick);pointer-events:none}
.mock-provider-list{display:grid;grid-template-rows:repeat(var(--mock-count),minmax(0,1fr));min-height:0}
.mock-provider-list .mock-named-label{justify-content:flex-start;text-align:left;padding:1px 3px;font-size:10px;line-height:12px;overflow-wrap:anywhere;min-width:0;max-width:100%}
.mock-provider-list[data-density='compact'] .mock-named-label{font-size:9px;line-height:11px}
.mock-provider-list[data-density='dense'] .mock-named-label{font-size:8px;line-height:10px}
@media(max-width:420px){body{padding:16px}.mock-menu{width:100%;min-width:0;max-width:420px}.mock-composer{width:100%}.controls{flex-wrap:wrap;justify-content:center}}
</style>
</head>
<body>
<div class="stage">
  <div class="note">
    这是 <b>观感预览</b>（静态复刻）：推理强度视觉与拖动数学取自 <code>lib/client.js</code>，
    上方供应商/模型刻度按选项数等分，名称先自然换行；选项多时字号略小，所有项仍一屏可见。
    拖动时显示目标状态，空闲隐藏；下方推理等级主轨与设置控件保持原样。
  </div>

  <div class="mock-menu" role="menu" aria-label="模型与推理等级">
    <div class="mock-menu-left">
      <button class="mock-cell" role="menuitem" type="button" id="modelRow">
        <span class="mock-cellLabel">模型</span>
        <span class="mock-cellValue">Kimi K3.1 Pro</span>
        <svg class="mock-chev" viewBox="0 0 17 17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 4 11 8.5 6.5 13"></path></svg>
      </button>
      <div class="mock-model-block" id="modelSlot">
        <div class="mock-named-viewport"><div class="mock-named-content" id="modelContent">
          <div class="mock-name-stack" id="modelNameStack">
            <div class="mock-named-labels" id="modelLabels"></div>
            <div class="mock-model-hit" id="modelHit" role="slider" tabindex="0" aria-label="模型" aria-valuemin="0" aria-valuemax="5" aria-valuenow="0" aria-valuetext="Kimi K3.1 Pro">
              <div class="mock-model-rail" id="modelRail"><div class="mock-model-fill" id="modelFill"></div><div class="mock-model-knob" id="modelKnob"></div></div>
            </div>
            <div class="mock-named-labels mock-named-labels--band" id="modelLabelsBottom" hidden></div>
          </div>
        </div></div>
      </div>
      <button class="mock-cell" role="menuitem" type="button" id="effortRow">
        <span class="mock-cellLabel">推理等级</span>
        <span class="mock-cellValue" id="effortValue">High</span>
        <svg class="mock-chev" viewBox="0 0 17 17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 4 11 8.5 6.5 13"></path></svg>
      </button>
    </div>
    <div class="mock-provider-column" id="providerColumn">
      <span class="mock-provider-status" id="providerStatus" data-preview="0" data-visible="0">Kimi subscription · Kimi K3.1 Pro</span>
      <div class="mock-provider-heading">供应商</div>
      <div class="mock-provider-body">
        <div class="mock-provider-hit" id="providerHit" role="slider" tabindex="0" aria-label="供应商" aria-orientation="vertical" aria-valuemin="0" aria-valuemax="8" aria-valuenow="8" aria-valuetext="Kimi subscription">
          <div class="mock-provider-rail" id="providerRail"><div class="mock-provider-fill" id="providerFill"></div><div class="mock-provider-knob" id="providerKnob"></div></div>
        </div>
        <div class="mock-provider-list" id="providerLabels"></div>
      </div>
    </div>
  </div>

  <div class="mock-composer">
    <button class="mock-trigger" type="button" id="seat">
      <span class="mock-triggerLabel">DeepSeek-V41-Flash</span>
      <span class="mock-triggerEffort" id="seatEffort">High</span>
      <svg class="mock-chev" viewBox="0 0 17 17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 4 11 8.5 6.5 13" transform="rotate(90 8.5 8.5)"></path></svg>
    </button>
    <span class="mock-send"></span>
  </div>

  <div class="controls">
    <button id="theme">切换浅色/深色</button>
    <button id="levels4">4 档（Off/Low/High/Max）</button>
    <button id="levels2">2 档（High/Max）</button>
    <button id="levels6">6 档（含 minimal/xhigh）</button>
    <button id="providerFail">下一次切换模拟失败</button>
  </div>
</div>

<script>
/* ── 以下函数体从 lib/client.js 抽取（数学与真插件逐字一致）── */
${fns}

/* ⚠️ 这里**由 constantNames 自动生成**，不再手写清单 ——
   早先手写过，结果新增常量忘了加，预览页一按下就 ReferenceError 整页挂掉。
   手写清单与 constantNames 必须同步，这种"两处维护"迟早漏一侧。 */
${constantNames.map((n) => `var ${n} = ${JSON.stringify(constants[n])};`).join("\n")}
/* 星尘参数表：抽出来的 starDelayFor 会读 PARTICLES，这里必须真的建出来
   （少了它预览页会 ReferenceError 整个脚本挂掉 —— 生成期有守卫盯着这件事）。 */
var PARTICLES = buildParticles();
var LEVELS = {
  "4": [{id:"off",name:"Off"},{id:"low",name:"Low"},{id:"high",name:"High"},{id:"max",name:"Max"}],
  "2": [{id:"high",name:"High"},{id:"max",name:"Max"}],
  "6": [{id:"off",name:"Off"},{id:"minimal",name:"Minimal"},{id:"low",name:"Low"},{id:"medium",name:"Medium"},{id:"xhigh",name:"XHigh"},{id:"max",name:"Max"}]
};
var current = "4";
var index = 2;
var dragging = false;

/* ── 复刻插件的 DOM 桥：同样 4 个内联样式 + append 一个容器 ── */
var row = document.getElementById("effortRow");
row.style.height = "auto";
row.style.flexWrap = "wrap";
row.style.paddingTop = ROW_PADDING_BLOCK;
row.style.paddingBottom = ROW_PADDING_BLOCK;

var host = document.createElement("div");
host.className = "ces-inline";
host.setAttribute("data-energy", "0");
row.appendChild(host);

var track = document.createElement("div");
track.className = "ces-track";
track.setAttribute("role", "slider");
track.setAttribute("tabindex", "0");
var fill = document.createElement("div");
fill.className = "ces-fill";
var energy = document.createElement("div");
energy.className = "ces-energy";
var sweep = document.createElement("div");
sweep.className = "ces-energy__sweep";
energy.appendChild(sweep);
var ticks = document.createElement("span");
var knob = document.createElement("div");
knob.className = "ces-knob";
track.appendChild(fill);
track.appendChild(energy);
track.appendChild(ticks);
track.appendChild(knob);
host.appendChild(track);
var valueSpan = document.getElementById("effortValue");
var seatEffortSpan = document.getElementById("seatEffort");

/* 星空（所有出现粒子的档位共用）：外层是整轨宽度的轨道（自己在横穿），内层圆点带亮度。 */
var starDefs = buildParticles().map(function (p, i) {
  return { top: p.y, brightness: starBrightnessFor(i) };
});
/* 星星单独一层（与真组件同结构）：不跟星云淡入，否则 high 档会被星云的 0.5 透明度压暗。 */
var starHost = document.createElement("span");
starHost.className = "ces-stars";
starHost.setAttribute("data-ces-part", "stars");
starHost.style.position = "absolute";
starHost.style.inset = "0 auto 0 0";
starHost.style.borderRadius = "999px";
starHost.style.overflow = "hidden";
starHost.style.pointerEvents = "none";
track.appendChild(starHost);
var starEls = starDefs.map(function (def, i) {
  var star = document.createElement("span");
  star.className = "ces-star";
  star.style.top = def.top + "%";
  var dot = document.createElement("span");
  dot.className = "ces-star__dot";
  dot.style.setProperty("--ces-b", def.brightness.toFixed(3));
  star.appendChild(dot);
  star.style.display = "none";
  starHost.appendChild(star);
  return star;
});

/** 速度随位置变化（保留）：MAX 1.5s、high 3s、左端 ~8.6s；各星只差 ±8%。
 *  时长/相位与生产一致：**直接内联**，不走 CSS 变量（变量会让负相位在真宿主里失效）。 */
function applyParticles(pct) {
  var count = particleCountFor(pct);
  var speedFactor = speedFor(pct);
  starHost.style.width = knobOffsetOf(pct);
  starHost.style.opacity = String(starLayerOpacityFor(pct));
  starEls.forEach(function (el, i) {
    var duration = starDurationFor(i, speedFactor) * (reduced ? REDUCED_MOTION_SLOWDOWN : 1);
    el.style.display = i < count ? "" : "none";
    el.style.animationDuration = duration.toFixed(3) + "s";
    el.style.animationDelay = starDelayFor(i, duration).toFixed(3) + "s";
  });
  starHost.setAttribute("data-count", String(count));
}

// 仅模拟主轨本地确认，不写宿主的设置。
var preset = document.createElement("select");
preset.setAttribute("aria-label", "动画模式");
preset.add(new Option("完整动画", "full"));
preset.add(new Option("快速动画", "fast"));
preset.add(new Option("简洁动画", "quick"));
document.getElementById("theme").after(preset);
var reduced, confirmed;
function applyPreset() {
  reduced = preset.value === "quick";
  host.dataset.fx = preset.value;
  host.dataset.motion = reduced ? "concise" : "full";
  starEls.forEach(function (el, i) {
    if (reduced) el.firstChild.removeAttribute("data-depth");
    else el.firstChild.dataset.depth = starDepthFor(starDefs[i].brightness);
  });
  knob.replaceChildren();
  setLevels(current);
}
preset.onchange = applyPreset;
function confirmLevel() {
  knob.replaceChildren();
  if (!reduced && confirmed < index && index === LEVELS[current].length - 1) {
    var rim = document.createElement("span");
    rim.className = "ces-rim";
    rim.style.animationDuration = preset.value === "fast" ? "160ms" : "320ms";
    knob.appendChild(rim);
  }
  confirmed = index;
}

function renderTicks() {
  var levels = LEVELS[current];
  ticks.innerHTML = "";
  levels.forEach(function (level, i) {
    var tick = document.createElement("span");
    tick.className = "ces-tick";
    tick.style.left = knobOffsetOf(pctFromIndex(i, levels.length));
    tick.dataset.on = i <= index ? "1" : "0";
    ticks.appendChild(tick);
  });
}

function render(pct) {
  var levels = LEVELS[current];
  var shownPct = typeof pct === "number" ? pct : pctFromIndex(index, levels.length);
  var strength = energyFor(shownPct);
  var shown = levels[index];
  var offset = knobOffsetOf(shownPct);
  fill.style.width = offset;
  fill.style.background = fillBackgroundFor(shownPct);
  energy.style.width = offset; // 能量条只覆盖已填充段（档位右边没到的地方不显示）
  knob.style.left = offset;
  host.style.setProperty("--ces-energy", String(strength));
  host.dataset.energy = strength > 0 ? "1" : "0";
  row.style.boxShadow = strength > 0 ? "inset 0 0 0 1px rgba(168,85,247," + (0.16 + 0.34 * strength).toFixed(2) + ")" : "";
  valueSpan.textContent = shown.name;
  // 官方菜单里那一行的数值文字：跟着**显示中**的位置/档位着色（Off 档 = 空串 = 官方灰）
  valueSpan.style.color = valueColorFor(shownPct, shown);
  // 收起态的席按钮：显示的是**已生效**档位（预览里没有草稿，就是当前档），同样着色
  seatEffortSpan.textContent = shown.name;
  seatEffortSpan.style.color = valueColorFor(pctFromIndex(index, levels.length), shown);
  track.setAttribute("aria-valuemax", String(levels.length - 1));
  track.setAttribute("aria-valuenow", String(index));
  track.setAttribute("aria-valuetext", shown.name);
  applyParticles(shownPct);
  renderTicks();
}

function pctAt(clientX) {
  var rect = track.getBoundingClientRect();
  var usable = rect.width - KNOB_RADIUS * 2;
  if (!(usable > 0)) return null;
  return clamp01((clientX - rect.left - KNOB_RADIUS) / usable);
}

/* ── 连续运动引擎（与真插件同一份函数 + 同一套参数）──
   预览页也要逐帧跑引擎，否则观感与真插件不一致（这正是当初踩过的坑：
   预览页"看起来好了"但真插件不一样）。 */
var motion = { x: index / (LEVELS[current].length - 1), v: 0, a: 0, target: 0, vPtr: 0 };
var frameHandle = null;
var lastTs = 0;
var lastPtrPct = null;
/** 上次 pointermove 的时刻（衰减判定与指针速度都用它，不能用帧时刻 lastTs）。 */
var lastPointerAt = 0;
var snapIndex = null;

function nowMs() {
  return (typeof performance !== "undefined" && typeof performance.now === "function")
    ? performance.now() : Date.now();
}
function scheduleFrame(cb) {
  if (typeof requestAnimationFrame === "function") return { raf: true, id: requestAnimationFrame(cb) };
  return { raf: false, id: setTimeout(function () { cb(nowMs()); }, 16) };
}
function cancelFrame(h) {
  if (!h) return;
  if (h.raf) { if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(h.id); }
  else clearTimeout(h.id);
}
function startFrames() {
  if (frameHandle !== null) return;
  lastTs = nowMs();
  var step = function (ts) {
    frameHandle = null;
    var dt = Math.min(MAX_FRAME_DT, Math.max(0.001, (ts - lastTs) / 1000));
    lastTs = ts;
    // 指针速度保鲜：指针停下后不再有 pointermove，不衰减就会冻结成恒定的力
    // （实测会让滑块永久停在鼠标一侧 13% 处，且帧循环永不退出）。
    // 注意用**距上次 pointermove 的实际时长**，不是帧间隔 dt。
    motion.vPtr = decayPointerSpeed(motion.vPtr, (ts - lastPointerAt) / 1000, POINTER_STALE_S, POINTER_SPEED_TAU);
    var params = preset.value === "fast" ? MOTION_FAST : reduced ? MOTION_REDUCED : MOTION;
    motionStep(motion, dt, params);
    if (motionSettled(motion, params)) {
      motion.x = motion.target; motion.v = 0; motion.a = 0;
      if (dragging) { render(motion.x); return; }   // 追上了指针，但手指还按着
      index = snapIndex !== null ? snapIndex : index;
      snapIndex = null;
      confirmLevel();
      render();
      return;
    }
    // 拖动中档位跟指针；吸附中冻结在决定的档位
    index = dragging ? indexFromPct(motion.x, LEVELS[current].length)
                     : (snapIndex !== null ? snapIndex : index);
    render(motion.x);
    frameHandle = scheduleFrame(step);
  };
  frameHandle = scheduleFrame(step);
}

function onMove(clientX) {
  var pct = pctAt(clientX);
  if (pct === null) return;
  // 指针速度（EMA 平滑）→ 前馈 + 松手外推
  // ⚠️ 时间基准用**上次 pointermove 的时刻**，不能用帧时刻 lastTs（两者间可能夹着若干帧）
  var now = nowMs();
  var dtPtr = (now - lastPointerAt) / 1000;
  if (lastPtrPct !== null && dtPtr > 0.001) {
    var raw = (pct - lastPtrPct) / dtPtr;
    motion.vPtr = motion.vPtr * (1 - POINTER_SPEED_EMA) + clampAbs(raw, MOTION.vmax) * POINTER_SPEED_EMA;
  }
  lastPtrPct = pct;
  lastPointerAt = now;
  var count = LEVELS[current].length;
  if (preset.value === "fast") {
    // 快速动画（Codex 手感）：不跟手 —— 目标永远是档位格，越过 1/3 档距才进一格（后退 2/3）。
    var pos = pct * Math.max(1, count - 1);
    if (!(detentIndex >= 0)) detentIndex = indexFromPct(motion.target, count);
    detentIndex = detentTargetIndex(pos, detentIndex, count, DETENT_THIRD);
    motion.target = pctFromIndex(detentIndex, count);
  } else {
    motion.target = pct;   // ← 只改目标
  }
  startFrames();
}

var detentIndex = -1;

track.addEventListener("pointerdown", function (event) {
  dragging = true;
  snapIndex = null;
  lastPtrPct = null;
  detentIndex = -1;
  if (preset.value === "fast") {
    var p0 = pctAt(event.clientX);
    if (p0 !== null) detentIndex = indexFromPct(p0, LEVELS[current].length);
  }
  track.setPointerCapture(event.pointerId);
  onMove(event.clientX);
});
track.addEventListener("pointermove", function (event) { if (dragging) onMove(event.clientX); });
function end() {
  if (!dragging) return;
  dragging = false;
  var count = LEVELS[current].length;
  if (preset.value === "fast") {
    // 快速动画：拖动中目标已经推到格子上，松手不再外推（与真实插件一致）
    snapIndex = detentIndex >= 0 ? detentIndex : indexFromPct(motion.target, count);
    snapIndex = Math.max(0, Math.min(count - 1, snapIndex));
    motion.target = pctFromIndex(snapIndex, count);
    motion.vPtr = 0;
  } else {
    // 松手：按指针速度外推落点，目标改为档位点，**速度继承**
    snapIndex = releaseIndexFor(motion.target, motion.vPtr, count);
    motion.target = pctFromIndex(snapIndex, count);
    motion.vPtr = 0;
  }
  startFrames();
}
track.addEventListener("pointerup", end);
track.addEventListener("pointercancel", end);
track.addEventListener("keydown", function (event) {
  var levels = LEVELS[current];
  var next = null;
  if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = Math.max(0, index - 1);
  else if (event.key === "ArrowRight" || event.key === "ArrowUp") next = Math.min(levels.length - 1, index + 1);
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = levels.length - 1;
  else return;
  event.preventDefault();
  index = next;
  confirmLevel();
  render();
});

function setLevels(key) {
  current = key;
  confirmed = index = Math.min(index, LEVELS[key].length - 1);
  // 切档位模型时把引擎重置到当前档位（否则它会带着旧位置滑过去）
  cancelFrame(frameHandle);
  frameHandle = null;
  motion.x = pctFromIndex(index, LEVELS[key].length);
  motion.v = 0; motion.a = 0; motion.target = motion.x; motion.vPtr = 0;
  snapIndex = null;
  render();
}

/* 支持 ?level=off|low|high|max（无头截图和自查都用它定位到具体档位） */
(function applyQuery() {
  var wanted = (new URLSearchParams(location.search).get("level") || "").toLowerCase();
  if (wanted === "") return;
  var levels = LEVELS[current];
  for (var i = 0; i < levels.length; i += 1) {
    if (levels[i].id === wanted) { index = i; return; }
  }
})();

document.getElementById("theme").addEventListener("click", function () {
  if (document.body.hasAttribute("data-ds-dark-theme")) document.body.removeAttribute("data-ds-dark-theme");
  else document.body.setAttribute("data-ds-dark-theme", "");
});
document.getElementById("levels4").addEventListener("click", function () { setLevels("4"); });
document.getElementById("levels2").addEventListener("click", function () { setLevels("2"); });
document.getElementById("levels6").addEventListener("click", function () { setLevels("6"); });

applyPreset();

(function () {
  const PROVIDERS = [
    { name: "DeepSeek Account", models: ["DeepSeek V4.1 Flash", "DeepSeek V4 Pro"] },
    { name: "DeepSeek", models: ["DeepSeek V4.1 Flash", "DeepSeek V4 Pro", "DeepSeek R1"] },
    { name: "minimax-cn", models: ["MiniMax M2.7", "MiniMax M2.7 highspeed", "MiniMax M3"] },
    { name: "Pixel Codex", models: ["GPT-6.1 Sol", "GPT-6 Astra", "GPT-6 Luna"] },
    { name: "WOYAO · Claude", models: ["Claude Sonnet 4", "Claude Opus 4"] },
    { name: "WOYAO · GPT", models: ["GPT-6.1 Sol", "GPT-6 Astra"] },
    { name: "WOYAO · 通用", models: [
      /* 20 个模型：复现「单层等分会把名字压成竖排单字」的场景，验证上下两层交错。 */
      "Gemini 3.8 Flash High", "Gemini 4 Argon", "Grok 4.7", "GLM 5.3", "GLM 5.3-pro",
      "DeepSeek V4.1 Flash (1017)", "DeepSeek V4 Pro", "GPT-5.6 Sol", "GPT-5.6 Terra", "GPT-5.6 Luna",
      "Kimi K3.1 Pro", "Kimi K2.8 Preview", "MiMo V2", "MiMo V2.5", "MiniMax M2.7",
      "Hunyuan V4", "Hunyuan V4 Pro", "GLM 5.3 Vision", "GPT-Reserve (Experimental)", "MiMo V2 Flash",
    ] },
    { name: "ChatGPT subscription", models: ["ChatGPT Subscription"] },
    { name: "Kimi subscription", models: ["Kimi K3.1 Pro", "Kimi K3.1 Pro Highspeed", "Kimi K3", "Kimi K3-256K", "Kimi K2.8 Preview", "Kimi K2.7 Code Highspeed"] },
  ];
  const providerStatus = document.getElementById("providerStatus");
  const providerLabels = document.getElementById("providerLabels");
  const providerHit = document.getElementById("providerHit");
  const providerRail = document.getElementById("providerRail");
  const providerFill = document.getElementById("providerFill");
  const providerKnob = document.getElementById("providerKnob");
  const modelContent = document.getElementById("modelContent");
  const modelLabels = document.getElementById("modelLabels");
  const modelLabelsBottom = document.getElementById("modelLabelsBottom");
  const modelHit = document.getElementById("modelHit");
  const modelRail = document.getElementById("modelRail");
  const modelFill = document.getElementById("modelFill");
  const modelKnob = document.getElementById("modelKnob");
  const modelRowValue = document.querySelector("#modelRow .mock-cellValue");
  const seatLabel = document.querySelector("#seat .mock-triggerLabel");
  let providerIndex = 8;
  const modelIndexes = Array(PROVIDERS.length).fill(0);
  let providerPreview = null;
  let providerBusy = false;
  let providerDragging = false;
  let providerTarget = providerIndex;
  let modelPreview = null;
  let modelDragging = false;
  let modelTarget = 0;
  let failNext = false;

  function providerName(index) { return PROVIDERS[index].name; }
  function modelList(index) { return PROVIDERS[index].models; }
  function selectedModel(index) { return modelList(index)[modelIndexes[index]]; }
  function stopLeft(index, count) { return ((index + 0.5) / Math.max(1, count) * 100) + "%"; }
  function stopTop(index, count) { return ((index + 0.5) / Math.max(1, count) * 100) + "%"; }
  function indexAt(clientX, rail, count) {
    const rect = rail.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const position = Math.max(0, Math.min(1, (clientX - rect.left) / width));
    return Math.max(0, Math.min(count - 1, Math.round(position * count - 0.5)));
  }
  function indexAtY(clientY, rail, count) {
    const rect = rail.getBoundingClientRect();
    const height = Math.max(1, rect.height);
    const position = Math.max(0, Math.min(1, (clientY - rect.top) / height));
    return Math.max(0, Math.min(count - 1, Math.round(position * count - 0.5)));
  }
  function addProviderTicks(count, activeIndex) {
    providerRail.querySelectorAll(".mock-provider-tick").forEach((tick) => tick.remove());
    for (let i = 0; i < count; i += 1) {
      const tick = document.createElement("span");
      tick.className = "mock-provider-tick";
      tick.setAttribute("data-on", i === activeIndex ? "1" : "0");
      tick.style.top = stopTop(i, count);
      providerRail.appendChild(tick);
    }
  }
  function updateCurrentText() {
    const text = providerName(providerIndex) + " · " + selectedModel(providerIndex);
    providerStatus.textContent = text;
    providerStatus.setAttribute("data-preview", "0");
    providerStatus.setAttribute("data-visible", "0");
    if (modelRowValue) modelRowValue.textContent = selectedModel(providerIndex);
    if (seatLabel) seatLabel.textContent = selectedModel(providerIndex);
  }
  function addTicks(rail, count, activeIndex, tickClass) {
    rail.querySelectorAll("." + tickClass).forEach((tick) => tick.remove());
    for (let i = 0; i < count; i += 1) {
      const tick = document.createElement("span");
      tick.className = tickClass;
      tick.setAttribute("data-on", i === activeIndex ? "1" : "0");
      tick.style.left = stopLeft(i, count);
      rail.appendChild(tick);
    }
  }
  function renderProvider(previewIndex = null) {
    const selected = previewIndex === null ? providerIndex : previewIndex;
    const count = PROVIDERS.length;
    providerLabels.style.setProperty("--mock-count", String(count));
    providerLabels.removeAttribute("data-density");
    if (count >= 13) providerLabels.setAttribute("data-density", "dense");
    else if (count >= 10) providerLabels.setAttribute("data-density", "compact");
    providerLabels.replaceChildren();
    PROVIDERS.forEach((provider, index) => {
      const label = document.createElement("span");
      label.className = "mock-named-label";
      label.setAttribute("data-selected", index === selected ? "1" : "0");
      label.title = provider.name;
      label.textContent = provider.name;
      label.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); commitProvider(index); });
      providerLabels.appendChild(label);
    });
    providerFill.style.height = stopTop(selected, count);
    providerKnob.style.top = stopTop(selected, count);
    providerHit.setAttribute("aria-valuemax", String(count - 1));
    providerHit.setAttribute("aria-valuenow", String(selected));
    providerHit.setAttribute("aria-valuetext", PROVIDERS[selected].name);
    addProviderTicks(count, selected);
    if (previewIndex !== null) {
      providerStatus.textContent = "预览：" + PROVIDERS[previewIndex].name + " · " + modelList(previewIndex)[modelIndexes[previewIndex]];
      providerStatus.setAttribute("data-preview", "1");
      providerStatus.setAttribute("data-visible", "1");
    } else if (!providerBusy) updateCurrentText();
  }
  function renderModel(previewIndex = null) {
    const list = modelList(providerIndex);
    const selected = previewIndex === null ? modelIndexes[providerIndex] : previewIndex;
    modelContent.style.width = "100%";
    modelLabels.style.setProperty("--mock-count", String(Math.max(1, list.length)));
    modelLabels.removeAttribute("data-density");
    if (list.length >= 10) modelLabels.setAttribute("data-density", "dense");
    else if (list.length >= 7) modelLabels.setAttribute("data-density", "compact");
    modelLabels.replaceChildren();
    modelLabelsBottom.replaceChildren();
    /* 模拟真实插件的 staggerRowsFor：(内容宽 + 名带加宽 160) ÷ 模型数 < 52px 就切成上下两层。
       首次渲染 clientWidth 可能为 0，用 520 兜底（与插件里的 NAMED_BAND_FALLBACK 一致）。 */
    const availableWidth = modelContent.clientWidth || 520;
    const stagger = list.length > 1 && availableWidth / list.length < 52 ? 2 : 1;
    const twoBands = stagger >= 2;
    modelLabels.classList.toggle("mock-named-labels--band", twoBands);
    modelLabels.setAttribute("data-band", "top");
    modelLabelsBottom.hidden = !twoBands;
    if (twoBands) {
      modelLabels.style.setProperty("--mock-count", String(Math.max(1, list.length)));
      modelLabelsBottom.setAttribute("data-density", modelLabels.getAttribute("data-density") || "");
      modelLabelsBottom.style.setProperty("--mock-count", String(Math.max(1, list.length)));
      modelLabelsBottom.removeAttribute("data-density");
      const density = modelLabels.getAttribute("data-density");
      if (density) modelLabelsBottom.setAttribute("data-density", density);
    }
    list.forEach((name, index) => {
      const label = document.createElement("span");
      label.className = "mock-named-label";
      label.setAttribute("data-index", String(index));
      label.setAttribute("data-selected", index === selected ? "1" : "0");
      label.title = name;
      if (twoBands) {
        /* 名字绝对定位对准自己的刻度，宽度按内容自适应（不再画连接线）。 */
        label.setAttribute("data-band", index % 2 === 0 ? "top" : "bottom");
        const pos = ((index + 0.5) / list.length) * 100;
        const halfCell = 100 / list.length;
        label.style.left = Math.max(halfCell, Math.min(100 - halfCell, pos)) + "%";
        /* 词内不断行：只在分隔符处换行，避免竖排单字。
           再包一层 block 文本容器，否则 flex 会把每个 token 当成独立项不折行。 */
        const textWrap = document.createElement("span");
        textWrap.className = "mock-name-text";
        for (const piece of name.split(/([-\\s·_])/)) {
          if (!piece) continue;
          if (/^[-\\s·_]$/.test(piece)) {
            if (piece !== " ") continue;
            textWrap.appendChild(document.createTextNode(piece));
          } else {
            const token = document.createElement("span");
            token.className = "mock-name-token";
            token.textContent = piece;
            textWrap.appendChild(token);
          }
        }
        label.appendChild(textWrap);
        (index % 2 === 0 ? modelLabels : modelLabelsBottom).appendChild(label);
      } else {
        label.textContent = name;
        modelLabels.appendChild(label);
      }
      label.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); commitModel(index); });
    });
    modelHit.style.width = "100%";
    modelRail.style.width = "100%";
    modelFill.style.width = stopLeft(selected, list.length);
    modelKnob.style.left = stopLeft(selected, list.length);
    modelHit.setAttribute("aria-valuemax", String(Math.max(0, list.length - 1)));
    modelHit.setAttribute("aria-valuenow", String(selected));
    modelHit.setAttribute("aria-valuetext", list[selected] || "");
    modelHit.setAttribute("aria-disabled", providerPreview !== null || providerBusy || list.length < 2 ? "true" : "false");
    addTicks(modelRail, list.length, selected, "mock-model-tick");
    if (previewIndex !== null) {
      providerStatus.textContent = "预览模型：" + list[selected];
      providerStatus.setAttribute("data-preview", "1");
      providerStatus.setAttribute("data-visible", "1");
    }
  }
  function flash(target, index, count) {
    const vertical = target === providerKnob;
    const ms = reduced ? 120 : preset.value === "fast" ? 160 : 320;
    providerKnob.replaceChildren();
    modelKnob.replaceChildren();
    [2,-3,4,-1].slice(0, reduced ? 1 : ms === 160 ? 2 : 4).forEach((across, i) => {
      const spark = document.createElement("span");
      const along = (index < count / 2 ? 1 : -1) * (14 + 3*i);
      spark.className = reduced ? "ces-rim" : "ces-provider-spark";
      if (!reduced) spark.style.left = "50%";
      spark.style.setProperty("--ces-spark-dx", (vertical ? across : along) + "px");
      spark.style.setProperty("--ces-spark-dy", (vertical ? along : across) + "px");
      spark.style.animationDelay = i * 18 + "ms";
      spark.style.animationDuration = (ms - i * 18) + "ms";
      target.appendChild(spark);
      setTimeout(() => spark.remove(), ms);
    });
  }
  function commitProvider(index) {
    if (providerBusy || index < 0 || index >= PROVIDERS.length) return;
    providerPreview = null;
    if (index === providerIndex) { renderProvider(); renderModel(); return; }
    providerBusy = true;
    providerTarget = index;
    providerStatus.textContent = "切换中… " + providerName(index);
    providerStatus.setAttribute("data-visible", "1");
    providerStatus.setAttribute("data-preview", "1");
    renderModel();
    setTimeout(() => {
      if (failNext) {
        failNext = false;
        providerBusy = false;
        renderProvider();
        renderModel();
        providerStatus.style.color = "var(--dsw-alias-state-error-primary)";
        providerStatus.textContent = "切换失败，已回到 " + providerName(providerIndex);
        providerStatus.setAttribute("data-visible", "1");
        providerStatus.setAttribute("data-preview", "0");
        setTimeout(() => { providerStatus.style.color = ""; updateCurrentText(); }, 1400);
        return;
      }
      providerIndex = providerTarget;
      providerBusy = false;
      providerPreview = null;
      renderProvider();
      renderModel();
      updateCurrentText();
      flash(providerKnob, providerIndex, PROVIDERS.length);
    }, 220);
  }
  function commitModel(index) {
    if (providerBusy || providerPreview !== null) return;
    const list = modelList(providerIndex);
    if (index < 0 || index >= list.length) return;
    modelPreview = null;
    const changed = (modelIndexes[providerIndex] || 0) !== index;
    modelIndexes[providerIndex] = index;
    if (changed) flash(modelKnob, index, list.length);
    renderModel();
    updateCurrentText();
  }
  function previewProvider(index) {
    providerPreview = index;
    providerTarget = index;
    renderProvider(index);
    renderModel();
  }
  function previewModel(index) { modelPreview = index; modelTarget = index; renderModel(index); }

  providerHit.addEventListener("pointerdown", (event) => {
    if (providerBusy) return;
    event.preventDefault(); event.stopPropagation();
    providerDragging = true;
    providerHit.setPointerCapture(event.pointerId);
    previewProvider(indexAtY(event.clientY, providerRail, PROVIDERS.length));
  });
  providerHit.addEventListener("pointermove", (event) => {
    if (!providerDragging) return;
    previewProvider(indexAtY(event.clientY, providerRail, PROVIDERS.length));
  });
  providerHit.addEventListener("pointerup", () => {
    if (!providerDragging) return;
    providerDragging = false;
    commitProvider(providerTarget);
  });
  providerHit.addEventListener("pointercancel", () => {
    providerDragging = false; providerPreview = null; renderProvider(); renderModel();
  });
  providerHit.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); });
  providerHit.addEventListener("keydown", (event) => {
    let next = null;
    if (event.key === "ArrowDown") next = Math.min(PROVIDERS.length - 1, providerIndex + 1);
    if (event.key === "ArrowUp") next = Math.max(0, providerIndex - 1);
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = PROVIDERS.length - 1;
    if (next === null) return;
    event.preventDefault(); event.stopPropagation(); commitProvider(next);
  });
  modelHit.addEventListener("pointerdown", (event) => {
    if (providerBusy || providerPreview !== null || modelList(providerIndex).length < 2) return;
    event.preventDefault(); event.stopPropagation();
    modelDragging = true;
    modelHit.setPointerCapture(event.pointerId);
    previewModel(indexAt(event.clientX, modelRail, modelList(providerIndex).length));
  });
  modelHit.addEventListener("pointermove", (event) => {
    if (!modelDragging) return;
    previewModel(indexAt(event.clientX, modelRail, modelList(providerIndex).length));
  });
  modelHit.addEventListener("pointerup", () => {
    if (!modelDragging) return;
    modelDragging = false;
    commitModel(modelTarget);
  });
  modelHit.addEventListener("pointercancel", () => {
    modelDragging = false; modelPreview = null; renderModel();
  });
  modelHit.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); });
  modelHit.addEventListener("keydown", (event) => {
    const list = modelList(providerIndex);
    let next = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = Math.min(list.length - 1, modelIndexes[providerIndex] + 1);
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = Math.max(0, modelIndexes[providerIndex] - 1);
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = list.length - 1;
    if (next === null) return;
    event.preventDefault(); event.stopPropagation(); commitModel(next);
  });
  document.getElementById("providerFail").addEventListener("click", () => { failNext = true; });
  renderProvider();
  renderModel();
})();
</script>
</body>
</html>
`;

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, html, "utf8");
console.log(`预览页已生成：${OUT}`);
console.log(`（CSS ${css.length} 字符 + ${fns.split("function ").length - 1} 个抽自产物的函数 + ROW_PADDING_BLOCK=${constants.ROW_PADDING_BLOCK}）`);
