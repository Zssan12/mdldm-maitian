# 自动复刻流水线

一条命令从原片跑到成片：环 0 选源 → 1 拆解 → 2 规划 → 3 生产（Muse）→ 4 质检和重抽 → 5 剪辑 → 6 发布 → 7 回流。
第二期（11-29）接上 0 选源、6 发布、7 回流，并进了 z家「复刻」页（`src/autoremake.mjs`）。设计见 `agents-demo/notes/auto-remake-pipeline-1129/design.md` v2，依据是同目录 r1–r4 四份调研。

## 跑法

```bash
PY=/Users/xinyangzhai/agents-demo/notes/remake-oss-research-1129/.venv/bin/python   # 带 mediapipe/opencv/rea-video
cd pipeline
$PY -m autoremake run projects/blackcat-1129.json            # 从断点续跑
$PY -m autoremake run projects/blackcat-1129.json --until plan
$PY -m autoremake status projects/blackcat-1129.json         # 各环状态，上游变了显示 stale
```

退出码：0 跑完；1 某环失败（state.json 里 retryable 和报错）；2 预检 blocked 没开工；3 某环等人（awaiting_human，note 写了要人做什么）。

## 产物（`<workdir>/artifacts/`）

| 文件 | 哪一环写 | 内容 |
|---|---|---|
| preflight.json | 预检 | 各依赖 passed/degraded/blocked |
| research_brief.json | 0 | 原片和选它的理由 |
| breakdown.json / breakdown.md | 1 | 切点、制作方式、逐镜动作表、表情系数峰值、拍点、原片逐帧图层 |
| production_plan.json | 2 | 逐镜路线（Muse 整镜 / Muse 出人抠像合成 / 纯贴纸）和首帧、视频提示词；可以人手改 |
| asset_manifest.json | 3、4 | 每镜所有候选（首帧、Muse 原片、取段、合成后镜头），全部保留 |
| qa_report.json / qa_sheet.jpg | 4 | 每镜四把尺分数、重抽记录、采用哪个候选、结论 |
| edit_decisions.json | 5 | 时间线（auto-remake.timeline.v1，同 r2 §1） |
| render_report.json / compare_sheet.jpg | 5 | 成片路径、ffprobe、解码检查、原片对成片逐镜对照 |
| publish_plan.json | 6 | 发布工程目录 `publish-<项目名>/`（成片、3:4 封面、发布素材.md、publish.json）、Muse 写的各平台标题正文话题 |
| publish_confirm.json | z家 | 你在 z家 点「确认发布」写的，只认当时那版成片 |
| publish_log.json | 6 | 确认后 `hub plan` 登记进发布队列，记 z家 这一期的 id |
| feedback_report.json | 7（z家 守护进程写） | 第 1/3/7 天各平台数据、这一期复盘的「下次怎么改」；同时写库表 autoremake_feedback |
| state.json / events.jsonl / decision_log.jsonl | 全程 | 状态机、事件流、自动决策记录 |

候选在 `<workdir>/assets/shots/<镜号>/cNN/`，Muse 提交单在 `<workdir>/assets/muse_order.json`，成片 `<workdir>/assets/render/final.mp4`。

## 第二期：从 z家 一键跑

- **频道发起入口（带 `CC_SESSION_KEY` 自动分组）**：机器人在 Discord 业务频道里发起复刻时，运行：
  ```bash
  node src/hub.mjs remake-create "<视频链接>" --title "<标题>" [--topic "<题材>"] [--group "<分组>"]
  ```
  命令会自动带上环境变量 `CC_SESSION_KEY`（来源频道，工作区自动溯源父频道）与 `CC_PROJECT`（负责 AI）发往运行中的 z家 `/api/autoremake`，自动匹配对应目标账号分组；直接调 `POST /api/autoremake`（`action: "create"`）时同样传 `sourceSession: "$CC_SESSION_KEY"`。
- 环 0：z家 对标页的作品卡、拆解卡上点「自动复刻」→ 照 `projects/blackcat-1129.json` 当模板写一份 project.json（只换原片），source 只有链接时用 watchvid 下原片。
- 环 1：没有人工的制作方式复核答案时，Muse 看每镜关键帧自动答（`breakdown.auto_review`）。
- 环 6：Muse 按原片标题、全片基调和复盘经验清单最上面几期写文案；封面取人脸分最高那镜；**没确认就停在 awaiting_human，不往任何平台发**；确认后 `hub plan` 登记，国内平台照原流程停在平台上等人点发布。
- 环 7：z家 守护进程每 30 分钟按第 1/3/7 天写回流（`autoremake.syncFeedback`），下一条的文案读复盘经验清单。
- 重做某一环：`run <project> --redo <环>`（z家 每个环节上的 ↻）。

## 状态和续跑

每环 pending → running → awaiting_human / completed / failed（带 retryable）/ stopped。某环完成时记下它读的上游产物和配置段的指纹；
上游变了，这一环就过期，下次 run 重跑（r1 §6 映射写在 `core.UPSTREAM`）。生产和质检按镜记 spec_hash：
生产单里只改了一镜，环 3 只给那一镜出新候选，环 4 只给那一镜打分，环 5 重剪全片。

## 质检门槛（project.json 的 qa 段，每项带来源）

- 人脸：SFace 余弦中位数 < face_min → 重出首帧再出视频
- 表情：笑/嘟嘴/张嘴镜内峰值和原片差 ≥ expr_diff_max → 沿用首帧，把峰值差写进提示词重出视频
- 构图：rea-video compare < composition_review → 只标人工复核，不重抽
- 动作（第三期）：MediaPipe 姿态关键点数「几只手在脸边」（手腕可见、指尖离鼻尖不到 2 个眼距），成片比原片少 → 沿用首帧，把手势写进提示词重出视频；原片这镜过半帧检不到人的不量。取窗时先按原片手在脸边的时刻对齐（`produce.pick_window`）
- 每镜重抽到 max_rerolls 还不过 → 采用最好的候选、标 needs_human，照样出成片

人脸用 OpenCV Zoo 的 YuNet + SFace（Apache-2.0 / MIT），不用只许研究用的 insightface 权重（r3 §六）。
模型文件放在 `agents-demo/notes/autopipe-phase1-1129/models/`（动作尺用其中的 `pose_landmarker_full.task`，Google MediaPipe 官方模型，Apache-2.0）。
