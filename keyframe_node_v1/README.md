# Keyframe Node v1

每次处理一个分镜。视觉模型接收实际机位图与第 0 秒人物状态，返回逐人摆位。摆位通过校验后，节点按角色 ID 绑定参考图并编译五字段提示词，调用生图接口生成首帧。

## 输入与输出

| 输入 | 来源 | 用途 |
| --- | --- | --- |
| `camera_base_image` | 架设机位节点 | 实际裁好的无人底图。视觉模型与生图模型都会收到这张图。 |
| `visual_style` | 美术资产 | 画风字符串或 `{label, details}`。 |
| `character_images` | 人物资产 | 以角色 ID 为键，值为一张参考图或同一角色的多张参考图。首帧无人时可填 `{}`。 |
| `storyboard_shot` | 分镜表的一条 `shots[i]` | `first_frame` 提供布局、必入画角色、姿态和道具状态。也可直接传顶层 `first_frame`。 |
| `placement_context` | 场次及逐镜摆位数据、机位裁剪结果 | 可选。含 `characters[]` 与 `anchors[]`。 |

`first_frame.frame_layout` 描述分镜意图。`first_frame.characters` 每项用 `{id, state}` 记录该角色在 0 秒的站位、朝向和姿势。`first_frame.props` 每项用 `{item, appearance, state}` 记录画内道具。空镜或无关键道具时相应数组填 `[]`。

`placement_context.characters` 可补充角色状态、固定锚点和必入画要求，格式为 `{id, state, required, anchor_id}`。来自 `first_frame.characters` 的角色始终必入画。`anchors` 的每项包含 `{id, label}`，也可提供 `visible`、归一化的 `center` 和表示独占座位的 `exclusive`。

工作台从项目目录的 `keyframe_placement.json` 读取 `scenes[scene_id].seat_assignments` 与 `shots[shot_id].characters`。场次可提供 `seated_states`，以角色 ID 为键写该角色的在座状态。使用已标注的保底机位时，座位可见的角色自动加入首帧。项目可指定 `image_size` 作为请求尺寸。网关返回可解码的图片后，节点原样保存并记录实际尺寸，由用户查看成图。

逐镜修补可通过 `shot_repairs[shot_id].required_character_ids` 指定必入画角色。角色状态来自分镜、场次或逐镜摆位配置。文字修补说明供摆位模型提取细节，最终生图按已确认的角色 ID、摆位和专用参考图生成。

可选的 `storyboard_revision` 将配置绑定到对应版本的分镜。保底机位有匹配版本的 `framing_plan.json` 时，首帧会使用该取景方案，并在 `camera_override` 中保存实际送入的重取景底图。

参考图可填本地 PNG、JPEG 或 WebP 路径、Seedream 可访问的 HTTPS URL 或图片 data URL。CLI 中的相对路径以该输入 JSON 所在目录为准。场景图建议使用与目标视频一致的宽高比。

成功输出的 `first_frame.file_path` 是绝对路径。下游可直接填入 `reference_frames.first_frame`。在同一时空连续组里，可按编排将下一镜的 `first_frame.file_path` 作为当前镜头的 `reference_frames.last_frame`。

## System prompt 和五字段生图请求

编辑 `keyframe_node_v1/system_prompt.json` 可以修改摆位模型的职责和规则。视觉模型收到一张底图和结构化的角色、道具、地标信息。成图约束同时写入生图提示词里场景图的 `use`。

| 生图提示词字段 | 填写方式 |
| --- | --- |
| `purpose` | 固定为「视频静帧画面」。 |
| `reference_roles` | 每张实传图片对应一项 `{image_number, role, subject, use}`，顺序与图片一致。 |
| `content` | 根据验证通过的入画名单编译，锁定原底图的机位、画幅和家具。 |
| `characters` | 每个入画角色用 `{name, pose, position}` 分开写姿态和站位。`name` 与参考图绑定的角色 ID 一致。 |
| `props` | 每项用 `{item, appearance, state}`，沿用分镜的首帧道具状态。 |

节点保存 `placement_plan` 和实际使用的 `prompt_fields`。必入画角色无法摆放时返回 `needs_reframe`，并列出角色和原因。摆位无效或失败时停止生图。

只调用视觉模型并查看编译好的五个字段，可以使用下列命令。

```sh
node keyframe_node_v1/cli.mjs compile keyframe_node_v1/input.example.json
```

## 运行

从项目根目录执行。首次使用前运行 `npm install --prefix keyframe_node_v1`。离线预览显示文本模型将收到的两条消息、图片绑定和五字段模板。带尖括号的内容是待填写位置。

```sh
node keyframe_node_v1/cli.mjs preview keyframe_node_v1/input.example.json
```

把实际图片置于示例路径或改写 `input.example.json` 里的路径。在已有 `KEYFRAME_API_KEY` 或 `ARK_API_KEY` 的终端中执行下方命令。运行需要 Node.js 22 或以上和 `ffmpeg`，会各提交一次可能计费的文本请求和生图请求。也可沿用已经配置的分镜文本模型。

```sh
node keyframe_node_v1/cli.mjs run keyframe_node_v1/input.example.json
```

| 配置 | 默认值 |
| --- | --- |
| `KEYFRAME_MODEL` | `doubao-seedream-5-0-lite-260128` |
| `KEYFRAME_API_URL` | `https://ark.cn-beijing.volces.com/api/v3/images/generations` |
| `KEYFRAME_VISION_MODEL` | 支持图片输入的模型 ID。默认沿用 `KEYFRAME_TEXT_MODEL` 或工作台的分镜模型。 |
| `KEYFRAME_VISION_API_URL` | 可选的视觉模型完整接口地址。使用专用地址时可配 `KEYFRAME_VISION_API_KEY`。 |
| `KEYFRAME_TEXT_API_URL` | 优先复用 `STORYBOARD_API_URL`；否则用图片接口同服务的 `/chat/completions`。 |
| `KEYFRAME_TEXT_API_KEY` | 复用分镜地址时可以使用 `STORYBOARD_API_KEY`。同源文本与图片接口还可共用图片密钥。 |
| `KEYFRAME_SIZE` | GPT Image 2 使用 16:9，默认 `1536x864`。Seedream 默认 `2K`，可设为 `2560x1440`。 |
| `run` 的输出目录参数 | `runs/keyframes` |

使用兼容方舟图片请求的网关时，把 `KEYFRAME_API_URL` 设为完整接口地址。每次运行写入独立目录。出现 `unknown` 时先核对平台是否受理，再决定重跑。`succeeded` 表示拿到一张可解码的图，背景是否发生漂移、角色是否对应参考图、站位是否准确仍需看生成结果。

## 代码调用

```js
import { createKeyframe } from './keyframe_node_v1/node.mjs';

const result = await createKeyframe({
  camera_base_image: fixedCameraImage,
  visual_style: '温暖的3D动画',
  character_images: characterImages,
  storyboard_shot: storyboardResult.shots[0]
}, { apiKey: process.env.ARK_API_KEY, textModel: process.env.KEYFRAME_TEXT_MODEL });
```
