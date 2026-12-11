# 分镜 Node：输入、规划与检查

目标：根据剧本和动作单元判断哪些动作适合在一个连续镜头中呈现，确定分组和切点，再填写每个镜头的生成字段。已实现模型调用、提示词、输出检查与有限修正循环；用户曾通过网关使用 doubao-seed-2-0-lite-260428 完成一次真实示例调用。最新分组规则和理由字段尚未进行真实模型验证。

## 文件

- input.example.json：剧本大纲、一场剧本内容、该场动作单元。动作的五个字段为 start_seconds、end_seconds、action、props、characters；characters 为 {id, appearance} 对象数组，与 Action Sequence Node v2 一致。时间暂按本场从 0 秒起计算；这些时间是预计值。
- input.mjs：共享输入检查和 buildStoryboardInput 组装函数，用原始 action 输入补齐大纲、场戏正文和空间上下文。
- prepare-test-input.mjs：读取原始 action 输入和真实 action 输出，检查场戏与上游协议，组装分镜测试输入；本轮测试的镜头时长约束取自项目示例配置。
- output.example.json：人工制作的一个镜头示例。shots 可包含多个镜头；source_action_indices 对应输入动作数组的序号，从 0 开始；grouping_reason 简述分组和切点理由，供人审阅；shot_spec 对齐现有 Seedance Node 的镜头输入。grouping_reason 不属于 shot_spec，不发送给 Seedance。
- check.mjs：检查镜头结构、动作对应关系和现有 Seedance Node 的结构要求。
- prompt.txt：发给语言模型的分镜任务和输出要求。
- skills/plan-shots-and-camera/SKILL.md：动作分组、切点和运镜的逐步判断流程；节点运行时加载正文并随提示词发给文本模型。
- node.mjs：分镜节点入口，调用模型并检查结果。
- cli.mjs：命令行入口，可配置兼容 Chat Completions 格式的服务，尚未对任何真实服务验证。
- test.mjs：使用模拟模型检查成功与失败流程。
- agent-features.md：五项能力在现有节点中的具体位置和缺口。
- connect.sh：在终端输入密钥，选择网关模型并运行示例。

例子中的运镜、布局和镜头划分只是演示，不代表已经实测模型效果。正式工作中如缺少人物外观或场景信息，应标记待补充，不编造已知资产。

## 约定

1. 一次处理一场；分镜节点使用剧本大纲与本场剧本理解上下文。
2. 每个上游动作按顺序恰好出现一次；每个镜头的动作对应连续的一段上游动作。可调整镜头内的起止时间，但不改变 action 和 props 的内容。
3. 当前 Seedance 输入要求动作中的 props 是字符串（无道具时为空字符串），不允许动作中含 characters。分镜从上游角色中选取本镜实际可见的人填入 shot.characters，画外角色的动作及台词仍按原文透传。程序检查外观一致性、重复 ID 和未知角色。
4. 一个镜头对应一个 shot_spec。首尾帧由后续链路准备，组合为 {shot_spec, reference_frames} 后才能提交 Seedance。检查时使用图片路径占位符，只验证格式，不验证图片。
5. 节点检查器检查先后和时间重叠，但并不判断并发的具体程度、叙事、可拍摄性或视频质量。上游标注时间也可能只是估算；重叠动作目前要求放在同一镜头。
6. 模型发现资料不足或不能合理组合时，可以返回 needs_input。缺失信息能否被发现取决于模型，程序不能保证识别所有问题。
7. 分镜的 duration_seconds 必须为大于 0 的有限数值，支持小数秒。工作台只传 15 秒上限。直接调用时，可选的 shot_constraints.min_duration_seconds 和 max_duration_seconds 需为正整数，且下限不大于上限。视频请求的实际时长由下游适配器校验。
8. 每镜头需要非空 grouping_reason。程序只检查有无文字；分组是否合理、理由是否成立需要真实模型测试和人工审阅。
9. 关键帧节点读取与 shot_spec 同级的 first_frame。它记录切入镜头 0 秒时的画内布局、出画角色状态和关键道具状态。旧分镜可继续通过检查，补齐 first_frame 后可为关键帧提供明确的入画名单和站位。
10. 新生成的分镜须提供同级的 opening_camera，供架设机位节点读取。数值机位是唯一真源且为硬校验：必须给出 position{x,y,z}、yaw_deg、pitch_deg、fov_deg、shot_size（只能是受支持景别名）、angle 与 empty_composition（只写空间留白，不写人物）；缺任一项即判 invalid_output。composition 作为旧字段兼容读取，但新输出统一用 empty_composition。输入可选提供 room{width_m,length_m,height_m} 开启房间边界校验（户外/非教室场景不传则跳过边界）；可选提供 landmarks 数组（如 `[{label:'黑板',patterns:[/黑板|讲台/],forbid_views:['back']}]`）做数据驱动的构图-朝向互检，不再硬编码教室地标。
11. camera_change 描述上一镜到本镜的变化，transition_to_next 描述本镜到下一镜的衔接。标 continuous 时，地点和参考视角须一致，下一镜的 camera_change 不能是 new_setup。实际机位变化由分镜根据表演和画面衔接判断。
12. 对话按发言轮次和表演重点分镜。画内说话人优先用中景、中近景或近景。同一人的连续表演可以保留在一镜。
13. 可在分镜输入附上 scene_views，包含四个视角的 id、angle 和各自可选的 adjacent_view_ids。分镜模型据此填写 opening_camera.reference_view_id。仅需补足某个地标时，它再填写 support_view_id 和 support_view_detail。生图使用的文件路径由架设机位节点读取，分镜模型只接收视角描述。

## 验证

在项目根目录运行：

```bash
node storyboard_node_v1/check.mjs
```

可传入自定义的输入和输出 JSON 路径：

```bash
node storyboard_node_v1/check.mjs 输入.json 输出.json
```

返回 valid 为 true 仅代表上述程序检查通过，不表示镜头设计质量合格，也不代表已生成视频。

第 2 步模拟检查：`node storyboard_node_v1/test.mjs`。

## 程序调用与修正循环

```js
import { createStoryboard } from './storyboard_node_v1/node.mjs';
// model.complete({ system, input, feedback }) 返回 JSON 字符串或对象。
const result = await createStoryboard(input, model, { maxAttempts: 2 });
```

## 与 Action Sequence Node v2 对接

Action 节点结果不重复返回原始剧本。调用方保留原始输入，将上下文与 ready 动作结果组装后交给分镜：

```js
import { createActionSequence } from './action_sequence_node_v2/node.mjs';
import { buildStoryboardInput, createStoryboard } from './storyboard_node_v1/node.mjs';

const actionResult = await createActionSequence(actionInput, actionModel);
if (actionResult.status === 'ready') {
  // 采用工作台的单镜时长上限。
  const storyboardInput = buildStoryboardInput(actionInput, actionResult, { max_duration_seconds: 15 });
  const storyboardResult = await createStoryboard(storyboardInput, storyboardModel);
}
```

| 分镜输入 | 来源 |
|---|---|
| script_outline | actionInput.script_outline |
| scene_script | actionInput.scene.script |
| scene_id | actionResult.scene_id，与 actionInput.scene.id 核对 |
| spatial_context | actionInput.scene.spatial_context，未知时为空字符串 |
| action_sequence | actionResult.action_sequence，保留人物对象和动作原文 |
| shot_constraints | 可选，由调用方提供，限制每个镜头的总时长 |

组装函数不调用模型，不修改输入；非 ready 结果、场戏 ID 不匹配或必填输入缺失时抛出错误。scene_id、spatial_context 和 shot_constraints 在直接调用 createStoryboard 时可选。调用方仍需保留原始 action 输入；单独传入 actionResult 不够。离线测试覆盖两节点的接口对接，尚未验证此次更新后的真实模型分镜质量。原始场戏的人物总表和道具总表未单独加入分镜输入，当前使用动作中的人物与道具描述。

第一次调用的 feedback 是 null。输出校验失败后，节点把问题作为 feedback 传入下一轮。如果上一轮能解析出分镜，还会以 previous 传入原回答，供模型针对原镜头返修。maxAttempts 包含首次调用，允许 1 到 3，默认为 2。每轮状态和具体问题记录在 attempts 中。模型报告 needs_input、输入校验失败或模型调用失败时结束本轮。

## 真实模型调用

针对 `https://newapi.yuaiweiwu.com` 准备了交互脚本。在项目根目录的本机终端运行 `zsh storyboard_node_v1/connect.sh`，按提示输入 API Key、从显示的列表中输入文本模型 ID。该网关的模型列表与一次文本调用已由用户在本机验证；调用会把示例剧本发送到该网关，可能产生费用。密钥仅保存在本次进程的环境变量中。每次结果写入带时间和进程号的文件，不会覆盖已有文件。

也可指定自己准备的分镜输入：`zsh storyboard_node_v1/connect.sh storyboard_node_v1/test-input-football.json`。模型最多调用两次，输出文件名带时间和进程号。组装其他上游结果的命令是 `node storyboard_node_v1/prepare-test-input.mjs 原始剧本.json 动作结果.json 分镜输入.json`；目标文件已存在时不会覆盖。

准备支持 Chat Completions 请求格式的模型服务，在终端设置 `STORYBOARD_API_URL`（完整 HTTPS 接口地址）、`STORYBOARD_MODEL` 和 `STORYBOARD_API_KEY`。密钥不写进文件、代码或聊天记录。该命令会发送剧本和动作到所配置服务，可能产生费用。确认服务支持该请求与响应格式后运行：

```bash
node storyboard_node_v1/cli.mjs storyboard_node_v1/input.example.json storyboard-result.json
```

为避免覆盖，输出文件必须不存在。`ready` 是检查通过的分镜结果；`needs_input` 是模型报告需补充信息；`invalid_input` / `invalid_output` 是结构或规则检查未通过；`failed` 是调用失败。不能把 `ready` 当成质量保证，也没有生成首尾帧或视频。
