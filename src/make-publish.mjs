// 从发布素材 md 生成 publish.json，写进 NAS 工程目录，并校验。
// 用法：node src/make-publish.mjs <发布素材.md> <工程目录> [--require 账号名标签] [--schedule "2026-11-05 18:00"]
//
// md 约定（发布 skill 的模板，见麦田仓库 skills/maitian-publish）：
//   头部：「> 序号：31」「> 定时发布：2026-11-05 18:00」
//   ## 三、B站       **标题：** / **简介：** / **标签：**（#标签 空格分隔）
//   ## 四、小红书     **标题：** / **正文：**（正文最后一行是 #话题）
//   ## 五、抖音       **标题：** / **正文：**
//   ## 六、视频号     **短标题：** / **描述：**
//   ## 七、YouTube   **标题：** / **简介：** / **标签：**（逗号分隔）
//   ## 八、X         整节就是推文
//   ## 九、Instagram 整节就是配文（链接点不了，话题标签写在末尾）
//   ## 十一、Threads  整节就是帖子（≤500 字；「> 」开头的说明行会去掉；可选一行「**话题：** xxx」，只能 1 个）
// 工程目录里：成片.mp4、封面/cover-3x4.png、cover-4x3.png、cover-16x9.jpg（有哪个用哪个）
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, linkSync, copyFileSync } from 'node:fs';
import { join, relative, basename, dirname, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { validateBundle } from './validate.mjs';
import { applyGroupToPlatforms } from './groups.mjs';
import { fetchFinalAssets } from './media-hub-proxy.mjs';

const clean = (s) => s.split('\n').map(l => l.replace(/\s+$/, '')).join('\n').trim();

// 取 **标签：** 后到下一个 **xx：** 之前的内容
export function field(text, label) {
  const re = new RegExp(`\\*\\*${label}：\\*\\*[^\\n]*\\n([\\s\\S]*?)(?=\\n\\*\\*[^*\\n]+：\\*\\*|$)`);
  const m = text.match(re);
  return m ? clean(m[1]) : null;
}

// 兼容同行（**标签：** 值）与下一行（**标签：**\n值）两种写法
export function inlineOrBlockField(text, label) {
  const m = text.match(new RegExp(`\\*\\*${label}：\\*\\*[ \\t]*([^\\n]*)`));
  if (!m) return null;
  const inline = m[1].trim();
  return inline || field(text, label);
}

export function parseAiDeclareFlag(raw) {
  if (raw == null) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  if (/^(是|开启|开|true|yes|1|内容由AI生成|声明|ai)$/i.test(s)) return true;
  if (/^(否|关闭|关|false|no|0|无)$/i.test(s)) return false;
  return s;
}

const hashTags = (line) => (line.match(/#[^\s#]+/g) || []).map(t => t.slice(1));
// 正文最后一行如果全是 #话题，拆出来
function splitTopics(body) {
  const lines = body.split('\n');
  const last = lines[lines.length - 1].trim();
  if (last && last.split(/\s+/).every(w => w.startsWith('#'))) return { body: clean(lines.slice(0, -1).join('\n')), topics: hashTags(last) };
  return { body, topics: [] };
}

export function extractDouyinSection(bodySec, coversPick = []) {
  const b = splitTopics(field(bodySec, '正文') || '');
  const customVideo = inlineOrBlockField(bodySec, '视频');
  const link = inlineOrBlockField(bodySec, '商品链接') ?? inlineOrBlockField(bodySec, '挂车链接');
  const shortTitle = inlineOrBlockField(bodySec, '商品短标题') ?? inlineOrBlockField(bodySec, '短标题');
  const aiRaw = inlineOrBlockField(bodySec, 'AI声明') ?? inlineOrBlockField(bodySec, '自主声明');
  const aiFlag = parseAiDeclareFlag(aiRaw);
  const hasProduct = link !== null || shortTitle !== null;
  const product = hasProduct ? {
    link: link ?? '',
    shortTitle: shortTitle ?? '',
    declareAi: aiFlag !== undefined ? aiFlag : true, // 来源：带货默认开启 AI 自主声明，见方案 4.3 节
  } : undefined;
  return {
    covers: coversPick,
    ...(customVideo ? { video: customVideo } : {}),
    title: field(bodySec, '标题'),
    body: b.body,
    topics: b.topics,
    ...(product ? { product } : (aiFlag !== undefined ? { declareAi: aiFlag } : {})),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : null; };
const require_ = opt('--require') || process.env.PUBLISH_REQUIRE_TAG || '';   // 每个平台必带的标签（比如账号名），可不填
const scheduleArg = opt('--schedule');
const douyinAccountArg = opt('--douyin');
const groupArg = opt('--group');
const finalProjectArg = opt('--final');
const [mdPath, dir] = args;
if (!mdPath || !dir) { console.error('用法：node src/make-publish.mjs <发布素材.md> <工程目录> [--group 分组id] [--douyin 账号id] [--final 定稿项目] [--require 标签] [--schedule "YYYY-MM-DD HH:mm"]'); process.exit(2); }

const md = readFileSync(mdPath, 'utf8').replace(/\r\n/g, '\n');

// 按「## 一、xxx」切节，节名去掉序号
const sections = {};
md.split(/\n(?=## )/).forEach(chunk => {
  const m = chunk.match(/^## (?:[一二三四五六七八九十〇]+、)?(.+)\n/);
  if (m) sections[m[1].trim()] = chunk.slice(m[0].length).replace(/\n---\s*$/, '').trim();
});
const sec = (name) => {
  const k = Object.keys(sections).find(x => x.startsWith(name));
  return k ? sections[k] : null;
};

const header = (k) => { const m = md.match(new RegExp(`^> ${k}：\\s*(.+?)\\s*$`, 'm')); return m ? m[1] : null; };
const title = (md.match(/^# (.+)$/m) || [])[1] || basename(dir);
const episode = +(header('序号') || 0) || undefined;

let schedule = scheduleArg || header('定时发布');
if (schedule && !/T/.test(schedule)) schedule = schedule.trim().replace(' ', 'T') + ':00+08:00';

// 工程目录里的文件
const files = [];
const walk = (d) => readdirSync(d).forEach(n => { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : files.push(relative(dir, p).split(sep).join('/')); });
walk(dir);
let finalAsset = null;
const finalTarget = finalProjectArg || header('定稿项目');
if (finalTarget) {
  const cfgPath = process.env.MAITIAN_CONFIG || join(dirname(fileURLToPath(import.meta.url)), '..', 'config.json');
  const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : {};
  const finals = await fetchFinalAssets({ project: finalTarget, config: cfg });
  finalAsset = finals.find(f => f.location === 'local' && existsSync(f.path)) || finals[0] || null;
  if (finalAsset && !files.includes('成片.mp4') && existsSync(finalAsset.path)) {
    const destVideo = join(dir, '成片.mp4');
    try { linkSync(finalAsset.path, destVideo); } catch { copyFileSync(finalAsset.path, destVideo); }
    files.push('成片.mp4');
  }
}
const video = files.includes('成片.mp4') ? '成片.mp4' : null;
const covers = {};
for (const [k, n] of [['3x4', 'cover-3x4.png'], ['4x3', 'cover-4x3.png'], ['16x9', 'cover-16x9.jpg']]) if (files.includes(`封面/${n}`)) covers[k] = `封面/${n}`;
const has = (k) => !!covers[k];
const pick = (...ks) => ks.filter(has);

const platforms = {};
let s;
if ((s = sec('B站'))) platforms.bilibili = { covers: pick('4x3'), title: field(s, '标题'), desc: field(s, '简介'), tags: hashTags(field(s, '标签') || '') };
if ((s = sec('小红书'))) { const b = splitTopics(field(s, '正文') || ''); platforms.xhs = { covers: pick('3x4'), title: field(s, '标题'), body: b.body, topics: b.topics }; }
const dyHeaderAccount = header('抖音账号');
const dyTarget = douyinAccountArg || dyHeaderAccount;
// 支持在发布素材里直接写「## 五、抖音@账号id」或通过 --douyin / 「> 抖音账号：xxx」指定目标抖音号
for (const [k, bodySec] of Object.entries(sections)) {
  const m = k.match(/^抖音@([a-z0-9][a-z0-9_-]{0,47})$/i);
  if (!m) continue;
  platforms[`douyin@${m[1].toLowerCase()}`] = extractDouyinSection(bodySec, pick('4x3', '3x4'));
}
if ((s = sections['抖音'] || Object.entries(sections).find(([k]) => k.startsWith('抖音') && !k.startsWith('抖音@'))?.[1])) {
  const key = dyTarget && dyTarget !== 'default' ? (dyTarget.startsWith('douyin@') ? dyTarget : `douyin@${dyTarget}`) : 'douyin';
  platforms[key] = extractDouyinSection(s, pick('4x3', '3x4'));
}
if ((s = sec('视频号'))) { const b = splitTopics(field(s, '描述') || ''); platforms.channels = { covers: pick('4x3', '3x4'), shortTitle: field(s, '短标题'), body: b.body, topics: b.topics }; }
if ((s = sec('YouTube'))) platforms.youtube = { covers: pick('16x9'), title: field(s, '标题'), desc: field(s, '简介'), tags: (field(s, '标签') || '').split(/[,，]/).map(x => x.trim()).filter(Boolean) };
if ((s = sec('X'))) {
  platforms.x = { covers: [], text: clean(s) };
}

if ((s = sec('Instagram'))) platforms.instagram = { covers: pick('16x9', '4x3').slice(0, 1), ...(files.includes('成片-ig.mp4') ? { video: '成片-ig.mp4' } : {}), caption: clean(s.split('\n').filter(l => !/^>/.test(l)).join('\n')) };
if ((s = sec('Threads'))) {
  const t = s.match(/^\*\*话题：\*\*[ \t]*(.+)$/m);
  platforms.threads = { covers: [], text: clean(s.replace(t ? t[0] : '', '').split('\n').filter(l => !/^>/.test(l)).join('\n')), ...(t ? { topic: t[1].trim().replace(/^#/, '') } : {}) };
}

// 成片时长（秒）：有 ffprobe 就读出来，给需要时长的平台用
let durationSec;
if (video) {
  try { durationSec = Math.round(+execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(dir, video)]).toString().trim()); } catch { /* 没装 ffprobe */ }
}

const groupTarget = groupArg || header('分组');
let resolvedPlatforms = platforms;
if (groupTarget) {
  const cfgPath = process.env.MAITIAN_CONFIG || join(dirname(fileURLToPath(import.meta.url)), '..', 'config.json');
  if (existsSync(cfgPath)) {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    resolvedPlatforms = applyGroupToPlatforms(cfg, platforms, groupTarget);
  }
}

const out = {
  version: 1,
  id: basename(dir),
  ...(episode ? { episode } : {}),
  ...(groupTarget ? { group: groupTarget } : {}),
  name: title,
  source: mdPath.replace(/^.*?\/doc\//, ''),
  ...(files.includes('发布素材.md') ? { source_backup: '发布素材.md' } : {}),
  video,
  ...(finalAsset ? { finalAsset: { id: finalAsset.id, project: finalAsset.project, stack_key: finalAsset.stack_key, filename: finalAsset.filename, path: finalAsset.path, final_at: finalAsset.final_at } } : {}),
  ...(durationSec ? { durationSec } : {}),
  ...(files.includes('字幕.srt') ? { subtitle: '字幕.srt' } : {}),
  requiredTags: require_ ? [require_] : [],
  ...(schedule ? { schedule } : {}),
  covers,
  platforms: resolvedPlatforms,
};
// 本机私有扩展（不提交）：可以往 out.platforms 里加自己的平台
const localExt = join(dirname(fileURLToPath(import.meta.url)), 'make-publish.local.mjs');
if (existsSync(localExt)) {
  const m = await import(pathToFileURL(localExt).href);
  if (m.extend) m.extend({ out, sec, field, header, md, covers, pick });
}

// 重新生成时保留手动加的 skip（比如某平台已经发过）
const target = join(dir, 'publish.json');
if (existsSync(target)) {
  const old = JSON.parse(readFileSync(target, 'utf8'));
  for (const [k, p] of Object.entries(old.platforms || {})) if (p.skip && out.platforms[k]) out.platforms[k].skip = p.skip;
}
writeFileSync(target, JSON.stringify(out, null, 2) + '\n');

const { errors, warnings } = await validateBundle(out, new Set(files), dir);
// Instagram 网页上传单个文件最大 1GB（PolarisCreationConstants.MAX_FILE_SIZE）：成片太大要先转一版
if (out.platforms.instagram && !out.platforms.instagram.video && video && statSync(join(dir, video)).size > 1e9) {
  warnings.push(`Instagram：成片 ${(statSync(join(dir, video)).size / 1e9).toFixed(2)}GB，超过网页上传 1GB 上限，先转一版放进工程目录（ffmpeg -i 成片.mp4 -r 30 -c:v h264_videotoolbox -b:v 5000k -c:a aac -b:a 128k -movflags +faststart 成片-ig.mp4），重新生成时会自动给 Instagram 用`);
}
console.log(`已写入 ${target}`);
console.log(`平台：${Object.keys(platforms).join('、')}；封面：${Object.keys(covers).join(' / ')}；定时：${schedule || '无'}`);
warnings.forEach(w => console.log(`⚠️  ${w}`));
errors.forEach(e => console.log(`❌ ${e}`));
console.log(errors.length ? `校验未通过：${errors.length} 个问题` : '✅ 校验通过');
process.exit(errors.length ? 1 : 0);
}
