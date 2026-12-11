# Seedance Node v1：从输入到视频，逐步封装

这是独立的 JavaScript / Node.js 模块。一次处理一个镜头；输入是 shot_spec 和 reference_frames。
节点不调用语言模型改写内容，action_sequence 由上游给定。
本版实现官方火山方舟接口适配器 ArkClient；已有项目网关需要独立核对和适配，不能只凭接口名字认定兼容。

## 当前交付与验证范围

工作台的「Seedance 视频」面板支持逐镜选择视频模式，修改后自动保存：

- `continuous（首尾帧）`：本镜首帧 + 下一镜首帧作为尾帧。
- `cut（仅首帧）`：只发送本镜首帧。
- `跟随分镜`：恢复使用分镜的 `transition_to_next`。

选择存入当前 run 目录的 `07_video_modes.json`，单镜生成、批量生成和 CLI 序列命令共用；原始分镜不变。
手动选择 `continuous` 后若没有下一镜或下一镜缺首帧，会阻止提交并提示补齐或改选 `cut`。

Seedance 节点右侧「节点交付包」下方提供「逐镜 Prompt 字段编辑」：列出所有镜号，点击后可分别修改
场景布局、运镜、时长、角色外观、各段动作时间与动作、说话人、台词、道具和连续性约束，也可增删数组项。
点击「保存本镜字段」会拼装并保存本镜实际发送的 Prompt；切镜保留草稿，原有整段 Prompt 编辑仍可使用。
字段修改总时长时同步生成时长，动作时间由用户在表单中调整。离线表单测试：在 `storyboard_workflow_v1` 运行 `npm run test:seedance-ui`，不启动服务。

工作台还支持逐镜选择生成时长，选择后自动保存到 `07_video_durations.json`（`{ "durations": { "S01-01": 4 } }`）。
单镜、批量和 CLI 读取同一份设置；节点输入顶层可选 `duration_seconds` 优先于 `shot_spec.shot.duration_seconds`。
网关请求中的 `duration`、`seconds` 和 `metadata.duration` 统一派生于该值，分别为数字、字符串、数字。
自动生成的 Prompt 同步修改时长并按比例缩放动作时间轴；自定义 Prompt 原样保留，原始分镜不会被修改。
选择「跟随分镜」删除覆盖。非整数、越过配置上下限的选择在提交前拒绝。

网关请求的重复字段来自本项目的协议适配：`content` / `duration` 保留方舟形状，`prompt` / 字符串 `seconds` 适配网关入口。
现有验证记录确认缺少 `prompt`、或 `seconds` 使用数字会被网关拒绝；`metadata.content/duration/ratio/watermark` 是历史加入的兼容副本，尚未逐个验证能否删除。
这不代表所有网关都要求这些重复字段。保留兼容字段时，它们从同一份数据派生，避免彼此冲突。

- 实际代码：输入校验、提示词与请求组装、提交、轮询、资源读取、视频保存、多镜序列编排、统一入口、命令行、离线检查。
- 两套协议：火山方舟官方接口（`ArkClient`，默认）和中转网关（`NewApiVideoClient`，`protocol: "newapi_video"`）。
- 已执行（2026-12-10）：67 项离线检查全部通过（真实 Node.js 22 下运行 `node tests/run.mjs`）；用真实 PNG 跑通 `dry-run`；对网关做了鉴权、模型可见性和请求形状探测；在真实分镜 run 上跑通 `sequence-plan` / `sequence-dry-run`；并在生产主机上**真跑通两条 6 秒/4 秒生成**（1280×720 源片，交付 1920×1080），其中一条走新的序列命令、约 3 分 52 秒出片。
- 连接方式已改为读 项目根目录的 `.env` 的 `SEEDANCE_*` 结构（dev 主机、http、`source-sn`），见 Step 4c。
- 核心检查通过不代表模型视频内容正确；连贯性质量由后续验收负责。

## Step 1：固定输入输出

目的：让上游知道必须交付什么，让下游知道如何读取结果。

文件：input.example.json；core.mjs 中 validateInput 的字段约定。

输入顶层是 shot_spec、reference_frames，另有可选的 prompt（整段提示词覆盖，见 Step 8）和 duration_seconds（本次执行时长覆盖）。
shot_spec 包含 camera_movement、scene_layout、music、shot。
shot 包含 action_sequence、continuity_locks、duration_seconds、characters，共四项。
每段 action_sequence 包含 start_seconds、end_seconds、action、props。
characters 为包含 id 和 appearance 的对象数组；continuity_locks 为字符串数组；props 为字符串，无道具时允许为空。
music 固定为布尔值 false。该字段是内容要求，不是接口的音频开关。

检查：名字、类型、必填项统一；例子能通过结构校验；未知字段不被悄悄丢掉。

成功输出：
~~~json
{
  "status": "succeeded",
  "video": { "file_path": "实际视频路径" },
  "task_id": "实际任务ID",
  "error": null
}
~~~

## Step 2：校验输入

目的：在提交前发现确定性错误，不修改原始内容。

实现：validateInput(input)。

检查：
- 缺失字段、未知字段、空字符串、错误类型。
- music 必须是真正的 false；不是字符串 "false"。
- 总时长为正有限数字；每段满足 0 <= start < end <= duration。
- 角色 ID 不重复；动作、角色外观和连续性约束非空。
- 首帧与尾帧都填写。
- 动作重叠或有空档允许；不判断剧情与动作是否合理。

返回 {valid, errors}，错误中包含 field、code、message。输入不合格时不会读取图片或提交 API。

~~~sh
node cli.mjs validate input.example.json
~~~

预期：valid 为 true，errors 为空数组。这一步尚未证明图片文件存在。

## Step 3：准备图片并组装请求

目的：把内部字段转换成接口识别的请求，保留全部已确认内容。

实现：LocalRuntime.prepareFrames；buildRequest。

检查：
- 本地文件、HTTPS 图片或 data URL 必须能读取。
- 本版资源适配器支持 PNG/JPEG/WebP；先检查文件类型，再使用 ffprobe 和 ffmpeg 检查画面并解码。
- 相对图片路径按输入 JSON 所在目录解析。
- 两张图片不要求不同；首尾帧角色必须对应正确。
- 每项镜头字段原样进入 content[0].text；固定字段顺序和 JSON 排版。
- 总时长同时映射为请求的 duration，不允许自行取整。
- 检查配置中的模型能力范围和最终请求 UTF-8 字节数。
- music:false 不推导为 generate_audio:false；本例 generate_audio:true 允许生成对白和音效，BGM 仍由提示词约束。

先查看不含图片数据的预览：
~~~sh
node cli.mjs preview input.example.json config.example.json
~~~

预览使用明确的图片占位符，resources_checked=false，不能拿它提交生成。

把首尾帧放进 frames/first.png、frames/last.png，或者修改输入中的路径，然后执行：
~~~sh
node cli.mjs dry-run input.example.json config.example.json
~~~

dry-run 会检查真实图片，生成完整 request.json，但不会创建视频任务。
输出位于 runs/ 的独立运行目录。完整请求可能包含 Base64 图片，不会打印到终端。

## Step 4：提交任务

目的：真正创建一次生成任务，拿到并保存 task_id。

实现：ArkClient.submit。

检查：
- 配置中有任务接口完整地址及实际模型 ID。
- 密钥只从 SEEDANCE_API_KEY 环境变量传入，不写入输入样例、代码或运行记录。
- 成功响应必须带有效 id。
- 明确的接口拒绝返回 failed。
- 网络断开、服务端异常或回执缺少 ID 返回 unknown，不能直接认定没受理。
- 本版不自动重试 POST，避免创建重复任务。
- task_id 立即写入事件记录；记录失败时返回结果仍保留 task_id。

config.example.json 使用官方接口地址和模型占位符。
先复制成 config.local.json，填写实际模型 ID；在进程环境配置 SEEDANCE_API_KEY。

~~~sh
node cli.mjs run input.example.json config.local.json
~~~

run 是真正提交生成的命令。示例配置中的占位模型 ID 会被阻止提交。

## Step 4b：走中转网关（newapi_video）

火山方舟直连之外，还有一条 NewAPI 中转网关的路。两者请求体不一样，所以用 `protocol` 明确区分：

- 不写 `protocol`：维持方舟官方形状（`content` + 数字 `duration`），行为与之前完全一致。
- 写 `"protocol": "newapi_video"`：请求体翻译成网关认的形状，并换用 `NewApiVideoClient`。

网关与方舟的三处硬差别都是实测出来的，不是猜的：

1. 网关要求 `prompt` 必填，缺了回 400 `prompt is required`；而方舟形状里没有这个字段。
2. `seconds` 必须是**字符串**，传数字会报 Go 反序列化错误；节点会同时发 `duration`（数字）和 `seconds`（字符串）。
3. 状态查询在「还没好」时返回 **HTTP 400** + `error.message` 里带 `current status: in_progress`，这不是失败，是等待信号；任务完成后直接回 `video/mp4` 字节流，没有 `video_url` 可下载。

配置项（见 `config.newapi.example.json`）：

| 键 | 用途 |
|---|---|
| `protocol` | 固定 `newapi_video`；.env 里写了 `SEEDANCE_PROVIDER=newapi` 时也会自动选它 |
| `tasks_url` | 创建任务地址 |
| `status_url` | 状态查询地址模板，必须含 `{task_id}`。缺了会在提交前直接报错，不猜 |
| `allow_http` | 明文 HTTP 放行开关。默认 false，只有内网 dev 主机没开 TLS 时才打开 |
| `headers` | 额外请求头，如 `{"source-sn": "huaxiao"}` |
| `image_role` | 图片角色。默认 `"ark"`：原样发 `first_frame` / `last_frame`（官方文档的首帧、首尾帧模式）；显式填 `reference_image` 才会统一降级成参考图模式 |
| `camera_fixed` | `"auto"` 不发字段；`true`/`false` 才发。上传的 C 档配置就是 auto |
| `transcode_delivery` | 出片后用本地 ffmpeg 转成交付规格（默认 1920×1080 / 24fps），不额外计费 |

## Step 4c：从 .env 读连接（VideoStudio 那份结构）

`cli.mjs` 不直接读零散变量，而是走 `configFromEnv(process.env, fileConfig)`：环境变量覆盖文件配置，映射规则集中在一个纯函数里，能离线测。

| .env 变量 | 映射到 | 注意 |
|---|---|---|
| `SEEDANCE_API_KEY` | `api_key` | 只从环境变量进，不写进配置文件 |
| `SEEDANCE_ENDPOINT` | `tasks_url` | 兼容旧的 `SEEDANCE_API_URL` |
| `SEEDANCE_STATUS_ENDPOINT_TEMPLATE` | `status_url` | 必须含 `{task_id}` |
| `SEEDANCE_SOURCE_SN` | `headers.source-sn` | 网关要求 |
| `SEEDANCE_HTTP_TIMEOUT` / `SEEDANCE_TIMEOUT` / `SEEDANCE_POLL_INTERVAL` | 毫秒字段 | **.env 里是秒，节点内部是毫秒，×1000** |
| `SEEDANCE_MAX_DURATION` | `max_duration_seconds` | 接口上限 15 |
| `SEEDANCE_ASPECT_RATIO` / `SEEDANCE_RESOLUTION` / `SEEDANCE_WATERMARK` | `ratio` / `resolution` / `watermark` | 直接进请求体 |
| `SEEDANCE_CAMERA_FIXED` | `camera_fixed` | auto → 不发字段 |
| `SEEDANCE_CONCURRENT_TASKS` | `concurrent_tasks` | 旧串行模式遗留，现在只影响 dry-run；正式跑默认全部同时提交 |
| `SEEDANCE_ALLOW_HTTP` | `allow_http` | 内网 dev 主机才开 |
| `SEEDANCE_TRANSCODE_DELIVERY` / `_DELIVERY_PIXEL_RESOLUTION` / `_DELIVERY_FPS` | 交付转码 | 本地 ffmpeg |

`SEEDANCE_DURATION=15` 只是"没写时长时的默认值"；本节点要求镜头显式给出 `duration_seconds`，不会去读这个变量。
`SEEDANCE_FPS`、`SEEDANCE_PIXEL_RESOLUTION`、`SEEDANCE_INPUT_MODE`、`SEEDANCE_VIDEO_INPUT_SCHEME` 目前只作为记录保留，节点不读：请求体里没有对应字段，或者该行为由上游项目负责。

运行方式与方舟一致：

~~~sh
node cli.mjs preview input.example.json config.newapi.example.json
node cli.mjs dry-run input.example.json config.newapi.example.json
node cli.mjs run input.example.json config.newapi.example.json
~~~

## Step 5：查询任务与恢复

目的：等待已提交的任务完成；中断后继续处理同一个任务。

实现：SeedanceNode.resume 与 ArkClient.query。

检查：
- queued/running：间隔查询。
- succeeded：必须有视频地址。
- failed/cancelled/expired：结束等待并保存错误原因。
- 未识别状态、任务 ID 不匹配：停止并返回可诊断结果。
- GET 暂时失败可以重试；查询失败不触发新的 POST。
- 本地等待超时返回 pending，保留 ID，不宣称远端已取消或失败。

~~~sh
node cli.mjs resume ACTUAL_TASK_ID config.local.json
~~~

resume 只查询已有任务并获取结果，不需要重新提供首尾帧，也不创建新任务。
若提交结果为 unknown 且没有 ID，需要先在平台记录中核实是否创建过任务。

## Step 6：下载、检查文件、交付

目的：只有可读取的视频文件成功保存，才向下游返回 succeeded。

实现：LocalRuntime.saveVideo。

检查：
- 下载响应和文件大小合法。
- 先写临时文件，再使用 ffprobe 检查画面流与时长，使用 ffmpeg 解码视频画面。
- 检查通过才改名为最终视频文件。
- 下载失败清理临时文件，保留远端 task_id。
- 可以通过 resume 重试查询与下载，不必重新生成。
- 不检查人物复制、穿模、场景漂移，也不承诺生成的视频精确满足全部内容要求。

每次运行目录包含 events.jsonl、result.json；成功时另有视频文件。
事件记录保存镜头字段、提示词版本、请求参数、图片摘要和任务 ID，不保存密钥或完整 Base64 图片。
dry-run 才另存完整 request.json。

## Step 7：统一调用入口

~~~js
import { createClient, SeedanceNode } from "./core.mjs";
import { LocalRuntime, httpTransport } from "./runtime-node.mjs";

const config = {
  model: "实际模型ID",
  tasks_url: "https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks",
  api_key: process.env.SEEDANCE_API_KEY,
  generate_audio: true
};
const runtime = new LocalRuntime({
  outputDir: "./runs/my-shot",
  inputDir: "./",
  config
});
await runtime.init();
// createClient 按 config.protocol 选客户端；不写 protocol 就是 ArkClient。
const node = new SeedanceNode(config, createClient(config, httpTransport), runtime);
// input 为已读取的 shot_spec + reference_frames 对象。
const result = await node.run(input);
~~~

真实应用应为每次调用使用不同的 outputDir。CLI 已自动生成唯一目录。
替换供应商时，注入提供 submit、query、errorDetails 方法的新 client，并在需要时扩展 buildRequest；
`NewApiVideoClient` 就是照这个约定写的一个实例。

## Step 8：多镜序列（直接从分镜 run 出片）

目的：不再手工为每一镜拼输入 JSON。给一个分镜工作流的 run 目录，节点自己读出每镜的 `shot_spec`、
首帧和 `transition_to_next`，按下面的规则决定这镜用首帧模式还是首尾帧模式，然后逐镜生成。

规则（纯函数 `planSequence`，不读文件）：

| 相邻两镜的关系 | 参考帧 | mode |
|---|---|---|
| `transition_to_next: "continuous"` | 本镜首帧作 `first_frame`，**下一镜首帧**作 `last_frame` | `continuous` |
| `"cut"` / 没写 / `"scene_end"` / 没有下一镜 | 只发本镜首帧 | `cut` |
| 声明了 continuous，但下一镜没有首帧 | 降级为首帧模式，`reason: next_first_frame_missing` | `cut` |
| 本镜自己没有首帧 | 不提交，`mode: blocked` | `blocked` |

连续关系的定义完全按分镜表里的 `transition_to_next`，节点不自己判断镜头能不能接上：
`shot-continuity-analysis/report.md` 里"同一机位组才该接尾帧"是**写分镜时**的决策，不是生视频时的猜测。

首帧怎么找：分镜表里 `media.keyframe.first_frame.file_path` → 同目录 `05_media/keyframe/<shot_id>_result.json` 的
`first_frame.file_path` / `first_frame_image`。分镜表里的绝对路径如果在当前机器上不存在，只按 `05_media/...`
之后的部分重定位，不做模糊匹配；两处都找不到就把该镜标 blocked。

~~~sh
# 1. 只看编排：不读图、不读配置、不提交
node cli.mjs sequence-plan /绝对路径/storyboard_workflow_v1/workflow-run-xxx

# 2. 真读图、真组装请求、不提交（完整请求按镜写进 shots/<镜号>/request.json，不打印 Base64）
node cli.mjs sequence-dry-run /绝对路径/workflow-run-xxx config.newapi.example.json

# 3. 真正生成。--shots 只跑指定镜号，逗号分隔
node cli.mjs sequence-run /绝对路径/workflow-run-xxx config.newapi.example.json --shots S01-06
~~~

目录里有多张 `05_final_storyboard_sheet.json` 时不挑一张，直接报 `STORYBOARD_AMBIGUOUS` 并列出候选；
也可以把路径直接指到某张分镜表文件。镜号重复或 `--shots` 写了不存在的镜号会在提交前报错。

每次序列运行生成一个目录（`output_dir` 下带 `-seq` 后缀）：

| 路径 | 内容 |
|---|---|
| `plan.json` | 每镜的 mode、reason、首帧/尾帧路径，来源分镜表，警告 |
| `shots/<镜号>/` | 该镜的 events.jsonl、result 视频；dry-run 时是 request.json |
| `events.jsonl` | 序列级事件：编排、每镜开始/结束（含 task_id 与视频路径） |
| `result.json` | 每镜状态汇总；`status` 为 succeeded / partial / failed / prepared |

`partial` 表示有镜头没出片：已成功的不受影响的镜头保持成功，失败镜头带 `error`，`task_id` 会被保留，
用 `node cli.mjs resume <task_id> <config>` 续查下载，不需要重新生成。
正式运行时是**两段式并行**：所有镜头先一次性全部提交（拿到 `task_id` 就交出去，不等上一镜出片），
然后每个远端任务各自轮询，谁先完成谁先下载落盘，所以结果顺序可能和镜号顺序不同。
网关如果自己排队（`QUEUED`）不影响这层——任务已经交出去了，出片后立刻落盘。

仍未验证：`image_role` 默认已改为 `"ark"`（按官方文档发 `first_frame` / `last_frame`，对应"图生视频-首帧"与
"图生视频-首尾帧"两种模式，"严格保障首尾帧与指定图片一致"）。此前默认发 `reference_image` 会把请求降级成
"参考图生视频"，实测 S01-01/03 的首尾帧都没有被钉住——这正是默认值改动的原因。改动后**没有**再真跑验证过；
验证方式：跑一条 continuous，比对开头帧与首帧图、结尾帧与尾帧图。

### 用户在生成前直接改 Prompt

提示词默认由 `shot_spec` 序列化成 JSON；用户在工作台的「Seedance 视频」面板里改过的版本会存成
`<分镜目录>/07_video_prompts.json`，节点读它并**原样发送**（不 trim、不重排、不再拼 JSON）：

~~~json
{ "updated_at": "2026-12-10T09:49:59.065Z", "prompts": { "S01-01": "老师在黑板前转身，粉笔点向 Oliver" } }
~~~

- 有覆盖 → 用覆盖文本；没有 → 回到自动生成的 JSON。空串等于删除覆盖（恢复自动生成）。
- 覆盖只改提示词正文；时长、首尾帧、比例等请求字段仍按分镜和编排走，不会跟着文本变。
- 单镜输入也可以直接用 `prompt` 字段覆盖（`{"shot_spec": …, "reference_frames": …, "prompt": "…"}`）。
- 编排结果、事件日志里会记 `prompt_source: "override" | "generated"`，`prepared` 事件另记 `prompt_chars`。
- 覆盖文件不是合法 JSON 时直接报 `INVALID_PROMPTS`，不会悄悄退回自动生成。

## 文件职责

| 文件 | 目的 |
|---|---|
| core.mjs | 不依赖本地文件的校验、请求组装、API 客户端和节点流程 |
| sequence.mjs | 读分镜 run 目录、逐镜编排与执行；不碰协议细节 |
| runtime-node.mjs | Node.js 网络传输、图片读取、媒体检查、日志和视频保存 |
| cli.mjs | 从命令行执行各步骤，加载配置及环境变量 |
| input.example.json | 约定好的镜头字段和参考帧示例 |
| config.example.json | 官方 Seedance 2.0 使用的配置模板；需填写实际模型 ID |
| config.newapi.example.json | 中转网关（newapi_video）的配置模板，含 status_url 与额外请求头 |
| tests/cases.mjs | 可在不同 JavaScript 运行环境执行的核心检查 |
| tests/run.mjs | 本地 Node.js 测试入口 |

运行环境：Node.js 22 或以上；资源检查及完整生成流程需要 ffmpeg 和 ffprobe。
无第三方 npm 依赖，无需 npm install。

~~~sh
node tests/run.mjs
~~~

## 节点状态

| status | 含义 |
|---|---|
| succeeded | 视频成功保存 |
| failed | 当前阶段明确失败；看 error.stage 和 task_id 决定恢复方式 |
| pending | 远端结果尚未确认，可用已有 task_id 续查 |
| unknown | 提交是否受理不确定，不能直接重新提交 |
| prepared | 仅 dry-run 的请求准备完成，没有提交 |

校验器的 valid 与节点的 status 是不同层次的结果。

## 与现有项目网关的差异

已读取此前保存的 VideoStudio-HTTP-2026-11-16.md。
历史记录显示原项目使用 /v1/video/generations，并带 source-sn 请求头及 prompt、seconds、metadata 等兼容字段。

2026-12-10 起这条网关有了可用适配层 `NewApiVideoClient`，它的形状对照的是同目录 `video-factory6` 里已在运行的实现和 2026-12-10 的真实探测：

- 已确认：`prompt` 必填、`seconds` 必须是字符串、缺 `prompt` 回 400、状态查询未就绪时回 400 且带 `current status:`。
- 方舟官方文档（创建视频生成任务）：`first_frame` / `last_frame` / `reference_image` 是三种互斥场景的角色，
  首尾帧模式"严格保障首尾帧和指定图片一致"；统一发 `reference_image` 等于参考图模式。
- 仍未确认：提交和完成态的完整响应样本（本版按 `id`/`task_id`/`data.*` 和 `video_url`/字节流/`b64_json` 三种形状兜底）、`first_frame`/`last_frame` 角色名是否被网关识别、`generate_audio` 是否生效、计费口径。
- 因此：换成这个网关仍应以一次真实小样片验收为准，不能只看单元测试通过。

本版不会复用或写入此前对话中的密钥；密钥只从 `SEEDANCE_API_KEY` 环境变量读取。

## 参考与约束来源

2026-11-18 核对：
- 官方创建任务：https://console.volcengine.com/ark/region:cn-beijing/docs/create-video-generation-task-api
- 官方查询任务：https://docs.volcengine.com/docs/ark/get-video-generation-task-api?lang=zh

配置模板中的时长范围为 Seedance 2.0 的 4–15 整数秒；图片尺寸、比例和请求大小限制来自当时官方文档。
本节点要求显式时长，不使用模型自动决定时长的 -1。
这些属于供应商配置，不是 shot_spec 内容字段；换模型或网关需要重新核对。
