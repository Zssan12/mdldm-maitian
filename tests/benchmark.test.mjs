import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-benchmark-'));
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家' }));

const { db } = await import('../src/db.mjs');
const B = await import('../src/benchmark.mjs');

const NOW = Date.parse('2026-11-29T12:00:00+08:00');
const HOUR = 3600e3;
beforeEach(() => { for (const t of ['bench_accounts', 'bench_posts', 'bench_samples', 'bench_saves']) db.prepare(`DELETE FROM ${t}`).run(); });
const iso = (t) => new Date(t).toISOString();
const post = (id, hoursAgo, views, extra = {}) => ({ id, title: `作品${id}`, cover: `https://img/${id}.jpg`, url: `https://www.bilibili.com/video/${id}/`, publishedAt: iso(NOW - hoursAgo * HOUR), views, likes: null, comments: 0, pinned: false, ...extra });
const acc = (id) => db.prepare('SELECT * FROM bench_accounts WHERE id=?').get(id);

test('认得三个平台的主页链接，小红书保留分享口令', () => {
  assert.deepEqual(B.parseAccountUrl('https://space.bilibili.com/946974/upload/video'), { platform: 'bilibili', uid: '946974', url: 'https://space.bilibili.com/946974' });
  assert.equal(B.parseAccountUrl('看看 https://www.douyin.com/user/MS4wLjABAAAA8U_l6r?from_tab_name=main 这个').uid, 'MS4wLjABAAAA8U_l6r');
  const x = B.parseAccountUrl('【玛卡巴卡的个人主页】 https://www.xiaohongshu.com/user/profile/55f41d75e4b1cf04195ca20f?xsec_token=AB%3D&xsec_source=app_share 复制本条');
  assert.equal(x.platform, 'xhs');
  assert.match(x.url, /xsec_token=AB%3D&xsec_source=app_share$/);
  assert.equal(B.parseAccountUrl('https://example.com/u/1'), null);
});

test('三个平台的返回数据解析成统一的作品列表', () => {
  const bl = B.parseBilibiliList({ code: 0, data: { list: { vlist: [{ bvid: 'BV1Ci1Az5EsP', title: 'T', pic: 'http://i2.hdslb.com/a.jpg', created: 1795834800, play: 1244191, comment: 6751, author: '影视飓风' }] } } });
  assert.equal(bl.name, '影视飓风');
  assert.deepEqual([bl.posts[0].views, bl.posts[0].cover, bl.posts[0].publishedAt], [1244191, 'https://i2.hdslb.com/a.jpg', '2026-11-28T03:00:00.000Z']);
  assert.throws(() => B.parseBilibiliList({ code: -352 }), /风控/);

  const dy = B.parseDouyinList([JSON.stringify({ aweme_list: [{ aweme_id: '7713225917115663912', desc: '标题', create_time: 1795834800, is_top: 0, author: { nickname: '人民日报' },
    statistics: { play_count: 0, digg_count: 12000, comment_count: 30 }, video: { cover: { url_list: ['https://p3/c.jpeg'] }, play_addr: { url_list: ['https://v3/play.mp4'] } } }] })]);
  assert.equal(dy.name, '人民日报');
  assert.deepEqual([dy.posts[0].views, dy.posts[0].likes, dy.posts[0].media], [null, 12000, 'https://v3/play.mp4']);
  assert.throws(() => B.parseDouyinList(['']), /登录/);

  // 没登录时小红书不给笔记编号，用封面图编号认作品，链接回到主页
  const xs = B.parseXhsState({ user: { userPageData: { basicInfo: { nickname: '玛卡巴卡' } }, notes: [[
    { id: '', noteCard: { noteId: '', displayTitle: '南京地图', time: 1795782639000, interactInfo: { likedCount: '1.2万', sticky: true }, cover: { infoList: [{ url: 'http://sns-webpic-qc.xhscdn.com/x/notes_pre_post/1040g3k831q81q9mp00d0415i7uenb8gf9thah4g!nc_n_webp_mw_1' }] } } },
  ], []] } }, 'https://www.xiaohongshu.com/user/profile/abc');
  assert.deepEqual([xs.name, xs.posts[0].id, xs.posts[0].likes, xs.posts[0].pinned, xs.posts[0].url], ['玛卡巴卡', 'c:1040g3k831q81q9mp00d0415i7uenb8gf9thah4g', 12000, true, 'https://www.xiaohongshu.com/user/profile/abc']);
});

test('第一次只建底不推；之后新作品推一条，旧作品和置顶不推，爆款推一次', async () => {
  const { id } = await B.addAccount('https://space.bilibili.com/946974');
  const base = [post('BV1', 24 * 3, 1000), post('BV2', 24 * 5, 1200), post('BV3', 24 * 20, 800)];
  assert.deepEqual(B.applyFetch(acc(id), { name: '影视飓风', posts: base }, { now: NOW - 6 * HOUR, factor: 3 }), []);
  assert.equal(acc(id).name, '影视飓风');

  const later = [post('BVnew', 2, 500), post('BVold', 24 * 30, 900), post('BVtop', 1, 100, { pinned: true }), ...base];
  const msgs = B.applyFetch(acc(id), { name: '影视飓风', posts: later }, { now: NOW, factor: 3 });
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /🆕 对标B站「影视飓风」发了新作品\n作品BVnew\n发布：2026-11-29 10:00\nhttps:\/\/www\.bilibili\.com\/video\/BVnew\/\n封面：https:\/\/img\/BVnew\.jpg/);

  const hot = later.map(p => p.id === 'BVnew' ? { ...p, views: 9000 } : p);
  const m2 = B.applyFetch(acc(id), { posts: hot }, { now: NOW + 6 * HOUR, factor: 3 });
  assert.equal(m2.length, 1);
  assert.match(m2[0], /🔥 对标B站「影视飓风」这条爆了：播放 9000，是这个号近期作品中位数 950 的 9\.5 倍/);
  assert.deepEqual(B.applyFetch(acc(id), { posts: hot }, { now: NOW + 12 * HOUR, factor: 3 }), []);

  const v = B.benchmarkView({ now: NOW + 24 * HOUR });
  const p = v.posts.find(x => x.post_id === 'BVnew');
  assert.deepEqual([p.metric, p.gain24h, p.trend.length, !!p.hot_at], [9000, 8500, 3, true]);
  assert.equal(v.posts.find(x => x.post_id === 'BV3').trend.length, 0, '超过 7 天的老作品不记涨势');
});

test('一键下载：下载、转文字稿、写文字稿、传云盘、删本地，页面能看到结果', async () => {
  const { id } = await B.addAccount('https://space.bilibili.com/946974');
  B.applyFetch(acc(id), { name: '影视飓风', posts: [post('BVsave', 2, 100, { title: '一条/好片' })] }, { now: NOW });
  const seen = {};
  const r = await B.startSave('bilibili', 'BVsave', {
    media: async () => ({ video: 'https://cdn/v.mp4', desc: '简介', headers: {} }),
    fetchFile: async (u, f) => { fs.writeFileSync(f, 'mp4'); },
    asr: async () => '大家好，今天聊聊',
    upload: async (d, dest) => { seen.files = fs.readdirSync(d).sort(); seen.dest = dest; seen.text = fs.readFileSync(path.join(d, '文字稿.txt'), 'utf8'); },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(seen.files, ['video.mp4', '文字稿.txt']);
  assert.equal(seen.dest, 'gdrive:素材库/仓库/对标参考/B站-影视飓风/2026-11-29 一条 好片');
  assert.match(seen.text, /【口播文字稿】\n大家好，今天聊聊/);
  assert.equal(fs.existsSync(path.join(dir, 'benchmark', 'bilibili-BVsave')), false, '本地临时文件已删');
  const s = B.benchmarkView().posts[0].save;
  assert.deepEqual([s.state, s.drive_path], ['done', '素材库/仓库/对标参考/B站-影视飓风/2026-11-29 一条 好片']);

  const bad = await B.startSave('bilibili', 'BVsave', { media: async () => { throw new Error('B站没拿到视频地址'); } });
  assert.equal(bad.ok, false);
  assert.equal(B.benchmarkView().posts[0].save.state, 'failed');
});
