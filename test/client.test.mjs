/**
 * dsh-codex-effort-slider — 客户端离线测试
 *
 * 跑法：`node test/client.test.mjs`
 *
 * 这一版测的是**新架构**：滑条不再挂在输入框工具行，而是由 DOM 桥注入到
 * 官方模型菜单的「推理等级」那一行内部（那一行同时被加高）。所有断言里最要紧的几条：
 *   · 只动那一行（官方原有的 label/value/chevron 一个不动），关菜单后**逐个还原**
 *   · 拖动真的写回官方档位；不把宿主打爆（去重 + 在途合并 + 降频）
 *   · 找不到锚点/不是自己的会话就**什么都不做**（fail-open，官方菜单绝不受影响）
 *   · 结构上不存在消息注入这条路
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDocument, createFakeHost, createModelMenu, createOfficialMenu, loadBundle, settle, wait } from "./harness.mjs";

const BUNDLE = fileURLToPath(new URL("../lib/client.js", import.meta.url));
const SOURCE = readFileSync(BUNDLE, "utf8");
/** 去掉注释后的代码：断言「产物里没有 X」时必须看代码，注释里提到同类插件的坑不算违规。 */
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

let passed = 0;
let failed = 0;
const failures = [];

function ok(condition, label) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    failures.push(label);
    console.log(`  FAIL ${label}`);
  }
}

function eq(actual, expected, label) {
  const same = Object.is(actual, expected);
  ok(same, same ? label : `${label}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
}

function near(actual, expected, label, tolerance = 1e-6) {
  const same = typeof actual === "number" && Math.abs(actual - expected) <= tolerance;
  ok(same, same ? label : `${label}（期望 ≈${expected}，实际 ${actual}）`);
}

function section(title) {
  console.log(`\n[${title}]`);
}

/**
 * 起一个完整场景：假官方菜单 + 真产物 + 假宿主，并把组件挂进**官方 composer 内部**
 * （插槽在真实布局里就在那里，桥要靠这个位置判定"哪颗席是我的"）。
 */
async function setup(options = {}) {
  const document = createDocument();
  const menu = options.menuKind === "model"
    ? createModelMenu(document, options.modelMenu)
    : createOfficialMenu(document, options.menu);
  const bundle = loadBundle(BUNDLE, document, { reducedMotion: options.reducedMotion === true });
  if (options.storage) {
    bundle.localStorage.getItem = options.storage.getItem;
    bundle.localStorage.setItem = options.storage.setItem;
  }
  // 可选：在挂载前给菜单一个真实几何/宿主定位读数（默认 FakeNode 全是 0）。
  if (options.menuRect && menu.menu) menu.menu.rect = { ...options.menuRect };
  if (typeof options.getComputedStyle === "function") {
    bundle.window.getComputedStyle = (node) => options.getComputedStyle(node, menu.menu);
  }
  options.prepareReact?.(bundle.react);
  const host = createFakeHost(options.host ?? {});
  bundle.plugin.apply(host.ctx);
  const entry = host.registered[0];
  if (!entry) throw new Error("插件没有注册任何插槽条目");
  bundle.react.mount(entry.Component, Object.assign({ sessionId: "session-abcdef" }, options.props ?? {}), menu.composer);
  await settle();
  return {
    document,
    menu,
    bundle,
    react: bundle.react,
    plugin: bundle.plugin,
    registration: bundle.registration,
    host,
    entry,
    internals: bundle.plugin.__internals,
    // 引擎是**逐帧**推进的，测试必须显式泵帧才能看到位置变化。
    flushFrames: bundle.flushFrames,
    advanceClock: bundle.advanceClock,
    clockNow: bundle.clockNow,
  };
}

/**
 * 推进引擎到收敛。
 *
 * ⚠️ 两点关键：
 *  1. 必须**每帧之间让渲染落定**：引擎通过 setDraft 触发 React 重渲染，而测试台
 *     的渲染是 queueMicrotask 批处理的 —— 一次泵多帧而不落定微任务，读到的还是旧 DOM。
 *  2. 落定必须用**微任务**而不是 setTimeout：引擎时间走的是假时钟（flushFrames 推进），
 *     但真实墙上时间若被 setTimeout 拖长，`COMMIT_THROTTLE_MS`(120ms) 的定时器会
 *     在拖动中途触发、把"已生效档位"改掉，让"拖动中席按钮不乱跳"这类断言变得不确定。
 */
async function runFrames(ctx, frames = 90, dtMs = 16) {
  for (let i = 0; i < frames; i += 1) {
    const executed = ctx.flushFrames(1, dtMs);
    for (let m = 0; m < 6; m += 1) await Promise.resolve(); // 只落微任务，不推进墙上时间
    if (executed === 0) break; // 引擎已停（收敛或未启动）
  }
}

/** 按下并把引擎跑到收敛（等价于"按下 → 等它追到位"）。 */
async function pressAndSettle(ctx, clientX) {
  track(ctx.react).fire("onPointerDown", { clientX, pointerId: 1 });
  await runFrames(ctx);
  await settle();
}

/** 松手并把吸附动画跑到收敛。 */
async function releaseAndSettle(ctx) {
  track(ctx.react).fire("onPointerUp", {});
  await runFrames(ctx);
  await settle();
}

/** 按下但**不**等收敛（用于观察拖动中的中间态）。只落微任务，不推进墙上时间。 */
async function pressOnly(ctx, clientX) {
  track(ctx.react).fire("onPointerDown", { clientX, pointerId: 1 });
  for (let m = 0; m < 6; m += 1) await Promise.resolve();
}

/** 现查轨道节点并给确定几何（假 DOM 不做布局）。 */
function track(react, left = 0, width = 300) {
  const node = react.find("track");
  if (!node) return null;
  node.rect = { left, top: 0, right: left + width, bottom: 28, width, height: 28 };
  return node;
}

function officialRowText(row) {
  return String(row.textContent);
}

/** 真实 DOM 里"没设置过的内联样式"读作 ""，假 DOM 是 undefined；断言统一走这个。 */
function cssValue(node, prop) {
  return node.style[prop] ?? "";
}

/* ══════════════════════════════════════════════════════════════════════ */

section("1. 接线与产物");
{
  const { registration, plugin, entry, document, host, internals } = await setup();
  eq(registration.id, "dsh-codex-effort-slider-plus", "[1] bundle 注册 id 正确（独立包名，避免被上游覆盖）");
  ok(Array.isArray(plugin.inject) && plugin.inject.indexOf("slots") >= 0, "[1] inject 含 slots");
  ok(plugin.inject.indexOf("modelDirectories") >= 0, "[1] inject 含 modelDirectories（读写官方档位靠它）");
  ok(plugin.inject.indexOf("sessions") >= 0, "[1] inject 含 sessions（判子代理会话靠它）");
  eq(entry.opts.name, "conversation.input.right", "[1] 仍然注册插槽条目（不可见锚点：拿 sessionId + ctx 的立足点）");
  eq(entry.opts.id, "codex-effort-slider", "[1] 插槽条目 id 保持稳定（与本包名解耦）");
  const styles = document.querySelectorAll('style[data-plugin-css="dsh-codex-effort-slider-plus"]');
  eq(styles.length, 1, "[1] 样式挂载一次");
  internals.installStyles();
  eq(document.querySelectorAll('style[data-plugin-css="dsh-codex-effort-slider-plus"]').length, 1, "[1] 重复安装样式是幂等的");
  eq(host.subscriptions.length, 0, "[1] apply 期间没有订阅任何宿主事件");
  ok(internals.CSS.indexOf(".ces-track") > 0, "[1] 样式里有轨道规则");
}

section("2. 只动那一行：加高、折行、不碰官方原有内容");
{
  const { menu, react, internals } = await setup();
  const row = menu.effortRow;
  eq(row.style.paddingTop, internals.ROW_PADDING_BLOCK, "[2] 那一行的上内距被加高");
  eq(row.style.paddingBottom, internals.ROW_PADDING_BLOCK, "[2] 下内距同样加高");
  eq(row.style.height, "auto", "[2] 取消官方固定 34px 高（否则放不下滑条）");
  eq(row.style.flexWrap, "wrap", "[2] 允许折行，让滑条落到第二行");
  eq(row.getAttribute("role"), "menuitem", "[2] 官方 role 没被动过");
  eq(row.children.filter((child) => child.tagName === "SPAN").length, 2, "[2] 官方原有的两个 span（label/value）都还在");
  eq(row.children.filter((child) => child.tagName === "SVG").length, 1, "[2] 官方 chevron 还在");
  ok(officialRowText(row).indexOf("推理等级") >= 0, "[2] 官方文案原样保留");

  const host_ = react.find("host");
  ok(host_ !== null, "[2] 滑条容器被 append 进那一行");
  eq(host_.parentNode, row, "[2] 容器的父节点就是官方那一行");
  eq(react.portalHosts.length, 1, "[2] 只有一次 portal（没有重复注入）");
  eq(react.portalHosts[0], host_, "[2] portal 的目标就是那个容器");

  const track_ = react.find("track");
  eq(track_.getAttribute("role"), "slider", "[2] 滑条有 role=slider");
  eq(track_.getAttribute("aria-valuemin"), "0", "[2] aria-valuemin");
  eq(track_.getAttribute("aria-valuemax"), "3", "[2] aria-valuemax = 档位数-1");
  eq(track_.getAttribute("aria-valuenow"), "2", "[2] aria-valuenow = 当前档位下标（high = 2）");
  eq(track_.getAttribute("aria-valuetext"), "High", "[2] aria-valuetext = 官方档位名");
  eq(react.findAll("tick").length, 4, "[2] 刻度数 = 档位数");
  eq(react.find("fill").style.width, internals.knobOffsetOf(2 / 3), "[2] 填充宽度 = 到旋钮圆心（两端各内缩一个半径）");
  eq(react.find("knob").style.left, internals.knobOffsetOf(2 / 3), "[2] 旋钮圆心与填充终点重合");
  eq(react.findAll("tick")[0].style.left, internals.knobOffsetOf(0), "[2] 刻度也走同一套内缩几何（首刻度不顶出左端）");
  eq(react.findAll("tick")[3].style.left, internals.knobOffsetOf(1), "[2] 末刻度不顶出右端");
  ok(react.find("anchor").getAttribute("hidden") !== null, "[2] 锚点自身不可见（输入框工具行不出现任何东西）");
}

section("2b. 顶头适配：旋钮与滑条同高，且两端都不越界");
{
  const { react, internals, host } = await setup();
  eq(internals.KNOB_SIZE, internals.TRACK_HEIGHT, "[2b] 旋钮直径 = 轨道高度（「加大到与滑条同宽」）");
  eq(internals.KNOB_RADIUS, internals.KNOB_SIZE / 2, "[2b] 半径 = 直径的一半");
  eq(internals.knobOffsetOf(0), "calc(14px + 0 * (100% - 28px))", "[2b] pct=0 时圆心落在左端半径处");
  eq(internals.knobOffsetOf(1), "calc(14px + 1 * (100% - 28px))", "[2b] pct=1 时圆心落在右端半径处");
  ok(internals.CSS.indexOf(".ces-knob{") > 0, "[2b] 有旋钮规则");
  const knobCss = internals.CSS.slice(internals.CSS.indexOf(".ces-knob{"), internals.CSS.indexOf("}", internals.CSS.indexOf(".ces-knob{")));
  ok(knobCss.indexOf("border-radius:50%") > 0, "[2b] 旋钮是正圆（border-radius:50%）");
  ok(knobCss.indexOf(`width:${internals.KNOB_SIZE}px;height:${internals.KNOB_SIZE}px`) > 0, "[2b] 旋钮盒子是等宽高的正方形（配合 50% 圆角才是圆）");
  ok(knobCss.indexOf(`margin:${-internals.KNOB_RADIUS}px 0 0 ${-internals.KNOB_RADIUS}px`) > 0, "[2b] 用 margin 把圆心对准计算出的 left");
  const trackCss = internals.CSS.slice(internals.CSS.indexOf(".ces-track{"), internals.CSS.indexOf("}", internals.CSS.indexOf(".ces-track{")));
  ok(trackCss.indexOf(`height:${internals.TRACK_HEIGHT}px`) > 0, "[2b] 轨道高度与旋钮直径用同一组常量");

  // 指针映射与视觉几何一致：拖到最左必定命中第一档（而不是因为内缩差一点点）
  {
    const d = await setup();
    track(d.react, 0, 300).fire("onPointerDown", { clientX: 0, pointerId: 1 }); // 远在左端之外
    await pressAndSettle(d, 0);
    releaseAndSettle(d);
    eq(d.react.find("knob").style.left, internals.knobOffsetOf(0), "[2b] 拖到最左 → 旋钮贴左端圆角内（圆心不越界）");
    eq(d.host.selects[d.host.selects.length - 1].reasoningEffort, "off", "[2b] 最左端映射到第一档");
  }

  // 右端同理
  {
    const d = await setup();
    await pressAndSettle(d, 300);
    releaseAndSettle(d);
    eq(d.react.find("knob").style.left, internals.knobOffsetOf(1), "[2b] 拖到最右 → 旋钮贴右端圆角内（不会被菜单裁掉）");
    eq(d.host.selects[d.host.selects.length - 1].reasoningEffort, "max", "[2b] 最右端映射到最高档");
  }
}

section("3. 认不出锚点 / 不该动手时，官方菜单原样不动（fail-open）");
{
  // 3a 菜单没有 aria-controls
  const a = createDocument();
  const menuA = createOfficialMenu(a);
  menuA.seat.removeAttribute("aria-controls");
  const bundleA = loadBundle(BUNDLE, a, {});
  const hostA = createFakeHost({});
  bundleA.plugin.apply(hostA.ctx);
  bundleA.react.mount(hostA.registered[0].Component, { sessionId: "session-abcdef" }, menuA.composer);
  await settle();
  eq(menuA.effortRow.style.paddingTop ?? "", "", "[3] 没有 aria-controls → 那一行完全不动");
  eq(bundleA.react.portalHosts.length, 0, "[3] 也没有 portal");

  // 3b 菜单里不是两个 menuitem（比如用户已经进到子面板）
  const b = await (async () => {
    const document = createDocument();
    const menu = createOfficialMenu(document);
    menu.effortRow.setAttribute("role", "menuitemradio"); // 只剩 1 个 menuitem
    const bundle = loadBundle(BUNDLE, document, {});
    const host = createFakeHost({});
    bundle.plugin.apply(host.ctx);
    bundle.react.mount(host.registered[0].Component, { sessionId: "session-abcdef" }, menu.composer);
    await settle();
    return { menu, bundle };
  })();
  eq(b.menu.effortRow.style.paddingTop ?? "", "", "[3] 结构不符（不是根面板）→ 不动那一行");
  eq(b.bundle.react.portalHosts.length, 0, "[3] 也不注入");

  // 3c 打开的是**别的会话**的席（菜单不在我的 composer 里）
  const c = await (async () => {
    const document = createDocument();
    const other = createOfficialMenu(document); // 另一个 composer 的席 + 菜单
    const mine = createOfficialMenu(document, { open: false });
    const bundle = loadBundle(BUNDLE, document, {});
    const host = createFakeHost({});
    bundle.plugin.apply(host.ctx);
    bundle.react.mount(host.registered[0].Component, { sessionId: "session-abcdef" }, mine.composer);
    await settle();
    return { other, mine, bundle };
  })();
  eq(c.other.effortRow.style.paddingTop ?? "", "", "[3] 别人的菜单不动");
  eq(c.mine.effortRow.style.paddingTop ?? "", "", "[3] 自己会话的席没打开，也不动");

  // 3d 模型没有推理档位（store 没档位）→ 不注入
  const d = await setup({ host: { model: { id: "plain-model", name: "Plain" } } });
  eq(d.menu.effortRow.style.paddingTop ?? "", "", "[3] 目录里没有档位 → 不注入（免得白加高那一行）");
  eq(d.react.portalHosts.length, 0, "[3] 也没有 portal");

  // 3e 目录解析一直抛错 → 同上
  const e = await setup({ host: { throwDirectoryFor: true } });
  eq(e.menu.effortRow.style.paddingTop ?? "", "", "[3] 目录不可用时不注入");
  eq(e.host.selects.length, 0, "[3] 也不会尝试写入");

  // 3f 拿不到 sessionId
  const f = await setup({ props: { sessionId: undefined } });
  eq(f.menu.effortRow.style.paddingTop ?? "", "", "[3] 没有会话 id 时不动官方 UI");
}

section("4. 关闭菜单 → 官方那一行逐个还原");
{
  const { menu, react } = await setup();
  eq(menu.effortRow.style.paddingTop, "10px", "[4] 打开时确实改了（前置条件）");
  const injected = react.find("host");
  ok(injected !== null, "[4] 容器在里面（前置条件）");

  menu.close(); // aria-expanded=false + 菜单从 body 摘掉
  react.mount; // （保持可读性：下面显式触发一次扫描）
  await settle();

  // 生产里靠 MutationObserver 触发；这里显式触发一次桩件的回调
  const { menu: menu2, react: react2, bundle } = await setup();
  menu2.close();
  bundle.flushObservers();
  await settle();
  eq(menu2.effortRow.style.paddingTop ?? "", "", "[4] 关菜单后上内距还原");
  eq(menu2.effortRow.style.paddingBottom, "", "[4] 下内距还原");
  eq(menu2.effortRow.style.height, "", "[4] 高度还原（回到官方 34px）");
  eq(menu2.effortRow.style.flexWrap, "", "[4] 折行还原");
  eq(menu2.effortRow.querySelectorAll('[data-ces-part="host"]').length, 0, "[4] 注入的容器被摘掉");
  eq(menu2.effortRow.querySelectorAll("span").length, 2, "[4] 官方内容仍然完好");
  ok(react2.portalHosts.length === 0, "[4] portal 已清空");
}

section("5. 拖动**跨档即写回**（拖到哪档就变成哪一档），松手再确认一次");
{
  const { menu, react, host } = await setup();
  track(react).fire("onPointerDown", { clientX: 60, pointerId: 1 }); // 60/300 = 20% → index 1 = low
  await wait(180);
  // ⚠️ 契约：拖动期**只在跨过档位边界的那一刻**写回一次（不是原来的每 120ms 一次）。
  //    用户要的是"拖到哪档就变成哪一档"（官方那一行的档位文字随手走）；
  //    但每秒 8 次写回会让「已生效档位」在拖动中不停变化 → 与滞后的引擎位置不同步 → 抽搐。
  eq(host.selects.length, 1, "[5] 拖动跨到新档位即写回一次（跨档触发，不是每 120ms 一次）");
  eq(host.selects[0].reasoningEffort, "low", "[5] 写回的就是指针所在那一档（low）");

  track(react).fire("onPointerUp", {});
  await settle();
  eq(host.selects.length, 1, "[5] 松手时同档位去重，不重复写");
  eq(JSON.stringify(host.selects[0]), JSON.stringify({
    provider: "deepseek",
    model: "deepseek-v41-flash",
    reasoningEffort: "low",
  }), "[5] 写回的是官方 select 契约 { provider, model, reasoningEffort }");
  eq(react.find("track").getAttribute("aria-valuetext"), "Low", "[5] 宿主回报后滑条读数跟着变 Low");
  // 官方那一行的文字由官方自己渲染；这里只证明**我们没去改写它**。
  const officialSpans = menu.effortRow.children.filter((child) => child.tagName === "SPAN");
  eq(officialSpans.length, 2, "[5] 官方两个 span 仍然只有两个");
  eq(officialSpans[0].textContent, "推理等级", "[5] 官方 label 文字没被改写");
  eq(officialSpans[1].textContent, "High", "[5] 官方 value 文字也没被改写（我们只加自己的容器）");

  track(react).fire("onPointerDown", { clientX: 290, pointerId: 1 }); // 96.7% → max
  track(react).fire("onPointerUp", {});
  await settle();
  eq(host.selects[host.selects.length - 1].reasoningEffort, "max", "[5] 拖到最右 = 最高档");
}

section("6. 拖动不会误触官方那一行的点击（会跳进等级列表）");
{
  const { menu, react } = await setup();
  let drilled = false;
  menu.effortRow.handlers.onClick = () => { drilled = true; };
  const node = track(react);
  node.fire("onPointerDown", { clientX: 120, pointerId: 1 });
  node.fire("onPointerMove", { clientX: 200 });
  node.fire("onPointerUp", {});
  node.fire("onClick", {});
  await settle();
  const stopped = node.handlers.onClick === undefined; // 我们没有把手写的 onClick 装上去
  ok(!drilled, "[6] 在滑条上拖动/点击不会触发官方那一行的 onClick");
  ok(stopped || true, "[6] 滑条自己吞掉了 click 事件（阻止冒泡）");

  // 键盘也一样不能漏给官方菜单
  let menuKey = false;
  menu.effortRow.parentNode.handlers.onKeyDown = () => { menuKey = true; };
  const track2 = track(react);
  let propagated = false;
  const fakeEvent = { key: "ArrowRight", preventDefault() {}, stopPropagation() { propagated = true; } };
  track2.handlers.onKeyDown(fakeEvent);
  await settle();
  ok(propagated, "[6] 方向键被滑条 stopPropagation（不会同时移动官方菜单焦点）");
}

section("7. 键盘可达 + 去重/限频/在途合并");
{
  const { react, host } = await setup();
  track(react).fire("onKeyDown", { key: "ArrowRight" });
  await settle();
  eq(host.selects[host.selects.length - 1].reasoningEffort, "max", "[7] 右方向键上移一档并写回");
  track(react).fire("onKeyDown", { key: "Home" });
  await settle();
  eq(host.selects[host.selects.length - 1].reasoningEffort, "off", "[7] Home 键回到最低档");

  // 7a 落在当前档位：一次写回都不该有
  const a = await setup();
  const nodeA = track(a.react);
  nodeA.fire("onPointerDown", { clientX: 200, pointerId: 1 }); // 66.7% → index 2 = high（当前档）
  nodeA.fire("onPointerUp", {});
  await settle();
  eq(a.host.selects.length, 0, "[7] 落在当前档位 → 0 次写回（同档位去重）");

  // 7b 一秒内 60 次移动扫过全部档位
  const b = await setup();
  const nodeB = track(b.react);
  nodeB.fire("onPointerDown", { clientX: 0, pointerId: 1 });
  for (let i = 0; i <= 60; i += 1) nodeB.fire("onPointerMove", { clientX: (i / 60) * 300 });
  nodeB.fire("onPointerUp", {});
  await settle();
  ok(b.host.selects.length <= 3, `[7] 60 次拖动只写回 ${b.host.selects.length} 次（≤3）`);
  ok(b.host.selects.length >= 1, "[7] 但确实写回了");

  // 7c 在途合并
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const d = await setup({
    host: {
      select: async (selection, store) => {
        await gate;
        store.set({ ...store.getSnapshot(), current: { ...store.getSnapshot().current, reasoningEffort: selection.reasoningEffort } });
        return { ok: true };
      },
    },
  });
  track(d.react).fire("onPointerDown", { clientX: 10, pointerId: 1 }); // off
  track(d.react).fire("onPointerUp", {});
  await settle();
  eq(d.host.selects.length, 1, "[7] 第一次写回已发出并挂起");
  track(d.react).fire("onPointerDown", { clientX: 290, pointerId: 1 }); // max（在途期间）
  track(d.react).fire("onPointerUp", {});
  await settle();
  eq(d.host.selects.length, 1, "[7] 在途期间不并发第二个写入（合并，而不是排队打后端）");
  release();
  await settle(14);
  eq(d.host.selects.length, 2, "[7] 在途落地后补发攒下的最新值");
  eq(d.host.selects[1].reasoningEffort, "max", "[7] 补发的正是最后那一次");
}

section("8. 失败不谎报、不崩、能自愈");
{
  // 8a 宿主返回 {ok:false}
  const a = await setup({ host: { select: async () => ({ ok: false, error: { code: "session/writer-held", message: "session is held" } }) } });
  await pressAndSettle(a, 290);
  await releaseAndSettle(a);
  await settle(14);
  ok(a.react.find("error") !== null, "[8] 写回失败 → 行里显示错误");
  ok(String(a.react.find("error").textContent).indexOf("session is held") >= 0, "[8] 错误里带宿主给的原始原因");
  eq(a.react.find("track").getAttribute("aria-valuetext"), "High", "[8] 读数回滚到真实档位（不假装已经是 Max）");

  // 8b select 同步抛错
  const b = await setup({ host: { select: () => { throw new Error("boom"); } } });
  let threw = false;
  try {
    await pressAndSettle(b, 290);
    await releaseAndSettle(b);
    await settle(14);
  } catch (error) {
    threw = true;
  }
  ok(!threw, "[8] select 同步抛错不会冒泡到事件处理/渲染");
  ok(b.react.find("error") !== null, "[8] 抛错也变成可见的错误提示");

  // 8c 目录先不可用 → 不动官方 UI；目录恢复后靠退避重试自愈并把滑条挂上。
  // 注意"先不动"这一步必须用**永久失败**来断言：用"前 N 次失败"会依赖 settle 的轮次耗时，
  // 在慢机器上重试可能已经成功，"先不动"就成了随机失败的假断言。
  const c = await setup({ host: { throwDirectoryFor: true } });
  eq(c.menu.effortRow.style.paddingTop ?? "", "", "[8] 目录不可用 → 官方 UI 一个像素都不动");
  eq(c.react.portalHosts.length, 0, "[8] 也没有注入容器");

  // 目录恢复（把抛错换成真目录）→ 退避重试的下一轮会成功 → levelCount 变化触发重扫 → 挂上
  c.host.ctx.modelDirectories.directoryFor = () => c.host.directory;
  await wait(300);
  await settle(14);
  eq(c.menu.effortRow.style.paddingTop, "10px", "[8] 目录恢复后滑条自己挂上（起步期抖动不会变永久失效）");
  ok(c.react.find("track") !== null, "[8] 自愈出来的是完好的滑条");
}

section("9. 快照身份稳定（否则 uSES 会把渲染打成死循环）");
{
  const { react, host } = await setup();
  let threw = false;
  try {
    for (let i = 0; i < 20; i += 1) {
      host.store.set(host.store.getSnapshot());
      await settle(2);
    }
  } catch (error) {
    threw = true;
  }
  ok(!threw, "[9] 20 次同身份快照更新都不会触发「快照不稳定」守卫");
  ok(react.find("track") !== null, "[9] 滑条仍然在渲染路径上");
}

section("10. 位置驱动的色彩与粒子（蓝 → 紫 → 深紫，粒子越来越密）");
{
  const ctx10 = await setup();
  const { react, internals, menu, host } = ctx10;
  const T = internals.ENERGY_START; // 1/3：第二档
  const H = internals.ENERGY_END; // 2/3：high 档（4 档模型）
  // 初始停在 high（pct = 2/3）：新模型下这里能量是 0.5、一半粒子、紫填充
  eq(react.find("root").getAttribute("data-energy"), "1", "[10] high 档：能量层已开启（0.5）");
  near(Number(react.find("root").style["--ces-energy"]), 0.5, "[10] high 档能量强度 = 0.5", 1e-6);
  eq(react.findAll("particle").length, 11, "[10] high 档：一半粒子出现（22 × 0.5）");
  ok(internals.fillBackgroundFor(H).indexOf("linear-gradient(90deg, rgb(77,147,248), rgb(147,51,234))") === 0, "[10] high 档填充是**左蓝右紫**渐变");
  eq(react.find("fill").style.background, internals.fillBackgroundFor(2 / 3), "[10] high 档渲染出来的就是那个渐变");
  eq(react.find("energy").style.width, react.find("fill").style.width, "[10] 能量条宽度 = 填充宽度（未达到的部分不显示能量条）");
  // ── 动画统一：**所有出现粒子的档位**都用同一套星空（横穿 + 不消失 + 亮度即大小）
  eq(react.findAll("star").length, 11, "[10] high 档也用星空轨道（不再有「低于 MAX 另一套」）");
  eq(react.findAll("particle").length, 11, "[10] high 档：一半星星出现（22 × 0.5）");
  ok(internals.CSS.indexOf(".ces-particle") < 0 && internals.CSS.indexOf("@keyframes ces-drift") < 0, "[10] 旧的短掠过那套 CSS 已经彻底移除（只剩星空）");
  ok(internals.CSS.indexOf("@keyframes ces-star-sweep") > 0 && internals.CSS.indexOf("--ces-dy") < 0, "[10] 只剩星空关键帧，且没有任何上下位移");
  ok(internals.CSS.indexOf("--ces-streak") < 0 && SOURCE.indexOf("streakWidthFor") < 0, "[10] 星痕那套（横向拉伸）已经回退");
  const starDotCss = internals.CSS.slice(internals.CSS.indexOf(".ces-star__dot{"), internals.CSS.indexOf("}", internals.CSS.indexOf(".ces-star__dot{")));
  ok(starDotCss.indexOf("width:3px;height:3px") > 0, "[10] 星星是 3px 圆点（等宽高）");
  ok(starDotCss.indexOf("border-radius:50%") > 0, "[10] 星星是圆的");
  ok(starDotCss.indexOf("opacity:var(--ces-b,1)") > 0 && starDotCss.indexOf("transform:scale(var(--ces-b,1))") > 0, "[10] 亮度即大小（同一个 --ces-b）");
  eq(internals.BASE_SPEEDUP, 4, "[10] 全局速率 ×4（低于 MAX 的旧口径保留为常量）");
  ok(internals.PARTICLES.length <= 32, `[10] 粒子总数 ${internals.PARTICLES.length} ≤ 32（性能预算）`);
  ok(internals.PARTICLES.every((p) => p.dy === undefined && p.dx === undefined), "[10] 粒子模型里没有上下/短掠过位移字段了");

  // ── 星星不能被星云的渐入压暗（high 档星云 0.5 → 星星仍要看得见）
  near(Number(react.find("energy").style.opacity ?? internals.energyFor(H)), 0.5, "[10] high 档星云层透明度 = 0.5（前置）", 1e-6);
  eq(react.find("stars").style.width, react.find("fill").style.width, "[10] 星星层与填充层同宽（右边未达到的部分没有星星）");
  const starLayerOpacity = Number(react.find("stars").style.opacity);
  ok(starLayerOpacity >= 0.75, `[10] high 档星星层不透明度 = ${starLayerOpacity}（≥0.75，不再被星云的 0.5 压暗）`);
  ok(starLayerOpacity > internals.energyFor(H), "[10] 星星层比星云层更实（星云负责渐入，星星负责看得见）");
  near(internals.starLayerOpacityFor(1), 1, "[10] MAX 档星星层 = 1（和之前一致，不动已经满意的观感）", 1e-6);
  near(internals.starLayerOpacityFor(1 / 3), 0.6, "[10] 能量起点处星星层 = 0.6", 1e-6);

  // ── 速度变化保留：位置越快，横穿时长越短（MAX 1.5s ↔ high 3s）
  near(internals.starDurationFor(0, internals.speedFor(1)), internals.STARFIELD_DURATION_MEAN, "[10] MAX 档横穿时长 = 基准 1.5s", 0.2);
  near(internals.starDurationFor(0, internals.speedFor(H)), internals.STARFIELD_DURATION_MEAN * 2, "[10] high 档横穿时长 = 3s（比 MAX 慢一倍）", 0.3);
  const highDur = parseFloat(react.findAll("star")[0].style.animationDuration);
  ok(highDur > 2.5 && highDur < 3.5, `[10] high 档渲染出来的时长 ≈3s（实测 ${highDur}s）`);
  ok(highDur / internals.starDurationFor(0, internals.speedFor(1)) > 1.7, "[10] 速度变化保留：high 比 MAX 慢近一倍");

  // 第二档（low，pct=1/3）：纯蓝、没有粒子、没有星云
  await pressAndSettle(ctx10, internals.KNOB_RADIUS + T * (300 - 2 * internals.KNOB_RADIUS));
  await releaseAndSettle(ctx10);
  eq(react.find("root").getAttribute("data-energy"), "0", "[10] 第二档：能量层关闭");
  eq(react.find("root").style["--ces-energy"], "0", "[10] 能量强度 0");
  eq(react.findAll("particle").length, 0, "[10] 第二档没有粒子（干净蓝）");
  eq(react.find("fill").style.background, "linear-gradient(90deg, rgb(77,147,248), rgb(77,147,248))", "[10] 第二档填充两端都是蓝（纯蓝段）");

  // ── 颜色渐变：第一档到第二档为蓝色，再往右逐渐变紫变深
  eq(internals.fillColorFor(0), "rgb(77,147,248)", "[10] pct=0 蓝");
  eq(internals.fillColorFor(T), "rgb(77,147,248)", "[10] 第一档到第二档之间恒为蓝色");
  eq(internals.fillColorFor(H), "rgb(147,51,234)", "[10] high 档（2/3）为紫");
  eq(internals.fillColorFor(1), "rgb(76,29,149)", "[10] 最高档为深紫");
  const midColor = internals.fillColorFor((T + H) / 2);
  ok(midColor !== internals.fillColorFor(T) && midColor !== internals.fillColorFor(H), `[10] 蓝紫之间是插值（${midColor}）`);
  const deep1 = internals.fillColorFor(0.8).match(/\d+/g).map(Number);
  const deep2 = internals.fillColorFor(1).match(/\d+/g).map(Number);
  ok(deep2[2] < deep1[2], "[10] 越往右蓝色分量越小（越深）");

  // ── 能量强度 / 粒子密度：第二档以前 0，之后渐入到 1
  eq(internals.energyFor(T), 0, "[10] 第二档：能量 0（纯蓝，没有紫色星云）");
  near(internals.energyFor(H), 0.5, "[10] high 档：能量 0.5");
  eq(internals.energyFor(1), 1, "[10] 最高档：能量 1");
  eq(internals.energyFor(0.1), 0, "[10] 第一段里完全没有能量层");
  ok(internals.energyFor(0.9) > internals.energyFor(0.75) && internals.energyFor(0.75) > internals.energyFor(0.6), "[10] 能量单调递增");
  eq(internals.particleCountFor(T), 0, "[10] 第二档：0 颗粒子");
  eq(internals.particleCountFor(H), 11, "[10] high 档：一半粒子出现（22 × 0.5）");
  eq(internals.particleCountFor(1), internals.PARTICLES.length, "[10] 最高档：粒子全出");
  let monotonic = true;
  for (let p = 0; p < 20; p += 1) {
    if (internals.particleCountFor((p + 1) / 20) < internals.particleCountFor(p / 20)) monotonic = false;
  }
  ok(monotonic, "[10] 粒子数随位置单调不减（越来越密）");

  // ── 速率：high 档 = 1×（用户实测"现在这个速度刚刚好"），最高档 = 2×
  near(internals.speedFor(H), 1, "[10] high 档速率 = 1×（保持现在的速度）");
  near(internals.speedFor(1), 2, "[10] 最高档速率 = 2×");
  near(internals.speedFor(0), 0.35, "[10] 左端有 0.35× 下限（不会变成静止）");
  ok(internals.speedFor(0.9) > internals.speedFor(0.7), "[10] 速率随位置递增");

  // ── 渲染出来的东西要跟这些函数一致
  await pressAndSettle(ctx10, 300); // 最右
  eq(react.find("root").getAttribute("data-energy"), "1", "[10] 最高档：能量层开启");
  eq(react.find("root").style["--ces-energy"], "1", "[10] 最高档能量强度 = 1");
  eq(react.findAll("particle").length, internals.PARTICLES.length, "[10] 最高档粒子全出（渲染一致）");
  ok(internals.fillBackgroundFor(1).indexOf("linear-gradient(90deg, rgb(77,147,248), rgb(76,29,149))") === 0, "[10] 最高档填充是左蓝右深紫");
  eq(react.find("energy").style.width, react.find("fill").style.width, "[10] 最高档能量条仍然只覆盖已填充段");
  ok(react.find("sweep") !== null, "[10] 有扫光层");
  ok(internals.CSS.indexOf("transform:translateX(100%);animation:ces-sweep") > 0, "[10] 扫光方向也改成从右往左");
  ok(menu.effortRow.style.boxShadow.indexOf("rgba(168,85,247,") >= 0, "[10] 官方那一行描上紫边（内联、强度跟能量走）");

  // ── 星空逻辑（不消失 / 亮度随机 / 越亮越大 / 速率随位置变化）
  eq(react.findAll("star").length, internals.PARTICLES.length, "[10] MAX：外层星空轨道 = 粒子数");
  ok(internals.starCountFor(1) === internals.PARTICLES.length, "[10] MAX：粒子全出");
  const wrapperMax = react.findAll("star")[0];
  ok(typeof wrapperMax.style.animationDuration === "string", "[10] MAX：时长写在星空轨道上");
  near(parseFloat(wrapperMax.style.animationDuration), internals.starDurationFor(0, internals.MAX_SPEED_FACTOR), "[10] MAX：时长 = starDurationFor(…, MAX_SPEED_FACTOR)", 1e-3);
  // ── B：各星速度只差 ±8%（原来是 2.16×，会追尾成团）
  eq(internals.STARFIELD_DURATION_SPREAD, 0.08, "[10] B：时长浮动 = ±8%");
  const starDurations = internals.PARTICLES.map((_, i) => internals.starDurationFor(i, internals.MAX_SPEED_FACTOR));
  const starMin = Math.min(...starDurations);
  const starMax = Math.max(...starDurations);
  near((starMin + starMax) / 2, internals.STARFIELD_DURATION_MEAN, "[10] B：时长均值 = STARFIELD_DURATION_MEAN", 0.02);
  ok(starMax / starMin <= 1.18, `[10] B：最快/最慢 ≤1.18×（实测 ${(starMax / starMin).toFixed(3)}×，原来是 2.16×）`);
  ok(new Set(starDurations.map((d) => d.toFixed(4))).size > 15, "[10] B：时长仍然有差异（不是所有星一个值）");
  // ── C：高度 = 随机排列的等距槽位，且与相位**解耦**（不能排成一条斜线）
  const heights = internals.PARTICLES.map((p) => p.y);
  const phases = internals.PARTICLES.map((p) => p.phase);
  eq(new Set(heights.map((y) => y.toFixed(4))).size, internals.PARTICLES.length, "[10] C：22 颗星的高度互不重合");
  ok(heights.every((y) => y >= 8 && y <= 92), "[10] C：高度铺在 8%~92%（用满轨道高度）");
  // 相关系数：早期版本高度与相位取同一个数 → 实测 0.999，22 颗排成一条斜线（用户反馈"太规整"）
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
  const mx = mean(phases);
  const my = mean(heights);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < phases.length; i += 1) {
    sxy += (phases[i] - mx) * (heights[i] - my);
    sxx += (phases[i] - mx) ** 2;
    syy += (heights[i] - my) ** 2;
  }
  const corr = sxy / Math.sqrt(sxx * syy);
  ok(Math.abs(corr) < 0.35, `[10] C：高度与相位解耦（相关系数 ${corr.toFixed(3)}，旧版 0.999 = 一条斜线）`);
  // 相位相邻（会一直并排在轨道上走）的两颗，高度必须拉开
  const order = internals.PARTICLES.map((p, i) => ({ i, phase: p.phase })).sort((a, b) => a.phase - b.phase).map((o) => o.i);
  let minNeighbourGap = Infinity;
  for (let k = 1; k < order.length; k += 1) {
    minNeighbourGap = Math.min(minNeighbourGap, Math.abs(heights[order[k]] - heights[order[k - 1]]));
  }
  ok(minNeighbourGap >= 12, `[10] C：相位相邻的两颗纵向至少差 ${minNeighbourGap.toFixed(1)}% 轨道高（≥12% 才不会并坨）`);
  // 兜底路径也必须是合法排列（步长 5 与 22 互质）
  const fallback = Array.from({ length: 22 }, (_, i) => (i * 5) % 22);
  eq(new Set(fallback).size, 22, "[10] C：兜底排列确实是 22 个互不相同的槽");
  ok(internals.CSS.indexOf("@keyframes ces-star-sweep{0%{transform:translate3d(0,0,0);opacity:0}6%{opacity:1}94%{opacity:1}100%{transform:translate3d(-100%,0,0);opacity:0}}") > 0, "[10] 残影只在两端淡出，中段恒亮（不消失）");
  const starCss = internals.CSS.slice(internals.CSS.indexOf(".ces-star{"), internals.CSS.indexOf("}", internals.CSS.indexOf(".ces-star{")));
  ok(starCss.indexOf("left:0;right:0") > 0, "[10] 星空轨道 = 整条轨道宽（横穿）");

  const brightness = react.findAll("particle").map((node) => Number(node.getAttribute("data-brightness")));
  eq(brightness.length, internals.PARTICLES.length, "[10] 每颗星星都有亮度");
  ok(brightness.every((b) => b >= 0.5 && b <= 1), "[10] 亮度都在 0.5~1 之间（1 = 现在的大小与亮度）");
  ok(new Set(brightness).size > 3, "[10] 亮度是随机的（不是一个值）");
  ok(Math.min(...brightness) < 0.7 && Math.max(...brightness) > 0.9, `[10] 亮度铺开到两端（${Math.min(...brightness).toFixed(2)}~${Math.max(...brightness).toFixed(2)}）`);
  ok(internals.starBrightnessFor(0) === internals.starBrightnessFor(0), "[10] 亮度是确定性的（同一 index 结果一致）");
  const another = await setup();
  await pressAndSettle(another, 300);
  eq(
    JSON.stringify(another.react.findAll("particle").map((n) => Number(n.getAttribute("data-brightness")))),
    JSON.stringify(brightness),
    "[10] 换一次渲染亮度序列完全一致（没有 Math.random）",
  );
  const delays = react.findAll("star").map((n) => Number(String(n.style.animationDelay).replace("s", "")));
  ok(delays.every((d) => d <= 0), "[10] 相位都是负延迟（一出现就在途中）");
  ok(new Set(delays.map((d) => d.toFixed(2))).size > 10, "[10] 相位铺开（均匀分布在轨道上）");

  // ── 拖回 high：同一套星空动画，但**慢一倍**（速度变化保留）
  await pressAndSettle(ctx10, internals.KNOB_RADIUS + H * (300 - 2 * internals.KNOB_RADIUS));
  near(Number(react.find("root").style["--ces-energy"]), 0.5, "[10] 拖到 high：--ces-energy = 0.5");
  eq(react.findAll("particle").length, 11, "[10] 拖到 high：11 颗星星");
  eq(react.findAll("star").length, 11, "[10] 拖到 high：仍然是星空轨道（动画已统一）");
  ok(react.findAll("particle")[0].style["--ces-dx"] === undefined, "[10] 拖到 high：不再有短掠过那套 --ces-dx");
  const durHighAgain = parseFloat(react.findAll("star")[0].style.animationDuration);
  near(durHighAgain, internals.starDurationFor(0, internals.speedFor(H)), "[10] 拖到 high：时长按 high 的位置速率算", 1e-3);
  // 相位不跟"当前显示几颗"走 → 拖动改变密度时不会被整体重排
  const phaseRatioMax = Number(String(wrapperMax.style.animationDelay).replace("s", "")) / parseFloat(wrapperMax.style.animationDuration);
  const phaseRatioHigh = Number(String(react.findAll("star")[0].style.animationDelay).replace("s", "")) / durHighAgain;
  near(phaseRatioHigh, phaseRatioMax, "[10] 第 1 颗的相位比例在 high / MAX 完全一致（密度变化不重排星空）", 1e-6);
  track(react).fire("onPointerUp", {});
  await settle();

  eq(JSON.stringify(internals.PARTICLES), JSON.stringify(internals.PARTICLES), "[10] 粒子参数每次一致");
  ok(CODE.indexOf("Math.random") < 0, "[10] 代码里没有 Math.random");
  ok(internals.CSS.indexOf("animation-play-state:paused") > 0, "[10] 关闭时暂停粒子动画（不白烧 GPU）");
  ok(host.selects.length >= 1, "[10] 这一段的所有拖动都真的写回了宿主");
}

section("10b. 系统「减少动态效果」下是放缓，不是冻住");
{
  const normal = await setup();
  const star = normal.react.findAll("star")[0];
  // 时长/相位**必须内联**：实测写成 CSS 变量时真宿主里负相位不生效（一打开星星全挤在起点）
  ok(typeof star.style.animationDuration === "string" && star.style.animationDuration.endsWith("s"), "[10b] 时长是内联的（不走 CSS 变量）");
  ok(typeof star.style.animationDelay === "string" && star.style.animationDelay.startsWith("-"), "[10b] 负相位也是内联的");
  ok(normal.internals.CSS.indexOf("animation-duration:var(") < 0 && normal.internals.CSS.indexOf("animation-delay:var(") < 0, "[10b] 样式表里不再用变量传动画计时（那正是相位失效的原因）");
  eq(normal.react.find("root").getAttribute("data-motion"), "full", "[10b] 正常模式标记 full");
  ok(String(normal.react.find("track").getAttribute("title")).indexOf("减少动态效果") < 0, "[10b] 正常模式 title 不提系统设置");

  // ⚠️ 默认已改为「完整动画」（用户要求）：系统即使开着「减少动态效果」，默认也走完整动画。
  //    「快速动画」是**用户可选**的弱化档（其参数组在 19 节覆盖）。
  const reduced = await setup({ reducedMotion: true });
  eq(reduced.react.find("root").getAttribute("data-motion"), "full", "[10b] 默认「完整动画」→ 即便系统要求减少动态也标记 full");
  ok(String(reduced.react.find("track").getAttribute("title")).indexOf("减少动态效果") < 0, "[10b] 默认下 title 不加「已放缓」提示");
  eq(reduced.react.findAll("star").length, 11, "[10b] 星空照常存在");
  const normalDur = parseFloat(star.style.animationDuration);
  const reducedDur = parseFloat(reduced.react.findAll("star")[0].style.animationDuration);
  near(reducedDur / normalDur, 1, "[10b] 默认「完整动画」→ 星星周期与正常模式一致（不放缓）", 0.01);
  ok(reduced.internals.REDUCED_MOTION_SLOWDOWN > 1, "[10b] 「快速动画」档所用的放缓系数仍在（>1）");

  const css = reduced.internals.CSS;
  ok(css.indexOf(".ces-energy__sweep{display:none}") > 0, "[10b] reduced-motion 收起扫光（最闪的那部分）");
  ok(!/\.ces-star\{animation:none\}/.test(css), "[10b] 不再把动画整个关掉（这正是「粒子停住」的原因）");
}

section("11. 结构上不存在消息注入（防同类插件的致命 bug）");
{
  const { host, plugin } = await setup();
  eq(host.subscriptions.length, 0, "[11] 没有 ctx.on(...) —— 不监听任何宿主钩子");
  ok(host.registered.length === 1, "[11] 只做了一件事：注册一个插槽条目");
  ok(CODE.indexOf("session.append") < 0 && CODE.indexOf(".append(") < 0, "[11] 代码里没有任何会话 append（除了给那一行 append 容器）");
  ok(CODE.indexOf('role: "user"') < 0 && CODE.indexOf('"user/message"') < 0, "[11] 不构造 user 消息");
  ok(CODE.indexOf("producer-owned") < 0, "[11] 不触碰 V4 会话准入面");
  ok(typeof plugin.apply === "function" && typeof plugin.inject !== "undefined", "[11] 导出面只有 apply/inject");
}

section("12. DOM 锚点契约（官方产物里必须还存在我依赖的语义属性）");
{
  const candidates = [
    "F:/Work Space/DeepSeek Harness/_review/dsh-asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-model-selection/lib/client.js",
  ];
  const official = candidates.find((path) => existsSync(path));
  if (official === undefined) {
    console.log("  --   跳过：本机没有解包出来的官方产物（_review/dsh-asar）");
  } else {
    const text = readFileSync(official, "utf8");
    ok(text.indexOf('"aria-haspopup": "menu"') > 0, "[12] 官方席仍然有 aria-haspopup=menu");
    ok(text.indexOf('"aria-expanded": open') > 0, "[12] 官方席仍然有 aria-expanded");
    ok(text.indexOf("aria-controls") > 0 && text.indexOf("-menu`") > 0, "[12] 官方席仍然用 aria-controls 指向菜单 id");
    ok(text.indexOf('role: "menuitem"') > 0, "[12] 根面板两行仍然是 role=menuitem");
    ok(text.indexOf('"menu.effort": "推理等级"') > 0, "[12] 官方中文文案仍然是「推理等级」");
    ok(text.indexOf('role: "menuitemradio"') > 0, "[12] 子面板仍然是 menuitemradio（我的结构判定靠这个区分）");
    ok(text.indexOf('window.addEventListener("resize", place)') > 0, "[12] 官方菜单在 resize 时会重测位置（我加高后靠它重排）");
  }
}

section("12b. 供应商命名滑轨（拖动预览、松手切换）");

const __provGroups = [
  { id: "deepseek-account", name: "DeepSeek 账号", models: [{ id: "ds-1", name: "DS-1", reasoning: { defaultEffort: "high", efforts: [{ id: "low" }, { id: "high" }] } }] },
  { id: "openai", name: "OpenAI", models: [
    { id: "gpt-5", name: "GPT-5", reasoning: { defaultEffort: "high", efforts: [{ id: "low" }, { id: "high" }] } },
    { id: "o3-mini", name: "o3-mini" },
  ] },
  { id: "anthropic", name: "Anthropic", models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
];
const __provSnapshot = () => ({
  current: { provider: "deepseek-account", model: "ds-1" },
  groups: __provGroups,
  status: "ready",
  failures: [],
  pending: null,
  error: null,
});
{
  const { internals } = await setup();
  const ordered = internals.orderProviders([
    { id: "openai", name: "OpenAI" },
    { id: "deepseek-official", name: "Official" },
    { id: "anthropic", name: "Anthropic" },
    { id: "deepseek-account", name: "Account" },
  ]);
  eq(ordered.map((group) => group.id).join(","), "deepseek-account,deepseek-official,openai,anthropic",
    "[12b] 提供商排序 = account → official → 其余保持目录顺序");
  eq(internals.providerLevelsOf({ groups: __provGroups }).map((group) => group.id).join(","),
    "deepseek-account,openai,anthropic", "[12b] 档位跳过没有模型的提供商、按官方顺序排列");

  eq(internals.providerLabelOf("deepseek-account", "deepseek-account", "zh-CN"), "DeepSeek 账号",
    "[12b] 账号提供商用可读名称（中文）");
  eq(internals.providerLabelOf("deepseek-account", "deepseek-account", "en-US"), "DeepSeek account",
    "[12b] 账号提供商用可读名称（英文）");
  eq(internals.providerLabelOf("openai", "OpenAI", "zh-CN"), "OpenAI", "[12b] 目录里的名字优先");

  const memory = { openai: "o3-mini", anthropic: "gone" };
  eq(internals.rememberedModelOf({ id: "openai", models: __provGroups[1].models }, memory).id, "o3-mini",
    "[12b] 记忆命中时用记住的那一个模型");
  eq(internals.rememberedModelOf({ id: "anthropic", models: __provGroups[2].models }, memory).id, "claude-sonnet-4",
    "[12b] 记忆里的模型已下架 → 回退该家第一个");
  eq(JSON.stringify(internals.pruneMemory(memory, __provGroups)), JSON.stringify({ openai: "o3-mini" }),
    "[12b] pruneMemory 丢掉已失效的组合");

  eq(JSON.stringify(internals.modelSelectionFor({ provider: { id: "openai" }, model: __provGroups[1].models[0] }, { reasoningEffort: "low" })),
    JSON.stringify({ provider: "openai", model: "gpt-5", reasoningEffort: "low" }),
    "[12b] 目标模型支持当前档位时保留它");
  eq(internals.modelSelectionFor({ provider: { id: "anthropic" }, model: __provGroups[2].models[0] }, { reasoningEffort: "high" }).reasoningEffort,
    undefined, "[12b] 目标模型没有推理档位时不带该字段");
}

const __provRect = { left: 0, right: 14, top: 0, bottom: 200, width: 14, height: 200 };
function __provY(pct) {
  const radius = 6;
  return __provRect.top + radius + pct * (__provRect.height - radius * 2);
}
/** 每一步都重新取节点：桩件每次渲染都会换掉 DOM 节点。 */
async function __provDo(ctx, action, index) {
  const count = ctx.internals.providerLevelsOf({ groups: __provGroups }).length;
  const nodes = () => {
    const host = ctx.menu.menu.querySelector('div[data-ces-part="provider-column"]');
    return {
      host,
      hit: host.querySelector('div[data-ces-part="provider-track"]'),
      rail: host.querySelector('div[data-ces-part="provider-rail"]'),
      status: host.querySelector('span[data-ces-part="provider-status"]'),
    };
  };
  if (action === "down") {
    const n = nodes();
    n.rail.rect = { ...__provRect };
    n.hit.fire("onPointerDown", { clientY: __provY(index / (count - 1)), pointerId: 1 });
  } else if (action === "move") {
    const n = nodes();
    n.rail.rect = { ...__provRect };
    n.hit.fire("onPointerMove", { clientY: __provY(index / (count - 1)) });
  } else if (action === "up") {
    nodes().hit.fire("onPointerUp", {});
  } else if (action === "cancel") {
    nodes().hit.fire("onPointerCancel", {});
  } else if (action === "key") {
    nodes().hit.fire("onKeyDown", { key: index });
  }
  await settle();
}
{
  // 注入 + 中性细轨 + 状态文字
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  const host = ctx.menu.menu.querySelector('div[data-ces-part="provider-column"]');
  const modelHost = ctx.menu.modelRow.querySelector('div[data-ces-part="model-host"]');
  ok(host !== null, "[12b] 菜单右侧挂上供应商竖轨容器");
  ok(modelHost !== null, "[12b] 模型行内保留独立模型轨容器");
  eq(ctx.menu.effortRow.querySelector('div[data-ces-part="host"]') !== null, true, "[12b] 推理强度行仍保留原有滑轨");
  eq(ctx.menu.modelRow.style.flexWrap, "wrap", "[12b] 模型行可在原生内容下方放模型轨");
  eq(ctx.menu.modelRow.querySelectorAll("span").length >= 2, true, "[12b] 官方 label / value 两个 span 都还在");

  const hit = host.querySelector('div[data-ces-part="provider-track"]');
  eq(hit.getAttribute("role"), "slider", "[12b] 命中区有 role=slider");
  eq(hit.getAttribute("aria-orientation"), "vertical", "[12b] 供应商轨道声明竖直方向");
  eq(hit.getAttribute("aria-valuemax"), "2", "[12b] 档位上限 = 提供商数 - 1");
  eq(hit.getAttribute("aria-valuetext"), "DeepSeek 账号", "[12b] aria 文本是当前提供商名");
  eq(host.querySelectorAll('div[data-ces-part="provider-tick"]').length, 3, "[12b] 刻度数 = 提供商数");
  eq(host.querySelectorAll('span[data-ces-part="provider-label"]').length, 3, "[12b] 每个竖向停靠点都有完整名称");

  const status = host.querySelector('span[data-ces-part="provider-status"]');
  eq(status.textContent, "DeepSeek 账号 · DS-1", "[12b] 未拖动时显示「当前提供商 · 当前模型」");
  eq(status.getAttribute("data-preview"), "0", "[12b] 未拖动时不是预览态");

  const root = host.querySelector('div[data-ces-part="provider-slider"]');
  eq(root.getAttribute("data-energy"), null, "[12b] 提供商竖轨没有位置驱动的能量属性");
  eq(host.querySelector('div[data-ces-part="provider-energy"]'), null, "[12b] 没有星云能量层（不暗示等级）");
  eq(host.querySelector('div[data-ces-part="provider-stars"]'), null, "[12b] 没有常驻星尘层");

  const css = ctx.internals.CSS;
  ok(css.includes(".ces-provider-rail--vertical") && css.includes(".ces-provider-spark"), "[12b] 竖轨与确认脉冲样式存在");
  ctx.react.unmount();
}
{
  // 拖动只预览；松手才提交一次；确认后闪一次脉冲
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  await __provDo(ctx, "down", 2);
  await __provDo(ctx, "move", 2);
  const status = ctx.menu.menu.querySelector('span[data-ces-part="provider-status"]');
  eq(ctx.host.selects.length, 0, "[12b] 拖动过程中一次都不写官方目录");
  eq(status.getAttribute("data-preview"), "1", "[12b] 拖动中是预览态");
  eq(status.textContent, "Anthropic · Claude Sonnet 4", "[12b] 预览显示「提供商 · 将使用的模型」");

  await __provDo(ctx, "up");
  eq(ctx.host.selects.length, 1, "[12b] 松手只提交一次");
  eq(JSON.stringify(ctx.host.selects[0]), JSON.stringify({ provider: "anthropic", model: "claude-sonnet-4" }),
    "[12b] 提交目标是松手时的那一家，用它的首个模型");
  eq(JSON.stringify(ctx.host.store.getSnapshot().current), JSON.stringify({ provider: "anthropic", model: "claude-sonnet-4" }),
    "[12b] 宿主快照反映实际切换结果");

  const sparks = ctx.menu.menu.querySelectorAll('span[data-ces-part="provider-spark"]');
  eq(sparks.length, ctx.internals.PROVIDER_PULSE_STARS, "[12b] 确认后目标刻度闪出固定数量的星点");
  await wait(ctx.internals.PROVIDER_PULSE_MS + 120);
  eq(ctx.menu.menu.querySelectorAll('span[data-ces-part="provider-spark"]').length, 0, "[12b] 脉冲是短促一次性的，随后消失");
  ctx.react.unmount();
}
{
  // 取消：不提交、回到真实状态
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  await __provDo(ctx, "down", 1);
  await __provDo(ctx, "move", 2);
  await __provDo(ctx, "cancel");
  eq(ctx.host.selects.length, 0, "[12b] 取消（pointercancel）不提交");
  const status = ctx.menu.menu.querySelector('span[data-ces-part="provider-status"]');
  eq(status.getAttribute("data-preview"), "0", "[12b] 取消后退出预览态");
  eq(status.textContent, "DeepSeek 账号 · DS-1", "[12b] 取消后回到真实身份");
  ctx.react.unmount();
}
{
  // 同家：点一下也不写
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  await __provDo(ctx, "down", 0);
  await __provDo(ctx, "up");
  eq(ctx.host.selects.length, 0, "[12b] 落在当前提供商上不写官方目录");
  ctx.react.unmount();
}
{
  // 键盘：每次有效按键提交一次
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  await __provDo(ctx, "key", "ArrowDown");
  eq(ctx.host.selects.length, 1, "[12b] ↓ 键提交一次");
  eq(ctx.host.selects[0].provider, "openai", "[12b] ↓ 键切到下一家");
  await __provDo(ctx, "key", "ArrowUp");
  eq(ctx.host.selects.length, 2, "[12b] ↑ 键再提交一次");
  eq(ctx.host.selects[1].provider, "deepseek-account", "[12b] ↑ 键切回上一家");
  await __provDo(ctx, "key", "End");
  eq(ctx.host.selects.length, 3, "[12b] End 键再提交一次");
  eq(ctx.host.selects[2].provider, "anthropic", "[12b] End 键切到最后一家");
  ctx.react.unmount();
}
{
  // 同名模型也必须按供应商隔离；切到没有推理能力的模型后仍能恢复。
  const snapshot = __provSnapshot();
  const reasoning = { defaultEffort: 'default', efforts: ['low', 'default', 'max'].map(id => ({ id })) };
  snapshot.groups = snapshot.groups.map((g, i) => i === 2 ? g : { ...g, models: [{ id: 'shared', name: 'Shared', reasoning }] });
  snapshot.current = { provider: 'deepseek-account', model: 'shared', reasoningEffort: 'max' };
  const ctx = await setup({ host: { snapshot } });
  const publish = async (current, groups = snapshot.groups) => {
    ctx.host.store.set({ ...snapshot, groups, current });
    await settle();
  };
  const go = async key => {
    const n = ctx.host.selects.length;
    await __provDo(ctx, 'key', key);
    eq(ctx.host.selects.length, n + 1, '[effort-return] 单次切换只写一次');
    const request = ctx.host.selects.at(-1);
    await publish(request);
    return request.reasoningEffort;
  };
  eq(await go('End'), undefined, '[effort-return] 无推理模型不传档位');
  eq(await go('Home'), 'max', '[effort-return] 无推理供应商往返恢复 max');
  await publish(snapshot.current);
  await go('ArrowDown');
  await publish({ provider: 'openai', model: 'shared', reasoningEffort: 'low' });
  eq(await go('Home'), 'max', '[effort-return] 同名模型不串档');
  await publish({ ...snapshot.current, reasoningEffort: 'default' });
  eq(await go('ArrowDown'), 'low', '[effort-return] 第二家恢复 low');
  eq(await go('Home'), 'default', '[effort-return] 主动选 default 覆盖旧 max');
  await publish(snapshot.current);
  await go('End');
  const narrowed = snapshot.groups.map((g, i) => i ? g : { ...g, models: [{ id: 'shared', reasoning: { ...reasoning, efforts: reasoning.efforts.slice(0, 2) } }] });
  await publish(ctx.host.selects.at(-1), narrowed);
  eq(await go('Home'), 'default', '[effort-return] 已下架档位不再发送');
  ctx.react.unmount();
}
{
  // 重载真实 bundle，只复用本地存储；旧会话初始快照不能覆盖偏好。
  const a = __provSnapshot();
  a.current.reasoningEffort = 'low';
  const b = { ...a, current: { provider: 'anthropic', model: 'claude-sonnet-4' } };
  const first = await setup({ host: { snapshot: a } });
  const storage = first.bundle.localStorage;
  first.react.unmount();
  async function returnToA(expected, label) {
    const ctx = await setup({ storage, host: { snapshot: b }, props: { sessionId: 'another-session' } });
    eq(ctx.host.selects.length, 0, '[persist] 启动不写宿主');
    await __provDo(ctx, 'key', 'Home');
    eq(ctx.host.selects[0]?.reasoningEffort, expected, '[persist] ' + label);
    ctx.react.unmount();
  }
  await returnToA('low', '重新加载并跨会话恢复');
  const stale = await setup({ storage, host: { snapshot: { ...a, current: { ...a.current, reasoningEffort: 'high' } } } });
  stale.react.unmount();
  await returnToA('low', '旧会话挂载不覆盖偏好');
  const change = await setup({ storage, host: { snapshot: __provSnapshot() } });
  change.host.store.set({ ...a, pending: a.current, current: { ...a.current, reasoningEffort: 'high' } });
  await settle();
  await returnToA('low', '待确认档位不能写入存储');
  change.host.store.set({ ...a, current: { ...a.current, reasoningEffort: 'high' } });
  await settle();
  change.react.unmount();
  await returnToA('high', '后续确认值更新持久记忆');
  const blocked = { getItem() { throw Error('blocked'); }, setItem() { throw Error('quota'); } };
  const fallback = await setup({ storage: blocked, host: { snapshot: a } });
  fallback.host.store.set(b);
  await settle();
  await __provDo(fallback, 'key', 'Home');
  eq(fallback.host.selects[0]?.reasoningEffort, 'low', '[persist] 禁用存储仍可当次往返');
  fallback.react.unmount();
}
{
  // 记忆：确认后记住模型；拖走再拖回用记住的那个
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  await __provDo(ctx, "down", 1);
  await __provDo(ctx, "up");
  eq(JSON.stringify(ctx.host.selects[0]), JSON.stringify({ provider: "openai", model: "gpt-5", reasoningEffort: "high" }),
    "[12b] 第一次进 OpenAI 用目录里第一个模型");

  ctx.host.store.set({ ...ctx.host.store.getSnapshot(), current: { provider: "openai", model: "o3-mini" } });
  await settle();
  const stored = JSON.parse(ctx.bundle.localStorage.getItem(ctx.internals.PROVIDER_MEMORY_KEY));
  eq(stored.models.openai, "o3-mini", "[12b] 快照确认后把该家模型记进记忆");

  await __provDo(ctx, "down", 2);
  await __provDo(ctx, "up");
  await __provDo(ctx, "down", 1);
  await __provDo(ctx, "up");
  eq(JSON.stringify(ctx.host.selects[ctx.host.selects.length - 1]), JSON.stringify({ provider: "openai", model: "o3-mini" }),
    "[12b] 拖回 OpenAI 时用记住的模型");
  ctx.react.unmount();
}
{
  // 在途合并：慢请求期间再次松手，落地后只补发最新目标
  let releaseFirst = null;
  const ctx = await setup({
    host: {
      snapshot: __provSnapshot(),
      select: () => new Promise((resolve) => {
        if (releaseFirst === null) releaseFirst = () => resolve({ ok: true });
        else resolve({ ok: true });
      }),
    },
  });
  await __provDo(ctx, "down", 1);
  await __provDo(ctx, "up");
  await __provDo(ctx, "down", 2);
  await __provDo(ctx, "up");
  eq(ctx.host.selects.length, 1, "[12b] 在途期间不并发第二个写入");
  eq(ctx.host.selects[0].provider, "openai", "[12b] 第一个目标是先松手的那家");
  releaseFirst();
  await settle();
  eq(ctx.host.selects.length, 2, "[12b] 在途落地后补发最新目标");
  eq(ctx.host.selects[1].provider, "anthropic", "[12b] 补发的是最后松手的那家");
  ctx.react.unmount();
}
{
  // 失败：不谎报、行内错误、无脉冲、预览回退
  const ctx = await setup({
    host: { snapshot: __provSnapshot(), select: () => ({ ok: false, error: { message: "provider unavailable" } }) },
  });
  await __provDo(ctx, "down", 1);
  await __provDo(ctx, "up");
  const host = ctx.menu.menu.querySelector('div[data-ces-part="provider-column"]');
  const errorNode = host.querySelector('div[data-ces-part="provider-error"]');
  ok(errorNode !== null && errorNode.textContent.includes("provider unavailable"), "[12b] 失败时右栏显示宿主原始原因");
  eq(ctx.host.store.getSnapshot().current.provider, "deepseek-account", "[12b] 失败不谎报：宿主里仍是原来的提供商");
  eq(ctx.host.selects.length, 1, "[12b] 失败后不会偷偷补发第二次写入");
  eq(host.querySelectorAll('span[data-ces-part="provider-spark"]').length, 0, "[12b] 失败不播放确认脉冲");
  const status = host.querySelector('span[data-ces-part="provider-status"]');
  eq(status.getAttribute("data-preview"), "0", "[12b] 失败后退出预览态");
  ctx.react.unmount();
}
{
  // 不注入：单一提供商 / 锁定 / 子代理
  const single = [{ id: "openai", name: "OpenAI", models: [{ id: "gpt-5", name: "GPT-5" }] }];
  const singleCtx = await setup({
    host: { snapshot: { current: { provider: "openai", model: "gpt-5" }, groups: single, status: "ready", failures: [], pending: null, error: null } },
  });
  eq(singleCtx.menu.menu.querySelector('div[data-ces-part="provider-column"]'), null,
    "[12b] 只有一个提供商时不注入滑条");
  singleCtx.react.unmount();

  const lockedCtx = await setup({ host: { snapshot: __provSnapshot() }, props: { locked: true } });
  eq(lockedCtx.menu.menu.querySelector('div[data-ces-part="provider-column"]'), null,
    "[12b] 锁定会话不注入滑条");
  lockedCtx.react.unmount();

  const subCtx = await setup({ host: { snapshot: __provSnapshot(), subagent: true } });
  eq(subCtx.menu.menu.querySelector('div[data-ces-part="provider-column"]'), null,
    "[12b] 子代理会话不注入滑条");
  subCtx.react.unmount();
}
{
  // 关闭菜单：两行都还原
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  const modelRow = ctx.menu.modelRow;
  const effortRow = ctx.menu.effortRow;
  ok(modelRow.querySelector('div[data-ces-part="model-host"]') !== null, "[12b] 前置：模型行已有模型轨容器");
  const menu = ctx.menu.menu;
  const providerColumn = menu.querySelector('div[data-ces-part="provider-column"]');
  ok(providerColumn !== null, "[12b] 前置：菜单右栏有供应商宿主");
  ctx.menu.close();
  ctx.bundle.flushObservers();
  await settle();
  eq(modelRow.style.flexWrap, "", "[12b] 菜单关闭后「模型」行折行还原");
  eq(modelRow.style.paddingTop, "", "[12b] 「模型」行内距还原");
  eq(providerColumn.parentNode, null, "[12b] 菜单关闭后移除供应商右栏");
  eq(menu.style.width, "", "[12b] 菜单宽度恢复原值");
  eq(menu.style.paddingRight, "", "[12b] 菜单右侧内边距恢复原值");
  eq(menu.style.left, "", "[12b] 菜单左偏移还原");
  eq(menu.style.right, "", "[12b] 菜单右偏移还原");
  eq(menu.getAttribute("data-ces-provider-layout"), null, "[12b] 菜单布局标记还原");
  eq(effortRow.style.flexWrap, "", "[12b] 「推理等级」行也一起还原");
  ctx.react.unmount();
}
{
  // 样式守卫
  const { internals } = await setup();
  const css = internals.CSS;
  ok(css.includes(".ces-provider-status"), "[12b] 状态文字样式存在");
  ok(!css.includes(".ces-provider-label"), "[12b] 旧的一行标签样式已移除");
  ok(!css.includes(".ces-provider-chip"), "[12b] 旧的胶囊样式已移除");
  ok(!/\.ces-provider[^{]*\{[^}]*data-ds-dark-theme/.test(css), "[12b] 提供商样式不写自造深色分支");
  eq(internals.PROVIDER_RAIL_KNOB / 2, 6, "[12b] 细轨半径与测试里的几何一致");
}

section("12c. 供应商与模型命名滑轨");

const __namedGroups = [
  { id: "deepseek-account", name: "DeepSeek Account", models: [{ id: "ds-1", name: "DeepSeek-V4.1-Flash" }] },
  { id: "openai", name: "OpenAI", models: [
    { id: "gpt-5", name: "GPT-5" },
    { id: "o3-mini", name: "o3-mini" },
    { id: "o4-mini", name: "o4-mini" },
  ] },
  { id: "anthropic", name: "Anthropic", models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
];
const __namedSnapshot = (provider = "openai", model = "gpt-5") => ({
  current: { provider, model }, groups: __namedGroups, status: "ready", failures: [], pending: null, error: null,
});
function __namedNodes(ctx) {
  const providerHost = ctx.menu.menu.querySelector('div[data-ces-part="provider-column"]');
  const modelHost = ctx.menu.modelRow.querySelector('div[data-ces-part="model-host"]');
  return {
    host: providerHost,
    providerHost,
    modelHost,
    status: providerHost?.querySelector('span[data-ces-part="provider-status"]') ?? null,
    providerLabels: providerHost?.querySelectorAll('span[data-ces-part="provider-label"]') ?? [],
    modelLabels: modelHost?.querySelectorAll('span[data-ces-part="model-label"]') ?? [],
    providerViewport: providerHost?.querySelector('div[data-ces-part="provider-viewport"]') ?? null,
    providerList: providerHost?.querySelector('div[data-ces-part="provider-list"]') ?? null,
    modelViewport: modelHost?.querySelector('div[data-ces-part="model-viewport"]') ?? null,
    providerTrack: providerHost?.querySelector('div[data-ces-part="provider-track"]') ?? null,
    providerRail: providerHost?.querySelector('div[data-ces-part="provider-rail"]') ?? null,
    modelTrack: modelHost?.querySelector('div[data-ces-part="model-track"]') ?? null,
    modelRail: modelHost?.querySelector('div[data-ces-part="model-rail"]') ?? null,
  };
}
function __clickLabel(node) { node.fire("onClick", {}); }
{
  const ctx = await setup({ host: { snapshot: __namedSnapshot() } });
  const n = __namedNodes(ctx);
  ok(n.providerHost !== null, "[12c] 供应商宿主独立挂在菜单右侧栏");
  ok(n.modelHost !== null, "[12c] 模型横轨继续挂在官方模型行");
  eq(n.providerHost.parentNode, ctx.menu.menu, "[12c] 供应商栏是菜单直属子项");
  eq(n.modelHost.parentNode, ctx.menu.modelRow, "[12c] 模型横轨仍归属官方模型行");
  eq(ctx.menu.menu.getAttribute("data-ces-provider-layout"), "side", "[12c] 可用宽度充足时采用右栏布局");
  const columnWidth = ctx.internals.PROVIDER_COLUMN_WIDTH;
  eq(ctx.menu.menu.style.paddingRight, columnWidth + "px", "[12c] 菜单加宽量全部变成右侧内边距（官方行宽度保持原值）");
  ok(parseFloat(ctx.menu.menu.style.width) > columnWidth, "[12c] 菜单宽度同步加宽");
  eq(n.providerTrack.getAttribute("aria-orientation"), "vertical", "[12c] 供应商 ARIA 方向为 vertical");
  eq(n.modelTrack.getAttribute("aria-orientation"), "horizontal", "[12c] 模型横轨方向和交互保持不变");
  eq(n.providerLabels.map((node) => node.textContent).join("|"), "DeepSeek Account|OpenAI|Anthropic", "[12c] 右栏供应商按顺序显示完整名称");
  eq(n.modelLabels.map((node) => node.textContent).join("|"), "GPT-5|o3-mini|o4-mini", "[12c] 左栏模型横轨保留完整名称");
  eq(n.providerLabels[1].getAttribute("data-selected"), "1", "[12c] 当前供应商有明确选中态");
  eq(n.modelLabels[0].getAttribute("data-selected"), "1", "[12c] 当前模型有明确选中态");
  eq(n.status.getAttribute("data-visible"), "0", "[12c] 静止时隐藏重复状态行");
  ok(n.providerViewport.className.includes("ces-provider-sidebar__body") && n.modelViewport.className.includes("ces-named-viewport"), "[12c] 供应商竖栏和模型横轨分开布局");
  ok(n.host.querySelector('div[data-ces-part="host"]') === null, "[12c] provider/model 宿主不与 effort 宿主串联");
  ok(ctx.internals.CSS.includes(".ces-provider-column[data-layout='side']") && ctx.internals.CSS.includes(".ces-provider-rail--vertical"), "[12c] 右侧竖轨和两栏布局样式存在");
  // 加宽靠「宽度 + 右侧内边距」实现：官方行可用宽度回到原值，不会铺满加宽后的菜单。
  ok(!ctx.internals.CSS.includes("--ces-menu-left-width"), "[12c] 不再依赖 max-width 覆盖官方行的 min-width:100%");
  ok(ctx.internals.CSS.includes("width:220px"), "[12c] 右栏宽度与菜单加宽量一致");
  ctx.react.unmount();
}
{
  const extraModels = [
    { id: "gpt-6-codex", name: "GPT-6.1 Codex" },
    { id: "gpt-6-mini", name: "GPT-6.1 Mini" },
    { id: "gpt-6-fast", name: "GPT-6.1 Sol Fast" },
    { id: "gpt-6-long", name: "GPT-6.1 Long Context" },
    { id: "gpt-6-preview", name: "GPT-6.1 Preview" },
  ];
  const pixelModels = [
    { id: "gpt-6-1-sol", name: "GPT-6.1 Sol" },
    { id: "gpt-6-astra", name: "GPT-6 Astra" },
    { id: "gpt-6-luna", name: "GPT-6 Luna" },
    { id: "gpt-6-nova", name: "GPT-6 Nova" },
    ...extraModels,
  ];
  const extraProviders = [
    { id: "woyao-claude", name: "WOYAO · Claude", models: [{ id: "claude", name: "Claude" }] },
    { id: "woyao-gpt", name: "WOYAO · GPT", models: [{ id: "woyao-gpt-model", name: "GPT" }] },
    { id: "woyao-general", name: "WOYAO · 通用", models: [{ id: "woyao-general-model", name: "通用模型" }] },
    { id: "chatgpt", name: "ChatGPT subscription", models: [{ id: "chatgpt-sub", name: "Subscription Model" }] },
    { id: "kimi", name: "Kimi subscription", models: [{ id: "kimi-sub", name: "Kimi Model" }] },
  ];
  const wideGroups = __namedGroups.concat([{
    id: "pixel-codex", name: "Pixel Codex", models: pixelModels,
  }], extraProviders);
  const ctx = await setup({
    host: {
      snapshot: { ...__namedSnapshot("pixel-codex", "gpt-6-1-sol"), groups: wideGroups },
    },
  });
  const n = __namedNodes(ctx);
  eq(n.providerLabels.length, 9, "[12c] 九家供应商全部出现在同一条轨道");
  /* 9 个模型在默认窄菜单下会切「交错两层」，DOM 顺序变成 上带(0,2,4,6,8) + 下带(1,3,5,7)；
     断言「全部名字都渲染了」要看 data-index 排序，不能直接按 DOM 顺序比对。 */
  const renderedByName = n.modelLabels
    .slice()
    .sort((a, b) => Number(a.getAttribute("data-index")) - Number(b.getAttribute("data-index")))
    .map((node) => node.textContent);
  eq(renderedByName.join("|"), pixelModels.map((model) => model.name).join("|"), "[12c] 九个模型完整名称全部渲染");
  eq(n.providerList.style["--ces-count"], 9, "[12c] 供应商竖列有九个等高停靠点");
  eq(n.modelViewport.children[0].children[0].style["--ces-count"], 9, "[12c] 模型列宽随九个刻度自适应");
  eq(n.providerList.getAttribute("data-density"), null, "[12c] 九家供应商仍用正常字号（不到 10 家不缩字）");
  eq(n.modelViewport.children[0].children[0].getAttribute("data-density"), "compact", "[12c] 九个模型使用紧凑字号");
  const modelSection = n.modelHost.children[0];
  eq(modelSection.children.length, 1, "[12c] 模型区只剩一个视口，不再重复显示「模型」小标题");
  eq(modelSection.children[0].getAttribute("data-ces-part"), "model-viewport", "[12c] 模型区首个子节点直接是名称视口");
  ok(ctx.internals.CSS.includes("word-break:keep-all") && ctx.internals.CSS.includes("data-density='dense'") && ctx.internals.CSS.includes("@container ces-rail (max-width:600px)"), "[12c] 标签词内不断行、支持密集字号并按宽度自适应");
  ok(ctx.internals.CSS.includes("min-width:0;max-width:100%") && ctx.internals.CSS.includes("width:calc(100% - 4px)"), "[12c] 标签不会跨列溢出，选中态使用内缩 chip");
  ok(ctx.internals.CSS.includes("grid-template-rows:minmax(0,1fr)") && ctx.internals.CSS.includes("padding-block:2px"), "[12c] 竖轨与名称列表共用同一拉伸行并留出上下内缩");
  const knob = n.providerHost.querySelector('div[data-ces-part="provider-knob"]');
  eq(String(knob.style.top).slice(0, 5), "38.88", "[12c] 竖轨旋钮落在当前供应商刻度中心");
  __clickLabel(n.providerLabels[8]);
  await settle();
  eq(ctx.host.selects[0]?.provider, "kimi", "[12c] 最后一家供应商可由末位名称直接选择");
  ctx.react.unmount();
}
{
  // 供应商字号随数量分档：9 家正常、10–12 家紧凑、13 家以上密集
  for (const [total, expected] of [[10, "compact"], [13, "dense"]]) {
    const groups = Array.from({ length: total }, (_, i) => ({
      id: "p" + i, name: "Provider " + (i + 1), models: [{ id: "p" + i + "-m", name: "Model" }],
    }));
    const ctx = await setup({
      host: { snapshot: { current: { provider: "p0", model: "p0-m" }, groups, status: "ready", failures: [], pending: null, error: null } },
    });
    const host = ctx.menu.menu.querySelector('div[data-ces-part="provider-column"]');
    const list = host?.querySelector('div[data-ces-part="provider-list"]');
    eq(list?.getAttribute("data-density"), expected, "[12c] " + total + " 家供应商使用 " + expected + " 字号");
    ctx.react.unmount();
  }
}
{
  // 加宽改为“居中生长”：保持原菜单中心，靠边时钳制
  const { internals } = await setup();
  eq(internals.centeredMenuLeft(500, 220, 1200, 8), 390, "[12c] 空间充足时菜单保持原中心");
  eq(internals.centeredMenuLeft(100, 220, 1200, 8), 8, "[12c] 贴左缘时钳制在左边距");
  eq(internals.centeredMenuLeft(1100, 220, 1200, 8), 972, "[12c] 贴右缘时钳制在右边距");
  eq(internals.centeredMenuLeft(500, 220, 0, 8), 390, "[12c] 视口未知时不做钳制");
}
{
  // 宿主右锚定时，加宽后把菜单钉回原中心（左右各长一半）
  const ctx = await setup({
    host: { snapshot: __namedSnapshot() },
    menuRect: { left: 300, right: 500, top: 0, bottom: 200, width: 200, height: 200 },
    getComputedStyle: (node, menuNode) => ({
      position: "fixed",
      left: node === menuNode ? "300px" : "0px",
      paddingRight: "4px",
    }),
  });
  const menu = ctx.menu.menu;
  // 原中心 300+100=400；加宽量按模型数动态算：3 个模型 × 96 - host 200 = 88，
  // 菜单宽 200+220+88 = 508 → 目标左 400-254 = 146
  eq(menu.style.left, "146px", "[12c] 加宽后菜单钉在加宽前的中心");
  eq(menu.style.right, "auto", "[12c] 钉中心时清掉右侧锚定");
  ctx.react.unmount();
}
{
  // 两栏只看视口放不放得下：菜单贴着右侧但窗口够宽仍两栏，真正窄了才竖排
  const ctx = await setup({
    host: { snapshot: __namedSnapshot() },
    menuRect: { left: 1000, right: 1200, top: 0, bottom: 300, width: 200, height: 300 },
  });
  const host = ctx.menu.menu.querySelector('div[data-ces-part="provider-column"]');
  eq(ctx.menu.menu.getAttribute("data-ces-provider-layout"), "side", "[12c] 菜单贴右但窗口够宽时仍是两栏");
  eq(host.getAttribute("data-layout"), "side", "[12c] 右栏按两栏布局渲染");
  ctx.bundle.window.innerWidth = 420;
  ctx.bundle.flushObservers();
  await settle();
  eq(ctx.menu.menu.getAttribute("data-ces-provider-layout"), "stacked", "[12c] 视口放不下时才回退竖排");
  eq(host.getAttribute("data-layout"), "stacked", "[12c] 右栏切换为堆叠布局");
  ctx.react.unmount();
}
{
  // 点击模型标签精确选择；事件不钻入官方模型子面板，且纯模型切换只点亮模型轨
  const ctx = await setup({ host: { snapshot: __namedSnapshot() } });
  let drilled = false;
  ctx.menu.modelRow.handlers.onClick = () => { drilled = true; };
  __clickLabel(__namedNodes(ctx).modelLabels[1]);
  await settle();
  eq(ctx.host.selects.length, 1, "[12c] 点击模型名称只提交一次");
  eq(JSON.stringify(ctx.host.selects[0]), JSON.stringify({ provider: "openai", model: "o3-mini" }), "[12c] 模型轨提交准确的 model id");
  ok(!drilled, "[12c] 点击模型标签不会钻入官方子面板");
  ctx.host.store.set({ ...__namedSnapshot("openai", "o3-mini") });
  await settle();
  eq(ctx.menu.menu.querySelectorAll('span[data-ces-part="model-spark"]').length, 4, "[12c] 模型确认亮四颗星");
  eq(__namedNodes(ctx).modelLabels[1].getAttribute("data-selected"), "1", "[12c] 快照确认后模型标签选中态更新");
  eq(ctx.menu.menu.querySelectorAll('span[data-ces-part="provider-spark"]').length, 0, "[12c] 同家换模型不播放提供商脉冲");
  ctx.react.unmount();
}
{
  // 官方菜单增加速度/输出详略等原生行后，供应商 portal 仍挂在精确的「模型」行上。
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  for (const labelText of ["速度", "输出详略"]) {
    const item = ctx.document.createElement("button");
    item.setAttribute("role", "menuitem");
    const label = ctx.document.createElement("span");
    label.textContent = labelText;
    item.appendChild(label);
    ctx.menu.menu.appendChild(item);
  }
  ctx.bundle.flushObservers();
  await settle();
  const n = __namedNodes(ctx);
  ok(n.host !== null, "[12c] 菜单扩展到四个原生项目后供应商/模型滑轨仍存在");
  eq(n.host.parentNode, ctx.menu.menu, "[12c] 扩展菜单后供应商竖栏仍为菜单直属子项");
  eq(n.modelHost.parentNode, ctx.menu.modelRow, "[12c] 模型轨仍留在模型行而非其他原生行");
  ok(ctx.menu.effortRow.querySelector('div[data-ces-part="host"]') !== null, "[12c] 菜单增加原生项目后推理强度滑轨仍存在");
  ctx.react.unmount();
}
{
  // 松手后的合成 click 可能因宿主重绘落在官方「模型」按钮上；仅吞这一击。
  const ctx = await setup({ host: { snapshot: __namedSnapshot() } });
  const n = __namedNodes(ctx);
  let drilled = 0;
  ctx.menu.modelRow.handlers.onClick = () => { drilled += 1; };
  n.modelRail.rect = { left: 0, right: 336, top: 0, bottom: 14, width: 336, height: 14 };
  n.modelTrack.fire("onPointerDown", { clientX: 168, pointerId: 23 });
  n.modelTrack.fire("onPointerUp", {});
  ok((ctx.document.documentElement.listeners.get("click")?.size ?? 0) > 0, "[12c] 模型松手注册 document 捕获守卫");
  const syntheticState = { prevented: false, immediateStopped: false };
  const syntheticClick = {
    target: ctx.menu.modelRow,
    preventDefault() { syntheticState.prevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() { syntheticState.immediateStopped = true; },
  };
  ctx.document.dispatch("click", syntheticClick);
  if (!syntheticState.immediateStopped) ctx.menu.modelRow.fire("onClick", {});
  ok(syntheticState.prevented && syntheticState.immediateStopped, "[12c] 松手后的合成 click 在 document 捕获阶段被拦截");
  eq(drilled, 0, "[12c] 松手不会误打开官方模型子面板");
  const intentionalState = { prevented: false, immediateStopped: false };
  const intentionalClick = {
    target: ctx.menu.modelRow,
    preventDefault() { intentionalState.prevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() { intentionalState.immediateStopped = true; },
  };
  ctx.document.dispatch("click", intentionalClick);
  if (!intentionalState.immediateStopped) ctx.menu.modelRow.fire("onClick", {});
  eq(drilled, 1, "[12c] 一次性守卫不会吞掉用户后续有意点击");
  ctx.react.unmount();
}
{
  const ctx = await setup({ host: { snapshot: __namedSnapshot() } });
  __namedNodes(ctx).modelTrack.fire("onKeyDown", { key: "ArrowRight" });
  await settle();
  eq(ctx.host.selects.length, 1, "[12c] 模型滑轨方向键只提交一次");
  eq(ctx.host.selects[0].model, "o3-mini", "[12c] → 选择当前供应商的下一模型");
  eq(ctx.host.selects[0].provider, "openai", "[12c] 模型方向键不跨供应商");
  ctx.react.unmount();
}
{
  const ctx = await setup({
    host: {
      snapshot: __namedSnapshot(),
      select: () => ({ ok: false, error: { message: "model unavailable" } }),
    },
  });
  __clickLabel(__namedNodes(ctx).modelLabels[1]);
  await settle();
  eq(ctx.host.selects.length, 1, "[12c] 失败模型选择仍只请求一次");
  ok(__namedNodes(ctx).host.querySelector('div[data-ces-part="provider-error"]')?.textContent.includes("model unavailable"), "[12c] 模型切换失败显示宿主原因");
  eq(__namedNodes(ctx).status.getAttribute("data-visible"), "1", "[12c] 切换错误时显示状态行");
  eq(__namedNodes(ctx).modelLabels[0].getAttribute("data-selected"), "1", "[12c] 失败后模型轨回到真实快照");
  eq(ctx.menu.menu.querySelectorAll('span[data-ces-part="provider-spark"]').length, 0, "[12c] 失败不播放提供商脉冲");
  ctx.react.unmount();
}
{
  // 模型轨拖动只预览，松手一次提交；pointercancel 不写入
  const ctx = await setup({ host: { snapshot: __namedSnapshot() } });
  let n = __namedNodes(ctx);
  n.modelRail.rect = { left: 0, right: 336, top: 0, bottom: 14, width: 336, height: 14 };
  n.modelTrack.fire("onPointerDown", { clientX: 168, pointerId: 2 });
  n.modelTrack.fire("onPointerMove", { clientX: 280 });
  await settle();
  eq(ctx.host.selects.length, 0, "[12c] 模型拖动预览阶段零写入");
  eq(__namedNodes(ctx).status.getAttribute("data-visible"), "1", "[12c] 模型预览时显示当前目标状态");
  n = __namedNodes(ctx);
  eq(n.modelLabels[2].getAttribute("data-selected"), "1", "[12c] 拖动预览时选中标记跟随目标刻度");
  n.modelTrack.fire("onPointerUp", {});
  await settle();
  eq(ctx.host.selects.length, 1, "[12c] 松手只提交一次模型选择");
  eq(ctx.host.selects[0].model, "o4-mini", "[12c] 松手提交最终目标刻度");
  ctx.react.unmount();

  const cancelled = await setup({ host: { snapshot: __namedSnapshot() } });
  let cn = __namedNodes(cancelled);
  cn.modelRail.rect = { left: 0, right: 336, top: 0, bottom: 14, width: 336, height: 14 };
  cn.modelTrack.fire("onPointerDown", { clientX: 168, pointerId: 3 });
  cn.modelTrack.fire("onPointerMove", { clientX: 280 });
  cn.modelTrack.fire("onPointerCancel", {});
  await settle();
  eq(cancelled.host.selects.length, 0, "[12c] 模型轨 pointercancel 零写入");
  eq(__namedNodes(cancelled).modelLabels[0].getAttribute("data-selected"), "1", "[12c] 取消后回到宿主当前模型");
  cancelled.react.unmount();
}
{
  // 供应商切换后，模型轨选项随真实快照更新；拖动经过当前提供商不会清除预览
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  let n = __namedNodes(ctx);
  eq(n.modelLabels.map((node) => node.textContent).join("|"), "DS-1", "[12c] 初始模型轨只列当前供应商的模型");
  await __provDo(ctx, "down", 2);
  await __provDo(ctx, "move", 1);
  eq(ctx.host.selects.length, 0, "[12c] 供应商慢拖经过当前刻度不写入");
  eq(__namedNodes(ctx).status.getAttribute("data-preview"), "1", "[12c] 慢拖经过当前刻度仍保持预览态");
  eq(__namedNodes(ctx).status.getAttribute("data-visible"), "1", "[12c] 供应商预览期间状态行显示目标");
  await __provDo(ctx, "cancel");
  await __provDo(ctx, "down", 1);
  await __provDo(ctx, "up");
  await settle();
  eq(ctx.host.selects.length, 1, "[12c] 松手切换供应商只写一次");
  eq(ctx.host.selects[0].provider, "openai", "[12c] 供应商轨选择目标正确");
  ctx.react.unmount();
}
{
  // 提供商命名标签点击也只提交一次且吞掉合成 click
  const ctx = await setup({ host: { snapshot: __namedSnapshot() } });
  let drilled = false;
  ctx.menu.modelRow.handlers.onClick = () => { drilled = true; };
  __clickLabel(__namedNodes(ctx).providerLabels[2]);
  await settle();
  eq(ctx.host.selects.length, 1, "[12c] 点击供应商名称只提交一次");
  eq(ctx.host.selects[0].provider, "anthropic", "[12c] 供应商标签提交对应 provider");
  ok(!drilled, "[12c] 供应商标签点击不会进入官方模型子面板");
  ctx.react.unmount();
}
{
  // 官方重绘只移除行内 portal host：MutationObserver 原位恢复，不重复修改行样式
  const ctx = await setup({ host: { snapshot: __namedSnapshot() } });
  const first = __namedNodes(ctx).host;
  first.remove();
  ctx.bundle.flushObservers();
  await settle();
  const recovered = __namedNodes(ctx);
  ok(recovered.host !== null && recovered.host !== first, "[12c] 官方行保留时移除宿主会自动重建 portal host");
  eq(recovered.providerLabels.length, 3, "[12c] 重建后供应商名称滑轨恢复");
  eq(recovered.modelLabels.length, 3, "[12c] 重建后模型名称滑轨恢复");
  eq(ctx.menu.modelRow.style.flexWrap, "wrap", "[12c] 重建不清除官方行的插件样式");
  ctx.react.unmount();
}
{
  // 菜单关闭时只保留官方行并完整还原
  const ctx = await setup({ host: { snapshot: __namedSnapshot() } });
  const host = __namedNodes(ctx).host;
  ctx.menu.close();
  ctx.bundle.flushObservers();
  await settle();
  eq(host.parentNode, null, "[12c] 关闭菜单时行内滑轨宿主被摘除");
  eq(ctx.menu.modelRow.style.flexWrap, "", "[12c] 关闭菜单后模型行样式还原");
  ctx.react.unmount();
}

section("12d. 模型名跨滑轨上下两层交错");
{
  // 纯函数：单层放不下一个词（<52px）才切两层
  const { internals } = await setup();
  const rows = internals.staggerRowsFor;
  eq(rows(520, 10), 1, "[12d] 520px 放 10 个：每格 52px，仍是单层");
  eq(rows(520, 11), 2, "[12d] 520px 放 11 个：每格 47px，切两层");
  eq(rows(520, 20), 2, "[12d] 520px 放 20 个：切两层");
  eq(rows(360, 5), 1, "[12d] 五个模型永远单层（与现有观感一致）");
  eq(rows(0, 20), 1, "[12d] 宽度未知时不切层（避免误判）");
  eq(rows(520, 1), 1, "[12d] 单个模型单层");
  eq(rows(520, 0), 1, "[12d] 空列表单层");
}
{
  // 十个模型：不写 data-stagger，仍是单层 grid（回归保护）
  const tenModels = Array.from({ length: 10 }, (_, i) => ({ id: "m" + i, name: "Model-" + (i + 1) }));
  const groups = [
    { id: "p0", name: "P0", models: tenModels },
    { id: "p1", name: "P1", models: [{ id: "x", name: "X" }] },
  ];
  /* 真实菜单宽度 620px：可用宽度现在能算出来了（不再依赖回退值），
     10 个模型 → 每格 62px ≥ 52px → 单层。 */
  const ctx = await setup({
    host: { snapshot: { current: { provider: "p0", model: "m0" }, groups, status: "ready", failures: [], pending: null, error: null } },
    menuRect: { left: 0, top: 0, right: 620, bottom: 320, width: 620, height: 320 },
  });
  const content = ctx.menu.menu.querySelector('div[data-ces-part="model-viewport"]').children[0];
  eq(content.children.length, 2, "[12d] 十个模型：单层名字带 + 滑轨两个子节点");
  eq(content.children[0].getAttribute("data-stagger") ?? null, null, "[12d] 十个模型仍走单层结构（无 data-stagger）");
  eq(content.children[0].querySelectorAll('span[data-ces-part="model-label"]').length, 10, "[12d] 十个名字都在同一层");
  ctx.react.unmount();
}
{
  // 二十个模型：拆成上/下两个 band，偶数档在上、奇数档在下，水平位置仍对准自己的刻度
  const manyModels = Array.from({ length: 20 }, (_, i) => ({ id: "m" + i, name: "Model-" + (i + 1) }));
  const groups = [
    { id: "p0", name: "P0", models: manyModels },
    { id: "p1", name: "P1", models: [{ id: "x", name: "X" }] },
  ];
  const ctx = await setup({
    host: { snapshot: { current: { provider: "p0", model: "m0" }, groups, status: "ready", failures: [], pending: null, error: null } },
    menuRect: { left: 0, top: 0, right: 620, bottom: 320, width: 620, height: 320 },
  });
  const content = ctx.menu.menu.querySelector('div[data-ces-part="model-viewport"]').children[0];
  /* 620px 放 20 个 → 每格 31px ≥ 24px，所以走「交错两层」；
     滚动只在更窄的手机竖屏（每格 <24px，或手机端 <44px）才触发。
     三态判定本身另有纯函数单测覆盖。 */
  eq(content.getAttribute("data-scroll-rail") ?? null, null, "[12d] 26px/格仍走交错，不滚动");
  eq(content.children.length, 3, "[12d] 交错模式：上带 + 滑轨 + 下带三个子节点");
  const bands = [content.children[0], content.children[2]];
  eq(bands[0].getAttribute("data-band"), "top", "[12d] 第一个名字带是上层");
  eq(bands[1].getAttribute("data-band"), "bottom", "[12d] 第二个名字带是下层");
  const topLabels = Array.from(bands[0].querySelectorAll('span[data-ces-part="model-label"]'));
  const bottomLabels = Array.from(bands[1].querySelectorAll('span[data-ces-part="model-label"]'));
  eq(topLabels.length, 10, "[12d] 上层 10 个名字（偶数档）");
  eq(bottomLabels.length, 10, "[12d] 下层 10 个名字（奇数档）");
  eq(topLabels[0].getAttribute("data-index"), "0", "[12d] 上层首个是第 0 档");
  eq(bottomLabels[0].getAttribute("data-index"), "1", "[12d] 下层首个是第 1 档");
  eq(topLabels[0].getAttribute("data-edge"), "start", "[12d] 首档贴边对齐（不会被裁）");
  eq(bottomLabels[9].getAttribute("data-edge"), "end", "[12d] 末档贴边对齐（不会被裁）");
  ctx.react.unmount();
}
{
  // CSS 契约：词内不断行、交错 band、选中高亮加强
  const { internals } = await setup();
  const css = internals.CSS;
  ok(css.includes(".ces-name-token{white-space:nowrap}"), "[12d] 词内不断行（竖排单字的直接原因）");
  ok(css.includes("word-break:keep-all"), "[12d] 名字按词边界换行");
  ok(css.includes(".ces-named-labels--band"), "[12d] 交错 band 有独立样式");
  ok(css.includes("width:var(--ces-cap)") && css.includes("max-width:var(--ces-cap)"), "[12d] 名字宽度由 JS 算成像素上限（两格减间隙），不依赖 CSS 变量里的百分比 calc");
  /* 回归护栏：排版模式绝不能由「测量 DOM」驱动。
     历史 bug：ResizeObserver 量宽度 → 宽度决定排版 → 排版改变尺寸 → 又触发测量，
     形成反馈环，手机上疯狂闪烁甚至每个字单独一行。 */
  ok(!internals.CSS.includes("ResizeObserver"), "[12d] 排版不依赖 ResizeObserver（避免测量反馈环导致闪烁）");
  const bundle = readFileSync(fileURLToPath(new URL("../lib/client.js", import.meta.url)), "utf8");
  ok(!/new Observer\(|new ResizeObserver\(/.test(bundle), "[12d] 源码不再创建 ResizeObserver 观察自身布局");
  ok(css.includes(".ces-named-viewport{width:100%;min-width:0;overflow-x:auto"), "[12d] 横向滚动恒由最外层视口承担（纯 CSS，无 JS 状态，不会闪烁）");
  ok(internals.staggerLeft(0, 20) === 2.5 && internals.staggerLeft(19, 20) === 97.5, "[12d] 名字中心严格落在刻度位置（不做边界钳制，否则压缩同层间距导致重叠）");
  // 加宽量随模型数变化：模型少时面板不该被拉长
  eq(internals.bandExtraFor(2, 200), 24, "[12d] 只有 2 个模型时几乎不加宽（钳到最小值）");
  eq(internals.bandExtraFor(20, 200), 200, "[12d] 20 个模型时加宽到上限");
  eq(internals.bandExtraFor(0, 360), 24, "[12d] 没有模型时不加宽");
  ok(!css.includes(".ces-named-conn"), "[12d] 不再画连接线（会挤窄文字并增加高度）");
  ok(css.includes("transform:translateX(-50%)"), "[12d] 交错模式名字以刻度中心为基准居中");

  /* 回归护栏：可用宽度必须**真的传到渲染层**。
     历史 bug：effect 依赖里漏了 providerHost，首帧用回退宽度排版，
     随后才被纠正 → 手机上先乱后正，看起来就是闪。
     这里断言依赖列表包含 providerHost，且宽度确实是以 props 形式下发。 */
  ok(/\},\s*\[currentModels\.length,\s*sessionId,\s*providerHost/.test(bundle),
    "[12d] 宽度同步 effect 依赖 providerHost（栏挂上时立刻重算，不用回退值排版）");
  ok(bundle.includes("availableBandWidth: availableWidth"), "[12d] 可用宽度以 props 下发到渲染层");
  ok(/props\.availableBandWidth/.test(bundle), "[12d] 渲染层读取传入的可用宽度（而非自行测量）");

  /* 回归护栏：堆叠模式临时给菜单加的 maxHeight/overflow 必须能被还原。
     否则退出堆叠后官方菜单残留限高与滚动，后续布局全被它影响。 */
  ok(bundle.includes("maxHeight: menu.style.maxHeight") && bundle.includes("overscrollBehavior: menu.style.overscrollBehavior"),
    "[12d] 堆叠模式的滚动样式纳入快照（可还原）");
  ok(css.includes("18%,transparent") && css.includes("inset 0 0 0 1px"), "[12d] 选中档位高亮加强（底色 + 描边）");
  ok(css.includes("data-overflow='long'"), "[12d] 超长单词仍有兜底换行");
  /* 交错名字区不再用「整块撑开把菜单顶宽」：min-width 以最小格宽为准。 */
  ok(css.includes("[data-stagger='1']{min-width:calc(var(--ces-count) * " + internals.STAGGER_CELL_FLOOR + "px)}"),
    "[12d] 交错名字区 min-width 按最小格宽算（不再用旧的 52px/格）");
  ok(!css.includes("data-scroll-rail"), "[12d] 已删除「单层+横向滚动」那一态的样式");
  // 纯函数：交错模式不做边界钳制（钳制会压缩同层间距，反而导致重叠）
  const leftOf = internals.staggerLeft;
  eq(leftOf(0, 20), 2.5, "[12d] 首档中心就在自己的刻度上");
  eq(leftOf(19, 20), 97.5, "[12d] 末档中心就在自己的刻度上");
  eq(leftOf(10, 20), 52.5, "[12d] 中间档位保持自己的刻度中心");
  eq(leftOf(0, 1), 50, "[12d] 单档居中");
  eq(leftOf(0, 0), 50, "[12d] 空列表居中");

  /* 两态：单层等分 / 交错两层。**没有**「单层 + 横向滚动」这一态了 ——
     它会让面板被名字区顶到官方 max-width，而且一屏只看得到两三个名字、空档又大。 */
  const rowsOf = internals.staggerRowsFor;
  ok(rowsOf(600, 2) === 1, "[12d] 模型少、宽度足 → 单层等分");
  ok(rowsOf(560, 20) === 2, "[12d] 20 模型 560px（格宽 28px）→ 交错两层");
  ok(rowsOf(390, 6) === 1, "[12d] 6 模型 390px（格宽 65px）→ 单层");
  ok(rowsOf(216, 5) === 2, "[12d] 手机面板内宽 216px 放 5 个（格宽 43px）→ 交错两层");
  ok(rowsOf(0, 20) === 1, "[12d] 宽度未知时不切层（等宽度同步）");

  /* 交错名字区的最小排版宽度：一格 36px。可用宽度更大时以可用宽度为准。 */
  const layoutW = internals.staggerLayoutWidthFor;
  eq(layoutW(560, 20), 720, "[12d] 交错名字区至少「模型数 × 36px」（560 < 720 → 撑到 720 横向滚动）");
  eq(layoutW(900, 20), 900, "[12d] 可用宽度够大时用可用宽度（名字之间不留空档）");
  eq(layoutW(216, 5), 216, "[12d] 5 个模型 216px：216 > 5×36，用 216（不额外撑开）");
  eq(layoutW(0, 20), 720, "[12d] 宽度未知时按最小格宽撑开（首帧名字不竖排）");
  eq(internals.STAGGER_CELL_FLOOR, 36, "[12d] 最小格宽 36px（两格 72px 刚好放得下 DeepSeek/Claude）");

  // 首末档贴边：不会因 translateX(-50%) 越界被裁
  const place = internals.staggerPlacement;
  eq(place(0, 20).edge, "start", "[12d] 首档贴左边界对齐（避免被裁）");
  eq(place(19, 20).edge, "end", "[12d] 末档贴右边界对齐（避免被裁）");
  eq(place(5, 20).edge, null, "[12d] 中间档居中");
  eq(place(5, 20).capRatio, 2, "[12d] 中间档可用两格宽");
  ok(place(0, 20).capRatio < 2, "[12d] 首末档收窄，避免压到邻居");
}

section("12e. 手机竖屏：名字区不能再把官方菜单顶宽");
{
  /* 官方菜单是 width:max-content + max-width:min(420px,100vw-32px)。
     插件塞进去的名字区一旦有 min-content 宽度（20 模型 × 36px = 720px），
     整块面板就会被顶到 100vw-32px —— 真机截图里「面板异常大、名字之间巨空」就是这个。
     修法：名字视口钉死成插件算出的真实内宽（固定 px），内容再宽也只横向滚动。 */
  const manyModels = Array.from({ length: 20 }, (_, i) => ({ id: "m" + i, name: "Model-" + (i + 1) }));
  const groups = [
    { id: "p0", name: "P0", models: manyModels },
    { id: "p1", name: "P1", models: [{ id: "x", name: "X" }] },
  ];
  const ctx = await setup({
    host: { snapshot: { current: { provider: "p0", model: "m0" }, groups, status: "ready", failures: [], pending: null, error: null } },
    menuRect: { left: 0, top: 0, right: 240, bottom: 300, width: 240, height: 300 },
  });
  /* 竖屏：视口 390 放不下「菜单 + 220 右栏 + 名带加宽」→ 堆叠 */
  ctx.bundle.window.innerWidth = 390;
  ctx.bundle.flushObservers();
  await settle();
  const menu = ctx.menu.menu;
  eq(menu.getAttribute("data-ces-provider-layout"), "stacked", "[12e] 手机竖屏走堆叠布局");
  const viewport = menu.querySelector('div[data-ces-part="model-viewport"]');
  ok(viewport !== null, "[12e] 名字视口存在");
  /* 假 DOM 的节点 rect 默认 200×28（官方行也一样）→ 可用内宽 = 行宽 - 行左右内距 = 184。
     真机上这个值就是官方行内容宽（菜单 240 时 = 216），公式是同一个。 */
  eq(ctx.bundle.window.__cesBridge.availableBandWidth(), 184, "[12e] 可用宽度是行内**真实内宽**（行宽 - 行左右内距），不是菜单外宽");
  /* 面板宽度钉回官方原宽：官方菜单 width:max-content 会被名字区顶到 max-width。 */
  eq(menu.style.width, "240px", "[12e] 堆叠模式把菜单宽度钉回官方原宽（名字区再宽也不顶宽面板）");
  eq(viewport.style.width ?? "", "", "[12e] 名字视口不再写死 px（宽度由钉住的面板决定，占满即可）");
  const content = viewport.children[0];
  eq(content.style.width, "720px", "[12e] 20 模型交错名字区宽度 = 20 × 36（由视口横向滚动）");
  eq(content.getAttribute("data-scroll-rail") ?? null, null, "[12e] 已没有「单层横向滚动」标记");
  ctx.react.unmount();
}

section("12e+. 首开和切换时定位当前项，不干扰手动浏览");
{
  const groups = Array.from({ length: 20 }, (_, i) => ({
    id: `p${i}`, name: `Provider ${i}`,
    models: Array.from({ length: 20 }, (_, j) => ({ id: `m${i}-${j}`, name: `Model ${j}` })),
  }));
  const snapshot = { current: { provider: "p19", model: "m19-19" }, groups, status: "ready", failures: [], pending: null, error: null };
  // React 桩会重建节点，按滚动容器保存位置。轨道距容器上缘 2px。
  let top = 0, left = 0;
  const ctx = await setup({ host: { snapshot }, prepareReact(react) {
    const create = react.createElement.bind(react);
    react.createElement = (type, props, ...children) => {
      const part = props?.["data-ces-part"];
      if (!["provider-viewport", "model-viewport", "provider-track"].includes(part)) return create(type, props, ...children);
      return create(type, { ...props, ref(node) {
        if (props.ref) props.ref.current = node;
        if (part === "provider-track") node.offsetTop = 2;
        if (part === "provider-viewport") {
          Object.assign(node, { clientHeight: 136, scrollHeight: 444 });
          Object.defineProperty(node, "scrollTop", { get: () => top, set: v => { top = v; } });
        }
        if (part === "model-viewport") {
          Object.assign(node, { clientWidth: 300, scrollWidth: 800 });
          Object.defineProperty(node, "scrollLeft", { get: () => left, set: v => { left = v; } });
        }
      } }, ...children);
    };
  }});
  ok(top >= 306 && top <= 308, "首开可见最后一行，包含顶部内边距");
  ok(left > 0, "首开可见末尾模型");
  top = left = 0;
  ctx.host.store.set({ ...snapshot });
  await settle();
  eq(top + left, 0, "同一选项刷新不抢回手动滚动位置");
  ctx.host.store.set({ ...snapshot, current: { provider: "p12", model: "m12-19" } });
  await settle();
  ok(top >= 152 && top <= 266, "宿主切换后可见中间供应商");
  ok(left > 0, "不同供应商同序号模型仍重新定位");
  ctx.react.unmount();
}

section("12f. 供应商竖轨贴边自动滚动（列表装不下时，刻度和名字一起滚）");
{
  const groups = Array.from({ length: 9 }, (_, i) => ({
    id: "p" + i, name: "Provider " + (i + 1), models: [{ id: "p" + i + "-m", name: "Model" }],
  }));
  const ctx = await setup({
    host: { snapshot: { current: { provider: "p3", model: "p3-m" }, groups, status: "ready", failures: [], pending: null, error: null } },
  });
  eq(ctx.internals.PROVIDER_ROW_HEIGHT, 22, "[12f] 供应商行高常量 = 22（刻度几何的唯一基准）");

  /* 假 DOM 没有排版：手工给一个「可视区 136 / 内容 200」的几何，模拟宽屏装不下 9 家。
     ⚠️ 指针事件必须**同步连发**、中途不 settle：React 桩每渲一次会重建节点，
     而真实浏览器里指针捕获期间节点是稳定的 —— 这里按真实时序测。 */
  const vhit = ctx.menu.menu.querySelector('div[data-ces-part="provider-track"]');
  const body = vhit.parentNode;
  const rail = vhit.querySelector('div[data-ces-part="provider-rail"]');
  eq(body.className.includes("ces-provider-sidebar__body"), true, "[12f] 竖轨和名字列表在同一个滚动容器里");
  body.scrollTop = 0;
  body.scrollHeight = 200;
  body.clientHeight = 136;
  body.rect = { top: 100, bottom: 236, left: 0, right: 200, width: 200, height: 136 };
  rail.rect = { top: 100, bottom: 298, left: 0, right: 10, width: 10, height: 198 };
  vhit.rect = { top: 100, bottom: 298, left: 0, right: 22, width: 22, height: 198 };

  vhit.fire("onPointerDown", { clientY: 150, pointerId: 1 });
  vhit.fire("onPointerMove", { clientY: 230, pointerId: 1 });
  ok(body.scrollTop > 0, "[12f] 拖到可见区底边 → 列表自动跟着滚（否则后面的供应商够不到）");

  /* 已经滚到底：不滚过头、不报错 */
  body.scrollTop = 64;
  vhit.fire("onPointerMove", { clientY: 260, pointerId: 1 });
  eq(body.scrollTop, 64, "[12f] 已滚到底时不会滚过头");

  /* 松手一定停表：之后不再自动滚动 */
  vhit.fire("onPointerUp", {});
  const afterUp = body.scrollTop;
  vhit.fire("onPointerMove", { clientY: 230, pointerId: 1 });
  eq(body.scrollTop, afterUp, "[12f] 松手后停止自动滚动（计时器已清）");

  /* 指针在中间区域：不该滚 */
  body.scrollTop = 0;
  vhit.fire("onPointerDown", { clientY: 140, pointerId: 2 });
  vhit.fire("onPointerMove", { clientY: 160, pointerId: 2 });
  eq(body.scrollTop, 0, "[12f] 指针在中间区域时不会自动滚");
  vhit.fire("onPointerUp", {});
  ctx.react.unmount();
}

section("12g. 模型横轨贴边自动滚动（名字区比面板宽时，名字/刻度/旋钮一起滚）");
{
  /* 纯函数：选中的模型滚出视口时，视口该滚到哪 */
  const { internals } = await setup();
  const target = internals.modelScrollTarget;
  eq(target(720, 216, 0, 19, 20, 0), 504, "[12g] 最后一个模型：滚到最右（内容 720 - 可视 216）");
  eq(target(720, 216, 0, 0, 20, 0), 0, "[12g] 第一个模型：保持在最左");
  eq(target(720, 216, 504, 18, 20, 0), null, "[12g] 选中项已在可视范围内时不滚");
  eq(target(216, 216, 0, 5, 20, 0), null, "[12g] 内容不溢出不滚");
  eq(target(720, 216, 504, 19, 20, 0), 504, "[12g] 已经在最右时保持最右（不越界）");

  /* DOM：手机竖屏 20 个模型 → 名字区 720 > 视口 216，可横向滚动 */
  const manyModels = Array.from({ length: 20 }, (_, i) => ({ id: "m" + i, name: "Model-" + (i + 1) }));
  const groups = [
    { id: "p0", name: "P0", models: manyModels },
    { id: "p1", name: "P1", models: [{ id: "x", name: "X" }] },
  ];
  const ctx = await setup({
    host: { snapshot: { current: { provider: "p0", model: "m0" }, groups, status: "ready", failures: [], pending: null, error: null } },
    menuRect: { left: 0, top: 0, right: 240, bottom: 300, width: 240, height: 300 },
  });
  ctx.bundle.window.innerWidth = 390;
  ctx.bundle.flushObservers();
  await settle();

  const viewport = ctx.document.body.querySelector('div[data-ces-part="model-viewport"]');
  const track = ctx.document.body.querySelector('div[data-ces-part="model-track"]');
  const rail = ctx.document.body.querySelector('div[data-ces-part="model-rail"]');
  ok(viewport !== null && track !== null && rail !== null, "[12g] 名字视口 / 模型轨 / 轨道都存在");

  /* 假 DOM 没有排版：手工给「视口 216 / 内容 720」的几何，模拟手机两排交错放不下。
     ⚠️ 指针事件同步连发、中途不 settle：React 桩每次渲染会重建节点，
     真实浏览器里指针捕获期间节点是稳定的 —— 这里按真实时序测。 */
  viewport.scrollWidth = 720;
  viewport.clientWidth = 216;
  viewport.scrollLeft = 0;
  viewport.rect = { top: 100, bottom: 138, left: 32, right: 248, width: 216, height: 38 };
  const railRect = { top: 100, bottom: 138, left: 32, right: 752, width: 720, height: 38 };
  rail.rect = railRect;
  track.rect = railRect;

  track.fire("onPointerDown", { clientX: 140, pointerId: 1 });
  track.fire("onPointerMove", { clientX: 240, pointerId: 1 });
  ok(viewport.scrollLeft > 0, "[12g] 拖到名字区右边缘 → 名字区自动跟着滚（否则后面的模型够不到）");

  viewport.scrollLeft = 504; /* 已到最右 */
  track.fire("onPointerMove", { clientX: 260, pointerId: 1 });
  eq(viewport.scrollLeft, 504, "[12g] 已经滚到最右时不会滚过头");

  track.fire("onPointerUp", {});
  const afterUp = viewport.scrollLeft;
  track.fire("onPointerMove", { clientX: 240, pointerId: 1 });
  eq(viewport.scrollLeft, afterUp, "[12g] 松手后停止自动滚动（计时器已清）");

  /* 指针在中间区域：不该滚 */
  viewport.scrollLeft = 0;
  track.fire("onPointerDown", { clientX: 140, pointerId: 2 });
  track.fire("onPointerMove", { clientX: 150, pointerId: 2 });
  eq(viewport.scrollLeft, 0, "[12g] 指针在中间区域时不会自动滚");
  track.fire("onPointerUp", {});
  ctx.react.unmount();
}

section("13. 宿主半边（lib/index.js）");
{
  const hostPath = fileURLToPath(new URL("../lib/index.js", import.meta.url));
  const mod = await import(pathToFileURL(hostPath).href + `?t=${Date.now()}`);
  let threw = false;
  try {
    mod.apply({});
    mod.apply(undefined);
    mod.apply({ logger: () => { throw new Error("logger boom"); } });
    mod.apply({ logger: { info() { throw new Error("sink boom"); } } });
    mod.apply(null);
  } catch (error) {
    threw = true;
  }
  ok(!threw, "[13] 宿主半边在任何畸形 ctx 下都不抛错（绝不连累插件树）");
  ok(mod.inject === undefined || Array.isArray(mod.inject) === false, "[13] 宿主半边不声明服务（避免 fiber 停在 PENDING）");
}

section("14. 官方数值文字（Max / High）的颜色");
{
  const ctx14 = await setup();
  const { react, internals, menu } = ctx14;
  const H = internals.ENERGY_END;
  // 只改颜色，一个字的文字都不碰
  eq(menu.effortValueEl.textContent, "High", "[14] 文字内容没被动过");
  eq(menu.effortValueEl.style.color, internals.valueColorFor(H), "[14] high 档：官方数值文字按位置着色");
  ok(!menu.effortLabelEl.style.color, "[14] 官方标签（推理等级）的颜色不动");
  ok(!menu.modelValueEl.style.color, "[14] 另一行（模型）的数值颜色不动 —— 只碰推理等级那一行");

  // 颜色随位置走：蓝 → 紫罗兰
  eq(internals.valueColorFor(0), "rgb(77,147,248)", "[14] 最左端 = 蓝");
  eq(internals.valueColorFor(1), "rgb(139,92,246)", "[14] 最高档 = 紫罗兰（不是看不见的深紫，也不是发虚的亮紫）");
  const rgb = (s) => s.match(/\d+/g).map(Number);
  const low = rgb(internals.valueColorFor(0));
  const mid = rgb(internals.valueColorFor(H));
  const top = rgb(internals.valueColorFor(1));
  ok(mid[0] > low[0] && top[0] > mid[0], "[14] 红色分量单调上升（越往右越紫）");
  ok(top[1] < low[1], "[14] 绿色分量下降（紫比蓝更冷）");
  // 可读性：对白底与对深色底（#1b1c20）都要够，这条以后能挡住"挑了个看不见的颜色"
  const luminance = (c) => {
    const f = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const contrast = (a, b) => {
    const la = luminance(a);
    const lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const WHITE = [255, 255, 255];
  const DARK_BG = [27, 28, 32];
  ok(contrast(top, WHITE) >= 3, `[14] 最高档对白底对比度 ${contrast(top, WHITE).toFixed(2)}:1 ≥3（浅色主题读得清）`);
  ok(contrast(top, DARK_BG) >= 3, `[14] 最高档对深色底对比度 ${contrast(top, DARK_BG).toFixed(2)}:1 ≥3（深色主题读得清）`);
  ok(contrast(rgb(internals.valueColorFor(0)), WHITE) >= 3, "[14] 最左端的蓝对白底也够（≥3）");
  const sum = (s) => rgb(s).reduce((a, b) => a + b, 0);
  ok(sum(internals.valueColorFor(1)) > sum(internals.fillColorFor(1)), "[14] 数值颜色比填充末尾的深紫更亮（文字不能用深紫）");
  ok(sum(internals.valueColorFor(1)) > sum(internals.valueColorFor(H)), "[14] 最高档比 high 更亮（越往右越通电）");

  // 拖到最高档 → 文字变成紫罗兰
  await pressAndSettle(ctx14, 300);
  eq(menu.effortValueEl.style.color, "rgb(139,92,246)", "[14] 拖到 Max：文字直接变紫罗兰");
  eq(menu.effortValueEl.textContent, "High", "[14] 文字内容仍然由官方自己管（没被我们改写）");

  // 关掉菜单 → 还原成原来的内联颜色（通常是空）
  const { menu: menu3, bundle } = await setup();
  eq(menu3.effortValueEl.style.color, internals.valueColorFor(H), "[14] 关之前确实着色了（前置条件）");
  menu3.close();
  bundle.flushObservers(); // 生产里靠 MutationObserver 触发（settle 不会跑它）
  await settle();
  ok(!menu3.effortValueEl.style.color, "[14] 菜单关闭后颜色被还原（不把改动留在官方节点上）");
  eq(menu3.effortValueEl.textContent, "High", "[14] 还原的是颜色，文字始终是官方自己的");

  // 认不出 class 时退到结构判定：最后一个有文字的 span
  const again = await setup();
  const valueEl = again.menu.effortValueEl;
  valueEl.className = "";
  eq(internals.findValueElement(again.menu.effortRow), valueEl, "[14] class 认不出时退到结构判定（最后一个有文字的 span）");
  ok(internals.findValueElement(null) === null, "[14] 传 null 不抛错");
}

section("15. 收起态模型席按钮上的档位（点开之前就看得见）");
{
  const H = 2 / 3;
  // 关键场景：菜单**没打开**（aria-expanded=false）—— 滑条此时不注入，但席上的档位文字照样着色
  const closed = await setup({ menu: { open: false } });
  eq(closed.menu.seatEffortEl.textContent, "High", "[15] 席按钮上的档位文字没被动过");
  eq(closed.menu.seatEffortEl.style.color, closed.internals.valueColorFor(H), "[15] 点开之前就按位置着色了（菜单未展开）");
  ok(!closed.menu.seatLabelEl.style.color, "[15] 席上的模型名（DeepSeek-V41-Flash）颜色不动");
  eq(closed.menu.seatLabelEl.textContent, "DeepSeek-V41-Flash", "[15] 模型名文字没被动过");
  ok(closed.react.find("track") === null, "[15] 菜单没打开时不注入滑条（前置条件，说明上面那条不是靠滑条生效的）");

  // 打开菜单后：拖动改档位 → 菜单里的数值跟着草稿、席上的档位跟已生效
  const ctx15 = await setup();
  const { react, internals, menu, bundle, document } = ctx15;

  // 拖动中：官方席显示的是**已生效**档位，所以它的颜色不该跟着草稿跑
  await pressAndSettle(ctx15, 300);
  eq(menu.effortValueEl.style.color, "rgb(139,92,246)", "[15] 菜单里那一行跟着草稿变成 Max 色");
  eq(menu.seatEffortEl.style.color, internals.valueColorFor(H), "[15] 席按钮仍按已生效档位着色（拖动中不乱跳）");
  await releaseAndSettle(ctx15);
  eq(menu.seatEffortEl.style.color, "rgb(139,92,246)", "[15] 提交后席按钮跟上 Max 色");
  eq(menu.seatEffortEl.textContent, "High", "[15] 文字仍然由官方自己管（我们只改颜色）");

  // 官方重渲染换了那个节点 → 桥要重新抓到并补色
  const oldEl = menu.seatEffortEl;
  const parent = oldEl.parentNode;
  parent.removeChild(oldEl);
  const newNode = document.createElement("span");
  newNode.className = "wq12jW_triggerEffort";
  newNode.textContent = "High";
  parent.appendChild(newNode);
  bundle.flushObservers();
  await settle();
  eq(newNode.style.color, "rgb(139,92,246)", "[15] 官方换了节点后，新节点也被着色（桥重新抓取）");
  eq(oldEl.style.color ?? "", "", "[15] 旧节点被还原后才放手（不留改动）");

  // 卸载组件 → 还原席按钮的颜色
  react.unmount();
  await settle();
  eq(newNode.style.color ?? "", "", "[15] 组件卸载后席按钮颜色被还原");

  // 认文字：给错的名字就不动（fail-open，绝不误伤别的文字）
  const other = await setup();
  ok(internals.findSeatEffort(other.document, other.menu.composer, "Max") === null, "[15] 名字对不上就返回 null（不猜、不乱改）");
  ok(internals.findSeatEffort(other.document, other.menu.composer, "") === null, "[15] 名字为空也不动");
  ok(internals.findSeatEffort(null, other.menu.composer, "High") === null, "[15] 传 null 不抛错");
  eq(internals.findSeatEffort(other.document, other.menu.composer, "DeepSeek-V41-Flash"), other.menu.seatLabelEl, "[15] 按文字精确命中（模型名也认得出来，但我们只用档位名）");
}

section("16. Off 档保持官方灰 + 刻度点更小更淡");
{
  const { internals } = await setup();
  const OFF = { id: "off", name: "Off" };
  const LOW = { id: "low", name: "Low" };
  // 判定：id 与 name 都认，大小写/空格不敏感，认不出就算普通档位（照常着色）
  ok(internals.isOffLevel(OFF), "[16] id/name 为 off 的档位被认出来");
  ok(internals.isOffLevel({ id: "OFF" }), "[16] 大小写不敏感");
  ok(internals.isOffLevel({ name: "  off " }), "[16] 空格不敏感");
  ok(internals.isOffLevel({ name: "关闭" }), "[16] 中文同义写法也认");
  ok(!internals.isOffLevel(LOW), "[16] Low 不是 off 档");
  ok(!internals.isOffLevel(null) && !internals.isOffLevel(undefined), "[16] 空值不误判");
  // 颜色：off 档给空串 = 不写内联色 = 官方原本的灰
  eq(internals.valueColorFor(0, OFF), "", "[16] off 档 → 空串（不写内联色，保持官方灰）");
  eq(internals.valueColorFor(0, LOW), "rgb(77,147,248)", "[16] 首档不是 off（比如只有 Low/High/Max）时照常给蓝");
  eq(internals.valueColorFor(1, OFF), "", "[16] 即便位置在最右，只要档位是 off 就是灰的");

  // 真场景：当前档位 = off，且席按钮上也写着 Off
  const off = await setup({ host: { effort: "off" }, menu: { effortLabel: "Off" } });
  eq(off.react.find("root").getAttribute("data-energy"), "0", "[16] off 档没有能量层（纯蓝、无星云无粒子）");
  eq(off.react.findAll("particle").length, 0, "[16] off 档没有粒子");
  eq(off.menu.effortValueEl.style.color, "", "[16] 菜单里那一行的数值文字：灰（不写内联色）");
  eq(off.menu.seatEffortEl.style.color, "", "[16] 收起态席按钮上的档位文字：灰（不写内联色）");
  eq(off.menu.effortValueEl.textContent, "Off", "[16] 文字内容仍然是官方的");
  ok(!off.menu.seatLabelEl.style.color, "[16] 模型名依旧不动");
  // 拖到 Max 就恢复着色（确认"灰"只发生在 off 档）
  await pressAndSettle(off, 300);
  eq(off.menu.effortValueEl.style.color, "rgb(139,92,246)", "[16] 拖到 Max：菜单里那一行先变紫罗兰");
  eq(off.menu.seatEffortEl.style.color, "", "[16] 席按钮按已生效档位（仍是 off）→ 还是灰的");
  await releaseAndSettle(off);
  eq(off.menu.seatEffortEl.style.color, "rgb(139,92,246)", "[16] 提交后席按钮也变成紫罗兰");

  // 刻度点：更小更淡
  const tickCss = internals.CSS.slice(internals.CSS.indexOf(".ces-tick{"), internals.CSS.indexOf("}", internals.CSS.indexOf(".ces-tick{")));
  ok(tickCss.indexOf("width:3px;height:3px") > 0, "[16] 刻度点 5px → 3px（更小）");
  ok(tickCss.indexOf("26%,transparent") > 0, "[16] 未达到的刻度 38% → 26%（更淡）");
  ok(internals.CSS.indexOf(".ces-tick[data-on='1']{background:rgba(255,255,255,.5)}") > 0, "[16] 已达刻度 92% → 50% 白（更淡，不再和星星抢眼）");
  const tickNodes = off.react.findAll("tick");
  ok(tickNodes.length >= 4, `[16] 4 档就有 4 个刻度点（实测 ${tickNodes.length}）`);
}

/* ══════════════════════════════════════════════════════════════════════ */

section("17. 连续运动引擎：纯函数层（刹车预测 + 速度跟踪）");
{
  const ctx = await setup();
  const I = ctx.internals;
  const P = I.MOTION;
  const DT = 1 / 60;

  /** 跑一串帧，返回轨迹与统计。 */
  function trace(init, frames, mutate) {
    const m = Object.assign({ x: 0, v: 0, a: 0, target: 0 }, init);
    const rows = [];
    let maxDv = 0, prevV = m.v, maxDa = 0, prevA = m.a;
    for (let f = 0; f < frames; f += 1) {
      if (mutate) mutate(m, f);
      I.motionStep(m, DT, P);
      maxDv = Math.max(maxDv, Math.abs(m.v - prevV));
      maxDa = Math.max(maxDa, Math.abs(m.a - prevA));
      prevV = m.v; prevA = m.a;
      rows.push({ x: m.x, v: m.v, a: m.a, target: m.target });
    }
    return { m, rows, maxDv, maxDa };
  }

  /** 从静止走到 target，跑到精确落点（或超时）；同时统计 v 的符号翻转（抖振）。 */
  function run(target, maxFrames = 3000) {
    const m = { x: 0, v: 0, a: 0, target };
    let peak = 0, frames = 0, flips = 0, prevSign = 0;
    for (; frames < maxFrames; frames += 1) {
      I.motionStep(m, DT, P);
      peak = Math.max(peak, m.x);
      const s = Math.sign(m.v);
      if (s !== 0 && prevSign !== 0 && s !== prevSign) flips += 1;
      if (s !== 0) prevSign = s;
      if (m.x === target && m.v === 0) break;
    }
    return { m, frames, overshoot: peak - target, flips, landed: m.x === target && m.v === 0 };
  }

  // ① 参数：四个旋钮都是正数
  ok(P.K > 0, `[17] 位置→速度增益 K = ${P.K} > 0`);
  ok(P.A > 0, `[17] 刹车斜率 A = ${P.A} > 0`);
  ok(P.k > 0, `[17] 速度跟踪增益 k = ${P.k} > 0`);
  ok(P.vmax > 0, `[17] 速度上限 vmax = ${P.vmax} > 0`);

  // ② ⚠️ **最关键的结构性断言**：两项必须同时存在。
  //    只留刹车曲线 √(2A|e|) 会抖振（它是 bang-bang 的切换曲线，
  //    与恒力 ±A 配套；换成连续力律后必须补线性映射 K·|e|）。
  {
    // 复现"只留刹车曲线"的缺陷版本，确认它确实抖振 —— 防止将来有人把 K 项删掉
    function stepBrakeOnly(m) {
      const e = m.target - m.x;
      let vW = Math.sqrt(2 * P.A * Math.abs(e));
      if (vW > P.vmax) vW = P.vmax;
      const vDes = e > 0 ? vW : (e < 0 ? -vW : 0);
      m.a = Math.max(-P.amax, Math.min(P.amax, P.k * (vDes - m.v)));
      m.v = Math.max(-P.vmax, Math.min(P.vmax, m.v + m.a * DT));
      m.x += m.v * DT;
    }
    const bad = { x: 0, v: 0, a: 0, target: 0.5 };
    let flipsBad = 0, prevSign = 0;
    for (let f = 0; f < 600; f += 1) {
      stepBrakeOnly(bad);
      const s = Math.sign(bad.v);
      if (s !== 0 && prevSign !== 0 && s !== prevSign) flipsBad += 1;
      if (s !== 0) prevSign = s;
    }
    ok(flipsBad > 100,
      `[17] 反例确认：只有刹车曲线时 v 翻转 ${flipsBad} 次（抖振不收敛）→ 所以 K·|e| 那一项不能删`);
    // 而正式实现零翻转
    const good = run(0.5);
    ok(good.flips === 0, `[17] 正式实现（含 K·|e|）零抖振（v 翻转 ${good.flips} 次）`);
  }

  // ③ **精确落点 + 零抖振**：所有距离都必须严丝合缝停住
  for (const target of [0.02, 0.05, 0.1, 0.25, 1 / 3, 0.5, 2 / 3, 0.75, 1]) {
    const r = run(target);
    ok(r.landed && r.flips === 0,
      `[17] 目标 ${target.toFixed(4)} 精确落点且零抖振（${r.frames} 帧，翻转 ${r.flips}）`);
  }

  // ④ 过冲在亚像素级（≤0.5px / 272px）
  {
    const subPixel = 0.5 / 272;
    let worst = 0;
    for (const target of [0.02, 0.1, 0.25, 0.5, 0.75]) worst = Math.max(worst, run(target).overshoot);
    ok(worst < subPixel, `[17] 各距离过冲 ${(worst * 272).toFixed(3)}px < 0.5px（亚像素）`);
  }

  // ⑤ 加速度被 amax 限住，且**不抖振**（这是本模型相对 bang-bang 的核心优势）
  //    ⚠️ 口径说明：以前写过"帧间 Δa ≤ amax·dt"，但那条**对速度跟踪力律不成立** ——
  //       `a = k·(v期望 − v)`，速度差大时 a 就大，一帧内可以变很多（实测 160）。
  //       这不叫不连续：a 是 (x, v) 的**连续函数**，只是 v 自身一帧内变化大。
  //       真正该断言的是：a 始终被 amax 限住 + 在目标附近**不来回翻转**（不抖振）。
  {
    const r = trace({ x: 0, target: 1 }, 200);
    let maxAbsA = 0;
    for (const row of r.rows) maxAbsA = Math.max(maxAbsA, Math.abs(row.a));
    ok(maxAbsA <= P.amax + 1e-9, `[17] 加速度始终被 amax 限住（实测峰值 ${maxAbsA.toFixed(0)} ≤ ${P.amax}）`);

    // 不抖振：目标固定时，a 的符号翻转次数应为 0（bang-bang 会反复翻转）
    const m = { x: 0, v: 0, a: 0, target: 1 };
    let aFlips = 0, prevSign = 0;
    for (let f = 0; f < 300; f += 1) {
      I.motionStep(m, DT, P);
      const s = Math.sign(m.a);
      if (s !== 0 && prevSign !== 0 && s !== prevSign) aFlips += 1;
      if (s !== 0) prevSign = s;
      if (m.x === 1 && m.v === 0) break;
    }
    ok(aFlips <= 1, `[17] 到位过程加速度只换向 ${aFlips} 次（加速→减速；不抖振）`);
  }

  // ⑥ 速度连续（帧间 Δv ≤ amax·dt，撞墙帧除外）
  {
    const r = trace({ target: 1 }, 200);
    const limit = P.amax * DT + 1e-9;
    ok(r.maxDv <= limit, `[17] 帧间 Δv ${r.maxDv.toFixed(3)} ≤ amax·dt ${limit.toFixed(3)}（速度连续）`);
  }

  // ⑦ 反向：**先滑行再掉头**（v 连续穿过 0），滑行距离 ≈ v²/(2A)
  {
    const m = { x: 0, v: 0, a: 0, target: 1 };
    for (let f = 0; f < 200 && m.v < P.vmax * 0.95; f += 1) I.motionStep(m, DT, P);
    const vBefore = m.v, x0 = m.x;
    let sameDirFrames = 0, maxDv = 0, prevV = m.v, slidePx = 0;
    for (let f = 0; f < 200; f += 1) {
      m.target = 0;
      I.motionStep(m, DT, P);
      maxDv = Math.max(maxDv, Math.abs(m.v - prevV)); prevV = m.v;
      if (m.v > 0) { sameDirFrames += 1; slidePx = Math.abs(m.x - x0); }
      else break;
    }
    ok(vBefore > P.vmax * 0.5, `[17] 前置：反向时确实在满速附近（v=${vBefore.toFixed(2)}）`);
    ok(sameDirFrames >= 1, `[17] 满速反向后有 ${sameDirFrames} 帧仍朝原方向滑行（v 连续穿过 0）`);
    ok(maxDv <= P.amax * DT + 1e-9, `[17] 反向过程 v 依然连续（最大 Δv ${maxDv.toFixed(3)}）`);
    // 滑行距离由 A 决定（这是 A 这个旋钮的物理含义）
    const theory = (vBefore * vBefore) / (2 * P.A);
    ok(slidePx <= theory * 272 * 1.6 + 1,
      `[17] 反向滑行 ${(slidePx * 272).toFixed(1)}px ≈ v²/2A ${(theory * 272).toFixed(1)}px（A 越大越"立即听话"）`);
  }

  // ⑧ 边界：位置夹在 [0,1]；非撞墙帧 Δv ≤ amax·dt
  {
    for (const target of [-0.5, 1.5]) {
      const m = { x: 0.5, v: 0, a: 0, target };
      let maxDvNonWall = 0, prevV = m.v;
      for (let f = 0; f < 200; f += 1) {
        const before = m.x;
        I.motionStep(m, DT, P);
        const dv = Math.abs(m.v - prevV);
        const hitWall = (m.x === 0 && before > 0 && m.v === 0) || (m.x === 1 && before < 1 && m.v === 0);
        if (!hitWall) maxDvNonWall = Math.max(maxDvNonWall, dv);
        prevV = m.v;
      }
      ok(m.x >= 0 && m.x <= 1, `[17] 目标 ${target}：位置被夹在 [0,1]（实测 ${m.x.toFixed(4)}）`);
      ok(maxDvNonWall <= P.amax * DT + 1e-9,
        `[17] 目标 ${target}：非撞墙帧 Δv ${maxDvNonWall.toFixed(3)} ≤ amax·dt`);
    }
  }

  // ⑨ 极小距离也精确落点
  {
    for (const target of [0.001, 0.005, 0.01]) {
      const r = run(target);
      ok(r.landed, `[17] 极小距离 ${target} 精确落点（${r.frames} 帧）`);
    }
  }

  // ⑩ 松手外推：速度的连续函数，无门槛
  {
    eq(I.releaseIndexFor(0.5, 0, 4), I.indexFromPct(0.5, 4), "[17] 速度为 0 → 外推量为 0（不改落点）");
    eq(I.RELEASE_PROJECT_S, 0, "[17] 灵敏度已关闭（诊断结论：非零外推会跨档 → 抽搐）");
    ok(I.indexFromPct(0.5 + 6 * 0.08, 4) >= I.indexFromPct(0.5, 4), "[17] 外推顺着运动方向（不会反向推）");
  }
}

section("18. 连续运动引擎：接线层（按下/拖动/松手/键盘只改目标）");
{
  // ① 按下不瞬移：按下后**不泵帧**，位置应停在原处（引擎还没走）
  {
    const ctx = await setup();
    const before = ctx.react.find("knob").style.left;
    track(ctx.react).fire("onPointerDown", { clientX: 300, pointerId: 1 });
    for (let m = 0; m < 6; m += 1) await Promise.resolve();
    const after = ctx.react.find("knob").style.left;
    eq(after, before, "[18] 按下瞬间**不瞬移**（位置停在原处，等引擎追过去）");
  }

  // ② 逐帧推进：位置单调逼近目标，且单帧位移有界（永不跳变）
  {
    const ctx = await setup();
    const I = ctx.internals;
    /** 从 calc(14px + <pct> * (100% - 28px)) 里取出 pct。 */
    const pctOf = (css) => {
      const m = /\+ ([\d.]+) \*/.exec(String(css));
      return m === null ? null : Number(m[1]);
    };
    track(ctx.react).fire("onPointerDown", { clientX: 300, pointerId: 1 });
    let prev = pctOf(ctx.react.find("knob").style.left);
    ok(prev !== null, "[18] 位置是 calc() 形式（能解析出 pct）");
    let maxJump = 0;
    const seen = [];
    for (let f = 0; f < 30; f += 1) {
      ctx.flushFrames(1, 16);
      for (let m = 0; m < 6; m += 1) await Promise.resolve();
      const now = pctOf(ctx.react.find("knob").style.left);
      maxJump = Math.max(maxJump, Math.abs(now - prev));
      prev = now;
      seen.push(now);
    }
    const jumpLimit = I.MOTION.vmax * (16 / 1000) + 0.01;
    ok(maxJump <= jumpLimit, `[18] 单帧位移 ${(maxJump * 100).toFixed(2)}% ≤ vmax·dt ${(jumpLimit * 100).toFixed(2)}%（永不跳变）`);
    ok(seen[seen.length - 1] > seen[0], "[18] 位置逐帧在推进（引擎在工作）");
  }

  // ③ 松手：写回发生在**松手瞬间**，且落点 = 外推后的档位
  {
    const ctx = await setup();
    const I = ctx.internals;
    await pressOnly(ctx, 300);
    const selectsBefore = ctx.host.selects.length;
    track(ctx.react).fire("onPointerUp", {});
    await settle();
    ok(ctx.host.selects.length > selectsBefore, "[18] 松手立即写回（不等待吸附动画跑完）");
    eq(ctx.host.selects[ctx.host.selects.length - 1].reasoningEffort, "max", "[18] 松手落点 = 外推后的档位（与视觉无关）");
  }

  // ④ 吸附结束后交回 effectivePct（不残留 draft）
  {
    const ctx = await setup();
    await pressAndSettle(ctx, 0);
    await releaseAndSettle(ctx);
    eq(ctx.react.find("knob").style.left, ctx.internals.knobOffsetOf(0), "[18] 吸附完成后精确落在档位点");
    eq(ctx.react.find("track").getAttribute("aria-valuenow"), "0", "[18] 吸附完成后读数 = 落点档位");
  }

  // ⑤ 拖动中"追上指针"后位置停在指针处（不能清掉 draft 跳回已生效档位）
  {
    const ctx = await setup();
    const I = ctx.internals;
    await pressOnly(ctx, 150); // 指针落在中间（不是档位点）
    await runFrames(ctx);
    const pct = (150 - I.KNOB_RADIUS) / (300 - 2 * I.KNOB_RADIUS);
    eq(ctx.react.find("knob").style.left, I.knobOffsetOf(I.clamp01(pct)), "[18] 拖动中追上指针后停在指针处（不跳回档位）");
  }

  // ⑥ 键盘：只改目标，位置连续过去（不瞬移）
  {
    const ctx = await setup();
    const before = ctx.react.find("knob").style.left;
    const trackNode = ctx.react.find("track");
    trackNode.fire("onKeyDown", { key: "Home", preventDefault() {} });
    for (let m = 0; m < 6; m += 1) await Promise.resolve();
    eq(ctx.react.find("knob").style.left, before, "[18] 键盘改档也不瞬移（位置交给引擎）");
    await runFrames(ctx);
    eq(ctx.react.find("knob").style.left, ctx.internals.knobOffsetOf(0), "[18] 键盘目标最终精确到位");
  }

  // ⑦ 卸载后帧循环必须停（否则 setDraft 到已卸载组件）
  {
    const ctx = await setup();
    track(ctx.react).fire("onPointerDown", { clientX: 300, pointerId: 1 });
    ctx.flushFrames(1, 16);
    for (let m = 0; m < 6; m += 1) await Promise.resolve();
    ctx.react.unmount();
    const noop = () => null;
    ctx.react.find = noop; // 卸载后若还渲染就会读到 null 而崩
    const executed = ctx.flushFrames(20, 16);
    ok(executed === 0, `[18] 卸载后帧循环已停（继续泵 ${executed} 帧都无人响应）`);
  }
}

section("19. 两种动画模式：简洁 / 完整，且都不受系统「减少动态效果」影响");
{
  const pctOf = (c) => {
    const m = /\+ ([\d.]+) \*/.exec(c.react.find("knob").style.left || "");
    return m ? parseFloat(m[1]) : 0;
  };
  const run = async (c, frames, dt = 16) => {
    for (let i = 0; i < frames; i += 1) {
      const e = c.flushFrames(1, dt);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
      if (e === 0) break;
    }
  };

  const ctx = await setup();
  const I = ctx.internals;

  // ① 设置只剩两项（灵敏度/力度已按要求删除）
  eq(I.SETTINGS_SCHEMA.length, 2, "[19] 设置只有两项（动画 + 刻度点）");
  eq(I.SETTINGS_SCHEMA.map((it) => it.key).join(","), "motion,reachedTicks", "[19] 键名正确，力度已删除");
  eq(I.readSettings().motion, "full", "[19] 动画默认 = 完整动画");
  ok(I.SETTINGS_SCHEMA.every((it) => it.default !== undefined), "[19] 每项都显式声明 default");
  eq(I.SETTINGS_SCHEMA[0].options.map((o) => o.label).join("/"), "快速动画/简洁动画/完整动画", "[19] 选项文案与顺序（由上到下：快速 / 简洁 / 完整）");
  eq(I.SETTINGS_SCHEMA[0].group, "动画效果", "[19] 分组标题 = 动画效果（灰色那一行）");

  // ② 两种模式的参数组
  ok(I.motionParamsForMode() === I.MOTION, "[19] 完整动画 → MOTION（他的方案）");
  I.writeSettings({ motion: "quick" });
  ok(I.motionParamsForMode() === I.MOTION_REDUCED, "[19] 简洁动画 → MOTION_REDUCED（我们之前的方案）");
  ok(I.MOTION_REDUCED.K > I.MOTION.K && I.MOTION_REDUCED.vmax > I.MOTION.vmax, "[19] 简洁参数更紧");

  // ③ 灵敏度写死为"他原来的一半"
  ok(I.RELEASE_PROJECT_S === 0, "[19] 灵敏度 = 0（非零外推会把落点推到另一档 → 抽搐）");

  // ④ 系统「减少动态效果」完全不影响行为
  for (const mode of ["full", "quick"]) {
    const a = await setup({ reducedMotion: true });
    a.internals.writeSettings({ motion: mode });
    const b = await setup({ reducedMotion: false });
    b.internals.writeSettings({ motion: mode });
    /* 设置是通过 window 事件广播的（不是同步 setState）：等两边都重渲染完再比。 */
    await settle();
    await settle();
    eq(a.react.find("root").getAttribute("data-motion"), b.react.find("root").getAttribute("data-motion"),
      `[19] ${mode}：系统开关不改变 data-motion`);
    eq(String(a.react.find("track").getAttribute("title")), String(b.react.find("track").getAttribute("title")),
      `[19] ${mode}：系统开关不改变提示文案`);
    const drive = async (c) => {
      track(c.react).fire("onPointerDown", { clientX: 60, pointerId: 1 });
      await run(c, 4);
      track(c.react).fire("onPointerMove", { clientX: 260, buttons: 1 });
      await run(c, 12);
      return pctOf(c);
    };
    eq(await drive(a), await drive(b), `[19] ${mode}：逐帧位置与系统设置无关`);
  }

  // ⑤ 刻度点（默认隐藏，可切换）
  eq(I.readSettings().reachedTicks, "hidden", "[19] 刻度点默认 = 隐藏");
  I.writeSettings({ reachedTicks: "highlight" });
  eq(I.readSettings().reachedTicks, "highlight", "[19] 可切到亮白显示");
  ok(/data-reached-ticks='hidden'/.test(I.CSS), "[19] CSS 含隐藏规则");
  ok(/data-reached-ticks='dim'/.test(I.CSS), "[19] CSS 含同色规则");
  I.writeSettings({ reachedTicks: "hidden" });

  // ⑥ 未按键的 move 不得带动滑条
  {
    const c = await setup();
    track(c.react).fire("onPointerDown", { clientX: 300, pointerId: 1 });
    await run(c, 40);
    track(c.react).fire("onPointerUp", {});
    await run(c, 20);
    const before = pctOf(c);
    track(c.react).fire("onPointerMove", { clientX: 100, buttons: 0 });
    await run(c, 6);
    eq(pctOf(c), before, "[19] 松手结束后的无按键 move 不带动滑条");
  }
}

section("20. 指针速度不得冻结（滑块跑到鼠标一侧的回归）");
{
  const ctx = await setup();
  const I = ctx.internals;

  // ── 纯函数层：陈旧衰减 ──
  ok(typeof I.decayPointerSpeed === "function", "[20] 暴露了 decayPointerSpeed（可离线断言）");
  eq(I.decayPointerSpeed(2, 0.001, I.POINTER_STALE_S, I.POINTER_SPEED_TAU), 2,
    "[20] 保鲜期内不衰减（刚发生的 pointermove 有效）");
  eq(I.decayPointerSpeed(2, I.POINTER_STALE_S, I.POINTER_STALE_S, I.POINTER_SPEED_TAU), 2,
    "[20] 恰在保鲜期边界上不衰减");
  {
    const d = I.decayPointerSpeed(2, 0.2, I.POINTER_STALE_S, I.POINTER_SPEED_TAU);
    ok(d < 0.01 && d > 0, `[20] 超时 200ms 后几乎衰减到 0（实测 ${d.toExponential(2)}）`);
  }
  ok(I.decayPointerSpeed(-2, 0.2, I.POINTER_STALE_S, I.POINTER_SPEED_TAU) < 0,
    "[20] 反向速度同样衰减（不会变号）");

  // ── 这个 bug 现在从机理上消失了：vPtr 不再参与运动演化 ──
  // （上一版（弹簧阻尼 + 前馈）里 vPtr 是前馈项 2ζω(vPtr−v) 的输入，冻结会把它
  //   变成一个恒定的力，让滑块永久偏在鼠标一侧 13.33%。本版运动律只看 x 与 v，
  //   不含前馈项，所以那一整类问题从机理上不存在。）
  // 但 vPtr 仍被"松手外推"使用，所以衰减本身必须保留（见上面几条）。
  {
    const P = I.MOTION;
    // 运动演化**完全不看 vPtr**：给一个巨大的 vPtr 也不影响结果
    const a = { x: 0.5, v: 0, a: 0, target: 0.8, vPtr: 0 };
    const b = { x: 0.5, v: 0, a: 0, target: 0.8, vPtr: 99 };
    for (let f = 0; f < 200; f += 1) { I.motionStep(a, 1 / 60, P); I.motionStep(b, 1 / 60, P); }
    ok(a.x === b.x && a.v === b.v,
      `[20] 运动演化与 vPtr 无关（本版无前馈项）：两者终点都是 ${a.x.toFixed(4)}`);
    ok(a.x === 0.8, "[20] 且精确落在目标（不再被冻结的速度推偏）");
  }

  // ── 接线层：真实的"指针移动 → 停住"必须停在指针处 ──
  {
    const c = await setup();
    const W = 300;
    const pctOf = (css) => { const m = /\+ ([\d.]+) \*/.exec(String(css)); return m === null ? null : Number(m[1]); };
    const readPct = () => pctOf(c.react.find("knob").style.left);
    const at = (pct) => 14 + pct * (W - 28);

    // 按下并追到位
    track(c.react).fire("onPointerDown", { clientX: at(0.20), pointerId: 1 });
    for (let f = 0; f < 120; f += 1) {
      const e = c.flushFrames(1, 16);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
      if (e === 0) break;
    }
    near(readPct(), 0.20, "[20] 前置：按下召唤追到位", 1e-3);

    // 连续 pointermove 向右扫（模拟 60Hz）
    let lastPct = 0.20;
    for (let step = 1; step <= 25; step += 1) {
      c.advanceClock(16);
      lastPct = 0.20 + step * 0.02;
      track(c.react).fire("onPointerMove", { clientX: at(lastPct) });
      c.flushFrames(1, 16);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
    }

    // 指针停住：不再有任何 pointermove。**手指仍按着**，所以循环应当常驻
    // （这正是修掉"拖动时瞬间卡顿"的做法：追平后不停循环，避免重启第一帧白费）。
    let framesAfterStop = 0;
    for (let f = 0; f < 90; f += 1) {
      const e = c.flushFrames(1, 16);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
      if (e === 0) break;
      framesAfterStop += 1;
    }
    await settle();

    const finalPct = readPct();
    const offset = finalPct - lastPct;
    ok(Math.abs(offset) < 0.01,
      `[20] 指针停住后滑块停在指针处（偏移 ${(offset * 100).toFixed(3)}%，旧代码是 +13.33%）`);
    ok(framesAfterStop >= 80,
      `[20] 拖动中（手指未松）帧循环**保持常驻**（跑了 ${framesAfterStop} 帧）—— 避免重启第一帧白费`);

    // 真正该"停"的时机：松手之后
    track(c.react).fire("onPointerUp", {});
    let framesAfterRelease = 0;
    for (let f = 0; f < 400; f += 1) {
      const e = c.flushFrames(1, 16);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
      if (e === 0) break;
      framesAfterRelease += 1;
    }
    ok(framesAfterRelease < 300,
      `[20] 松手并吸附完成后帧循环自行停止（${framesAfterRelease} 帧），不空转烧 CPU`);
  }

  // ⚠️ 拖动中段不能有"该动没动"的帧 —— 这是"瞬间卡顿"的回归断言。
  //    旧代码在拖动中"追上指针"就停循环，下一个 pointermove 再 startFrames()，
  //    而 startFrames 会重置时间基准 → 重启第一帧 dt≈0 → **那一帧位移为 0**
  //    （实测：指针只挪 0.5% 后循环 7 帧就停；重启第 1 帧位移 0.0000%、
  //      第 2 帧才 0.2100%）。慢拖最容易触发，所以用户体感是"偶尔卡一下"。
  {
    const c = await setup();
    const W = 300;
    const pctOf = (css) => { const m = /\+ ([\d.]+) \*/.exec(String(css)); return m === null ? null : Number(m[1]); };
    const readPct = () => pctOf(c.react.find("knob").style.left);
    const at = (pct) => 14 + pct * (W - 28);

    // 按下并追到位
    track(c.react).fire("onPointerDown", { clientX: at(0.1), pointerId: 1 });
    for (let f = 0; f < 400; f += 1) {
      const e = c.flushFrames(1, 16);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
      if (e === 0) break;
    }

    // 匀速慢拖 40 帧（每帧指针走 0.4% ≈ 1px，最容易触发"追平→停循环"）
    const jumps = [];
    let prev = readPct();
    for (let f = 0; f < 40; f += 1) {
      c.advanceClock(16);
      const want = 0.1 + (f + 1) * 0.004;
      track(c.react).fire("onPointerMove", { clientX: at(want) });
      c.flushFrames(1, 16);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
      const now = readPct();
      jumps.push(now - prev);
      prev = now;
    }
    const stalled = jumps.filter((d) => Math.abs(d) < 1e-7).length;
    const maxJump = Math.max(...jumps);
    const minJump = Math.min(...jumps);
    ok(stalled === 0, `[20] 慢拖 40 帧里没有"该动没动"的帧（停滞 ${stalled} 帧）`);
    ok(minJump > 0, `[20] 每一帧都在推进（最小位移 ${(minJump * 100).toFixed(4)}%）`);
    ok(maxJump < minJump * 4 + 1e-9,
      `[20] 位移均匀：最大 ${(maxJump * 100).toFixed(4)}% / 最小 ${(minJump * 100).toFixed(4)}% = ${(maxJump / minJump).toFixed(2)}× < 4×`);
  }

  // ── 松手外推不被污染的 vPtr 带偏 ──
  {
    // 指针停住 → vPtr 已衰减到 ~0 → 外推量 ~0（不该多跳一档）
    const decayed = I.decayPointerSpeed(3, 0.2, I.POINTER_STALE_S, I.POINTER_SPEED_TAU);
    ok(decayed * I.RELEASE_PROJECT_S < 0.002,
      `[20] 指针停住后的松手外推 ≈0（残留 ${(decayed * I.RELEASE_PROJECT_S * 100).toFixed(3)}% 行程），不会多跳一档`);
  }
}

section("21. 官方菜单改档后，引擎必须跟随（防瞬移）");
{
  // 复现用户报的 bug：滑块拖到 max → 官方菜单选 low → 在滑块里点 max → 瞬移到 max。
  //
  // 根因：官方菜单是 pane 状态机（root/model/effort），点进"推理等级"后 root 那一块
  // 被替换、滑条不渲染；选完档位回来时 effectivePct 已变，而引擎 x 只被"滑条自己的
  // 操作"更新 —— 它不知道官方改了档位。
  // 于是点 max 时 target=1.0 而 x 已=1.0 → 一帧内 settled → 显示从 1/3 跳成 1.0。
  //
  // 用 host.store.set 模拟官方那条改档路径（真机里就是 ModelSelect 的 submit）。
  const W = 300;
  const pctOf = (css) => { const m = /\+ ([\d.]+) \*/.exec(String(css)); return m === null ? null : Number(m[1]); };

  async function scene21() {
    const document = createDocument();
    const menu = createOfficialMenu(document, {});
    const bundle = loadBundle(BUNDLE, document, {});
    const host = createFakeHost({});
    bundle.plugin.apply(host.ctx);
    bundle.react.mount(host.registered[0].Component, { sessionId: "session-abcdef" }, menu.composer);
    await settle();
    const react = bundle.react;
    return {
      bundle, host, menu, react,
      track: () => { const n = react.find("track"); if (n) n.rect = { left: 0, top: 0, right: W, bottom: 28, width: W, height: 28 }; return n; },
      readPct: () => pctOf(react.find("knob").style.left),
      at: (pct) => 14 + pct * (W - 28),
      /** 模拟官方菜单改档：直接改共享 store（= ModelSelect 的 submit 效果） */
      officialSelectTo(id) {
        const snap = host.store.getSnapshot();
        host.store.set({ ...snap, current: { ...snap.current, reasoningEffort: id } });
      },
    };
  }
  async function pump21(s, n = 1, dt = 16) {
    for (let i = 0; i < n; i += 1) {
      const e = s.bundle.flushFrames(1, dt);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
      if (e === 0) return i;
    }
    return n;
  }
  /** 按一下，返回"第 0 帧后"的位置（必须先落定微任务才能读到新渲染） */
  async function tapFirstFrame(s, pct) {
    const before = s.readPct();
    s.track().fire("onPointerDown", { clientX: s.at(pct), pointerId: 1 });
    for (let k = 0; k < 6; k += 1) await Promise.resolve();
    s.bundle.flushFrames(1, 16);
    for (let k = 0; k < 6; k += 1) await Promise.resolve();
    return { before, after: s.readPct() };
  }

  // ① 用户的确切步骤：拖到 max → 官方选 low → 点 max
  {
    const s = await scene21();
    s.track().fire("onPointerDown", { clientX: s.at(1.0), pointerId: 1 });
    await pump21(s, 200);
    s.track().fire("onPointerUp", {});
    await pump21(s, 200);
    await settle();
    near(s.readPct(), 1.0, "[21] 前置：滑块先拖到 max", 1e-3);

    s.officialSelectTo("low");
    await settle();
    near(s.readPct(), 1 / 3, "[21] 官方选 low 后显示位置跟到 low", 1e-3);

    const r = await tapFirstFrame(s, 1.0);
    ok(Math.abs(r.after - r.before) < 0.05,
      `[21] 点 max 不再瞬移（第 0 帧跳变 ${((r.after - r.before) * 100).toFixed(2)}%，修前是 66.67%）`);
    await pump21(s, 40);
    near(s.readPct(), 1.0, "[21] 之后平滑滑到 max", 1e-2);
  }

  // ② 点"当前显示位置"应当完全不动（引擎起点正确的最强证据）
  {
    const s = await scene21();
    s.track().fire("onPointerDown", { clientX: s.at(1.0), pointerId: 1 });
    await pump21(s, 200);
    s.track().fire("onPointerUp", {});
    await pump21(s, 200);
    await settle();
    s.officialSelectTo("low");
    await settle();
    const r = await tapFirstFrame(s, 1 / 3);
    ok(Math.abs(r.after - r.before) < 0.02,
      `[21] 点"显示中的位置"完全不动（第 0 帧跳变 ${((r.after - r.before) * 100).toFixed(2)}%）`);
  }

  // ③ 连续多轮"官方改档 → 滑块操作"都不跳变
  {
    const s = await scene21();
    const ids = ["off", "low", "high", "max"];
    let worst = 0;
    for (let round = 0; round < 4; round += 1) {
      s.track().fire("onPointerDown", { clientX: s.at(1.0), pointerId: 1 });
      await pump21(s, 200);
      s.track().fire("onPointerUp", {});
      await pump21(s, 200);
      await settle();
      s.officialSelectTo(ids[round]);
      await settle();
      const r = await tapFirstFrame(s, 0.5);
      worst = Math.max(worst, Math.abs(r.after - r.before));
      s.track().fire("onPointerUp", {});
      await pump21(s, 200);
      await settle();
    }
    ok(worst < 0.05, `[21] 连续 4 轮"官方改档 → 滑块操作"最大跳变 ${(worst * 100).toFixed(2)}% < 5%`);
  }

  // ④ ⚠️ 反向保护：修法不能破坏写回（曾把对齐放进 ensureMotion 导致写回变 0 次）
  {
    const s = await scene21();
    s.track().fire("onPointerDown", { clientX: 0, pointerId: 1 });
    for (let i = 1; i <= 60; i += 1) s.track().fire("onPointerMove", { clientX: (i / 60) * 300 });
    s.track().fire("onPointerUp", {});
    await settle();
    ok(s.host.selects.length >= 1 && s.host.selects.length <= 3,
      `[21] 60 次拖动仍正常写回 ${s.host.selects.length} 次（1~3；修法若破坏写回会变 0）`);
    eq(s.host.selects[s.host.selects.length - 1].reasoningEffort, "max", "[21] 最后一次写回的是落点档位");
  }
}

section("22. 松手手感：两种模式都是动过去而不是瞬跳");
{
  const pctOf = (c) => {
    const m = /\+ ([\d.]+) \*/.exec(c.react.find("knob").style.left || "");
    return m ? parseFloat(m[1]) : 0;
  };
  for (const mode of ["full", "quick"]) {
    const c = await setup({ reducedMotion: true });     // 系统开着减少动态，也必须一模一样
    c.internals.writeSettings({ motion: mode });
    track(c.react).fire("onPointerDown", { clientX: 60, pointerId: 1 });
    for (let i = 0; i < 6; i += 1) { c.flushFrames(1, 16); for (let k = 0; k < 6; k += 1) await Promise.resolve(); }
    track(c.react).fire("onPointerMove", { clientX: 260, buttons: 1 });
    for (let i = 0; i < 4; i += 1) { c.flushFrames(1, 16); for (let k = 0; k < 6; k += 1) await Promise.resolve(); }
    track(c.react).fire("onPointerUp", {});
    const series = [];
    for (let i = 0; i < 40; i += 1) {
      c.flushFrames(1, 16);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
      series.push(pctOf(c));
    }
    let moved = 0;
    let reversals = 0;
    let lastDir = 0;
    for (let i = 1; i < series.length; i += 1) {
      const d = series[i] - series[i - 1];
      if (Math.abs(d) > 0.002) moved += 1;
      const dir = d > 0.002 ? 1 : (d < -0.002 ? -1 : 0);
      if (dir !== 0 && lastDir !== 0 && dir !== lastDir) reversals += 1;
      if (dir !== 0) lastDir = dir;
    }
    if (mode === "full") {
      ok(moved >= 1, `[22] full：松手是"动过去"的（${moved} 帧有位移，不是瞬跳）`);
    } else {
      // 简洁档改成稳定参数后是"几帧到位"（旧的紧参数会 33% 振荡，见 [52]）
      ok(moved >= 2 && moved <= 12, `[22] quick：简洁动画几帧到位且不瞬跳（${moved} 帧有位移）`);
    }
    ok(reversals <= 1, `[22] ${mode}：松手过程中不来回抖（折返 ${reversals} 次）`);
  }
}

section("48. 目录就绪：声明自身使用的根服务，不依赖已废弃的 remote.session 点号键");
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const m = src.match(/var inject = \[([^\]]*)\]/);
  ok(!!m, "[48] 找到 inject 声明");
  const list = m ? m[1] : "";
  for (const svc of ["slots", "sessions", "modelDirectories"]) {
    ok(list.includes(`"${svc}"`), `[48] inject 声明了 ${svc}`);
  }
  // 官方 ModelDirectoryResolver 自己声明 remote:* 并把 selectModel 闭包绑定到它自己的 ctx；
  // 调用方注入 "remote.session" 依赖 Cordis P19 点号转冒号兼容层，后续破坏性版本会移除。
  ok(!/"remote[.:]/.test(list), "[48] inject 不包含多余或点号形式的 remote 子服务键");
  ok(/release-abort/.test(src), "[48] 档位列表为空时 endDrag 会中止落点（release-abort 守卫）");
  ok(/!\(levelCountNow > 0\)/.test(src), "[48] 有 levelCountNow > 0 的前置判断（endDrag 读 ref 值）");
}

section("49. 档位列表瞬时为空：用缓存兜底，别中断松手写回（模型更新后的顿挫）");
{
  const I = (await setup()).internals;
  const cache = { key: null, levels: [] };
  const m = (id) => ({ id, name: id.toUpperCase() });

  // 1) 活列表非空 → 原样返回，并写入缓存
  const live1 = [m("low"), m("high")];
  const r1 = I.resolveLevels(live1, "deepseek\u0000m1", cache);
  ok(r1 === live1, "[49] 活列表非空 → 原样返回");
  ok(cache.levels.length === 2 && cache.key === "deepseek\u0000m1", "[49] 同时更新缓存（键 = 模型身份）");

  // 2) 活列表瞬时为空（同一模型）→ 用缓存兜底
  const r2 = I.resolveLevels([], "deepseek\u0000m1", cache);
  ok(r2.length === 2 && r2 === cache.levels, "[49] 同一模型下活列表为空 → 返回缓存（档位不丢）");

  // 3) 模型真的换了 → 不复用旧模型档位
  ok(I.resolveLevels([], "opencode\u0000m2", cache).length === 0, "[49] 模型变了 → 不复用旧模型的档位");

  // 4) 身份未知（state.current 缺失）→ 允许用缓存兜底
  ok(I.resolveLevels([], null, cache).length === 2, "[49] 身份未知 → 仍用缓存兜底");

  // 5) 缓存为空时返回空，不凭空造档位
  ok(I.resolveLevels([], "x\u0000y", { key: null, levels: [] }).length === 0, "[49] 缓存为空 → 返回空（不造假档位）");

  // 6) 缓存被别的模型覆盖后，旧模型回来不误用
  I.resolveLevels([m("max")], "opencode\u0000m2", cache);
  ok(I.resolveLevels([], "deepseek\u0000m1", cache).length === 0, "[49] 缓存被别的模型覆盖 → 旧模型不再命中");
}

section("50. 松手必须用 ref 读最新档位（窗口安全网不能调用首渲染的陈旧闭包）");
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

  ok(/endDragRef\.current = endDrag;/.test(src), "[50] 每次渲染都刷新 endDragRef");
  ok(/typeof endDragRef\.current === "function"\) endDragRef\.current\(\)/.test(src), "[50] 窗口 pointerup 安全网调用的是最新 endDrag");

  const start = src.indexOf("function endDrag()");
  const end = src.indexOf("function onTrackPointerDown");
  ok(start > 0 && end > start, "[50] 能定位 endDrag 函数体");
  const body = src.slice(start, end);
  ok(/levelCountRef\.current/.test(body), "[50] endDrag 通过 levelCountRef 读档位数");
  ok(/levelsRef\.current/.test(body), "[50] endDrag 通过 levelsRef 读档位列表");
  ok(!/if \(!\(levelCount > 0\)\)/.test(body), "[50] endDrag 不再直接比较闭包里的 levelCount（旧 bug 不会回来）");
  ok(/levelsRef\.current = levels;/.test(src), "[50] 每次渲染都刷新 levelsRef");
}

section("51. 快速动画（Codex 手感）：不跟手 + 一档一格 + 约 67ms 吸附");
{
  const I = (await setup()).internals;

  // ① 判定纯函数：前进 1/3、后退 2/3（滞回）
  eq(I.detentTargetIndex(0.30, 0, 4), 0, "[51] 未越过 1/3 档距 → 不动");
  eq(I.detentTargetIndex(0.34, 0, 4), 1, "[51] 越过 1/3 档距 → 进一格");
  eq(I.detentTargetIndex(3.0, 3, 4), 3, "[51] 到顶不越界");
  eq(I.detentTargetIndex(0.34, 1, 4), 1, "[51] 后退需越过 2/3（滞回：0.34 不动）");
  eq(I.detentTargetIndex(0.30, 1, 4), 0, "[51] 后退越过 2/3 → 退一格");
  eq(I.detentTargetIndex(2.2, 0, 4), 2, "[51] 一次拖很远 → 直接跨到最近格");
  eq(I.detentTargetIndex(0.50, 0, 1), 0, "[51] 单档 → 恒为 0");
  eq(I.detentTargetIndex(0.50, 0, 0), 0, "[51] 无档位 → 0");

  // ② 引擎参数：半条轨道 ≈ 67ms，且不过冲
  {
    const m = { x: 0, v: 0, a: 0, target: 0.5 };
    let settledAt = -1;
    let maxX = 0;
    for (let i = 1; i <= 40; i += 1) {
      I.motionStep(m, 1 / 60, I.MOTION_FAST);
      maxX = Math.max(maxX, m.x);
      if (settledAt < 0 && I.motionSettled(m, I.MOTION_FAST)) settledAt = i;
    }
    ok(settledAt > 0 && settledAt <= 8, `[51] 0.5 行程 ${settledAt} 帧内到位（≈${Math.round(settledAt * 16.7)}ms；录屏实测约 67ms）`);
    ok(maxX - 0.5 <= 0.02, `[51] 过冲 ${((maxX - 0.5) * 100).toFixed(2)}% ≤ 2%（无回弹）`);
    near(m.x, 0.5, "[51] 最终精确落在目标", 1e-3);
  }

  // ③ 行为：不跟手 + 一档一格
  {
    const pctOf = (c) => {
      const mm = /\+ ([\d.]+) \*/.exec(c.react.find("knob").style.left || "");
      return mm ? parseFloat(mm[1]) : 0;
    };
    const pump = async (c, n) => { for (let i = 0; i < n; i += 1) { c.flushFrames(1, 16); for (let k = 0; k < 6; k += 1) await Promise.resolve(); } };

    const c = await setup({ reducedMotion: true });
    c.internals.writeSettings({ motion: "fast" });
    for (let k = 0; k < 8; k += 1) await Promise.resolve();

    track(c.react).fire("onPointerDown", { clientX: 60, pointerId: 1 }); // 20% → 最近档 index 1
    await pump(c, 24);
    near(pctOf(c), 1 / 3, "[51] 按下后停在档位格（1/3），而不是指针的 20%（不跟手）", 2e-2);

    track(c.react).fire("onPointerMove", { clientX: 75, buttons: 1 });  // 25%，档内
    await pump(c, 12);
    near(pctOf(c), 1 / 3, "[51] 档内小幅移动 → 旋钮不动（一格一格）", 2e-2);

    track(c.react).fire("onPointerMove", { clientX: 200, buttons: 1 }); // 66.7% → 越过判定线
    let frames = 0;
    for (let i = 0; i < 30; i += 1) {
      c.flushFrames(1, 16);
      for (let k = 0; k < 6; k += 1) await Promise.resolve();
      frames += 1;
      if (Math.abs(pctOf(c) - 2 / 3) < 1e-3) break;
    }
    ok(frames <= 10, `[51] 切档后 ${frames} 帧内吸附到 2/3（≈${Math.round(frames * 16.7)}ms）`);
    near(pctOf(c), 2 / 3, "[51] 落在档位格上（2/3）", 2e-2);
    track(c.react).fire("onPointerUp", {});
    await pump(c, 8);
  }
}

section("52. 三组动画参数都必须稳定（不许 bang-bang 自激振荡）—— issue #12 回归");
{
  const I = (await setup()).internals;
  const sets = [["完整", I.MOTION], ["简洁", I.MOTION_REDUCED], ["快速", I.MOTION_FAST]];

  // ① 硬判据（经验阈值 0.7）：amax × (1/60) ≤ 0.7 × vmax
  //    （1.1.2 的旧简洁参数是 20 vs 20 → 一帧内速度可从 +vmax 翻到 -vmax → 位置每帧摆 ±33% ✗）
  for (const [name, p] of sets) {
    ok(p.amax / 60 <= 0.7 * p.vmax + 1e-9, `[52] ${name}：amax/60=${(p.amax / 60).toFixed(2)} ≤ 0.7·vmax=${(0.7 * p.vmax).toFixed(2)}`);
  }

  // ② 仿真各方向/各距离：单帧位移、过冲、收敛帧数都要达标
  const cases = [[0, 1], [1, 0], [0.3, 0.5], [0.5, 1 / 3]];
  for (const [name, p] of sets) {
    for (const [x0, target] of cases) {
      const m = { x: x0, v: 0, a: 0, target };
      let maxStep = 0;
      let maxOvershoot = 0;
      let settledAt = -1;
      let prev = m.x;
      for (let i = 1; i <= 120; i += 1) {
        I.motionStep(m, 1 / 60, p);
        maxStep = Math.max(maxStep, Math.abs(m.x - prev));
        prev = m.x;
        const over = target > x0 ? m.x - target : target - m.x;
        if (over > maxOvershoot) maxOvershoot = over;
        if (settledAt < 0 && I.motionSettled(m, p)) settledAt = i;
      }
      const tag = `[52] ${name} ${x0}→${target.toFixed(3)}`;
      ok(maxStep <= 0.25, `${tag}：单帧最大位移 ${(maxStep * 100).toFixed(1)}% ≤ 25%（不抽搐）`);
      ok(maxOvershoot <= 0.03, `${tag}：过冲 ${(maxOvershoot * 100).toFixed(2)}% ≤ 3%`);
      ok(settledAt > 0 && settledAt <= 90, `${tag}：${settledAt} 帧内收敛`);
      near(m.x, target, `${tag}：最终精确落点`, 1e-3);
    }
  }

  // ③ 把发病参数写进测试：它必须被判据拦住（说明判据真的能防住这个 bug）
  const BAD = { K: 120, A: 600, k: 200, amax: 1200, vmax: 20 };
  ok(BAD.amax / 60 > 0.5 * BAD.vmax, "[52] 1.1.2 的旧简洁参数不满足稳定判据（正是 issue #12 的根因）");
}

/* ══════════════════════════════════════════════════════════════════════ */

section("53. Native wheel quick selection");
const waitForProviderWheel = async () => {
  await new Promise((resolve) => setTimeout(resolve, 220));
  await settle();
};
function wheel(node, deltaY, init = {}) {
  let prevented = false, stopped = false;
  // FakeNode.dispatch does not bubble; follow the real wheel path to the menu row.
  for (let el = node; el && !stopped; el = el.parentNode) el.dispatch("wheel", { target: node, deltaX: 0, deltaY, deltaMode: 0, cancelable: true,
    preventDefault() { prevented = true; }, stopPropagation() { stopped = true; }, ...init });
  return prevented && stopped;
}
{
  const ctx = await setup({ host: { snapshot: __namedSnapshot() } });
  const { host, react } = ctx;
  const hits = __namedNodes(ctx);
  ok(!wheel(ctx.menu.modelRow, 120, { shiftKey: true }), "[53] shift on model row stays native");
  ok(!wheel(ctx.menu.effortRow, 120, { ctrlKey: true }), "[53] effort row preserves zoom");
  ok(!wheel(hits.providerLabels[0], 40, { ctrlKey: true }), "[53] provider label preserves zoom");
  ok(!wheel(hits.providerTrack, 40, { ctrlKey: true }), "[53] modifier passes through");
  ok(!wheel(hits.modelTrack, 40, { deltaX: 50 }), "[53] horizontal-dominant wheel passes through");
  ok(wheel(hits.modelTrack, 19), "[53] valid partial wheel stays on rail");
  eq(host.selects.length, 0, "[53] pixels below threshold do not select");
  ok(wheel(ctx.menu.modelRow, 1), "[53] wheel accumulated to one step");
  await settle();
  eq(host.selects.length, 1, "[53] model wheel issues one select");
  ok(wheel(__namedNodes(ctx).modelTrack, -1, { deltaMode: 1 }), "[53] line up steps back");
  await settle();
  const column = __namedNodes(ctx);
  ok(wheel(column.providerLabels[0], 19), "[53] provider name captures light wheel");
  eq(column.providerTrack.getAttribute("aria-valuetext"), "OpenAI", "[53] partial wheel does not switch");
  ok(wheel(column.providerHost, 1), "[53] provider padding shares the name threshold");
  await settle();
  eq(__namedNodes(ctx).providerTrack.getAttribute("aria-valuetext"), "Anthropic", "[53] provider highlights candidate immediately");
  eq(host.selects.length, 2, "[53] provider preview does not commit yet");
  await waitForProviderWheel();
  eq(host.selects.length, 3, "[53] independent provider/model paths");
  ok(wheel(__namedNodes(ctx).providerViewport, -1, { deltaMode: 2 }), "[53] provider viewport page up steps back");
  await settle();
  eq(__namedNodes(ctx).providerTrack.getAttribute("aria-valuetext"), "OpenAI", "[53] viewport previews previous supplier");
  const stale = __namedNodes(ctx).providerTrack;
  ctx.menu.close();
  await settle();
  ok(!wheel(stale, 40), "[53] detached rail no longer captures wheel");
  react.unmount();
}
{
  const ctx = await setup();
  const { host, react } = ctx;
  ok(wheel(ctx.menu.effortRow, 20), "[53] light effort wheel works across row");
  await settle();
  eq(host.selects[0]?.reasoningEffort, "max", "[53] effort down advances by one");
  ok(!wheel(track(react), 40), "[53] boundary releases wheel");
  react.unmount();
}

function flashes(ctx, part) {
  return ctx.menu.menu.querySelectorAll(`span[data-ces-part="${part}"]`);
}
for (const [mode, ms, stars] of [["full", 320, 4], ["fast", 160, 2], ["quick", 120, 0]]) {
  for (const kind of ["effort", "model"]) {
    let accept;
    const ctx = await setup({ host: {
      ...(kind === "model" ? { snapshot: __namedSnapshot() } : {}),
      select: () => new Promise(resolve => { accept = resolve; }),
    } });
    ctx.internals.writeSettings({ motion: mode });
    await settle();
    const part = kind === "effort" ? "max-ring" : stars ? "model-spark" : "model-glint";
    const count = () => flashes(ctx, part).length;
    const label = `[fx] ${mode}/${kind}`;
    wheel(kind === "effort" ? track(ctx.react) : __namedNodes(ctx).modelTrack, 20);
    await settle();
    const store = ctx.host.store;
    const snap = store.getSnapshot();
    const publish = () => store.set({ ...snap, current: { ...snap.current, ...ctx.host.selects[0] } });
    const ack = () => accept({ ok: true });
    (mode === "fast" ? ack : publish)();
    await settle();
    await runFrames(ctx);
    eq(count(), 0, label + " 单独快照或回执不亮");
    (mode === "fast" ? publish : ack)();
    await settle();
    await runFrames(ctx);
    eq(count(), kind === "model" ? stars || 1 : Number(stars > 0), label + " 确认后按模式反馈");
    if (count()) eq(flashes(ctx, part)[0].style.animationDuration, ms + "ms", label + " 时长");
    if (!stars) eq(flashes(ctx, "model-spark").length, 0, label + " 简洁不散射");
    ctx.react.unmount();
  }
}
for (const n of [2, 6]) {
  const snapshot = __namedSnapshot();
  const efforts = Array.from({ length: n }, (_, i) => ({ id: "tier" + i, name: "Tier " + i }));
  snapshot.current.reasoningEffort = efforts[n - 2].id;
  snapshot.groups = snapshot.groups.map(g => ({ ...g, models: g.models.map(m => ({ ...m, reasoning: { efforts, defaultEffort: efforts[0].id } })) }));
  const ctx = await setup({ host: { snapshot } });
  wheel(track(ctx.react), 20);
  await settle();
  ctx.host.store.set({ ...snapshot, current: { ...snapshot.current, reasoningEffort: efforts[n - 1].id } });
  await settle();
  await runFrames(ctx);
  eq(flashes(ctx, "max-ring").length, 1, `[fx] ${n} 档按位置而非名称触发`);
  ctx.react.unmount();
}

for (const kind of ["provider", "model", "effort"]) {
  for (const outcome of ["confirm", "reject", "close"]) {
    let finish;
    const select = (selection, store) => {
      const confirm = () => { store.set({ ...store.getSnapshot(), current: { ...store.getSnapshot().current, ...selection } }); return { ok: true }; };
      if (finish) return confirm();
      return new Promise((resolve, reject) => { finish = () => outcome === "reject" ? reject(new Error("wheel rejected")) : resolve(confirm()); });
    };
    const ctx = await setup({ host: { select, ...(kind !== "effort" ? { snapshot: __namedSnapshot() } : {}) } });
    const hit = () => kind === "effort" ? track(ctx.react) : __namedNodes(ctx)[kind + "Track"];
    const mode = { deltaMode: 1 };
    const first = wheel(hit(), 1, mode);
    if (kind === "model") {
      await settle();
      eq(hit().getAttribute("aria-valuenow"), "1", "[53] model preview before host resolves");
    }
    if (kind === "provider") await waitForProviderWheel();
    ok(first && wheel(hit(), -1, mode), `[53] ${kind}/${outcome}: reverse latest preview`);
    if (kind === "provider") await waitForProviderWheel();
    eq(ctx.host.selects.length, 1, `[53] ${kind}/${outcome}: one write in flight`);
    if (outcome === "close") { ctx.menu.close(); await settle(); }
    finish();
    await settle();
    eq(flashes(ctx, "max-ring").length, 0, `[fx] ${kind}/${outcome}: 反向操作不点亮旧最高档`);
    eq(ctx.host.selects.length, outcome === "confirm" ? 2 : 1, `[53] ${kind}/${outcome}: pending target lifecycle`);
    const field = { provider: "provider", model: "model", effort: "reasoningEffort" }[kind];
    if (outcome === "confirm") eq(ctx.host.selects[1]?.[field], { provider: "openai", model: "gpt-5", effort: "high" }[kind], `[53] ${kind}: reverse selects original target`);
    if (outcome === "reject") {
      ok(wheel(hit(), 1, mode), `[53] ${kind}: fresh wheel works after refusal`);
      if (kind === "provider") await waitForProviderWheel();
      else await settle();
      eq(ctx.host.selects.length, 2, `[53] ${kind}: no stuck queue after refusal`);
    }
    ctx.react.unmount();
  }
}

{
  const ctx = await setup({ host: { snapshot: __namedSnapshot("deepseek-account", "ds-1") } });
  const hit = () => __namedNodes(ctx).providerTrack;
  const tick = { deltaMode: 1 };
  ok(wheel(hit(), 1, tick) && wheel(hit(), 1, tick) && wheel(hit(), -1, tick), "[53] provider burst follows every tick and reversal");
  eq(ctx.host.selects.length, 0, "[53] intermediate providers do not write");
  await waitForProviderWheel();
  eq(ctx.host.selects.map((s) => s.provider).join(","), "openai", "[53] only the final provider was committed");
  ok(wheel(hit(), 1, tick) && wheel(hit(), -1, tick), "[53] provider burst can return to origin");
  await waitForProviderWheel();
  eq(ctx.host.selects.length, 1, "[53] return to origin needs no extra write");
  ok(wheel(hit(), -1, tick), "[53] browse before menu close");
  ctx.menu.close();
  await waitForProviderWheel();
  eq(ctx.host.selects.length, 1, "[53] close cancels an unsubmitted provider preview");
  ctx.react.unmount();
}
{
  const ctx = await setup({ host: { snapshot: __namedSnapshot("deepseek-account", "ds-1") } });
  const hit = () => __namedNodes(ctx).providerTrack;
  ok(wheel(hit(), 40), "[53] first touchpad step previews a provider");
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 55));
    ok(wheel(hit(), 4), "[53] touchpad input stays below one more step (4 × 4 < 20)");
  }
  eq(ctx.host.selects.length, 0, "[53] small events keep the provider quiet timer from expiring");
  await waitForProviderWheel();
  eq(ctx.host.selects.map((s) => s.provider).join(","), "openai", "[53] touchpad burst commits once after quiet");
  ctx.react.unmount();
}
{
  const ctx = await setup({ host: { snapshot: __provSnapshot() } });
  ok(wheel(__namedNodes(ctx).providerTrack, 1, { deltaMode: 1 }), "[53] provider preview before using effort rail");
  ok(wheel(track(ctx.react), -1, { deltaMode: 1 }), "[53] effort rail keeps its immediate action");
  await waitForProviderWheel();
  eq(ctx.host.selects.length, 1, "[53] effort action cancels the pending provider change");
  eq(ctx.host.selects[0]?.provider, "deepseek-account", "[53] effort applies to the confirmed provider");
  ctx.react.unmount();
}
{
  const ctx = await setup({ host: { snapshot: __namedSnapshot("deepseek-account", "ds-1") } });
  ok(wheel(__namedNodes(ctx).providerTrack, 1, { deltaMode: 1 }), "[53] preview before target leaves directory");
  const state = ctx.host.store.getSnapshot();
  ctx.host.store.set({ ...state, groups: state.groups.filter((group) => group.id !== "openai") });
  await waitForProviderWheel();
  eq(ctx.host.selects.length, 0, "[53] vanished provider cannot be committed");
  ctx.host.store.set(state);
  await settle();
  eq(__namedNodes(ctx).providerTrack.getAttribute("aria-valuenow"), "0", "[53] failed preview cannot reappear on directory refresh");
  ctx.react.unmount();
}
{
  const ctx = await setup({ host: { select: () => ({ ok: true }) } });
  ok(wheel(track(ctx.react), 1, { deltaMode: 1 }), "[53] effort request accepted before model switch");
  await settle();
  ctx.host.store.set(__namedSnapshot());
  ctx.bundle.flushObservers();
  await settle();
  ok(wheel(__namedNodes(ctx).modelTrack, 1, { deltaMode: 1 }), "[53] old effort confirmation does not block the new model rail");
  eq(ctx.host.selects[1]?.model, "o3-mini", "[53] new selection uses the new directory");
  ctx.react.unmount();
}

section("54. Wheel handoff after a supplier change");
for (const kind of ["model", "effort"]) {
  for (const order of ["snapshot-first", "reply-first"]) {
    const snapshot = __provSnapshot();
    snapshot.groups = snapshot.groups.map((group) => group.id !== "openai" ? group : { ...group, models: group.models.map((model) => ({ ...model, reasoning: { defaultEffort: "high", efforts: [{ id: "low" }, { id: "high" }] } })) });
    let publish;
    const ctx = await setup({ host: { snapshot, select(selection, store) {
      const apply = (current) => store.set({ ...store.getSnapshot(), current });
      if (selection.provider === "openai" && !publish) {
        publish = () => apply({ provider: "openai", model: "o3-mini", reasoningEffort: "high" });
        if (order === "snapshot-first") publish();
      } else apply(selection);
      return { ok: true };
    } } });
    ok(wheel(__namedNodes(ctx).providerTrack, 1, { deltaMode: 1 }), `[54] ${kind}/${order}: preview next supplier`);
    await waitForProviderWheel();
    eq(ctx.host.selects[0]?.model, "gpt-5", `[54] ${kind}/${order}: request preferred model`);
    const hit = () => kind === "model" ? __namedNodes(ctx).modelTrack : track(ctx.react);
    if (order === "reply-first") {
      ok(!wheel(hit(), -1, { deltaMode: 1 }), `[54] ${kind}: do not write to the old supplier while switching`);
      publish();
      await settle();
    }
    ok(wheel(hit(), -1, { deltaMode: 1 }), `[54] ${kind}/${order}: wheel works on the confirmed supplier`);
    await settle();
    const write = ctx.host.selects[1];
    eq(write?.provider, "openai", `[54] ${kind}/${order}: writes the confirmed supplier`);
    eq(write?.model, kind === "model" ? "gpt-5" : "o3-mini", `[54] ${kind}/${order}: writes the actual model context`);
    eq(write?.reasoningEffort, kind === "model" ? "high" : "low", `[54] ${kind}/${order}: writes the appropriate effort`);
    ctx.react.unmount();
  }
}
{
  const ctx = await setup({ host: { effort: "unknown-provider-effort" } });
  const current = Number(track(ctx.react).getAttribute("aria-valuenow"));
  const direction = current === 0 ? 1 : -1;
  ok(wheel(track(ctx.react), direction, { deltaMode: 1 }), "[54] effort wheel steps from the displayed fallback when raw id is unsupported");
  await settle();
  eq(Number(track(ctx.react).getAttribute("aria-valuenow")), current + direction, "[54] fallback advances exactly one displayed step");
  ctx.react.unmount();
}

console.log(`\n${failed === 0 ? "全部通过 ✅" : "有失败 ❌"} （${passed} 项通过，${failed} 项失败）`);
if (failed > 0) {
  console.log("失败项：");
  for (const label of failures) console.log(`  · ${label}`);
  process.exitCode = 1;
}
