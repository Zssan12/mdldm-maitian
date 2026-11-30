#!/usr/bin/env node
// 仅用于渲染带货字幕模板静态帧样张（不触发任何付费模型，不合成视频）
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FALLBACK_REMOTION = '/Users/xinyangzhai/agents-demo/notes/ecom-remake-workflow-20261122/tissue-20261122/gfx/node_modules/.bin/remotion';
const FALLBACK_NODE_MODULES = '/Users/xinyangzhai/agents-demo/notes/ecom-remake-workflow-20261122/tissue-20261122/gfx/node_modules';

export function validateDaihuoProps(props) {
  const errors = [];
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    return { ok: false, errors: ['props 必须是 JSON 对象'] };
  }
  if (!Array.isArray(props.lines) || !props.lines.length) errors.push('lines 必须是非空字符串数组');
  if (!Array.isArray(props.durs) || props.durs.length !== (props.lines || []).length) errors.push('durs 长度必须与 lines 一致');
  else if (props.durs.some(d => typeof d !== 'number' || !Number.isFinite(d) || d <= 0)) errors.push('durs 每段时长必须为正数');
  if (props.headerText !== undefined && typeof props.headerText !== 'string') errors.push('headerText 必须是字符串');
  if (props.signText !== undefined && typeof props.signText !== 'string') errors.push('signText 必须是字符串');
  if (props.noteText !== undefined && typeof props.noteText !== 'string') errors.push('noteText 必须是字符串');
  if (props.aiNotice !== undefined && props.aiNotice !== null && typeof props.aiNotice !== 'string') errors.push('aiNotice 必须是字符串或 null');
  return { ok: errors.length === 0, errors };
}

function findRemotionBin() {
  const local = path.join(HERE, 'node_modules', '.bin', 'remotion');
  if (fs.existsSync(local)) return local;
  if (fs.existsSync(FALLBACK_REMOTION)) return FALLBACK_REMOTION;
  return 'npx';
}

function ensureNodeModulesLink() {
  const localNm = path.join(HERE, 'node_modules');
  if (fs.existsSync(localNm)) return;
  if (fs.existsSync(FALLBACK_NODE_MODULES)) {
    fs.symlinkSync(FALLBACK_NODE_MODULES, localNm, 'dir');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [propsPath, outPng, frameArg = '95'] = process.argv.slice(2);
  if (!propsPath || !outPng) {
    console.error('用法：node render-still.mjs <props.json> <out.png> [frame]');
    process.exit(2);
  }
  const props = JSON.parse(fs.readFileSync(path.resolve(propsPath), 'utf8'));
  const v = validateDaihuoProps(props);
  if (!v.ok) {
    console.error('Props 校验失败：' + v.errors.join('；'));
    process.exit(1);
  }
  ensureNodeModulesLink();
  const bin = findRemotionBin();
  const args = bin === 'npx' ? ['remotion'] : [];
  args.push('still', 'src/index.ts', 'ShareDaihuo', path.resolve(outPng), `--props=${path.resolve(propsPath)}`, `--frame=${frameArg}`);
  execFileSync(bin, args, { cwd: HERE, stdio: 'inherit' });
}
