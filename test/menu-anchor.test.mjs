// DSH 0.4: run the real bridge in Edge, not a serialized, already positioned menu.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'ces-anchor-'));
const page = join(dir, 'menu.html');
const client = new URL('../lib/client.js', import.meta.url).href;
const scenarios = [
  [1200, 823, 418, 775], [795, 823, 418, 775], [1440, 900, 1200, 840],
  [900, 640, 18, 560], [900, 640, 350, 28], [390, 760, 160, 695],
  [1000, 823, 418, 775], [676, 823, 418, 775], [900, 420, 350, 205],
];
function run() {
  const button = document.querySelector('#trigger'), menu = document.querySelector('#menu');
  const rect = () => {
    const r = menu.getBoundingClientRect(), t = button.getBoundingClientRect();
    return {x:r.left, y:r.top, w:r.width, h:r.height, gap:t.top < 100 ? r.top-t.bottom : t.top-r.bottom,
      layout:menu.dataset.cesProviderLayout, area:getComputedStyle(menu).positionArea,
      left:menu.style.left, anchored:menu.hasAttribute('data-ces-css-anchor')};
  };
  const native = rect();
  const bridge = window.plugin.__internals.createMenuBridge({doc:document, win:window,
    anchor:()=>button, active:()=>true, modelCount:()=>5, onChange() {}});
  bridge.start();
  bridge.relayout();
  setTimeout(() => {
    const open = rect();
    bridge.holdWheelAnchor();
    const held = rect();
    bridge.releaseWheelAnchor();
    button.style.top = (button.offsetTop + (button.offsetTop < 100 ? 32 : -64)) + 'px';
    const moved = rect();
    bridge.dispose();
    window.result = {native, open, held, moved, restored:rect()};
  }, 80);
}

// ModelSelect.module.css: anchor area, margins and final viewport fallback are significant.
const frames = scenarios.map(([w,h,x,y], i) => {
  writeFileSync(join(dir, i+'.html'), `<!doctype html><style>
    #trigger{position:fixed;left:${x}px;top:${y}px;width:175px;height:34px;anchor-name:var(--dsh-model-anchor)}
    [data-model-menu]{position:fixed;position-anchor:var(--dsh-model-anchor);position-area:top span-left;
      margin:16px 0 8px 12px;align-self:safe end;justify-self:safe end;
      position-try-fallbacks:flip-inline,flip-block,flip-block flip-inline,--tall,--viewport;
      width:240px;min-width:240px;max-width:min(420px,100vw - 24px,100% - 12px);height:fit-content;
      max-height:min(360px,100dvh - 96px);overflow:hidden;box-sizing:border-box;padding:4px;display:flex;flex-direction:column}
    @position-try --tall{position-area:span-all span-left;align-self:safe start;margin:16px 0 12px 12px}
    @position-try --viewport{position-area:span-all;align-self:safe start;justify-self:safe start;margin:16px 12px 12px}
    #menu>button{min-height:54px;flex:none}
  </style><div data-composer-card><button id="trigger" aria-controls="menu" aria-haspopup="menu" aria-expanded="true" style="--dsh-model-anchor:--model">GPT-6.3-Astra</button></div>
  <div style="display:contents"><div id="menu" role="menu" data-model-menu style="--dsh-model-anchor:--model">
    ${['模型','推理等级','速度','输出详略','智能体团队协作'].map(label=>`<button role="menuitem"><span>${label}</span><span>High</span></button>`).join('')}
  </div></div><script>window.__ModuleLoader__={load:r=>window.plugin=r.factory(()=>({}))}</script>
  <script src="${client}"></script><script>(${run})()</script>`);
  return `<iframe width="${w}" height="${h}" src="${i}.html"></iframe>`;
});
writeFileSync(page, `<!doctype html><title>[]</title>${frames.join('')}<script>
  onload=()=>setTimeout(()=>document.title=JSON.stringify(Array.from(frames,f=>f.result)),300);
</script>`);
const html = execFileSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--allow-file-access-from-files',
  '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(page).href,
], {encoding:'utf8', stdio:['ignore','pipe','ignore'],timeout:60000});
const results = JSON.parse(html.match(/<title>(.*?)<\/title>/)[1]);
assert.equal(results.length, scenarios.length);
for (const [i,r] of results.entries()) console.log(scenarios[i],r?.open,'wheel',r?.held.y,'moved gap',r?.moved.gap);
for (const [i,{open,held,moved,restored}] of results.entries()) {
  const [w,h] = scenarios[i];
  assert.equal(open.layout,w===390?'stacked':'side');
  for (const r of [open,held,moved]) {
    if (h !== 420) assert.ok(Math.abs(r.gap-8)<1, `anchor gap: ${JSON.stringify(r)}`);
    assert.equal(r.left, '', 'do not mix viewport offsets with CSS anchor positioning');
    assert.equal(r.w, w===390 ? 240 : 660);
    assert.ok(r.x>=7 && r.x+r.w<=w-7 && r.y>=0 && r.y+r.h<=h,'inside viewport');
  }
  for (const k of ['x','y','w','h']) assert.equal(held[k],open[k],'stable wheel bounds: '+k);
  assert.equal(restored.w,240);
  assert.equal(restored.layout,undefined);
  assert.equal(restored.anchored,false);
}
