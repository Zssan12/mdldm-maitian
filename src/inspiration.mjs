// 灵感收藏箱（本机 Karakeep）补抖音视频：Karakeep 自带的 yt-dlp 下不了抖音（要签名请求，实测 403），
// 这里每 5 分钟看一眼最近的收藏，抖音链接还没有视频的，用本机 watchvid 的抖音适配器下下来，传回 Karakeep 挂到那条收藏上。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { getMeta, setMeta } from './db.mjs';

const HOME = os.homedir();
const DOUYIN = /(^|\/\/)(v\.|www\.|m\.)?(douyin|iesdouyin)\.com\//;   // 沿用 watchvid 抖音适配器的 MATCH
const RECENT = 50;          // 来源：手机一天分享几条，每轮看最近 50 条足够覆盖 5 分钟内新进的
const MAX_TRIES = 3;        // 来源：沿用 Karakeep 抓取失败重试次数量级；下不了的不每轮都试
const FETCH_MS = 300000;    // 来源：实测 85 秒的视频 30 秒内下完，留够长视频的余量

function cfgOf(config) {
  const c = config.inspiration || {};
  const api = (c.api || 'http://127.0.0.1:3300').replace(/\/$/, '');
  const fallbackApi = String(c.fallbackApi || config.gateway?.inspirationUrl || '').replace(/\/$/, '');
  return {
    api,
    fallbackApi: fallbackApi && fallbackApi !== api && /^https?:\/\//i.test(fallbackApi) ? fallbackApi : '',
    keyFile: c.keyFile || path.join(HOME, '.config/bothouse/karakeep-api.key'),
    adapter: c.douyinAdapter || path.join(HOME, '.config/watchvid/adapters/douyin.py'),
    uv: c.uv || '/opt/homebrew/bin/uv',
  };
}

async function api(c, key, p, opt = {}) {
  const req = (base) => fetch(base + '/api/v1' + p, { ...opt, headers: { authorization: 'Bearer ' + key, ...(opt.headers || {}) }, signal: AbortSignal.timeout(60000) });   // 来源：本机回环，上传几十兆视频留够时间
  let r;
  try { r = await req(c.api); }
  catch (err) {
    if (!c.fallbackApi) throw err;
    r = await req(c.fallbackApi);
  }
  if (!r.ok) throw new Error(`${p} ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? null : r.json();
}

function downloadDouyin(c, url, dir) {
  const py = `import sys,json;sys.path.insert(0,${JSON.stringify(path.dirname(c.adapter))});import ${path.basename(c.adapter, '.py')} as a;m=a.fetch(sys.argv[1],sys.argv[2]);print(json.dumps({'title':m.get('title')},ensure_ascii=False))`;
  return new Promise((ok, no) => execFile(c.uv, ['run', '-q', '--with', 'requests', 'python3', '-c', py, url, dir], { timeout: FETCH_MS }, (e, out, err) => e ? no(new Error(String(err || e.message).trim().slice(-300))) : ok(out)));
}

let busy = false;
export async function douyinVideoTick(config, log = console.log) {
  if (busy || config.inspiration?.enabled === false) return [];
  const c = cfgOf(config);
  let key; try { key = fs.readFileSync(c.keyFile, 'utf8').trim(); } catch { return []; }   // 没部署收藏箱就什么都不做
  busy = true; const done = [];
  try {
    const { bookmarks = [] } = await api(c, key, `/bookmarks?limit=${RECENT}`);
    for (const b of bookmarks) {
      const url = b.content?.url || '';
      if (b.content?.type !== 'link' || !DOUYIN.test(url) || !b.content.crawledAt) continue;
      if ((b.assets || []).some(a => a.assetType === 'video')) continue;
      const k = `insp:dy:${b.id}`, tries = +(getMeta(k) || 0);
      if (tries >= MAX_TRIES) continue;
      setMeta(k, String(tries + 1));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zjia-insp-'));
      try {
        await downloadDouyin(c, url, dir);
        const f = path.join(dir, 'video.mp4');
        const fd = new FormData(); fd.append('file', new Blob([fs.readFileSync(f)], { type: 'video/mp4' }), 'video.mp4');
        const asset = await api(c, key, '/assets', { method: 'POST', body: fd });
        await api(c, key, `/bookmarks/${b.id}/assets`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: asset.assetId, assetType: 'video' }) });
        log(`灵感收藏箱：抖音视频已补存 ${b.id} ${url}`); done.push(b.id);
      } catch (e) { log(`灵感收藏箱：抖音视频补存失败（第 ${tries + 1} 次）${url}：${e.message}`); }
      finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  } finally { busy = false; }
  return done;
}
