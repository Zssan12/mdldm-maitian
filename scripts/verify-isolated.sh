#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
WEB_PID=""
cleanup() {
  if [ -n "$WEB_PID" ] && kill -0 "$WEB_PID" 2>/dev/null; then
    kill -TERM "$WEB_PID" 2>/dev/null || true
    wait "$WEB_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

PORT="$(node -e 'import("node:net").then(n=>{const s=n.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});})')"
export MAITIAN_CONFIG="$TMP/config.json"
export MAITIAN_DB="$TMP/hub.db"

mkdir -p "$TMP/projects/ep-verify/封面" "$TMP/ccbag"
if [ -f "$HOME/.claude/ccbag-browser/accounts.json" ]; then
  cp "$HOME/.claude/ccbag-browser/accounts.json" "$TMP/ccbag/accounts.json"
else
  printf '{"active":"借光","accounts":{"借光":{"note":"主号"},"号2":{"note":"占位名"}}}\n' > "$TMP/ccbag/accounts.json"
fi

cat > "$MAITIAN_CONFIG" <<EOF
{
  "name": "麦田 · 隔离自验",
  "driver": "direct",
  "chromePort": 9333,
  "chromeProfile": "$TMP/chrome-profile",
  "rootPath": "$TMP/projects",
  "batches": [["bilibili", "douyin"], ["xhs", "channels"], ["youtube", "x"]],
  "auto": ["youtube", "x"],
  "manual": ["bilibili", "douyin", "xhs", "channels"],
  "proxy": { "enabled": true, "domesticPort": 7897, "overseasPort": 17897 },
  "douyinMinGapMinutes": 10,
  "web": { "port": $PORT, "key": "iso-verify-key" }
}
EOF

echo "=== 1. 导入 CCBagB 抖音号清单（隔离副本）==="
node "$ROOT/src/hub.mjs" douyin import-ccbag "$TMP/ccbag/accounts.json"
node "$ROOT/src/hub.mjs" douyin list

echo "=== 2. 生成并校验多平台+指定抖音号发布工程 ==="
node -e '
import fs from "node:fs";
const atom = t => { const b = Buffer.alloc(16); b.writeUInt32BE(16, 0); b.write(t, 4, 4, "latin1"); return b; };
fs.writeFileSync(process.argv[1], Buffer.concat([atom("ftyp"), atom("moov"), atom("mdat")]));
' "$TMP/projects/ep-verify/成片.mp4"
printf 'png' > "$TMP/projects/ep-verify/封面/cover-3x4.png"
printf 'png' > "$TMP/projects/ep-verify/封面/cover-4x3.png"
cat > "$TMP/projects/ep-verify/发布素材.md" <<'EOF'
# 多平台+多抖音号端到端验证｜借光专版
> 序号：1

## 三、B站
**标题：**
多平台分发中控端到端测试
**简介：**
隔离自验简介
**标签：**
#测试 #多平台

## 五、抖音
**标题：**
借光号隔离发布验证
**正文：**
这是一条隔离验证文案
#借光 #测试
EOF

node "$ROOT/src/make-publish.mjs" "$TMP/projects/ep-verify/发布素材.md" "$TMP/projects/ep-verify" --douyin jieguang
node "$ROOT/src/hub.mjs" validate "$TMP/projects/ep-verify"
node "$ROOT/src/hub.mjs" plan "$TMP/projects/ep-verify"
node "$ROOT/src/hub.mjs" status ep-verify

echo "=== 3. 启动真实 Web 大屏入口并核验 API + 页面 ==="
node "$ROOT/src/hub.mjs" web > "$TMP/web.log" 2>&1 &
WEB_PID=$!

for _ in $(seq 1 30); do
  if curl -sSf -H "Cookie: mt_key=iso-verify-key" "http://127.0.0.1:$PORT/api/overview" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

node -e '
const port = process.argv[1];
const h = { cookie: "mt_key=iso-verify-key" };
const base = `http://127.0.0.1:${port}`;
const [boardRes, pagesRes, ov, dy, tr] = await Promise.all([
  fetch(`${base}/`, { headers: h }),
  fetch(`${base}/p`, { headers: h }),
  fetch(`${base}/api/overview`, { headers: h }).then(r => r.json()),
  fetch(`${base}/api/douyin-accounts`, { headers: h }).then(r => r.json()),
  fetch(`${base}/api/account-traffic`, { headers: h }).then(r => r.json()),
]);
if (boardRes.status !== 200 || pagesRes.status !== 200) throw new Error("页面 HTTP 非 200");
const dyHealth = ov.health.platforms.filter(p => p.id.startsWith("douyin@"));
if (dyHealth.length < 2) throw new Error("overview 缺少多抖音号状态行");
if (dy.douyinAccounts.length < 2) throw new Error("douyin-accounts 数量异常");
if (!tr.accounts.some(a => a.id === "douyin@jieguang")) throw new Error("account-traffic 缺少 douyin@jieguang");
console.log("WEB_VERIFY_OK:", JSON.stringify({
  port: Number(port),
  boardStatus: boardRes.status,
  pagesStatus: pagesRes.status,
  douyinHealthIds: dyHealth.map(p => p.id),
  episodeTasks: ov.episodes[0]?.tasks.map(t => `${t.platform}:${t.stateCn}`),
  trafficDouyinIds: tr.accounts.filter(a => a.platform === "douyin").map(a => a.id),
}));
' "$PORT"

kill -TERM "$WEB_PID"
wait "$WEB_PID" 2>/dev/null || true
WEB_PID=""
if lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "ERROR: port $PORT still listening!" >&2
  exit 1
fi
echo "PORT_RELEASED_OK: $PORT"
