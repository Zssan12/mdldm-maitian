# 多平台 + 多抖音号分发中控使用说明

本仓库基于开源项目 `CzzzzzzJ/mdldm-maitian`（MIT）二次开发，在保留原有多平台（B站 / 抖音 / 小红书 / 视频号 / YouTube / X / Instagram / Threads）分批分发、校验防重、链接回填、流量与粉丝监控、本地 Web 大屏能力的基础上，新增**同平台多抖音号隔离分发与监控**。

## 核心设计（防风控 + 不碰 CCBagB 守卫）

1. **一号一独立浏览器目录与端口**：每个抖音号使用独立的 Chrome `--user-data-dir`（默认 `<chromeProfile>-douyin/<id>`）和稳定的独立调试端口（21000–48999，自动避开默认 `9333` 与 B站副号端口），互不共享 cookie，不修改 `~/.claude/ccbag-browser/` 被守卫锁定的服务文件。
2. **本机分流代理与常驻不断网设计（`src/proxy.mjs`、`src/chrome-shim.mjs`）**：
   - **抖音/B站隔离 Chrome（`douyin@*` / `bilibili@*`）**：不跑海外平台，开启 `config.proxy.enabled = true` 后直接连本机常驻 Clash 国内规则端口 `127.0.0.1:7897`（享有 Clash 全量国内 `DIRECT` 规则，覆盖抖音/字节系及 B站所有二维码、静态资源、API 与上传域名），完全不依赖 CLI 进程生命周期；
   - **多平台默认 Chrome**：在固定本地端口（`config.proxy.listenPort`，默认 `17898`）以独立常驻进程运行可复用分流代理（起前探测复用、CLI 退出不关闭），国内四大平台及对应 CDN/上传域名后缀走 `127.0.0.1:7897`，海外平台（YouTube / X / IG / Threads / Chrome 应用商店）走 `127.0.0.1:17897`，确保留给用户扫码或人工点发布的窗口长期在线不断网。
3. **四重多抖音号防风控守卫（`src/douyin-accounts.mjs`）**：
   - **发布前强制核对页面昵称 / UID**：调用 `/web/api/media/user/info/` 核对当前浏览器实际登录的昵称与 `nickname`/`uid` 绑定，不匹配立刻中止防止发错号。
   - **跨号同片指纹防重**：计算视频 SHA-256 指纹写入 SQLite，不同抖音号试图发布同一条视频时直接拦截（并在 `validate` 阶段提前报错）。
   - **全局串行调度锁 + 冷却间隔**：跨进程 SQLite 锁与批次拆解保证同一时间只有一个抖音号在跑；可配 `douyinMinGapMinutes` 控制两个抖音号之间的最小发片间隔。
   - **国内平台人工点最终发布**：所有 `douyin@*` 均只填表、核对识别话题、截提交前存档图，停在 `awaiting_user`，由人确认后点发布。

## 常用命令

```bash
# 1. 从本机 CCBagB（~/.claude/ccbag-browser/accounts.json）只读导入抖音号清单
node src/hub.mjs douyin import-ccbag

# 2. 查看 / 新增 / 修改 / 移除抖音号
node src/hub.mjs douyin list
node src/hub.mjs douyin add kexue 科普号 --nickname 小科普 --note "每日科普"
node src/hub.mjs douyin update hao2 --name 生活号 --nickname 生活日常
node src/hub.mjs douyin remove kexue

# 3. 为指定抖音号打开独立 Chrome 扫码登录（每个号扫一次，长期留存）
node src/hub.mjs douyin login jieguang

# 4. 体检：检查登录态并实测页面昵称是否匹配
node src/hub.mjs douyin doctor
node src/hub.mjs douyin doctor jieguang

# 5. 生成并校验发布工程（多平台 + 指定抖音号）
node src/make-publish.mjs <发布素材.md> <工程目录> --douyin jieguang
node src/hub.mjs validate <工程目录>

# 6. 登记计划 & 分发（也可在 run 时临时用 --douyin 指定）
node src/hub.mjs plan <工程目录>
node src/hub.mjs run <工程目录>
node src/hub.mjs run <工程目录> --only bilibili,xhs,douyin@jieguang

# 7. 多抖音号数据与粉丝采集
node src/hub.mjs metrics-accounts
node src/hub.mjs followers

# 8. 启动本地大屏（默认 http://localhost:8787/?key=<web.key>）
node src/hub.mjs web
```

## Web 大屏入口

- **大屏（`/`）**：展示多平台及各抖音号最新一期发布状态、播放、粉丝趋势与卡片。
- **分组（`/p#/groups`）**：
  - 支持「一个抖音号 + 一个小红书 + 一个 B 站」配成矩阵组并标明内容定位；
  - 支持一键新建矩阵组（自动配齐独立三平台隔离账号），以及按组体检、按组打开登录页。
- **素材（`/assets`）**：
  - 统一挂载媒体素材管理台（原独立于本机 `127.0.0.1:8790`），复用麦田 `*:8787` 同一访问口令鉴权与顶部导航；
  - 后端 `/assets/api/*` 经麦田流式反向代理透传至仅监听本机回环的 `127.0.0.1:8790`（含缩略图、Range 分段视频播放与兼容转码预览、云盘对账及可恢复回收区），跨设备仅访问 `8787` 即可正常浏览播放，不额外对外暴露端口；
  - `com.maitian.daemon` 启动与保活循环会自动拉起并监管该回环服务。
- **流量（`/p#/traffic`）**：支持在「发布工程」与「账号作品」间切换，每个抖音号单独统计作品与播放走势，可直接点「打开登录页」。
- **系统（`/p#/system`）**：
  - 平台列表里每个启用的抖音号、小红书号、B站号都有独立的登录灯、实测昵称显示、「检查」和「去登录」按钮；
  - 折叠面板「抖音多账号设置」「小红书多账号设置」「B站账号设置」支持直接增删改账号；
  - 底部「多设备访问与托管方案」展示本机、局域网、Tailscale 与隧道网址，可一键复制。

## 矩阵账号分组命令

```bash
# 查看现有分组
node src/hub.mjs group list

# 一键新建矩阵组并自动配齐独立 抖音 + 小红书 + B站 账号
node src/hub.mjs group add tech 科技组 --topic "AI工具与教程" --provision

# 体检 / 打开整组登录页 / 按组分发
node src/hub.mjs group doctor tech
node src/hub.mjs group login tech
node src/make-publish.mjs <发布素材.md> <工程目录> --group tech
node src/hub.mjs run <工程目录> --group tech
```

## 多设备挂载与托管方案对比（GitHub Pages / Vercel vs 本机常驻）

1. **本机 launchd 常驻 + 局域网 / Tailscale（推荐，已落地）**：
   - 运行 `scripts/install-launchd.sh` 后，守护进程与 Web 后台（`0.0.0.0:8787`）随系统自启、崩溃自动拉起。
   - 本机（`http://127.0.0.1:8787/?key=<web.key>`）、同一 Wi-Fi 下的手机/平板/电脑（局域网 IP）、跨网开启 Tailscale 的设备（Tailscale IP）均可直白打开查看各分组和各账号状态，实时读写且 Cookie/账号数据不出内网。
2. **Cloudflare Tunnel（免客户端公网实时访问）**：
   - 本机已安装 `cloudflared`，配合 `scripts/install-launchd.sh --tunnel` 与 `config.tunnel`（或临时地址）提供 `https://` 公网访问；必须开启飞书验证码登录或保留强访问口令。
3. **GitHub Pages / Vercel（vexpage）等静态云托管**：
   - 麦田后台依赖本机 SQLite 数据库、本机 Chrome CDP 调试端口与 `127.0.0.1:7897` 国内规则分流，GitHub Pages / Vercel 无法直接控制本机浏览器执行扫码、体检或采数。
   - 严禁将包含 `web.key`、`feishuWebhook`、Cookie 或私密运营数据的文件推送到公开 GitHub 仓库或公开静态页。若确实需要纯公网只读展示，只能将脱敏后的静态汇总快照推送到私有 Vercel 项目并开启访问密码保护。
