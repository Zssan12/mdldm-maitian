import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mtJs = fs.readFileSync(path.join(root, 'src/web/mt.js'), 'utf8');
const homeHtml = fs.readFileSync(path.join(root, 'src/web/home.html'), 'utf8');
const homeScripts = [...homeHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
  .map(m => m[1])
  .join('\n')
  .replace(/^csRender\(\);\s*csLoad\(\);\s*load\(\);[^\n]*/m, '');

function makeHomeCtx() {
  const ctx = vm.createContext({
    console, Date, Math, Array, Object, Number, String, Boolean, JSON, Intl,
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, addEventListener() {},
    fetch: () => new Promise(() => {}),
    api: () => new Promise(() => {}),
    topbar: () => '',
    museInviteBtn: () => '',
    location: { search: '', hash: '' },
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      body: { append() {} },
      createElement() {
        return {
          className: '', innerHTML: '',
          addEventListener() {},
          querySelector() { return { addEventListener() {} }; },
          querySelectorAll() { return []; },
        };
      },
    },
  });
  vm.runInContext(mtJs + '\n' + homeScripts, ctx);
  return ctx;
}

test('discordLinks converts Discord channel/message URLs and leaves non-Discord links untouched', () => {
  const ctx = makeHomeCtx();
  assert.deepEqual(
    JSON.parse(JSON.stringify(ctx.discordLinks('https://discord.com/channels/1560320195388768438/1576893951552524329/1576893951552524329'))),
    {
      app: 'discord://-/channels/1560320195388768438/1576893951552524329/1576893951552524329',
      web: 'https://discord.com/channels/1560320195388768438/1576893951552524329/1576893951552524329',
    },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(ctx.discordLinks('https://ptb.discord.com/channels/1/2?thread=3#msg'))),
    {
      app: 'discord://-/channels/1/2?thread=3#msg',
      web: 'https://ptb.discord.com/channels/1/2?thread=3#msg',
    },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(ctx.discordLinks('https://discordapp.com/channels/@me/99'))),
    {
      app: 'discord://-/channels/@me/99',
      web: 'https://discordapp.com/channels/@me/99',
    },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(ctx.discordLinks('discord://-/channels/1/2/3'))),
    {
      app: 'discord://-/channels/1/2/3',
      web: 'https://discord.com/channels/1/2/3',
    },
  );
  for (const nonDc of [
    '', null, undefined, '/p#/system',
    'https://labs.google/fx/tools/flow',
    'https://discord.com/invite/abc',
    'https://discord.com/channels-evil/1/2',
    'https://evil-discord.com/channels/1/2',
  ]) {
    assert.equal(ctx.discordLinks(nonDc), null, `expected null for ${String(nonDc)}`);
  }
});

test('todoCard renders Discord waiting items with app-first primary link (no target=_blank) and hidden web fallback', () => {
  const ctx = makeHomeCtx();
  const postUrl = 'https://discord.com/channels/1560320195388768438/1576893951552524329/1576893951552524329';
  const html = ctx.todoCard({
    warnDays: 7,
    waiting: [{
      id: 1592,
      name: 'z家跳转客户端',
      question: '默认客户端还是网页版？',
      since: new Date(Date.now() - 120_000).toISOString(),
      href: postUrl,
    }],
    logins: [{ id: 'xhs', name: '小红书', state: 'out', reason: '需要扫码', href: '/p#/system' }],
    expiring: [],
    muse: [],
    flow: { state: 'out', reason: '未登录', href: 'https://labs.google/fx/tools/flow' },
  });

  // Primary link uses discord://-/channels/... without target="_blank"
  assert.match(
    html,
    /<div class="td-row td-row-dc"><a class="td-main" href="discord:\/\/-\/channels\/1560320195388768438\/1576893951552524329\/1576893951552524329">[\s\S]*?去回复 ›<\/em><\/a>/,
  );
  // Secondary web fallback retains original https URL with target="_blank"
  assert.match(
    html,
    /<a class="td-web" href="https:\/\/discord\.com\/channels\/1560320195388768438\/1576893951552524329\/1576893951552524329" target="_blank" rel="noopener"/,
  );
  // Non-Discord rows stay untouched
  assert.match(html, /<a class="td-row" href="\/p#\/system">/);
  assert.match(html, /<a class="td-row" href="https:\/\/labs\.google\/fx\/tools\/flow" target="_blank" rel="noopener">/);
});

test('home.html hides web fallback by default on desktop, reveals on hover/focus, and stays reachable on touch devices', () => {
  assert.match(homeHtml, /\.td-web\{[^}]*opacity:0[^}]*pointer-events:none/);
  assert.match(homeHtml, /\.td-row-dc:hover \.td-web,\.td-row-dc:focus-within \.td-web\{[^}]*pointer-events:auto/);
  assert.match(homeHtml, /@media\(hover:none\),\(pointer:coarse\)\{\.td-web\{[^}]*pointer-events:auto/);
});
