# 场景节点 v1（`scene_layout_node_v1` · Schema 2.0）

一个节点、两步：先把大纲里的叙事事实翻译成**可数、可校验**的空间契约，再把契约翻译成四宫格施工单并生成 2×2 场景母图与 `front / left / right / back` 四视角底图。统一覆盖封闭室内（`enclosed`）、半开放（`semi_open`）与开放户外（`open`）。

**确定性部分不调模型、不出图；只有最后一步“正式生图”调用图片接口。**

## 职责

**第一步（推导）：** 定义空间外壳（围合度、顶面、四向边界、地面分区、观察站位）与实体清单（有什么、几件、挂哪面边界或哪个地面分区、朝向哪、几个座位）；每个物体附近似坐标与朝向角（`geometry`），由模板尺寸和位置标签推出；强校验 `kind ↔ slot` 与边界上限；未收录场景返回 `needs_input`。

**第二步（出图）：** 把契约翻译为 `manifest` 施工单，按四机位逐件算出可见性、画面左右、朝向与由近到远次序，生成四宫格提示词；正式运行时调用生图接口并裁出四张视角图。审美标准是**少物体高留白，但不降级光影与质感**：每个场景 2–4 件核心锚点，保留自然日光、细腻材质与远景天际线。

**不做：** 不定画风以外的氛围、不定剧情、不定机位与镜头数。

## 文件

| 文件 | 用途 |
| --- | --- |
| `node.mjs` | 主体。导出 `deriveSceneLayout(input)`，纯函数，无 IO、无网络 |
| `cli.mjs` | 命令行入口（推导阶段） |
| `from_layout.mjs` | 契约 → `manifest` 施工单（`layoutToManifest` / `layoutsToManifests`），并把临时小道具排除出空场、写入黑名单 |
| `geometry.mjs` | 四机位逐件投影：可见性、画面左右、朝向、深度次序；旧 manifest 缺 `geometry` 时返回 `null` 由 `build.mjs` 回退旧文案 |
| `build.mjs` | 四宫格提示词组装 + 生图 + 裁切（`buildMinimalGridPrompt` / `buildScene` / `buildFromLayout`），兼容无 `space` 的旧版 `classroom_min.json` |
| `derive.mjs` | 便捷入口：大纲 → `manifest` |
| `manifests/` | 固化参考 `manifest`（如 `classroom_min.json`） |
| `out/` | 生成产物：`prompt.txt`、`manifest.json`、`grid.png` 与裁切后的四视角 |
| `test.mjs` | 44 项离线测试（推导契约 + 四宫格提示词 + 逐件几何不变量），不联网 |
| `SCHEMA.md` | 空间契约完整字段（Schema 2.0） |
| `package.json` | Node ≥ 22，零第三方依赖 |

## 运行

```sh
# 1. 大纲 → 空间契约（Schema 2.0）
node scene_layout_node_v1/cli.mjs outline_input.json layout.json --force

# 2. 契约 → manifest（可选，单独查看施工单）
node scene_layout_node_v1/from_layout.mjs layout.json manifest.json

# 3. 干跑预览四宫格提示词（不调生图接口）
node scene_layout_node_v1/build.mjs --from-layout layout.json --dry-run

# 4. 正式生图并裁切四视角（读取根目录 .env 的 WORKFLOW_IMAGE_* 配置）
node scene_layout_node_v1/build.mjs --from-layout layout.json

# 5. 离线测试
node --test scene_layout_node_v1/test.mjs
```

推导阶段退出码：`0` = `ready`；`1` = `needs_input` 或 `invalid_input`。

## 程序调用

```js
import { deriveSceneLayout } from './scene_layout_node_v1/node.mjs';
import { layoutsToManifests } from './scene_layout_node_v1/from_layout.mjs';
import { buildMinimalGridPrompt } from './scene_layout_node_v1/build.mjs';

const layout = deriveSceneLayout({ schema_version: '2.0', outline });
const manifests = layoutsToManifests(layout);
const prompt = buildMinimalGridPrompt(manifests[0], { visualStyle: '温暖3D动画' });
```

## 内置场景模板（12 套）

- **`enclosed`（封闭室内）**：`classroom`、`living_room`、`library`、`office`、`stage`（舞台）、`kitchen`（厨房）
- **`semi_open`（半开放）**：`corridor`（走廊）、`school_gate`（校门口）
- **`open`（开放户外）**：`playground`（操场）、`soccer_field`（足球场）、`basketball_court`（篮球场）、`park`（公园）

未命中模板时默认返回 `status: "needs_input"`，并给出推测围合度与可用模板列表；可通过 `overrides.<loc>.scene_type` 指定模板，或传 `allow_fallback: true` 显式放行。

## 四宫格几何规则

- 按 `front_direction` 动态旋转光向；侧视角锁定地面分区由近到远顺序。
- 正面与反拍**逐件**写出位置、朝向与距离；反拍左右严格互换，位于主视远端的单侧锚点（如北端篮球架、北端球门）显式声明不出画。
- 同一侧无跨中线的实体时，额外声明“本视角地面实体全部位于画面中线某一侧”。

## 已视觉验收的样例（`out/`）

- `clean_park/`：公园（石板小径 + 草坪 + 大树 + 长椅）
- `clean_basketball/`：室外篮球场（北端篮球架，反拍不出画）
- `clean_playground/`：田径操场（跑道 + 草坪 + 球门）
- `classroom_derived/`：极简教室
- `geom-eval-20261208/classroom-r4/`：逐件几何版教室（正拍左右分列；反拍左右互换、桌面朝向镜头）
- `geom-eval-20261208/company_office/`：逐件几何版办公室（反拍柜子在左缘）

## 已知边界

1. **侧拍与遮挡仍依赖模型**：正拍、反拍的左右与朝向已按几何对上；侧拍个别家具会偏离中线，反拍椅子遮挡不总是服从，后续需要结构图参考。
2. **已接入 `storyboard_workflow_v1` 的美术阶段**：`needs_input` / `invalid_input` 会阻断生图，纯文本流程仍可运行。
3. **不表达跨场景空间关系**（如“从教室窗口能看见操场”）。
4. **不处理同一地点的时间变化**（白天与傍晚需拆成两个 location）。
5. **角色只有“在场”没有“站位”**。
6. **不读取 `visual_detail` 里的数量**，座位容量只来自模板或 override。
