# scene_layout_node_v1 · 输入输出契约（Schema 2.0）

> 职责：把大纲里的叙事事实，翻译成一份**可数、可校验**的空间契约，统一覆盖封闭室内（`enclosed`）、半开放空间（`semi_open`）与开放户外（`open`）。
> 确定性节点：不调用任何模型、不生成图片、同一输入恒得同一输出。

---

## 一、输入

```jsonc
{
  "schema_version": "2.0",

  // 必需。大纲节点的完整输出（含 story_beats 以判断道具去留）。
  "outline": {
    "meta":        { "title_zh": "我们的新同学" },
    "direction":   { "visual_style": { "label": "...", "details": "..." } },
    "characters":  { "items": [ { "id", "name", "role", "appearance",
                                  "location_id": "classroom",             // 可选
                                  "location_ids": ["classroom", "office"] // 可选
                                } ] },
    "locations":   { "items": [ { "id", "name", "is_primary", "time_of_day", "visual_detail" } ] },
    "props":       { "items": [ { "id", "name", "appearance", "placement", "location_id", "needs_reference_image" } ] },
    "story_beats": { "items": [ { "visual_action", "dialogues" } ] }
  },

  // 可选。只生成指定地点；缺省为全部。
  "location_ids": ["classroom"],

  // 可选。人工覆盖：按地点 id 键控，仅限白名单字段。
  "overrides": {
    "classroom": {
      "scene_type": "classroom",
      "allow_fallback": false,
      "seat_count": 4,
      "seats_per_unit": 2,
      "cast_ids": ["mike", "zhang_peng"],
      "add_objects": [
        { "kind": "desk", "slot": "ground", "zone_id": "main_floor", "position_tags": ["row2", "center"], "capacity": 2, "facing": "north" },
        { "kind": "notice_board", "slot": "edge:north", "edge_pos": "right", "elevation": "mid" }
      ],
      "remove_objects": ["prop_world_map"],
      "move_edge_element": { "object_id": "door_south", "slot": "edge:west", "edge_pos": "left", "elevation": "low" },
      "extra_forbidden": ["鱼缸", "饮水机"],
      "palette": ["米白墙面", "浅蓝墙裙"]
    }
  }
}
```

### overrides 白名单与约束

| 字段 | 类型 | 约束 |
|---|---|---|
| `scene_type` | string | 必须是内置 12 个模板 id 之一：室内 `classroom` / `living_room` / `library` / `office` / `stage` / `kitchen`；半开放 `corridor` / `school_gate`；户外 `playground` / `soccer_field` / `basketball_court` / `park` |
| `allow_fallback` | bool | 未命中模板时显式放行兜底（按推测围合度生成空房间或空场地）；默认为 `false`，未命中即返回 `needs_input` |
| `seat_count` | int | ≥0，且不超过场景模板的 `seating.max_seats` |
| `seats_per_unit` | int | 1–4；每个座位单元坐几人（双人桌=2，长椅/沙发可到 3–4） |
| `cast_ids` | string[] | 必须是 `outline.characters` 中存在的角色 id |
| `add_objects` | array | 禁止装饰类（`wall_decor`）；`count` 必须为 1；`kind` 与 `slot` / `boundary.kind` 强校验；地面物体必填 `position_tags` |
| `remove_objects` | string[] | 必须是已存在的 object id |
| `move_edge_element` | object | `{ object_id, slot, edge_pos?, elevation? }`；校验目标边界类型、元素上限与位置不重叠 |
| `extra_forbidden` | string[] | 只能增补，不能删除默认禁止项 |
| `palette` | string[] | ≤6 项，且必须是本场景模板配色的子集 |

### 在场角色如何确定

座位数只由**本地点在场角色**决定，优先级：

1. `overrides[locId].cast_ids`
2. `characters[].location_id` / `location_ids`
3. 单地点故事 → 全部角色（兼容旧大纲）
4. 多地点且无人声明 → 全部归入主地点（`is_primary`，否则第一个），其它地点按 0 角色处理并警告

---

## 二、输出

```jsonc
{
  "schema_version": "2.0",
  "status": "ready",                  // ready | needs_input | invalid_input
  "source": { "outline_title": "...", "session_id": "..." },
  "style":  { "label": "...", "details": "...", "palette": ["..."] },
  "locations": [ /* 单个 location，见下 */ ],
  "errors":   [],
  "warnings": []
}
```

### 单个 location

```jsonc
{
  "location_id": "playground",
  "name": "学校标准田径操场",
  "type": "playground",
  "type_confidence": "exact",         // exact | override | fallback | unrecognized

  "space": {
    "enclosure": "open",              // enclosed | semi_open | open
    "scale": "exterior",              // room | hall | exterior
    "front_direction": "north",       // north | east | south | west
    "view_anchor": "南端塑胶直道中央平视北端",
    "bounds": { "width_m": 60, "depth_m": 40, "height_m": 0 },  // 模板房间尺寸，供下游按机位投影
    "overhead": {
      "kind": "sky",                  // ceiling | sky | canopy
      "appearance": "清朗蓝天与少量柔和白云"
    },
    "boundaries": {
      "north": { "kind": "horizon", "max_objects": 1, "appearance": "..." },
      "east":  { "kind": "horizon", "max_objects": 1, "appearance": "..." },
      "south": { "kind": "railing", "max_objects": 1, "appearance": "..." },
      "west":  { "kind": "horizon", "max_objects": 1, "appearance": "..." }
    },
    "ground_zones": [
      { "id": "track", "kind": "track", "label": "跑道", "position": "west", "appearance": "..." },
      { "id": "turf",  "kind": "turf",  "label": "草坪", "position": "east", "appearance": "..." }
    ]
  },

  "identity_tokens": ["跑道", "草坪", "球门"],
  "complexity": {
    "mode": "minimal_items",
    "surface_style": "clean_soft_lighting",
    "edge_object_count": 2,
    "ground_object_count": 1
  },
  "palette": ["红褐跑道", "翠绿草坪", "柔和远景树带", "晴朗蓝天"],
  "lighting": { "time_of_day": "上午", "direction": "east→west", "quality": "hard" },
  "camera":   { "lens": "24mm", "height_m": 1.4, "note": "仅作为下游默认参考，不是机位决定" },

  "objects": [ /* 见下 */ ],
  "seats":   [ /* 见下 */ ],
  "state_props": [ /* 见下 */ ],
  "transient_props": [ /* 非固定布景小件：不画入空场底图，由下游关键帧合成；仍在 allowed_terms 内 */ ],

  "forbidden_elements": ["..."],
  "allowed_terms": ["看台", "建筑立面", "护栏围网", "球门", "树带", "护栏", "跑道", "草坪", "天空"],

  "evidence": {
    "type_match_rule": "matched_by=name → playground（exact）",
    "seat_count_rule": "...",
    "cast_rule": "...",
    "prop_relevance": {},
    "ignored_fields": ["locations[].visual_detail"],
    "applied_overrides": {}
  },
  "warnings": []
}
```

### objects[] 与三分类强校验

| 字段 | 类型 | 适用 | 说明 |
|---|---|---|---|
| `id` | string | 全部 | snake_case，同一 location 内唯一 |
| `kind` | string | 全部 | 受控词表，归属三类之一 |
| `slot` | string | 全部 | `edge:north` / `edge:east` / `edge:south` / `edge:west` / `ground` |
| `count` | int | 全部 | ≥1 |
| `edge_pos` | string | 边界物体 | `left` / `center` / `right` |
| `elevation` | string | 边界物体 | `low` / `mid` / `high` |
| `zone_id` | string | 地面物体 | 必须指向 `space.ground_zones[].id` |
| `position_tags` | string[] | 地面物体 | 见词表（边界物体禁止携带） |
| `facing` | string | 地面物体可选 | `north` / `east` / `south` / `west`（锁定方向性家具朝向） |
| `capacity` | int | 座位单元 | 可坐人数（1–4） |
| `seat_unit` | bool | 座位单元 | `true` 表示由其展开 `seats[]` |
| `attached_to` / `seat_index` | string / int | 配套椅子 | 挂到所属座位单元及座号 |
| `source` | string | 全部 | `identity` / `furniture` / `prop:<id>` / `override` |
| `geometry` | object | 全部 | 近似几何 `{ x_m, z_m, width_m, depth_m, height_m, rotation_deg }`，由模板尺寸与位置标签推出；配套椅子自动落在所属家具背后 |

**kind 受控词表与放置约束**

- **`wall_mount`**（仅限 `edge:*` 且 `boundary.kind === "wall"`）：`blackboard` / `whiteboard` / `window` / `door` / `world_map` / `wall_decor` / `notice_board` / `curtain` / `range_hood`
- **`boundary_landmark`**（仅限 `edge:*` 且 `boundary.kind !== "wall"`）：`building_facade` / `tree_line` / `bleacher` / `fence` / `gate` / `bush_row` / `flagpole`
- **`ground_object`**（仅限 `ground`）：`podium` / `desk` / `chair` / `shelf` / `cabinet` / `table` / `bench` / `sofa` / `bed` / `counter` / `stove` / `stage_platform` / `goal` / `basketball_hoop` / `lamp_post` / `signpost` / `tree` / `prop`

每面边界默认 `max_objects = 1`，模板可按需放宽到 `2`（如教室北墙 `max_objects: 2`）；同面出现 2 个物体时强制校验 `(edge_pos, elevation)` 不重叠。

### position_tags 词表

| 场景类型 | 行/景深 | 侧 | 单元内 | 关系 |
|---|---|---|---|---|
| 室内 | `front` / `row1` / `row2` / `row3` / `back` | `left` / `center` / `right` | `seat_a`–`seat_d` | `near_window` / `near_door` / `near_board` / `against_*_wall` |
| 户外/开放 | `foreground` / `midground` / `background` | `left` / `center` / `right` | `seat_a`–`seat_d` | `along_path` / `field_edge` / `under_tree` / `near_entrance` / `near_goal` |

---

## 三、状态与校验

| `status` | 含义 |
|---|---|
| `ready` | 清单可直接下传 |
| `needs_input` | ① 某地点未命中内置模板且未开启 `allow_fallback`；或 ② 启用座位家具的地点既无在场角色也无道具。此时 `locations` 仍返回推导预览，`errors` 写明可选模板或补参方式 |
| `invalid_input` | 输入结构错误、overrides 违规、`kind↔slot` 冲突、边界超上限或位置重叠 |

**模板匹配顺序**：先 `location.name`，再 `location.type`，最后才看 `location.visual_detail`（避免教室描述中提到“窗外跑道”被误判为操场）。

**道具相关性**：同时扫描 `story_beats[].visual_action` 与 `dialogues[].text_zh/text_en`，并去除常见颜色/材质前缀抽取核心名词（如“木质长椅”可命中正文“长椅”）。
