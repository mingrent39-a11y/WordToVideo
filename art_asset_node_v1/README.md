# 美术资产 Node v1 (`art_asset_node_v1`)

承接上游 `script_node_v1` 的剧本输出，将全剧出现的人物、道具、场景去重整理并锁定上游视觉风格后，批量生成标准美术资产图，供下游 `storyboard_node_v1`、`camera_setup_node_v1` 和 `keyframe_node_v1` 直接消费。

## 资产产出规格

| 资产类型 | 输出数量 | API 调用次数 | 画面规格与生成策略 |
| --- | --- | --- | --- |
| **人物图** | 1 张 / 角色 | 1 次 | 纯白底（`#FFFFFF`）横幅全身三视图（**正 / 侧 / 反**），全剧固定唯一形象不换装 |
| **道具图** | 1 张 / 道具 | 1 次 | 纯白底（`#FFFFFF`）横幅三视图（**正 / 侧 / 反**），明确正/侧/背三面外观差异 |
| **场景图集** | 4 张 / 场景 | **1 次** | **2×2 对角防吸附四宫格（`F_v2_diagonal`）+ `ffmpeg` 安全裁切**：1 次生成严格 2×2 四宫格母图（`左上=正 / 右上=左 / 左下=右 / 右下=反`，配 ~8px 纯白窄分隔条、表面状态锁、反视角家具正背面与侧墙近远透视顺序），再用 `ffmpeg` 内缩 `1.6%` 切出 4 张独立无白边机位图（`front.png`、`left.png`、`right.png`、`back.png`） |

## 输入与输出

- **输入**：直接接受 `script_node_v1` 输出的 `script.json` 或 `art_asset_input.json`（含 `scenes[]` 与上游 `visual_style`，或在 `script_outline` 中包含 `【画面风格】...`）。也可在输入中附带预审好的 `asset_plan` 跳过规划阶段直接生图。
- **输出目录结构**：
  - `asset_plan.json`：整理后的全局固定设定与场景空间蓝图。
  - `art_assets.json`：完整资产清单与 `downstream_bindings`：
    - `downstream_bindings.character_images`：可直接传给 `keyframe_node_v1`。
    - `downstream_bindings.prop_images`：按道具 ID 映射的三视图路径。
    - `downstream_bindings.scene_views_by_location[locationId]`：严格符合 `storyboard_node_v1/opening-camera.mjs` 与 `camera_setup_node_v1` 校验规范的四机位 `scene_views`（自带 `id`、`angle`、`image`、`adjacent_view_ids`）。
  - `characters/<id>.<ext>`、`props/<id>.<ext>`、`locations/<location_id>/grid.<ext>`（四宫格母图）与 `{front,left,right,back}.png`（4 张裁切后的独立机位图）。

## 运行方式

在项目根目录执行：

```sh
# 1. 离线预览整理结果与规划提示词（零外部调用）
node art_asset_node_v1/cli.mjs preview art_asset_node_v1/input.example.json

# 2. 仅运行美术设定与场景空间蓝图规划（保存 asset_plan.json 供人工审校）
node art_asset_node_v1/cli.mjs plan art_asset_node_v1/input.example.json runs/art-plan

# 3. 端到端规划并生成全部美术资产图（支持 Seedream 或 OpenAI 兼容模型如 gpt-image-2）
node art_asset_node_v1/cli.mjs run art_asset_node_v1/input.example.json runs/art-assets-demo
```

环境变量配置：

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `ART_ASSET_API_KEY` / `ARK_API_KEY` | 生图 API Key | 必填（`run` 时） |
| `ART_ASSET_MODEL` | 生图模型 ID（支持 `doubao-seedream-*` 与 `gpt-image-2` 等） | `doubao-seedream-5-0-lite-260128` |
| `ART_ASSET_API_URL` | 生图接口地址 | `https://ark.cn-beijing.volces.com/api/v3/images/generations` |
| `ART_ASSET_SIZE` | 全局默认出图分辨率 | Seedream 三视图 `2560x1440`；GPT Image 2 `1536x864`（16:9） |
| `ART_ASSET_GRID_SIZE` | 场景四宫格专用分辨率 | Seedream `3840x2160`（4K 16:9）；GPT Image 2 `1536x864`（16:9） |
| `ART_ASSET_IMAGE_CONCURRENCY` | 同时执行的生图任务数量 | `3` |
| `ART_ASSET_GRID_TRIM` | 2×2 四宫格裁切安全内缩比例 | `0.016`（1.6%） |
| `ART_ASSET_TEXT_API_KEY` / `SCRIPT_API_KEY` | 资产规划文本模型 Key | `plan` 或未带 `asset_plan` 的 `run` 时必填 |
| `ART_ASSET_TEXT_MODEL` / `SCRIPT_MODEL` | 资产规划文本模型 ID | 同上 |
| `ART_ASSET_TEXT_API_URL` / `SCRIPT_API_URL` | 规划文本接口地址 | `https://newapi.yuaiweiwu.com/v1/chat/completions` |

离线测试：

```sh
node --test art_asset_node_v1/test.mjs art_asset_node_v1/experiments/test.mjs
```
