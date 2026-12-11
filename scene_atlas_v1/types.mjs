/**
 * 图集场景类型与四视图契约。
 *
 * scene_type 与 scene_layout_node_v1 的 12 套模板 id 一一对应，
 * 这样图集只按"模板"兜底，不依赖某个具体剧目的地名。
 */
export const VIEW_DIRECTIONS = ['front', 'left', 'right', 'back'];

/** 与 art_asset_node_v1 完全一致：正/反视图的相邻是左右，左右视图的相邻是正/反 */
export const ADJACENT_DIRECTIONS = {
  front: ['left', 'right'],
  left: ['front', 'back'],
  right: ['front', 'back'],
  back: ['left', 'right'],
};

export const BASELINE_ANGLES = {
  front: '正视图（主视，面向主要活动区）',
  left: '左视图（正视图左旋 90°）',
  right: '右视图（正视图右旋 90°）',
  back: '反视图（正视图对面 180°）',
};

export const SCENE_TYPES = {
  classroom: { id: 'classroom', label: '教室', enclosure: 'enclosed' },
  living_room: { id: 'living_room', label: '客厅', enclosure: 'enclosed' },
  library: { id: 'library', label: '图书馆', enclosure: 'enclosed' },
  stage: { id: 'stage', label: '舞台', enclosure: 'enclosed' },
  kitchen: { id: 'kitchen', label: '厨房', enclosure: 'enclosed' },
  canteen: { id: 'canteen', label: '餐厅', enclosure: 'enclosed' },
  laboratory: { id: 'laboratory', label: '实验室', enclosure: 'enclosed' },
  office: { id: 'office', label: '办公室', enclosure: 'enclosed' },
  corridor: { id: 'corridor', label: '走廊', enclosure: 'semi_open' },
  school_gate: { id: 'school_gate', label: '校门', enclosure: 'semi_open' },
  soccer_field: { id: 'soccer_field', label: '足球场', enclosure: 'open' },
  basketball_court: { id: 'basketball_court', label: '篮球场', enclosure: 'open' },
  playground: { id: 'playground', label: '操场', enclosure: 'open' },
  park: { id: 'park', label: '公园', enclosure: 'open' },
};

export const SCENE_TYPE_IDS = Object.keys(SCENE_TYPES);

/** 图集已收录、但 scene_layout_node_v1 暂无模板的类型：先可入库，等模板补齐后即可被流水线命中。 */
export const ATLAS_ONLY_TYPE_IDS = ['laboratory', 'canteen'];

export function isSceneType(id) {
  return Object.hasOwn(SCENE_TYPES, id);
}

/** 图集条目的四视图应满足的字段 */
export const REQUIRED_VIEW_FIELDS = ['image', 'angle'];
