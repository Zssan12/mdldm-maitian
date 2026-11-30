import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_DOUYIN_DAILY_CAP,
  DEFAULT_DOUYIN_QUIET_HOURS,
  douyinAccountsOf,
  douyinTargets,
  initDouyinTables,
  checkDouyinDailyCap,
  recordDouyinDailyRun,
  checkDouyinQuietHours,
  verifyDouyinDraftTitle,
  findMatchingDouyinWork,
  assessDouyinManageText,
  checkDouyinManageForExisting,
} from '../src/douyin-accounts.mjs';
import { fillDouyinCartAndDeclare, assessDouyinPageRisk } from '../src/douyin-cart.mjs';
import { validateDaihuoProps } from '../templates/daihuo-subtitles/render-still.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

test('make-publish extractDouyinSection and validateBundle validate product cart fields & backward compatibility', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-cart-val-'));
  const prevCfg = process.env.MAITIAN_CONFIG;
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ rootPath: tmp, chromeProfile: path.join(tmp, 'prof') }));
  process.env.MAITIAN_CONFIG = cfgPath;
  t.after(() => {
    if (prevCfg === undefined) delete process.env.MAITIAN_CONFIG; else process.env.MAITIAN_CONFIG = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const { extractDouyinSection } = await import('../src/make-publish.mjs');
  const { validateBundle } = await import('../src/validate.mjs');
  const atom = (type) => { const b = Buffer.alloc(16); b.writeUInt32BE(16, 0); b.write(type, 4, 4, 'latin1'); return b; };
  fs.writeFileSync(path.join(tmp, 'ok.mp4'), Buffer.concat([atom('ftyp'), atom('moov'), atom('mdat')]));
  fs.mkdirSync(path.join(tmp, '封面'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '封面', 'cover-3x4.png'), Buffer.from('png'));
  const files = new Set(['ok.mp4', '封面/cover-3x4.png']);

  // 1. 提取 inline 与换行的商品挂车字段
  const secInline = `**标题：**
厨房湿巾实测
**正文：**
一张顶三张用
#毛小宅 #日常好物
**商品链接：** https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=12345
**商品短标题：** 厨房去油湿巾两大包
**AI声明：** 是`;
  const parsed = extractDouyinSection(secInline, ['3x4']);
  assert.equal(parsed.title, '厨房湿巾实测');
  assert.equal(parsed.body, '一张顶三张用');
  assert.deepEqual(parsed.topics, ['毛小宅', '日常好物']);
  assert.deepEqual(parsed.product, {
    link: 'https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=12345',
    shortTitle: '厨房去油湿巾两大包',
    declareAi: true,
  });

  // 2. 非带货向后兼容：不带 product 字段也能解析并校验通过
  const nonProduct = extractDouyinSection(`**标题：**\n日常分享\n**正文：**\n今天记录一下\n#测试`, ['3x4']);
  assert.equal(nonProduct.product, undefined);
  const compatRes = await validateBundle({
    version: 1, id: 'ep-compat', name: '普通视频', video: 'ok.mp4',
    covers: { '3x4': '封面/cover-3x4.png' },
    platforms: { 'douyin@hao4': nonProduct },
  }, files, tmp);
  assert.equal(compatRes.ok, true, compatRes.text);

  // 3. 合法带货 product（恰好 10 字短标题）校验通过
  const validProd = await validateBundle({
    version: 1, id: 'ep-ok', name: '带货合法', video: 'ok.mp4',
    covers: { '3x4': '封面/cover-3x4.png' },
    platforms: { 'douyin@hao4': parsed },
  }, files, tmp);
  assert.equal(validProd.ok, true, validProd.text);

  // 4. 短标题超过 10 字（11 字）拦截
  const longTitle = await validateBundle({
    version: 1, id: 'ep-long', name: '短标题超长', video: 'ok.mp4',
    covers: { '3x4': '封面/cover-3x4.png' },
    platforms: {
      'douyin@hao4': {
        ...parsed,
        product: { link: 'https://haohuo.jinritemai.com/item?id=1', shortTitle: '超过十个字的商品短标题啊', declareAi: true },
      },
    },
  }, files, tmp);
  assert.equal(longTitle.ok, false);
  assert.match(longTitle.errors.join('\n'), /商品短标题超长（12\/10）/);

  // 5. 空链接与非法链接拦截
  const emptyLink = await validateBundle({
    version: 1, id: 'ep-empty-link', name: '空链接', video: 'ok.mp4',
    covers: { '3x4': '封面/cover-3x4.png' },
    platforms: {
      'douyin@hao4': { ...parsed, product: { link: '   ', shortTitle: '厨房湿巾', declareAi: true } },
    },
  }, files, tmp);
  assert.equal(emptyLink.ok, false);
  assert.match(emptyLink.errors.join('\n'), /商品链接不能为空/);

  const badLink = await validateBundle({
    version: 1, id: 'ep-bad-link', name: '非法链接', video: 'ok.mp4',
    covers: { '3x4': '封面/cover-3x4.png' },
    platforms: {
      'douyin@hao4': { ...parsed, product: { link: 'javascript:alert(1)', shortTitle: '厨房湿巾', declareAi: true } },
    },
  }, files, tmp);
  assert.equal(badLink.ok, false);
  assert.match(badLink.errors.join('\n'), /商品链接格式无效/);
});

test('Douyin anti-risk guards enforce dailyCap, quietHours, draft consistency, and manage-page reconcile', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-dy-risk-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(tmp, 'risk.db'));
  t.after(() => db.close());
  initDouyinTables(db);

  // 1. 默认 dailyCap=2、quietHours=00:00-07:00，并支持按账号覆写
  const cfg = {
    chromeProfile: path.join(tmp, 'prof'),
    douyinAccounts: [
      { id: 'hao4', name: '小商品带货', nickname: '毛小宅', enabled: true },
      { id: 'custom', name: '自定义号', dailyCap: 1, quietHours: '23:00-06:00', enabled: true },
    ],
  };
  const accounts = douyinAccountsOf(cfg);
  assert.equal(accounts[0].dailyCap, DEFAULT_DOUYIN_DAILY_CAP);
  assert.equal(accounts[0].quietHours, DEFAULT_DOUYIN_QUIET_HOURS);
  assert.equal(accounts[1].dailyCap, 1);
  assert.equal(accounts[1].quietHours, '23:00-06:00');
  const [hao4Target, customTarget] = douyinTargets(cfg);

  // 2. dailyCap 统计与拦截（同一天最多 2 条，同一期重跑不重复计数，次日清零）
  const day1Noon = Date.parse('2026-11-30T12:00:00+08:00');
  const day2Noon = Date.parse('2026-12-01T12:00:00+08:00');
  assert.equal(checkDouyinDailyCap(db, hao4Target, day1Noon).ok, true);
  recordDouyinDailyRun(db, hao4Target.id, 'ep-1', day1Noon);
  recordDouyinDailyRun(db, hao4Target.id, 'ep-1', day1Noon + 1000); // 同一期幂等不重复累加
  assert.equal(checkDouyinDailyCap(db, hao4Target, day1Noon).count, 1);
  recordDouyinDailyRun(db, hao4Target.id, 'ep-2', day1Noon + 2000);
  const blockedCap = checkDouyinDailyCap(db, hao4Target, day1Noon + 3000);
  assert.equal(blockedCap.ok, false);
  assert.match(blockedCap.reason, /每日发帖上限 2 条/);
  assert.equal(checkDouyinDailyCap(db, hao4Target, day2Noon).ok, true);

  // 3. quietHours 静默时段拦截（含跨午夜时段）
  assert.equal(checkDouyinQuietHours(hao4Target, Date.parse('2026-11-30T03:30:00+08:00')).ok, false);
  assert.equal(checkDouyinQuietHours(hao4Target, Date.parse('2026-11-30T07:00:00+08:00')).ok, true);
  assert.equal(checkDouyinQuietHours(customTarget, Date.parse('2026-11-30T23:15:00+08:00')).ok, false);
  assert.equal(checkDouyinQuietHours({ quietHours: '' }, Date.parse('2026-11-30T03:30:00+08:00')).ok, true);

  // 4. 草稿防串稿校验
  assert.equal(verifyDouyinDraftTitle({ actualTitle: '', expectedTitle: '毛小宅湿巾' }).ok, true);
  assert.equal(verifyDouyinDraftTitle({ actualTitle: '毛小宅湿巾', actualBody: '加厚珍珠纹一张顶三张', expectedTitle: '毛小宅湿巾', expectedBody: '加厚珍珠纹一张顶三张' }).ok, true);
  const mismatch = verifyDouyinDraftTitle({ actualTitle: '别的产品草稿', expectedTitle: '毛小宅湿巾', hasDraftPrompt: true });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.reason, /防串稿/);

  // 5. 异常/超时后只读核对作品管理页
  const matched = findMatchingDouyinWork([
    { aweme_id: '74123456789', item_title: '毛小宅厨房湿巾', desc: '加厚珍珠纹', status: { in_reviewing: true } },
  ], { title: '毛小宅厨房湿巾', body: '加厚珍珠纹' });
  assert.equal(matched.found, true);
  assert.equal(matched.status, '审核中');
  assert.equal(matched.url, 'https://www.douyin.com/video/74123456789');

  assert.equal(assessDouyinManageText('作品管理\n毛小宅厨房湿巾\n审核中', { title: '毛小宅厨房湿巾' }).found, true);
  assert.equal(assessDouyinManageText('作品管理\n共 0 条', { title: '毛小宅厨房湿巾' }).found, false);

  const liveClear = await checkDouyinManageForExisting({
    withTab: async (_url, fn) => fn(99),
    evaluate: async () => ({ ok: true, status: 200, body: { status_code: 0, aweme_list: [] }, text: '作品管理' }),
  }, { title: '毛小宅厨房湿巾' });
  assert.deepEqual(liveClear, { checked: true, found: false });
});

function createFakeSemiDomDrv({
  draftTitle = '毛小宅厨房湿巾',
  productNotFound = false,
  captchaOnAddLink = false,
  clickedPublish = { count: 0 },
} = {}) {
  const state = {
    dropdownOpen: false,
    cartSelected: false,
    productModalOpen: false,
    declareModalOpen: false,
    selectedDeclaration: '',
    linkValue: '',
    shortTitleValue: '',
    savedShortTitle: '',
    captchaShown: false,
  };

  function makeEl(props = {}) {
    return {
      offsetParent: {},
      disabled: false,
      childElementCount: 0,
      className: '',
      value: '',
      innerText: '',
      scrollIntoView() {},
      blur() {},
      focus() {},
      getAttribute() { return null; },
      dispatchEvent() {},
      querySelector(sel) { return props.querySelector?.(sel) || null; },
      querySelectorAll(sel) { return props.querySelectorAll?.(sel) || []; },
      closest() { return null; },
      click() { props.onClick?.(); },
    };
  }

  const fakeWindow = {};
  fakeWindow.HTMLInputElement = function HTMLInputElement() {};
  Object.defineProperty(fakeWindow.HTMLInputElement.prototype, 'value', {
    configurable: true,
    set(v) { if (this._onNativeSet) this._onNativeSet(String(v)); else this._value = v; },
    get() { return this._onNativeGet ? this._onNativeGet() : this._value; },
  });

  const linkInputEl = makeEl({ value: '' });
  linkInputEl._onNativeSet = (v) => { state.linkValue = v; };
  linkInputEl._onNativeGet = () => state.linkValue;
  Object.defineProperty(linkInputEl, 'value', {
    get() { return state.linkValue; },
    set(v) { state.linkValue = String(v); },
  });
  const shortInputEl = makeEl({ value: '' });
  shortInputEl._onNativeSet = (v) => { state.shortTitleValue = v; };
  shortInputEl._onNativeGet = () => state.shortTitleValue;
  Object.defineProperty(shortInputEl, 'value', {
    get() { return state.shortTitleValue; },
    set(v) { state.shortTitleValue = String(v); },
  });

  const titleInputEl = makeEl({ value: draftTitle });
  titleInputEl.value = draftTitle;
  const selectEl = makeEl({ onClick: () => { state.dropdownOpen = true; } });
  const tagSectionEl = makeEl({ querySelector: (s) => (s.includes('semi-select') ? selectEl : null) });
  const tagTextNode = { nodeValue: '添加标签', parentElement: tagSectionEl };
  const cartOptionEl = makeEl({ innerText: '购物车', onClick: () => { state.cartSelected = true; state.dropdownOpen = false; } });
  cartOptionEl.innerText = '购物车';
  const addLinkBtn = makeEl({
    innerText: '添加链接',
    onClick: () => {
      if (captchaOnAddLink) { state.captchaShown = true; return; }
      if (productNotFound) { state.notFoundModal = true; return; }
      state.productModalOpen = true;
    },
  });
  addLinkBtn.tagName = 'BUTTON';
  addLinkBtn.innerText = '添加链接';
  const finishBtn = makeEl({
    innerText: '完成编辑',
    onClick: () => { state.savedShortTitle = state.shortTitleValue; state.productModalOpen = false; },
  });
  finishBtn.innerText = '完成编辑';
  const okErrBtn = makeEl({ innerText: '确定', onClick: () => { state.notFoundModal = false; } });
  okErrBtn.innerText = '确定';

  const declareEntryEl = makeEl({ innerText: '请选择自主声明', onClick: () => { state.declareModalOpen = true; } });
  declareEntryEl.innerText = '请选择自主声明';
  const aiRadioEl = makeEl({
    innerText: '内容由AI生成',
    querySelector: (s) => (s === '.semi-radio-addon' ? { innerText: '内容由AI生成' } : null),
    onClick: () => { state.selectedDeclaration = '内容由AI生成'; },
  });
  aiRadioEl.innerText = '内容由AI生成';
  const declareConfirmBtn = makeEl({
    innerText: '确定',
    onClick: () => { state.declareModalOpen = false; },
  });
  declareConfirmBtn.innerText = '确定';
  const declareModalEl = makeEl({
    innerText: '请选择声明类型（单选）\n内容由AI生成',
    querySelector: (s) => (s.includes('semi-button-primary') ? declareConfirmBtn : null),
    querySelectorAll: (s) => (s.includes('semi-radio') ? [aiRadioEl] : s === 'button' ? [declareConfirmBtn] : []),
  });
  declareModalEl.innerText = '请选择声明类型（单选）\n内容由AI生成';
  const publishBtn = makeEl({ innerText: '发布', onClick: () => { clickedPublish.count++; } });
  publishBtn.innerText = '发布';

  const fakeDocument = {
    activeElement: null,
    documentElement: {},
    body: {
      get innerText() {
        const parts = [];
        if (state.notFoundModal) parts.push('未搜索到对应商品');
        if (state.captchaShown) parts.push('请完成安全验证 拖动滑块');
        if (state.selectedDeclaration) parts.push(state.selectedDeclaration);
        return parts.join('\n');
      },
    },
    createTreeWalker() {
      let i = 0;
      return { nextNode: () => (i++ === 0 ? tagTextNode : null) };
    },
    dispatchEvent() {},
    querySelector(sel) {
      if (sel.includes('captcha')) return state.captchaShown ? {} : null;
      if (sel.includes('填写作品标题')) return titleInputEl;
      if (sel.includes('粘贴商品链接')) return state.cartSelected ? linkInputEl : null;
      if (sel.includes('请输入商品短标题')) return state.productModalOpen ? shortInputEl : null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('listbox')) {
        if (!state.dropdownOpen) return [];
        return [makeEl({ querySelectorAll: () => [cartOptionEl] })];
      }
      if (sel.includes('semi-modal-content')) return state.declareModalOpen ? [declareModalEl] : [];
      if (sel === 'button') {
        return [addLinkBtn, publishBtn, ...(state.productModalOpen ? [finishBtn] : []), ...(state.notFoundModal ? [okErrBtn] : [])];
      }
      if (sel.includes('span')) {
        return [addLinkBtn, declareEntryEl, publishBtn, ...(state.productModalOpen ? [finishBtn] : [])];
      }
      return [];
    },
  };

  const ctx = vm.createContext({
    window: fakeWindow,
    document: fakeDocument,
    location: { href: 'https://creator.douyin.com/creator-micro/content/upload' },
    NodeFilter: { SHOW_TEXT: 4 },
    Event: class Event { constructor(t) { this.type = t; } },
    KeyboardEvent: class KeyboardEvent { constructor(t) { this.type = t; } },
  });

  const drv = {
    sleep: async () => {},
    evaluate: async (_tabId, expr) => vm.runInContext(expr, ctx),
  };
  return { drv, state };
}

test('fillDouyinCartAndDeclare fills cart link, <=10-char shortTitle, AI declaration, never clicks publish, and aborts on blockers', async () => {
  assert.equal(assessDouyinPageRisk({ text: '拖动滑块完成拼图验证' }).code, 'CAPTCHA_REQUIRED');

  // 1. 正常带货挂车 + AI 自主声明，且绝不点发布按钮
  const published = { count: 0 };
  const okSim = createFakeSemiDomDrv({ draftTitle: '毛小宅厨房湿巾', clickedPublish: published });
  const okRes = await fillDouyinCartAndDeclare({
    drv: okSim.drv,
    tabId: 1,
    product: { link: 'https://haohuo.jinritemai.com/item?id=99', shortTitle: '厨房去油湿巾', declareAi: true },
    expectedTitle: '毛小宅厨房湿巾',
    pollMs: 5,
    maxWaitMs: 200,
  });
  assert.deepEqual(okRes, { ok: true, cartAttached: true, shortTitle: '厨房去油湿巾', aiDeclared: true });
  assert.equal(okSim.state.linkValue, 'https://haohuo.jinritemai.com/item?id=99');
  assert.equal(okSim.state.savedShortTitle, '厨房去油湿巾');
  assert.equal(okSim.state.selectedDeclaration, '内容由AI生成');
  assert.equal(published.count, 0);

  // 2. 「未搜索到对应商品」立即中止
  const nfSim = createFakeSemiDomDrv({ draftTitle: '毛小宅厨房湿巾', productNotFound: true });
  const nfRes = await fillDouyinCartAndDeclare({
    drv: nfSim.drv,
    tabId: 1,
    product: { link: 'https://haohuo.jinritemai.com/item?id=bad', shortTitle: '测试商品' },
    expectedTitle: '毛小宅厨房湿巾',
    pollMs: 5,
    maxWaitMs: 200,
  });
  assert.equal(nfRes.ok, false);
  assert.equal(nfRes.code, 'PRODUCT_NOT_FOUND');
  assert.equal(nfRes.manualRequired, true);

  // 3. 遇到滑块/验证码立即中止，不绕过
  const capSim = createFakeSemiDomDrv({ draftTitle: '毛小宅厨房湿巾', captchaOnAddLink: true });
  const capRes = await fillDouyinCartAndDeclare({
    drv: capSim.drv,
    tabId: 1,
    product: { link: 'https://haohuo.jinritemai.com/item?id=99', shortTitle: '测试商品' },
    expectedTitle: '毛小宅厨房湿巾',
    pollMs: 5,
    maxWaitMs: 200,
  });
  assert.equal(capRes.ok, false);
  assert.equal(capRes.code, 'CAPTCHA_REQUIRED');
  assert.equal(capRes.manualRequired, true);

  // 4. 草稿标题不一致立即拦截防串稿
  const misSim = createFakeSemiDomDrv({ draftTitle: '另一条未发布的草稿' });
  const misRes = await fillDouyinCartAndDeclare({
    drv: misSim.drv,
    tabId: 1,
    product: { link: 'https://haohuo.jinritemai.com/item?id=99', shortTitle: '测试商品' },
    expectedTitle: '毛小宅厨房湿巾',
    pollMs: 5,
    maxWaitMs: 200,
  });
  assert.equal(misRes.ok, false);
  assert.equal(misRes.code, 'DRAFT_MISMATCH');
});

test('parameterized ShareDaihuo presets validate cleanly and render static frames', () => {
  const daily = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates/daihuo-subtitles/presets/hao4-daily.json'), 'utf8'));
  const pet = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates/daihuo-subtitles/presets/hao3-pet.json'), 'utf8'));
  assert.equal(validateDaihuoProps(daily).ok, true);
  assert.equal(validateDaihuoProps(pet).ok, true);
  assert.equal(daily.headerText, 'DAILY · 日常好物');
  assert.equal(pet.headerText, 'PET · 养宠日常');
  assert.match(daily.aiNotice, /AI配音/);
  assert.match(pet.aiNotice, /AI生成/);
  assert.equal(validateDaihuoProps({ lines: [], durs: [] }).ok, false);
  assert.equal(validateDaihuoProps({ lines: ['a'], durs: [1, 2] }).ok, false);

  // 验证静态渲染工具可执行并输出合规 PNG 静态帧
  const tmpPng = path.join(os.tmpdir(), `daihuo-test-${Date.now()}.png`);
  try {
    execFileSync(process.execPath, [
      path.join(ROOT, 'templates/daihuo-subtitles/render-still.mjs'),
      path.join(ROOT, 'templates/daihuo-subtitles/presets/hao4-daily.json'),
      tmpPng,
      '95',
    ], { stdio: 'pipe' });
    const hdr = fs.readFileSync(tmpPng).subarray(0, 8);
    assert.equal(hdr.toString('hex'), '89504e470d0a1a0a');
  } finally {
    fs.rmSync(tmpPng, { force: true });
  }
});

test('CLI make-publish + hub validate + hub douyin update dailyCap/quietHours work end-to-end in isolation', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-dy-cli-p1-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'config.json');
  const dbPath = path.join(tmp, 'hub.db');
  const projDir = path.join(tmp, 'projects', 'ep-cart-1');
  fs.mkdirSync(path.join(projDir, '封面'), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({
    name: '麦田隔离测试',
    rootPath: path.join(tmp, 'projects'),
    chromeProfile: path.join(tmp, 'chrome-profile'),
    driver: 'direct',
    douyinAccounts: [
      { id: 'hao4', name: '小商品带货', nickname: '毛小宅', enabled: true },
    ],
  }, null, 2));

  const env = { ...process.env, MAITIAN_CONFIG: cfgPath, MAITIAN_DB: dbPath };
  const hub = (...argv) => execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), ...argv], { env, encoding: 'utf8' });

  hub('douyin', 'update', 'hao4', '--daily-cap', '2', '--quiet-hours', '01:00-06:30');
  const list = JSON.parse(hub('douyin', 'list', '--json'));
  assert.equal(list[0].dailyCap, 2);
  assert.equal(list[0].quietHours, '01:00-06:30');

  const atom = (type) => { const b = Buffer.alloc(16); b.writeUInt32BE(16, 0); b.write(type, 4, 4, 'latin1'); return b; };
  fs.writeFileSync(path.join(projDir, '成片.mp4'), Buffer.concat([atom('ftyp'), atom('moov'), atom('mdat')]));
  fs.writeFileSync(path.join(projDir, '封面', 'cover-3x4.png'), Buffer.from('png'));
  fs.writeFileSync(path.join(projDir, '封面', 'cover-4x3.png'), Buffer.from('png'));
  const mdPath = path.join(projDir, '发布素材.md');
  fs.writeFileSync(mdPath, `# 毛小宅实测｜厨房去油湿巾
> 序号：1

## 五、抖音@hao4
**标题：**
厨房重油污一擦透亮
**正文：**
加厚珍珠纹，一张顶三张用
#毛小宅 #日常好物
**商品链接：** https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=88888
**商品短标题：** 厨房去油湿巾两大包
**AI声明：** 是
`);

  const mkOut = execFileSync(process.execPath, [path.join(ROOT, 'src/make-publish.mjs'), mdPath, projDir], { env, encoding: 'utf8' });
  assert.match(mkOut, /校验通过/);
  const pj = JSON.parse(fs.readFileSync(path.join(projDir, 'publish.json'), 'utf8'));
  assert.deepEqual(pj.platforms['douyin@hao4'].product, {
    link: 'https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=88888',
    shortTitle: '厨房去油湿巾两大包',
    declareAi: true,
  });
  assert.match(hub('validate', projDir), /校验通过/);
});
