import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
assert.equal(pkg.name, 'dsh-codex-effort-slider-plus');
assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
assert.equal(pkg.engines.dsh, '>=0.2.2-rc.5 <0.5.0-0');
if (process.env.RELEASE_TAG) assert.equal(process.env.RELEASE_TAG, 'v' + pkg.version);
assert.equal(pkg.exports['./icon'], './icon.svg');
assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
for (const entry of ['icon.svg', 'locale']) assert.ok(pkg.files.includes(entry));
const icon = read('icon.svg');
assert.ok(Buffer.byteLength(icon) <= 256 * 1024);
assert.match(icon, /^<svg /);
assert.doesNotMatch(icon, /<script|\bhref=|\bonload=/i);
for (const lang of ['zh', 'en']) {
  const {meta} = JSON.parse(read(`locale/${lang}.json`));
  assert.ok(meta.title && meta.description);
}
const client = read('lib/client.js');
const code = client.slice(client.indexOf('var RELEASE_VERSION ='), client.indexOf('function buildSettingsPanel()'));
assert.ok(code.includes(`var RELEASE_VERSION = "${pkg.version}"`));
const makeCheck = new Function('PACKAGE_ID','fetch',code + '\nreturn checkSliderRelease;');
for (const [version, expected] of [['999999.0.0','发现'],[pkg.version.replace(/\d+$/, n=>Number(n)+10),'发现'],[pkg.version,'暂无'],['0.9.0','暂无'],['v2.0.0-beta','失败'],[null,'失败'],['offline','失败']]) {
  let calls = 0;
  const check = makeCheck(pkg.name, async (url, options) => {
    calls++;
    assert.equal(url, 'https://raw.githubusercontent.com/X1039538408/dsh-plugins/main/market.json');
    assert.equal(options.credentials, 'omit');
    if (version === 'offline') throw Error();
    return {ok:true, json:async()=>({format:1,plugins:[{name:pkg.name,versions:[{version}]}]})};
  });
  const status = {}, button = {};
  await Promise.all([check(button,status),check(button,status)]);
  assert.equal(calls,1);
  assert.equal(button.disabled,false);
  assert.ok(status.textContent.includes(expected), status.textContent);
}
console.log('Release metadata and update checks OK', pkg.version);
