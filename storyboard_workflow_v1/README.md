# 英语课文 → 分镜与视频全链路工作流（`storyboard_workflow_v1`）

工作流从英语课文生成完整分镜表，并可通过工作台提交逐镜 Seedance 视频。

```text
[英语课文 ~60词]
   │
   ▼  ① 多轮对话 + 快捷按钮 + 实时大纲草稿
outline_node_v1（方案 B：状态更新器 + 代码护栏 + 导演引导器）
   │  定稿输出标准 script_outline（100% 逐字保留英文台词）
   ▼  ② 全剧拆场 & 逐场剧本扩写
script_node_v1
   │  buildActionInputs(script)
   ▼  ③ 逐场动作单元拆解
action_sequence_node_v2
   │  buildStoryboardInput(actionInput, actionResult, shotConstraints)
   ▼  ④ 逐场镜头分组、开场机位、首帧布局与运镜规划
storyboard_node_v1
   │  [可选开关，默认关闭]
   ├─▶ camera_setup_node_v1（开场机位图）
   └─▶ keyframe_node_v1（首帧关键帧图）
   │
   ▼  ⑤ 统一交付
完整可视化分镜表（Web 表格/卡片视图 + JSON + Markdown）
   │
   ▼  ⑥ 有首帧的镜头可在工作台提交视频
seedance-node-v1（逐镜或并行生成）
```

## 快速启动

需要 Node.js 22 或更高版本。首次启动请按 [WordToVideo 启动说明](../README.md) 安装包内依赖和配置网关。

### 1. 一体化 Web 工作台（推荐）

```sh
cd storyboard_workflow_v1
zsh connect.sh
```

按提示输入文本模型网关 API Key 与模型 ID 后，浏览器打开 `http://127.0.0.1:3790`：
1. 在项目首页点「新建项目」并命名，或直接打开已有项目。项目列表也可以修改名称。
2. 在项目的「交互」节点载入示例或粘贴英语课文，通过快捷选项与对话敲定画面风格、镜头感、时长和人物剧情。
3. 确认大纲后，生成分镜或首帧。各节点显示生成进度，汇总分镜表支持下载 Markdown 和 JSON。

「首帧」节点支持逐镜重跑：选中某个镜头后可只重生成该镜首帧；面板底部的「批量重生成」可勾选多个镜头（或点「选中未成功」一键勾选失败/缺失的镜头），一次重新生成多张首帧。勾选的镜头并行发出，默认同时跑 3 个（可用环境变量 `KEYFRAME_CONCURRENCY` 或请求里的 `concurrency` 字段调整，上限 8）；所选镜头之间不再互等新首帧，上游镜头的参考帧取它上一版的结果。批量重跑只请求勾选的镜头，其余首帧沿用上一次结果；单镜失败时保留旧图并记录失败原因。接口层面，`POST /api/node/keyframe/shot` 的 `shot_ids` 字段接收镜头数组，返回结果中的 `shot_attempts` 逐镜给出本次尝试状态。

「Seedance 视频」面板可以逐镜直接编辑视频 Prompt：默认显示由该镜 `shot_spec` 自动拼出的文本，改动后点「保存 Prompt」即按镜存进项目目录的 `07_video_prompts.json`，`seedance-node-v1` 生成这一镜时优先使用这段原文；「恢复自动生成」删除覆盖。编辑框只改提示词正文。接口是 `GET /api/node/seedance/prompts` 与 `POST /api/node/seedance/prompt`（`session_id`、`shot_id`、`prompt`，`prompt` 传 `null` 表示恢复）。

**逐镜生成时长**：在镜头列表或单镜面板的「生成时长」中选择整数秒（当前网关配置为 4～15 秒），选择后自动保存到 `07_video_durations.json`。单镜、批量及 CLI 序列生成均优先读取该值，同时填充网关 `duration`（数字）、`seconds`（字符串）及 `metadata.duration`；保存期间不能提交视频。选择「跟随分镜」恢复原时长，原分镜不变。自动 Prompt 的时长与动作时间轴按比例同步，自定义 Prompt 保留原文，需要自行同步其中的时间。接口 `POST /api/node/seedance/duration` 接收 `session_id`、`shot_id`、`duration_seconds`（数字，`null` 恢复）；`GET /api/node/seedance/prompts` 同时返回 `durations`、`duration_limits`。生成接口的 `dry_run` 使用实际组包器返回 `request_parameters`，可核对三个时长字段而不创建任务。

同一面板的「提交视频任务」按钮会直接提交这一镜的生成：有首帧才可点，服务端按分镜的 `transition_to_next` 决定用首帧模式还是「本镜首帧 + 下一镜首帧」的首尾帧模式。

**按需选择镜头并行生成**：面板里的「选择镜头并行生成」列出全部镜头（带首帧开关与已生成/未生成状态），可以勾选任意几镜，点「并行生成所选（N）」一起提交，默认 **4 镜并行**（`SEEDANCE_CONCURRENT_TASKS` 或请求里的 `concurrency` 可改，上限 8）；也可以「全选」「选未生成」，或点「生成全部（N）」。没首帧的镜头不可勾选。

**每生成一镜就展示一镜**：服务端每镜出片后立刻把结果写进 job 的 `stream_results` 和 `workspace_state.json`，前端 1.5 秒轮询，已完成镜头马上出现在面板顶部的「视频结果（x/y）」画廊里直接播放，并显示本地保存路径（`06_video/<镜号>/`）。刷新页面不丢已完成的结果；同一镜重跑只替换该镜，其余沿用上次。产物汇总在 `06_video/results.json`。接口是 `POST /api/node/seedance`（`session_id`、`request_id`、`shot_ids`、可选 `concurrency`；带 `dry_run: true` 时只回编排结果、不提交、不花钱），进度用 `/api/node/status` 轮询。同一会话同时只允许一个节点任务，跑视频时不能并行跑别的节点。整条序列的批量出片也可走命令行 `sequence-run`。

如需开启生图（`camera_setup_node_v1` / `keyframe_node_v1`），点击顶部「流水线设置」勾选开关并配置生图参考图路径与环境变量即可。

### 2. 终端全链路模式

```sh
zsh connect.sh --cli
```

### 3. 直接从已有大纲文件跑下游全链路

```sh
zsh connect.sh --from-outline /绝对路径/script_input.json
```

## 场景布局与四视图

完整大纲会先生成 Schema 2.0 空间契约，开启美术资产时，场景按 `scene_layout_node_v1` 的清单生成一张四宫格，再裁成正、左、右、反四视图供分镜和机位选用。工作台单独运行美术节点时也使用同一条链路。只提供旧版 `art_input` 的调用沿用原美术规划方式。

未知地点返回 `needs_input`，无效覆盖返回 `invalid_input`，两者均阻断美术生图。纯文本分镜仍可运行。可以在大纲输入 JSON 或 Web API 请求中按地点传入 `scene_layout_overrides`，例如 `{"park_bench":{"scene_type":"park"}}`。

## 运行产物目录结构

Web 工作台默认将新项目保存到 `storyboard_workflow_v1/workflow-data/<session_id>/`。首页列出已保存的项目，打开项目后恢复对应的工作流。原来 `workflow-run-*` 目录里的 Web 会话也会出现在项目列表中，初始名称沿用大纲标题或课文内容。

刷新页面时，工作台会重新连接到服务上正在运行的节点。服务重启后，可以继续中断的节点。保持该节点的输入和模型一致时，已保存的拆场计划、场次、资产和镜头会被复用。如果中断的是大纲，点击「继续本轮大纲」可从已保存的步骤继续。重启前尚未返回或尚未写入磁盘的模型结果需重新生成。

各会话保存以下文件：

| 路径 | 内容 |
| --- | --- |
| `project.json` | 自定义项目名称和名称更新时间 |
| `session.json` / `workspace_state.json` | 对话、节点结果、最新节点任务状态 |
| `pending_outline.json` / `checkpoints/` | 本轮大纲进度、生成到一半时可复用的场次和资产 |
| `01_outline_turns/` & `01_outline.json` | 多轮大纲对话快照与最终大纲 |
| `01_script_input.json` | 传给 `script_node_v1` 的标准 `{ script_outline }` |
| `01_scene_layout/` | 完整大纲推导出的 `scene_layout.json` 与按地点键控的 `scene_manifests.json` |
| `02_script/` | 拆场规划 `scene_plan.json`、逐场剧本 `scenes/*.json` 与整剧 `script.json` |
| `03_actions/` | 逐场动作序列输入与结果 |
| `04_storyboard/` | 逐场分镜输入与结果 |
| `05_media/` | 开启生图开关时保存机位图与首帧关键帧 |
| `05_final_storyboard_sheet.json` | 最终汇总的完整分镜表 JSON |
| `05_final_storyboard_sheet.md` | 可直接粘贴至飞书/Notion 的 Markdown 分镜表 |

## 环境变量说明

只需设置一套 `WORKFLOW_API_KEY` 和 `WORKFLOW_MODEL`（兼容 `OUTLINE_API_KEY` / `SCRIPT_API_KEY`）即可跑通整条文本链路。也可按需为各节点分别覆盖模型：

- `OUTLINE_UPDATER_MODEL` / `OUTLINE_GUIDE_MODEL`
- `SCRIPT_MODEL` / `ACTION_MODEL` / `STORYBOARD_MODEL`
- 网页勾选「生成机位和首帧」后，确认定稿会继续执行剧本、Action、美术、分镜、机位和首帧。可在「模型配置」填写生图 Key、网关和模型，也可设置 `WORKFLOW_IMAGE_API_KEY`、`WORKFLOW_IMAGE_API_URL`、`WORKFLOW_IMAGE_MODEL`。取消勾选可运行纯文本流程。
- 终端如需运行同一条生图链，设置 `WORKFLOW_ENABLE_MEDIA=1`。美术资产、逐镜机位与首帧的实际入参、结果和图片都保存在对应运行目录的 `05_media/`。
- `STORYBOARD_TIMEOUT_MS`（分镜单次模型请求默认 `360000` 毫秒）
- `WORKFLOW_PORT`（默认 `3790`）
- `WORKFLOW_RUN_DIR`（可覆盖 Web 会话保存目录）

## 离线端到端测试

```sh
node --test test.mjs
```
