import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const workDir = path.resolve(new URL('..', import.meta.url).pathname);
const rootDir = process.env.STUDY_RECITE_TEST_ROOT
  ? path.resolve(process.env.STUDY_RECITE_TEST_ROOT)
  : workDir;

function loadReciteHarness() {
  const read = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
  const readAsset = (rel) => {
    const p = path.join(rootDir, rel);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : fs.readFileSync(path.join(workDir, rel), 'utf8');
  };
  const html = read('src/web/study.html');
  const reciteJs = read('src/web/study-recite.js');
  const mtJs = readAsset('src/web/mt.js');
  const katexJs = readAsset('src/web/katex/katex.min.js');
  const inlineMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
  assert.ok(inlineMatch, 'missing inline script in study.html');
  const inlineScript = inlineMatch[1].replace(/^load\(\);\s*$/m, '');

  const noop = () => {};
  const copied = [];
  const makeEl = () => ({
    innerHTML: '',
    textContent: '',
    dataset: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop,
    reset: noop,
    setAttribute: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    focus: noop,
  });
  const elements = new Map([
    ['#app', makeEl()],
    ['#addForm', makeEl()],
    ['#addModal', makeEl()],
    ['#noteModal', makeEl()],
    ['#addCourse', makeEl()],
  ]);
  const store = {};
  const ctx = vm.createContext({
    console,
    location: { search: '', pathname: '/study' },
    document: {
      documentElement: { dataset: {} },
      addEventListener: noop,
      createElement: () => ({ className: '', role: '', textContent: '', style: {}, setAttribute: noop, remove: noop, append: noop }),
      querySelector: (s) => elements.get(s) || null,
      querySelectorAll: () => [],
      getElementById: () => null,
      body: { append: noop, appendChild: noop, insertAdjacentHTML: noop },
    },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    setInterval: noop,
    clearInterval: noop,
    setTimeout: noop,
    clearTimeout: noop,
    navigator: {
      clipboard: {
        writeText: async (text) => { copied.push(text); },
      },
    },
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  if (katexJs) vm.runInContext(katexJs, ctx);
  vm.runInContext(mtJs, ctx);
  vm.runInContext(reciteJs, ctx);
  vm.runInContext(inlineScript, ctx);
  ctx.copyTextToClipboard = async (text) => { copied.push(text); return true; };
  return { html, ctx, recite: ctx.StudyRecite, copied };
}

function stripKatexAndTags(html) {
  return html
    .replace(/<span class="katex">[\s\S]*?<\/span>(?=<|\s|$|[^<])/g, (m) => {
      const ann = m.match(/<annotation[^>]*>([\s\S]*?)<\/annotation>/);
      return ann ? ann[1] : '[MATH]';
    })
    .replace(/<[^>]+>/g, '');
}

test('DDA5001 dual-face math formulas render via KaTeX without errors, raw delimiters, or broken layout', () => {
  const { html, ctx, recite } = loadReciteHarness();
  assert.ok(ctx.katex, 'katex runtime must be loaded');
  assert.match(html, /\.rc-modal\s+\.katex\s+\.katex-mathml\{[^}]*user-select:\s*none/);
  assert.match(html, /StudyRecite\?\.init\?\.\([^)]*renderInlineMd[^)]*latexToPlainText/);

  recite.resetStateForTest();
  recite.setCourse('DDA5001');
  const ddaItems = recite.COURSES.DDA5001.items;

  // Collapsed front face still renders question math and source badges
  const frontOut = recite.renderPanelHtml().html;
  assert.doesNotMatch(frontOut, /katex-error/);
  assert.ok((frontOut.match(/class="katex"/g) || []).length >= 20, 'question face must render KaTeX formulas');
  assert.ok((frontOut.match(/class="rc-src /g) || []).length === ddaItems.length, 'every DDA5001 card must show visible source badge on question face');

  // Expanded back face + detail steps render KaTeX cleanly across every DDA5001 card
  recite.setState({ revealAll: true, detailIds: ddaItems.map((it) => it.id) });
  const fullOut = recite.renderPanelHtml().html;
  assert.doesNotMatch(fullOut, /katex-error/);
  assert.ok((fullOut.match(/class="katex"/g) || []).length >= 120, 'expanded cards must render math across enAnswer and steps');

  const cardBlocks = [...fullOut.matchAll(/<article[^>]*data-rc-card="([^"]+)"[\s\S]*?<\/article>/g)];
  assert.equal(cardBlocks.length, ddaItems.length);
  for (const [, id, block] of cardBlocks.map((m) => [m[0], m[1], m[0]])) {
    const plain = block.replace(/<[^>]+>/g, '');
    assert.doesNotMatch(plain, /\$[^$\n]+\$/, `${id} leaked raw $...$ math delimiters`);
    assert.doesNotMatch(plain, /==[^=\n]+==|\*\*[^*\n]+\*\*/, `${id} leaked raw markdown markers`);
    assert.doesNotMatch(block, /katex-error/, `${id} produced katex-error`);
    // Ensure KaTeX didn't corrupt obvious braces/superscripts into broken literals
    assert.doesNotMatch(block, /W_h\^\(/, `${id} has unbraced ^(q) artifact`);
  }
});

test('DDA5001 preserves all 32 original IDs, fixes D-C09, adds 4 missing formula cards, and keeps compatibility invariants', () => {
  const { recite } = loadReciteHarness();
  const dda = recite.COURSES.DDA5001;
  assert.equal(recite.STORAGE_KEY, 'zjia.study.recite.v1');
  assert.equal(dda.storageKey, 'zjia.study.recite.dda5001.v1');

  const ids = dda.items.map((it) => it.id);
  for (let i = 1; i <= 10; i += 1) assert.ok(ids.includes(`D-T${String(i).padStart(2, '0')}`));
  for (let i = 1; i <= 9; i += 1) assert.ok(ids.includes(`D-C${String(i).padStart(2, '0')}`));
  for (let i = 1; i <= 7; i += 1) assert.ok(ids.includes(`D-J${String(i).padStart(2, '0')}`));
  for (let i = 1; i <= 6; i += 1) assert.ok(ids.includes(`D-V${String(i).padStart(2, '0')}`));

  // 4 genuinely missing cards: VC dim, PCA coord/recon, k-means updates, Muon vs Adam
  for (const extraId of ['D-C10', 'D-C11', 'D-C12', 'D-C13']) {
    const it = dda.items.find((c) => c.id === extraId);
    assert.ok(it, `missing new card ${extraId}`);
    assert.equal(it.group, 'calc');
    assert.match(it.source, /^样卷外补充 · /);
  }
  assert.equal(dda.items.filter((it) => it.group === 'template').length, 10);

  // D-C09 factual fix: B=centers, C=one-hot columns, PCA column vectors (XX^T / A^T S A)
  const c09 = dda.items.find((it) => it.id === 'D-C09');
  const c09All = [c09.question, c09.enAnswer, ...(c09.steps || [])].join('\n');
  assert.match(c09All, /C.*one-hot|one-hot cols/);
  assert.match(c09All, /XX\^\\top/);

  // D-C10..D-C13 key math content & distinction badges
  assert.match(dda.items.find((it) => it.id === 'D-C10').enAnswer, /d\+1/);
  assert.match(dda.items.find((it) => it.id === 'D-C11').enAnswer, /A\^\\top x_i/);
  assert.match(dda.items.find((it) => it.id === 'D-C12').enAnswer, /I_j\^\{\(t\)\}/);
  assert.match(dda.items.find((it) => it.id === 'D-C13').enAnswer, /NS\}_5/);
  assert.match(dda.items.find((it) => it.id === 'D-C02').source, /Q1\(b\)/);
  assert.match(dda.items.find((it) => it.id === 'D-C05').source, /Q1\(j\)/);
  assert.match(dda.items.find((it) => it.id === 'D-C06').source, /Q1\(c\)/);
  assert.match(dda.items.find((it) => it.id === 'D-C08').source, /Q4\(d\)/);

  // Minimalism length cap + preserved literal tokens checked by study-hub.test.mjs
  const strip = (s) => String(s || '').replace(/==([^=\n]+)==/g, '$1').replace(/\*\*([^*\n]+)\*\*/g, '$1');
  const lens = dda.items.map((it) => strip(it.enAnswer).length + (it.formula ? it.formula.length : 0) + (it.zhNote ? it.zhNote.length : 0));
  const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
  const max = Math.max(...lens);
  assert.ok(avg <= 110 && max <= 170, `DDA5001 default back too long: avg=${avg.toFixed(1)}, max=${max}`);

  const ddaAllText = dda.items.map((it) => [it.question, it.enAnswer, ...(it.steps || [])].join('\n')).join('\n');
  for (const kw of ['18M GB', 'full column rank', 'decoupled weight decay', 'model complexity', 'softmax', 'Multi-class Logistic Regression']) {
    assert.ok(ddaAllText.includes(kw), `missing key exam text: ${kw}`);
  }

  // CSC5036 remains unaffected
  recite.resetStateForTest();
  assert.equal(recite.getCourse(), 'CSC5036');
  const cscHtml = recite.renderPanelHtml().html;
  assert.doesNotMatch(cscHtml, /undefined|NaN/);
  assert.equal(recite.ITEMS.length, 104);
});

test('copy extracts clean plain text, English spacing, bold/highlight, code spans, and XSS escaping work alongside $...$', () => {
  const { ctx, recite, copied } = loadReciteHarness();
  recite.resetStateForTest();
  recite.setCourse('DDA5001');
  const clickCopy = (id, isSteps = false) => {
    const btn = {
      dataset: isSteps ? { rcCopySteps: id } : { rcCopy: id },
      textContent: isSteps ? '复制步骤' : '复制',
      hasAttribute: (attr) => (isSteps ? attr === 'data-rc-copy-steps' : attr === 'data-rc-copy'),
    };
    recite.handleAction({ closest: (sel) => (sel.includes('[data-rc-copy]') ? btn : null) });
  };
  clickCopy('D-T01');
  clickCopy('D-C12');
  clickCopy('D-C11', true);
  assert.equal(copied.length, 3);
  for (const text of copied) {
    assert.doesNotMatch(text, /\$|<span|==|\*\*|\\frac|\\nabla|\\sum|\\operatorname|\bfrac\b|fracy|frac1|sqrtx|mathrm/);
    assert.ok(text.includes('∇') || text.includes('∑') || text.includes('θ'), `copied math should contain Unicode math symbols: ${text}`);
  }

  // English spacing + code span + bold + highlight + XSS preservation through shared renderInlineMd
  const xssHtml = ctx.renderInlineMd('Use `W_1` with **bold $x^2$** ==<img src=x onerror=alert(1)>== and normal English spacing');
  assert.match(xssHtml, /<code>W_1<\/code>/);
  assert.match(xssHtml, /<strong>bold <span class="katex">/);
  assert.match(xssHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(xssHtml, /<img\s/i);
  assert.ok(stripKatexAndTags(xssHtml).includes('and normal English spacing'));
});
