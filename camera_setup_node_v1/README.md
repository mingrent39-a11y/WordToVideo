# 架设机位节点 v1

每次为一个分镜生成一张 0 秒的无人场景底图。把场地一致性和取景问题先解决，再把底图交给关键帧节点加入人物与剧情道具。车辆、门窗、场馆设施等原有场景元素按场景图保留。分镜的运镜信息由后续视频生成阶段使用。

## 输入和输出

| 输入 | 内容 |
| --- | --- |
| `scene_views` | 同一场地的四张候选图，每张用 `{id, angle, image}` 标明角度和来源。可用 `adjacent_view_ids` 记录已核对的相邻视角 ID。 |
| `storyboard` | 分镜节点返回的整张分镜表，含 `shots`。 |
| `shot_index` | 需要架设机位的镜头序号，从 0 开始。表里仅有一镜时可省略。 |
| `storyboard_shot` | 也可直接传入一条 `shots[i]`，使用此方式时只填这一项和 `scene_views`。 |

| `opening_camera` 字段 | 填写内容 |
| --- | --- |
| `angle` | 镜头 0 秒的站机位置、拍摄朝向和俯仰，用场景地标定位。 |
| `shot_size` | 镜头切入时的景别，比如全景。 |
| `composition` | 固定地标的画内位置和需要留空的区域。 |
| `reference_view_id` | 最接近目标机位的场景图 ID，固定为图 1。 |
| `support_view_id` | 可选。主图缺少关键场地细节时，从主参考的 `adjacent_view_ids` 中选一张，固定为图 2。 |
| `support_view_detail` | 指定辅图时必填，写图 2 要补充的具体地标或结构，比如“靠场边的蓝看台与跑道边线的连接位置”。 |

四张场景图保留在输入图集。提交给 Seedream 的请求只带图 1，或图 1 与图 2。图 2 的提示词只描述指定的补充细节。

分镜输入有 `scene_views` 时，分镜模型按视角描述填写选图字段。旧分镜可手动补写 `reference_view_id`。若旧分镜的 `angle` 恰好和其中一张图的角度描述一致，节点可以直接使用那张图。遇到无法唯一确认主图的旧分镜，运行结果为 `needs_input`，等待指定主参考。

成功后用 `camera_image.file_path` 作为关键帧输入的 `scene_image`，并将同一条分镜和所需人物参考图一起传给关键帧节点。

## 运行

从项目根目录执行。预览会显示提示词与参考图序号。

```sh
node camera_setup_node_v1/cli.mjs preview camera_setup_node_v1/input.example.json
```

把示例里的四条图片路径改成实际资产，再将示例的 `storyboard` 换成需要处理的分镜表。图片可用本地 PNG、JPEG、WebP、可访问的 HTTPS 地址或图片 data URL。本地相对路径以输入 JSON 的所在目录为准。

```sh
node camera_setup_node_v1/cli.mjs run camera_setup_node_v1/input.example.json
```

正式运行需要 Node.js 22 或更新版本、`ffmpeg` 和环境变量 `CAMERA_SETUP_API_KEY` 或 `ARK_API_KEY`。每个镜头提交一次可能计费的生成请求，生成结果写入独立目录。

| 配置 | 默认值 |
| --- | --- |
| `CAMERA_SETUP_MODEL` | `doubao-seedream-5-0-lite-260128` |
| `CAMERA_SETUP_API_URL` | `https://ark.cn-beijing.volces.com/api/v3/images/generations` |
| `CAMERA_SETUP_SIZE` | GPT Image 2 默认 `1536x864`，Seedream 默认 `2560x1440`，均为 16:9。 |
| `run` 的第三个参数 | 输出目录，默认为 `runs/camera-setups`。 |

`succeeded` 表示接口返回并保存了一张可解码的图片。需要看图确认机位、地标和景别符合分镜，并且没有提前生成角色。离线测试可运行 `node camera_setup_node_v1/test.mjs`。

## 代码调用

```js
import { createCameraSetup } from './camera_setup_node_v1/node.mjs';
import { createKeyframe } from './keyframe_node_v1/node.mjs';

const shotIndex = 0;
const config = { apiKey: process.env.ARK_API_KEY, size: '2560x1440' };
const camera = await createCameraSetup({
  scene_views: sceneViews,
  storyboard: storyboardResult,
  shot_index: shotIndex
}, config);
if (camera.status === 'succeeded') {
  const keyframe = await createKeyframe({
    scene_image: camera.camera_image.file_path,
    character_images: characterImages,
    storyboard_shot: storyboardResult.shots[shotIndex]
  }, config);
  console.log(keyframe);
}
```
