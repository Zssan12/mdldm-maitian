#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
WEB_PID=""
TEST_CHROME_PORT=""
TEST_CHROME_PID=""
TEST_PROXY_PORT=""
SHOT_DIR="${VERIFY_SHOT_DIR:-}"

cleanup() {
  if [ -n "$TEST_CHROME_PORT" ]; then
    node -e '
      const port = Number(process.argv[1]);
      try {
        const v = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) }).then(r => r.json());
        const ws = new WebSocket(v.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(rej, 1500); });
        ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
        await new Promise(r => setTimeout(r, 400));
        ws.close();
      } catch {}
    ' "$TEST_CHROME_PORT" 2>/dev/null || true
    for _ in $(seq 1 20); do
      if ! lsof -iTCP:"$TEST_CHROME_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
        break
      fi
      sleep 0.2
    done
    local cpids
    cpids="$(lsof -tiTCP:"$TEST_CHROME_PORT" -sTCP:LISTEN 2>/dev/null || true)"
    if [ -n "$cpids" ]; then
      kill -TERM $cpids 2>/dev/null || true
      sleep 0.5
    fi
  fi
  if [ -n "$TEST_CHROME_PID" ]; then
    for _ in $(seq 1 25); do
      if ! kill -0 "$TEST_CHROME_PID" 2>/dev/null; then
        break
      fi
      sleep 0.2
    done
  fi
  if [ -n "$TEST_PROXY_PORT" ]; then
    node -e '
      import { stopPersistentSplitProxy } from "./src/proxy.mjs";
      await stopPersistentSplitProxy(Number(process.argv[1]));
    ' "$TEST_PROXY_PORT" 2>/dev/null || true
  fi
  if [ -n "$WEB_PID" ] && kill -0 "$WEB_PID" 2>/dev/null; then
    kill -TERM "$WEB_PID" 2>/dev/null || true
    wait "$WEB_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP" 2>/dev/null || { sleep 0.5; rm -rf "$TMP"; }
}
trap cleanup EXIT

free_port() {
  node -e 'import("node:net").then(n=>{const s=n.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});})'
}

PORT="$(free_port)"
TEST_PROXY_PORT="$(free_port)"
DEFAULT_CHROME_PORT="$(free_port)"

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
  "chromePort": $DEFAULT_CHROME_PORT,
  "chromeProfile": "$TMP/chrome-profile",
  "chrome": { "muteAudio": true },
  "rootPath": "$TMP/projects",
  "batches": [["bilibili", "douyin"], ["xhs", "channels"], ["youtube", "x"]],
  "auto": ["youtube", "x"],
  "manual": ["bilibili", "douyin", "xhs", "channels"],
  "proxy": { "enabled": true, "listenPort": $TEST_PROXY_PORT, "domesticPort": 7897, "overseasPort": 17897 },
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

echo "=== 3. 核验多平台常驻分流代理在独立进程退出后仍存活且可复用 ==="
PROXY_FIRST="$(cd "$ROOT" && node -e '
import { ensurePersistentSplitProxy } from "./src/proxy.mjs";
const p = await ensurePersistentSplitProxy({ enabled: true, listenPort: Number(process.argv[1]), domesticPort: 7897, overseasPort: 17897 });
console.log(JSON.stringify(p));
' "$TEST_PROXY_PORT")"
PROXY_SECOND="$(cd "$ROOT" && node -e '
import { ensurePersistentSplitProxy, probeSplitProxy } from "./src/proxy.mjs";
const health = await probeSplitProxy(Number(process.argv[1]));
const p = await ensurePersistentSplitProxy({ enabled: true, listenPort: Number(process.argv[1]), domesticPort: 7897, overseasPort: 17897 });
console.log(JSON.stringify({ healthPid: health?.pid, second: p }));
' "$TEST_PROXY_PORT")"
echo "PERSISTENT_PROXY_FIRST: $PROXY_FIRST"
echo "PERSISTENT_PROXY_SECOND: $PROXY_SECOND"
cd "$ROOT" && node -e '
const a = JSON.parse(process.argv[1]), b = JSON.parse(process.argv[2]);
if (!a.pid || b.healthPid !== a.pid || !b.second.reused || b.second.pid !== a.pid) {
  throw new Error("常驻分流代理未在进程退出后存活或未复用");
}
' "$PROXY_FIRST" "$PROXY_SECOND"
# 验证通过常驻分流代理访问国内 CDN 走 7897，海外走 17897
SPLIT_BILI_ZONE="$(curl -sS --max-time 8 -x "http://127.0.0.1:$TEST_PROXY_PORT" https://api.bilibili.com/x/web-interface/zone | node -e 'const d = JSON.parse(await new Response(process.stdin).text()); console.log(d?.data?.country || "ERR");')"
echo "SPLIT_PROXY_BILI_COUNTRY: $SPLIT_BILI_ZONE"
if [ "$SPLIT_BILI_ZONE" != "中国" ]; then
  echo "ERROR: 国内域名未走 7897 国内直连！" >&2
  exit 1
fi
cd "$ROOT" && node -e '
import { stopPersistentSplitProxy, probeSplitProxy } from "./src/proxy.mjs";
await stopPersistentSplitProxy(Number(process.argv[1]));
if (await probeSplitProxy(Number(process.argv[1]))) throw new Error("测试分流代理未关闭");
' "$TEST_PROXY_PORT"
echo "SPLIT_PROXY_RELEASED_OK: $TEST_PROXY_PORT"
TEST_PROXY_PORT=""

echo "=== 4. 启动真实 Web 大屏入口并核验 API + 页面 ==="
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

echo "=== 5. 真实拉起隔离抖音 Chrome（CLI 退出后通过 CDP 核实抖音登录页正常加载，不登录不发片）==="
DY_PORT="$(node "$ROOT/src/hub.mjs" douyin list --json | node -e 'const arr = JSON.parse(await new Response(process.stdin).text()); console.log(arr.find(x => x.id === "jieguang").chromePort);')"
TEST_CHROME_PORT="$DY_PORT"
# 跑完真实 CLI 命令让其正常退出
node "$ROOT/src/hub.mjs" douyin login jieguang

# 核对独立 Chrome 进程的代理参数（应直连 7897 常驻代理，而非临时随机端口）
CHROME_PID="$(lsof -tiTCP:"$DY_PORT" -sTCP:LISTEN | head -n 1)"
TEST_CHROME_PID="$CHROME_PID"
CHROME_CMD="$(ps -p "$CHROME_PID" -o command=)"
echo "DOUYIN_CHROME_PID: $CHROME_PID"
if ! printf '%s' "$CHROME_CMD" | grep -q -- "--proxy-server=http://127.0.0.1:7897"; then
  echo "ERROR: 隔离抖音 Chrome 未使用常驻 7897 代理：$CHROME_CMD" >&2
  exit 1
fi
echo "DOUYIN_CHROME_PROXY_ARG_OK: --proxy-server=http://127.0.0.1:7897"

# CLI 已完全退出后，通过 CDP 打开/检查 https://creator.douyin.com/ 与本地大屏页面
node -e '
import fs from "node:fs";
import path from "node:path";

const dyPort = Number(process.argv[1]);
const webPort = Number(process.argv[2]);
const shotDir = process.argv[3];

const v = await fetch(`http://127.0.0.1:${dyPort}/json/version`).then(r => r.json());
const ws = new WebSocket(v.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
  }
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 1. 新建标签页直开 https://creator.douyin.com/（验证 CLI 退出后 detached Chrome 过 7897 代理加载不出错）
const { targetId } = await send("Target.createTarget", { url: "https://creator.douyin.com/" });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
await send("Page.enable", {}, sessionId);

let info = null;
for (let i = 0; i < 30; i++) {
  await sleep(500);
  const r = await send("Runtime.evaluate", {
    expression: `JSON.stringify({
      href: location.href,
      title: document.title,
      readyState: document.readyState,
      textSample: (document.body?.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 160),
      imgCount: document.querySelectorAll("img").length,
      canvasCount: document.querySelectorAll("canvas").length,
    })`,
    returnByValue: true,
  }, sessionId);
  info = JSON.parse(r.result.value);
  if (info.href.includes("douyin.com") && info.readyState === "complete" && (info.title || info.textSample.length > 10)) {
    break;
  }
}
await send("Target.closeTarget", { targetId });

if (!info || info.href.startsWith("chrome-error://") || /ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|无法访问此网站/.test(info.textSample)) {
  throw new Error("抖音创作者页加载失败：" + JSON.stringify(info));
}
if (!info.href.includes("douyin.com")) {
  throw new Error("页面未落到 douyin.com：" + JSON.stringify(info));
}
console.log("DOUYIN_CDP_VERIFY_OK:", JSON.stringify(info));

// 2. 如指定了截图目录，顺便截取本地 Web 大屏（/ 和 /p#/system）
if (shotDir) {
  fs.mkdirSync(shotDir, { recursive: true });
  const capture = async (url, outName) => {
    const { targetId: tid } = await send("Target.createTarget", { url });
    const { sessionId: sid } = await send("Target.attachToTarget", { targetId: tid, flatten: true });
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 2, mobile: false }, sid);
    await sleep(1800);
    // 系统页自动展开「抖音多账号设置」方便用户直观看到多号管理卡片
    if (outName.includes("system")) {
      await send("Runtime.evaluate", {
        expression: `(() => {
          for (const d of document.querySelectorAll("details")) {
            if (/抖音多账号/.test(d.innerText)) d.open = true;
          }
        })()`,
      }, sid);
      await sleep(300);
    }
    const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, sid);
    const outPath = path.join(shotDir, outName);
    fs.writeFileSync(outPath, Buffer.from(shot.data, "base64"));
    await send("Target.closeTarget", { targetId: tid });
    console.log("WEB_SHOT_SAVED:", outPath);
  };
  await capture(`http://127.0.0.1:${webPort}/?key=iso-verify-key`, "maitian-board-verify.png");
  await capture(`http://127.0.0.1:${webPort}/p?key=iso-verify-key#/system`, "maitian-system-verify.png");
}

await send("Browser.close");
ws.close();
' "$DY_PORT" "$PORT" "$SHOT_DIR"

# 确认测试 Chrome 进程与端口已彻底退出释放
for _ in $(seq 1 30); do
  if ! lsof -iTCP:"$DY_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
if lsof -iTCP:"$DY_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "ERROR: Douyin test Chrome port $DY_PORT still listening!" >&2
  exit 1
fi
TEST_CHROME_PORT=""
echo "DOUYIN_CHROME_RELEASED_OK: $DY_PORT"

kill -TERM "$WEB_PID"
wait "$WEB_PID" 2>/dev/null || true
WEB_PID=""
if lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "ERROR: port $PORT still listening!" >&2
  exit 1
fi
echo "PORT_RELEASED_OK: $PORT"
