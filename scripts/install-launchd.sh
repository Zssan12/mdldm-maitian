#!/bin/zsh
# 把麦田装成 macOS 开机自启服务（launchd）：守护进程 + 可选的远程访问隧道。
#   scripts/install-launchd.sh            安装守护进程
#   scripts/install-launchd.sh --tunnel   顺带安装 cloudflared 快速隧道（需要先 brew install cloudflared）
#   scripts/install-launchd.sh --uninstall
# 服务名前缀默认 com.maitian，可用环境变量 MAITIAN_LABEL 改。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
NODE=$(command -v node)
PREFIX=${MAITIAN_LABEL:-com.maitian}
AGENTS=~/Library/LaunchAgents
UID_=$(id -u)
mkdir -p "$ROOT/data" "$AGENTS"

plist() {   # $1 label  $2 脚本  $3 参数  $4 日志
  cat > "$AGENTS/$1.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$1</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$ROOT/$2</string>${3:+<string>$3</string>}</array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(dirname "$NODE"):$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>$ROOT/data/$4</string><key>StandardErrorPath</key><string>$ROOT/data/$4</string>
</dict></plist>
EOF
  launchctl bootout "gui/$UID_/$1" 2>/dev/null || true
  for _ in {1..20}; do
    launchctl print "gui/$UID_/$1" >/dev/null 2>&1 || break
    sleep 0.25
  done
  launchctl bootstrap "gui/$UID_" "$AGENTS/$1.plist"
  echo "已安装 $1（日志 data/$4）"
}

if [[ "$1" == "--uninstall" ]]; then
  for l in "$PREFIX.daemon" "$PREFIX.tunnel"; do launchctl bootout "gui/$UID_/$l" 2>/dev/null && echo "已卸载 $l"; rm -f "$AGENTS/$l.plist"; done
  exit 0
fi
[[ -f "$ROOT/config.json" ]] || { echo "先复制 config.example.json 为 config.json 并填好"; exit 1; }
plist "$PREFIX.daemon" src/hub.mjs daemon daemon.log
[[ "$1" == "--tunnel" ]] && plist "$PREFIX.tunnel" src/tunnel.mjs "" tunnel.log
PORT=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$ROOT/config.json','utf8')).web?.port||8787)}catch{console.log(8787)}")
LAN_IP=$(ipconfig getifaddr en0 2>/dev/null || true)
TS_IP=$(tailscale ip -4 2>/dev/null | head -n 1 || true)
echo "本机地址：http://127.0.0.1:${PORT}/"
[[ -n "$LAN_IP" ]] && echo "局域网地址：http://${LAN_IP}:${PORT}/"
[[ -n "$TS_IP" ]] && echo "Tailscale 地址：http://${TS_IP%%$'\n'*}:${PORT}/"
echo "重启守护进程：launchctl kickstart -k gui/$UID_/$PREFIX.daemon"
