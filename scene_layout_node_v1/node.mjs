/**
 * scene_layout_node_v1 (schema 2.0)
 *
 * 职责：把大纲里的叙事事实，翻译成一份可数、可校验的空间契约。
 * 确定性节点：不调用模型、不生成图片、同一输入恒得同一输出。
 *
 * 空间模型（2.0）：
 *   - space.enclosure：enclosed（封闭室内）/ semi_open（半开放）/ open（开放户外）
 *   - space.scale：room / hall / exterior
 *   - space.front_direction：主视正面（north/east/south/west）
 *   - space.view_anchor：默认观察站位，供下游四宫格锚定透视
 *   - space.overhead：ceiling / sky / canopy
 *   - space.boundaries：四向边界（wall / railing / horizon / open），每面有元素上限（默认 1，可放宽至 2）
 *   - space.ground_zones：地面分区（室内通常 1 区，户外 2–3 区）
 *   - objects[].slot：统一使用 edge:north|east|south|west 与 ground（带 zone_id）
 *   - kind 三分类强校验：wall_mount / boundary_landmark / ground_object
 */

export const SCHEMA_VERSION = '2.0';

/** 教师角色识别：决定是否需要讲台、以及学生座位数 */
const TEACHER_ROLE = /老师|教师|tutor|teacher|instructor|讲师|教授/i;

/** 家具类道具：优先映射为场景已有家具的状态，不单独造新家具 */
const FURNITURE_LIKE = /桌|椅|凳|柜|架/i;

/** 通用边界方向 */
export const DIRECTIONS = ['north', 'east', 'south', 'west'];
const EDGE_SLOTS = new Set(DIRECTIONS.map(d => `edge:${d}`));

/** 受控词表：每个 kind 属于 wall_mount / boundary_landmark / ground_object 三类之一 */
export const KIND_CATALOG = {
  // 贴墙类（仅允许放到 boundary.kind === 'wall' 的 edge:*）
  blackboard:      { label: '黑板',     category: 'wall_mount' },
  whiteboard:      { label: '白板',     category: 'wall_mount' },
  window:          { label: '窗户',     category: 'wall_mount' },
  door:            { label: '门',       category: 'wall_mount' },
  world_map:       { label: '世界地图', category: 'wall_mount' },
  wall_decor:      { label: '墙面装饰', category: 'wall_mount', decorative: true },
  notice_board:    { label: '公告栏',   category: 'wall_mount' },
  curtain:         { label: '舞台幕布', category: 'wall_mount' },
  range_hood:      { label: '抽油烟机', category: 'wall_mount' },

  // 边界地标类（仅允许放到 horizon / railing / open 的 edge:*）
  building_facade: { label: '建筑立面', category: 'boundary_landmark' },
  tree_line:       { label: '树带',     category: 'boundary_landmark' },
  bleacher:        { label: '看台',     category: 'boundary_landmark' },
  fence:           { label: '护栏围网', category: 'boundary_landmark' },
  gate:            { label: '校门',     category: 'boundary_landmark' },
  bush_row:        { label: '灌木带',   category: 'boundary_landmark' },
  flagpole:        { label: '旗杆',     category: 'boundary_landmark' },

  // 地面实体类（仅允许放到 ground，并带 zone_id 与 position_tags）
  podium:          { label: '讲台',     category: 'ground_object' },
  desk:            { label: '课桌',     category: 'ground_object', seatUnit: true },
  chair:           { label: '椅子',     category: 'ground_object' },
  shelf:           { label: '书架',     category: 'ground_object' },
  cabinet:         { label: '柜子',     category: 'ground_object' },
  table:           { label: '桌子',     category: 'ground_object', seatUnit: true },
  bench:           { label: '长椅',     category: 'ground_object', seatUnit: true },
  sofa:            { label: '沙发',     category: 'ground_object', seatUnit: true },
  bed:             { label: '床',       category: 'ground_object' },
  counter:         { label: '橱柜台面', category: 'ground_object' },
  stove:           { label: '灶具烤箱', category: 'ground_object' },
  stage_platform:  { label: '木质舞台', category: 'ground_object' },
  goal:            { label: '球门',     category: 'ground_object' },
  basketball_hoop: { label: '篮球架',   category: 'ground_object' },
  lamp_post:       { label: '路灯',     category: 'ground_object' },
  signpost:        { label: '指示牌',   category: 'ground_object' },
  tree:            { label: '大树',     category: 'ground_object' },
  prop:            { label: '剧情道具', category: 'ground_object' },
};

export const KIND_LABELS = Object.fromEntries(
  Object.entries(KIND_CATALOG).map(([k, v]) => [k, v.label]),
);

/**
 * 模板房间尺寸（米）与常见家具近似占地。位置标签 + 尺寸即可推出近似坐标，
 * 供下游按机位计算“在画面哪一侧、朝哪、由近到远”，模板不必逐件手标坐标。
 */
const TEMPLATE_BOUNDS = {
  classroom: { width_m: 9, depth_m: 8.5, height_m: 3.2 },
  living_room: { width_m: 6, depth_m: 5, height_m: 2.8 },
  library: { width_m: 12, depth_m: 9, height_m: 3.6 },
  stage: { width_m: 16, depth_m: 12, height_m: 6 },
  kitchen: { width_m: 4.5, depth_m: 4, height_m: 2.7 },
  office: { width_m: 7, depth_m: 6, height_m: 3 },
  corridor: { width_m: 3, depth_m: 16, height_m: 3.2 },
  school_gate: { width_m: 12, depth_m: 10, height_m: 0 },
  soccer_field: { width_m: 100, depth_m: 64, height_m: 0 },
  basketball_court: { width_m: 28, depth_m: 15, height_m: 0 },
  playground: { width_m: 60, depth_m: 40, height_m: 0 },
  park: { width_m: 30, depth_m: 24, height_m: 0 },
};
const DEFAULT_BOUNDS = { width_m: 8, depth_m: 6, height_m: 3 };

const KIND_DIMENSIONS = {
  desk: { width_m: 1.0, depth_m: 0.6, height_m: 0.75 },
  table: { width_m: 1.4, depth_m: 0.8, height_m: 0.75 },
  chair: { width_m: 0.5, depth_m: 0.5, height_m: 0.9 },
  bench: { width_m: 1.8, depth_m: 0.6, height_m: 0.9 },
  sofa: { width_m: 2.2, depth_m: 0.9, height_m: 0.85 },
  bed: { width_m: 2.0, depth_m: 1.5, height_m: 0.6 },
  shelf: { width_m: 1.8, depth_m: 0.4, height_m: 1.8 },
  cabinet: { width_m: 1.0, depth_m: 0.45, height_m: 1.5 },
  counter: { width_m: 2.4, depth_m: 0.6, height_m: 0.9 },
  stove: { width_m: 0.8, depth_m: 0.6, height_m: 0.9 },
  podium: { width_m: 1.2, depth_m: 0.6, height_m: 1.1 },
  stage_platform: { width_m: 6.0, depth_m: 4.0, height_m: 0.6 },
  goal: { width_m: 7.3, depth_m: 2.0, height_m: 2.4 },
  basketball_hoop: { width_m: 1.8, depth_m: 1.5, height_m: 3.0 },
  lamp_post: { width_m: 0.3, depth_m: 0.3, height_m: 4.0 },
  signpost: { width_m: 0.5, depth_m: 0.3, height_m: 2.2 },
  tree: { width_m: 3.0, depth_m: 3.0, height_m: 6.0 },
  prop: { width_m: 0.6, depth_m: 0.6, height_m: 0.6 },
};
const DEFAULT_DIMENSIONS = { width_m: 0.8, depth_m: 0.6, height_m: 1.0 };
const FACING_DEG = { north: 0, east: 90, south: 180, west: 270 };

/** 站在房间内正对该墙看，left/center/right 落在墙上的坐标 */
function alongWallPosition(dir, edgePos, bounds) {
  const offset = { left: -0.3, center: 0, right: 0.3 }[edgePos] ?? 0;
  if (dir === 'north') return [-bounds.width_m * 0.3 * offset * 2, -bounds.depth_m / 2];
  if (dir === 'south') return [bounds.width_m * 0.3 * offset * 2, bounds.depth_m / 2];
  if (dir === 'east') return [bounds.width_m / 2, -bounds.depth_m * 0.3 * offset * 2];
  return [-bounds.width_m / 2, bounds.depth_m * 0.3 * offset * 2];
}

/** 位置标签 → 近似坐标；室内按离北墙的真实排距，户外按纵深比例 */
function groundPosition(obj, space, bounds) {
  const tags = obj.position_tags || [];
  const zone = space.ground_zones?.find(z => z.id === obj.zone_id);
  const spanX = bounds.width_m * 0.22;
  let x = tags.includes('left') ? -spanX : tags.includes('right') ? spanX : 0;
  if (!tags.includes('left') && !tags.includes('right') && (zone?.position === 'east' || zone?.position === 'west')) {
    x = zone.position === 'east' ? spanX : -spanX;
  }
  const wallTag = tags.find(t => /^against_(north|east|south|west)_wall$/.test(t));
  if (wallTag) {
    const dir = wallTag.slice(8, -5);
    const wall = alongWallPosition(dir, 'center', bounds);
    return dir === 'east' || dir === 'west' ? [wall[0], 0] : [x, wall[1]];
  }

  let z = 0;
  const indoor = (space.enclosure || 'enclosed') === 'enclosed';
  if (indoor) {
    if (tags.includes('row1')) z = -bounds.depth_m / 2 + 2.4;
    else if (tags.includes('row2')) z = -bounds.depth_m / 2 + 3.4;
    else if (tags.includes('row3')) z = -bounds.depth_m / 2 + 4.4;
    else if (tags.includes('front') || tags.includes('foreground')) z = bounds.depth_m * 0.25;
    else if (tags.includes('back') || tags.includes('background')) z = -bounds.depth_m * 0.3;
  } else if (tags.includes('row1')) z = -bounds.depth_m / 2 + bounds.depth_m * 0.17;
  else if (tags.includes('row2')) z = -bounds.depth_m / 2 + bounds.depth_m * 0.34;
  else if (tags.includes('row3')) z = -bounds.depth_m / 2 + bounds.depth_m * 0.48;
  else if (tags.includes('front') || tags.includes('foreground')) z = bounds.depth_m * 0.3;
  // 远景/远端节点（球门、篮球架等）贴近远边界：反拍相机就站在这侧，应判为镜头身后
  else if (tags.includes('back') || tags.includes('background')) z = -bounds.depth_m * 0.46;
  else if (tags.includes('midground')) z = -bounds.depth_m * 0.05;
  if (zone?.position === 'north') z = -bounds.depth_m * 0.3;
  else if (zone?.position === 'south') z = bounds.depth_m * 0.3;
  return [x, z];
}

const BACKWARD_VEC = { north: [0, 1], south: [0, -1], east: [-1, 0], west: [1, 0] };

/** 给每个物体附近似几何：位置（米）、占地、朝向角；配套椅子落在所属家具背后 */
function attachGeometry(objects, space, bounds) {
  const byId = new Map(objects.map(o => [o.id, o]));
  const done = new Map();
  const calc = (obj) => {
    if (done.has(obj.id)) return done.get(obj.id);
    let geo;
    if (obj.slot === 'ground') {
      const dims = KIND_DIMENSIONS[obj.kind] || DEFAULT_DIMENSIONS;
      const width = dims.width_m * (obj.count > 1 ? Math.min(obj.count, 3) : 1);
      if (obj.attached_to && byId.has(obj.attached_to)) {
        const parent = calc(byId.get(obj.attached_to));
        const facing = obj.facing || byId.get(obj.attached_to).facing || 'north';
        const back = BACKWARD_VEC[facing] || [0, 1];
        geo = {
          x_m: parent.x_m + back[0] * 0.55,
          z_m: parent.z_m + back[1] * 0.55,
          width_m: dims.width_m, depth_m: dims.depth_m, height_m: dims.height_m,
        };
      } else {
        const [x, z] = groundPosition(obj, space, bounds);
        geo = { x_m: x, z_m: z, width_m: width, depth_m: dims.depth_m, height_m: dims.height_m };
      }
    } else {
      const dir = obj.slot.slice(5);
      const [x, z] = alongWallPosition(dir, obj.edge_pos, bounds);
      geo = {
        x_m: x, z_m: z,
        width_m: 1.2 * (obj.count ?? 1), depth_m: 0.2, height_m: 1.5,
      };
    }
    geo.rotation_deg = obj.facing ? FACING_DEG[obj.facing] : null;
    done.set(obj.id, geo);
    obj.geometry = geo;
    return geo;
  };
  for (const obj of objects) calc(obj);
}

const BOUNDARY_LABELS = {
  wall: '墙面',
  railing: '护栏',
  horizon: null,
  open: null,
};

const OVERHEAD_LABELS = {
  ceiling: '天花板',
  sky: '天空',
  canopy: '顶棚',
};

const EDGE_POS_VALUES = new Set(['left', 'center', 'right']);
const ELEVATION_VALUES = new Set(['low', 'mid', 'high']);
const FACING_VALUES = new Set(DIRECTIONS);
const MAX_EDGE_OBJECTS = 2;

/** 室内排布座位槽（按顺序分配，保证标签组合唯一） */
const INDOOR_SEAT_SLOTS = [
  ['row1', 'left'],
  ['row2', 'right', 'near_window'],
  ['row2', 'center'],
  ['row3', 'left'],
  ['row1', 'right'],
  ['row3', 'center'],
];

/** 户外/开放空间座位槽（如公园长椅、场边长凳） */
const OUTDOOR_SEAT_SLOTS = [
  ['midground', 'right', 'along_path'],
  ['midground', 'left', 'along_path'],
  ['foreground', 'right', 'field_edge'],
  ['foreground', 'left', 'field_edge'],
  ['background', 'right', 'under_tree'],
  ['background', 'left', 'under_tree'],
];

const MAX_SEATS = 6;
const MAX_SEATS_PER_UNIT = 4;
const SEAT_LETTERS = ['seat_a', 'seat_b', 'seat_c', 'seat_d'];

const UNIT_APPEARANCE = {
  desk: '浅木色单桌',
  bench: '深色木质长椅',
  table: '浅木长桌',
  sofa: '浅灰布艺沙发',
};

/** 贴墙道具关键词 → 倾向边界与位置 */
const WALL_PROP_HINTS = [
  { re: /地图|map/i, slot: 'edge:west', kind: 'world_map', edge_pos: 'center', elevation: 'mid' },
  { re: /板报|海报|poster|bulletin/i, slot: 'edge:south', kind: 'wall_decor', edge_pos: 'center', elevation: 'mid' },
  { re: /时钟|挂钟|clock/i, slot: 'edge:north', kind: 'wall_decor', edge_pos: 'right', elevation: 'high' },
  { re: /公告|告示|通知栏|notice/i, slot: 'edge:west', kind: 'notice_board', edge_pos: 'center', elevation: 'mid' },
];

/** 落地道具关键词 → 更具体的 ground_object kind */
const GROUND_PROP_HINTS = [
  { re: /篮球架|篮筐|hoop|basket/i, kind: 'basketball_hoop' },
  { re: /球门|goal/i, kind: 'goal' },
  { re: /长椅|长凳|bench/i, kind: 'bench' },
  { re: /沙发|sofa/i, kind: 'sofa' },
  { re: /路灯|灯柱|lamp/i, kind: 'lamp_post' },
  { re: /牌子|指示牌|路牌|sign/i, kind: 'signpost' },
  { re: /书架|shelf/i, kind: 'shelf' },
  { re: /柜子|文件柜|cabinet/i, kind: 'cabinet' },
  { re: /树|tree/i, kind: 'tree' },
];

/** 地点名关键词 → 推断围合度（用于未命中模板时给人类可读建议） */
const OPEN_LOCATION_HINT = /操场|跑道|球场|公园|广场|街道|马路|田野|海滩|河边|花园|树林|草坪|操坪|球门|park|playground|field|street|beach|garden/i;
const SEMI_OPEN_LOCATION_HINT = /走廊|楼道|阳台|校门|门口|凉亭|门厅|走廊外|corridor|hallway|balcony|gate|courtyard|庭院|天井/i;

const OVERRIDE_KEYS = new Set([
  'scene_type', 'allow_fallback',
  'seat_count', 'seats_per_unit', 'cast_ids',
  'add_objects', 'remove_objects', 'move_edge_element',
  'extra_forbidden', 'palette',
]);

/* --------------------------- 场景模板库 --------------------------- */

/**
 * 每个场景模板声明：
 *   - space：围合度、尺度、主视正面、观察站位、顶面、四向边界（含 max_objects）、地面分区
 *   - seedEdgeObjects：初始边界物体（贴墙件或边界地标）
 *   - seedGroundObjects：初始固定地面物体（如靠北墙书架、操场球门、客厅沙发）
 *   - edgeOrder：边界冲突时的顺位偏好
 *   - seating：座位生成策略（enabled / unit_kind / seat_kind / seats_per_unit / max_seats / zone_id / facing / slot_preset）
 */
export const SCENE_TYPES = [
  /* ---------- enclosed（封闭室内） ---------- */
  {
    id: 'classroom',
    match: /教室|课堂|黑板|classroom/i,
    identity: ['讲台', '黑板'],
    space: {
      enclosure: 'enclosed',
      scale: 'room',
      front_direction: 'north',
      view_anchor: '房间南侧中央平视北面黑板',
      overhead: { kind: 'ceiling', appearance: '白色平顶，两盏白色长条吊灯' },
      boundaries: {
        north: { kind: 'wall', max_objects: 2, appearance: '浅米白墙面，浅蓝墙裙' },
        east:  { kind: 'wall', max_objects: 1, appearance: '浅米白墙面，浅蓝墙裙' },
        south: { kind: 'wall', max_objects: 1, appearance: '浅米白空白墙面，浅蓝墙裙' },
        west:  { kind: 'wall', max_objects: 1, appearance: '浅米白墙面，浅蓝墙裙' },
      },
      ground_zones: [
        { id: 'main_floor', kind: 'floor', label: '地面', position: 'center', appearance: '浅灰色水磨石地面，无地毯、无杂物' },
      ],
    },
    seedEdgeObjects: [
      { id: 'board_north', kind: 'blackboard', slot: 'edge:north', edge_pos: 'center', elevation: 'mid', appearance: '墨绿色，无字，木色窄边框' },
      { id: 'window_east', kind: 'window', slot: 'edge:east', count: 2, edge_pos: 'center', elevation: 'mid', appearance: '浅蓝窗框，素色束带窗帘，窗外淡绿树影' },
      { id: 'door_west', kind: 'door', slot: 'edge:west', edge_pos: 'left', elevation: 'low', appearance: '木色单开门' },
    ],
    seedGroundObjects: [],
    edgeOrder: ['edge:south', 'edge:west', 'edge:north', 'edge:east'],
    palette: ['米白墙面', '浅蓝墙裙', '木色家具', '墨绿黑板', '浅灰地面'],
    lighting: { direction: 'east→west', quality: 'soft' },
    camera: { lens: '24mm', height_m: 1.4 },
    hasPodium: true,
    seating: {
      enabled: true, unit_kind: 'desk', seat_kind: 'chair',
      seats_per_unit: 1, max_seats: 6, zone_id: 'main_floor', facing: 'north', slot_preset: 'indoor',
    },
    ban: ['成排课桌', '多余椅子', '字母板报', '单词卡片', '黑板报图案', '书架', '矮柜', '地球仪',
      '奖杯', '绿植盆栽', '装饰画', '时钟', '海报', '垃圾桶', '讲台摆件', '窗帘花纹'],
  },
  {
    id: 'living_room',
    match: /客厅|起居室|沙发|living.?room/i,
    identity: ['沙发', '茶几'],
    space: {
      enclosure: 'enclosed',
      scale: 'room',
      front_direction: 'north',
      view_anchor: '客厅南侧平视北面素墙与沙发茶几区',
      overhead: { kind: 'ceiling', appearance: '浅米白平顶，柔和自然天光' },
      boundaries: {
        north: { kind: 'wall', max_objects: 1, appearance: '大片干净暖米白素墙与浅灰踢脚线，完全留白无装饰画' },
        east:  { kind: 'wall', max_objects: 1, appearance: '暖米白空白墙面与浅灰踢脚线' },
        south: { kind: 'wall', max_objects: 1, appearance: '暖米白墙面与浅灰踢脚线' },
        west:  { kind: 'wall', max_objects: 1, appearance: '暖米白墙面配大落地窗，柔和阳光斜射入室' },
      },
      ground_zones: [
        { id: 'main_floor', kind: 'floor', label: '木地板', position: 'center', appearance: '温暖原木色木地板，带自然窗光斜影，整洁无杂物' },
      ],
    },
    seedEdgeObjects: [
      { id: 'window_west', kind: 'window', slot: 'edge:west', count: 1, edge_pos: 'center', elevation: 'mid', appearance: '浅灰细框大窗配米灰素色垂落窗帘，窗外柔焦蓝天与绿树' },
      { id: 'door_south', kind: 'door', slot: 'edge:south', edge_pos: 'center', elevation: 'low', appearance: '原木色简洁室内门' },
    ],
    seedGroundObjects: [
      { id: 'sofa_1', kind: 'sofa', slot: 'ground', zone_id: 'main_floor', capacity: 3, seat_unit: true, facing: 'south', appearance: '雾蓝色布艺三人沙发，紧靠北墙，无多余抱枕', position_tags: ['row1', 'center', 'against_north_wall'], source: 'identity' },
      { id: 'table_coffee', kind: 'table', slot: 'ground', zone_id: 'main_floor', facing: 'south', appearance: '浅原木简约矩形茶几，台面完全清空无杂物', position_tags: ['row2', 'center'], source: 'identity' },
    ],
    edgeOrder: ['edge:east', 'edge:north', 'edge:west', 'edge:south'],
    palette: ['暖米白墙面', '原木地板', '雾蓝沙发', '浅木茶几', '米灰窗帘'],
    lighting: { direction: 'west→east', quality: 'soft' },
    camera: { lens: '28mm', height_m: 1.3 },
    hasPodium: false,
    seating: { enabled: false, zone_id: 'main_floor', facing: 'south', slot_preset: 'indoor' },
    ban: ['成排家具', '抱枕群', '茶几摆件', '电视柜', '装饰画墙', '落地摆件', '地毯花纹', '绿植群', '照片墙', '奖杯', '钟表'],
  },
  {
    id: 'library',
    match: /图书馆|阅览室|书架|library/i,
    identity: ['木质矮书架', '大窗'],
    space: {
      enclosure: 'enclosed',
      scale: 'hall',
      front_direction: 'north',
      view_anchor: '阅览室南侧平视北墙木质矮书架与左侧大窗',
      overhead: { kind: 'ceiling', appearance: '干净暖白平顶，自然窗光漫反射' },
      boundaries: {
        north: { kind: 'wall', max_objects: 1, appearance: '大片干净暖米白素墙与浅灰踢脚线，上方留白不挂画' },
        east:  { kind: 'wall', max_objects: 1, appearance: '暖米白空白墙面与浅灰踢脚线' },
        south: { kind: 'wall', max_objects: 1, appearance: '暖米白墙面' },
        west:  { kind: 'wall', max_objects: 1, appearance: '暖米白墙面配整面宽大灰框采光窗' },
      },
      ground_zones: [
        { id: 'main_floor', kind: 'floor', label: '木地板', position: 'center', appearance: '温暖原木色木地板，地面铺洒柔和窗光斜影，完全空旷无杂物' },
      ],
    },
    seedEdgeObjects: [
      { id: 'window_west', kind: 'window', slot: 'edge:west', count: 1, edge_pos: 'center', elevation: 'mid', appearance: '宽大浅灰框玻璃窗，窗外柔焦晴朗蓝天、绿树与远处教学楼' },
      { id: 'door_south', kind: 'door', slot: 'edge:south', edge_pos: 'center', elevation: 'low', appearance: '原木色简洁双开门' },
    ],
    seedGroundObjects: [
      { id: 'shelf_north', kind: 'shelf', slot: 'ground', zone_id: 'main_floor', facing: 'south', appearance: '原木色两层三格矮书架，仅稀疏摆放少量彩色书簇，大量留空', position_tags: ['front', 'center', 'against_north_wall'], source: 'identity' },
    ],
    edgeOrder: ['edge:east', 'edge:south', 'edge:north', 'edge:west'],
    palette: ['暖米白墙面', '原木地板', '浅木矮书架', '浅灰窗框', '淡雅书脊色'],
    lighting: { direction: 'west→east', quality: 'soft' },
    camera: { lens: '28mm', height_m: 1.4 },
    hasPodium: false,
    seating: {
      enabled: true, unit_kind: 'table', seat_kind: 'chair',
      seats_per_unit: 2, max_seats: 6, zone_id: 'main_floor', facing: 'north', slot_preset: 'indoor',
    },
    ban: ['成排高书架', '密密麻麻满架书', '书堆', '公告板', '装饰画', '绿植群', '时钟', '地毯花纹'],
  },
  {
    id: 'stage',
    match: /舞台|礼堂|报告厅|演出厅|讲演台|stage|auditorium/i,
    identity: ['深绿舞台幕布', '木质舞台'],
    space: {
      enclosure: 'enclosed',
      scale: 'hall',
      front_direction: 'north',
      view_anchor: '礼堂台下中央平视正前方木质舞台与深绿幕布',
      overhead: { kind: 'ceiling', appearance: '简洁浅米白横梁平顶，柔和自然光' },
      boundaries: {
        north: { kind: 'wall', max_objects: 1, appearance: '舞台背景为大片素净暖白空白墙面，开口处悬挂深墨绿色垂坠舞台幕布' },
        east:  { kind: 'wall', max_objects: 1, appearance: '浅米白墙面配原木色低矮墙裙' },
        south: { kind: 'wall', max_objects: 1, appearance: '浅米白空白墙面与木色门' },
        west:  { kind: 'wall', max_objects: 1, appearance: '浅米白墙面配原木色墙裙，一侧斜射柔和窗光' },
      },
      ground_zones: [
        { id: 'main_floor', kind: 'floor', label: '礼堂木地板', position: 'center', appearance: '温暖原木色光滑木地板，台前完全空旷无观众座椅' },
      ],
    },
    seedEdgeObjects: [
      { id: 'curtain_north', kind: 'curtain', slot: 'edge:north', edge_pos: 'center', elevation: 'mid', appearance: '深墨绿色厚实垂坠舞台幕布，左右向两侧拉开，露出中央大片空白浅白背景墙' },
      { id: 'door_south', kind: 'door', slot: 'edge:south', edge_pos: 'center', elevation: 'low', appearance: '原木色礼堂双开门' },
    ],
    seedGroundObjects: [
      { id: 'stage_1', kind: 'stage_platform', slot: 'ground', zone_id: 'main_floor', facing: 'south', appearance: '宽阔平整的原木色抬高舞台台面，左右两侧各设三阶对称木台阶，台面完全清空', position_tags: ['front', 'center', 'against_north_wall'], source: 'identity' },
    ],
    edgeOrder: ['edge:east', 'edge:west', 'edge:south', 'edge:north'],
    palette: ['暖米白墙面', '原木舞台与地板', '深墨绿幕布', '柔和日光'],
    lighting: { direction: 'west→east', quality: 'soft' },
    camera: { lens: '24mm', height_m: 1.4 },
    hasPodium: false,
    seating: { enabled: false, zone_id: 'main_floor', facing: 'north', slot_preset: 'indoor' },
    ban: ['观众席排椅', '麦克风架', '音箱设备', '舞台横幅标语', '彩色聚光灯束', '盆栽花篮', '讲台摆件', '人群'],
  },
  {
    id: 'kitchen',
    match: /厨房|灶台|橱柜|kitchen/i,
    identity: ['原木橱柜', '灶具与抽油烟机', '水槽窗'],
    space: {
      enclosure: 'enclosed',
      scale: 'room',
      front_direction: 'north',
      view_anchor: '厨房南侧中央平视北面L型橱柜、居中大窗与灶具',
      overhead: { kind: 'ceiling', appearance: '简洁浅米白平顶，均匀明亮自然光' },
      boundaries: {
        north: { kind: 'wall', max_objects: 2, appearance: '浅米白墙面与浅灰哑光方砖防溅墙，上方整洁无挂件' },
        east:  { kind: 'wall', max_objects: 1, appearance: '浅米白空白墙面' },
        south: { kind: 'wall', max_objects: 1, appearance: '浅米白墙面' },
        west:  { kind: 'wall', max_objects: 1, appearance: '浅米白墙面与浅灰方砖，上方配一组原木吊柜' },
      },
      ground_zones: [
        { id: 'main_floor', kind: 'floor', label: '瓷砖地面', position: 'center', appearance: '浅暖灰色大方砖地面，带柔和斜射窗光，完全干净无杂物' },
      ],
    },
    seedEdgeObjects: [
      { id: 'window_north', kind: 'window', slot: 'edge:north', edge_pos: 'center', elevation: 'mid', appearance: '居中三扇浅灰框玻璃窗，窗外柔焦蓝天与绿树建筑' },
      { id: 'hood_north', kind: 'range_hood', slot: 'edge:north', edge_pos: 'right', elevation: 'high', appearance: '简洁银灰不锈钢抽油烟机，左右各配一只原木素面吊柜' },
      { id: 'door_south', kind: 'door', slot: 'edge:south', edge_pos: 'center', elevation: 'low', appearance: '原木色简洁厨房门' },
    ],
    seedGroundObjects: [
      { id: 'counter_1', kind: 'counter', slot: 'ground', zone_id: 'main_floor', facing: 'south', appearance: 'L型浅原木素面地柜配浅灰台面与居中不锈钢水槽龙头，台面一尘不染完全清空', position_tags: ['front', 'center', 'against_north_wall'], source: 'identity' },
      { id: 'stove_1', kind: 'stove', slot: 'ground', zone_id: 'main_floor', facing: 'south', appearance: '嵌入式银灰不锈钢燃气灶与烤箱，位于抽油烟机正下方，灶面空无锅具', position_tags: ['front', 'right', 'against_north_wall'], source: 'identity' },
    ],
    edgeOrder: ['edge:east', 'edge:south', 'edge:west', 'edge:north'],
    palette: ['浅原木橱柜', '浅灰台面与地砖', '暖米白墙面', '银灰厨电', '窗外蓝天'],
    lighting: { direction: 'north→south', quality: 'soft' },
    camera: { lens: '24mm', height_m: 1.4 },
    hasPodium: false,
    seating: { enabled: false, zone_id: 'main_floor', facing: 'north', slot_preset: 'indoor' },
    ban: ['锅碗瓢盆', '调味瓶罐', '菜板刀具', '电饭煲微波炉', '抹布毛巾', '果盘食材', '垃圾桶', '墙面挂钩', '冰箱贴', '绿植盆栽'],
  },
  {
    id: 'office',
    match: /办公室|办公桌|office/i,
    identity: ['办公桌', '文件柜'],
    space: {
      enclosure: 'enclosed',
      scale: 'room',
      front_direction: 'north',
      view_anchor: '南门内侧平视北窗与办公桌',
      overhead: { kind: 'ceiling', appearance: '白色平顶，两盏平板白灯' },
      boundaries: {
        north: { kind: 'wall', max_objects: 1, appearance: '白墙' },
        east:  { kind: 'wall', max_objects: 1, appearance: '白墙' },
        south: { kind: 'wall', max_objects: 1, appearance: '白墙' },
        west:  { kind: 'wall', max_objects: 1, appearance: '空白白墙' },
      },
      ground_zones: [
        { id: 'main_floor', kind: 'floor', label: '地毯', position: 'center', appearance: '浅灰素色短绒地毯' },
      ],
    },
    seedEdgeObjects: [
      { id: 'window_north', kind: 'window', slot: 'edge:north', count: 1, edge_pos: 'center', elevation: 'mid', appearance: '百叶窗，浅灰' },
      { id: 'door_south', kind: 'door', slot: 'edge:south', edge_pos: 'center', elevation: 'low', appearance: '浅色室内门' },
    ],
    seedGroundObjects: [
      { id: 'cabinet_east', kind: 'cabinet', slot: 'ground', zone_id: 'main_floor', facing: 'west', appearance: '浅灰四层文件柜', position_tags: ['row1', 'right', 'against_east_wall'], source: 'identity' },
    ],
    edgeOrder: ['edge:west', 'edge:east', 'edge:north', 'edge:south'],
    palette: ['白墙', '浅灰地毯', '原木办公桌', '黑色显示器'],
    lighting: { direction: 'north→south', quality: 'hard' },
    camera: { lens: '24mm', height_m: 1.3 },
    hasPodium: false,
    seating: {
      enabled: true, unit_kind: 'desk', seat_kind: 'chair',
      seats_per_unit: 1, max_seats: 6, zone_id: 'main_floor', facing: 'north', slot_preset: 'indoor',
    },
    ban: ['成排工位', '公告板', '装饰画', '绿植群', '奖杯', '时钟', '海报'],
  },

  /* ---------- semi_open（半开放空间） ---------- */
  {
    id: 'corridor',
    match: /走廊|楼道|长廊|corridor|hallway/i,
    identity: ['走廊大窗', '教室木门'],
    space: {
      enclosure: 'semi_open',
      scale: 'hall',
      front_direction: 'north',
      view_anchor: '走廊南端中央平视北端尽头素墙',
      overhead: { kind: 'canopy', appearance: '浅白格栅平顶，纵列简洁长条白灯' },
      boundaries: {
        north: { kind: 'wall', max_objects: 1, appearance: '走廊尽头干净暖米白空白墙面与浅灰墙裙，无任何标语' },
        east:  { kind: 'wall', max_objects: 1, appearance: '一整排宽大浅灰框玻璃窗，窗外柔焦蓝天与校园操场教学楼，阳光斜射地面' },
        south: { kind: 'open', max_objects: 1, appearance: '走廊向后平直延伸至楼梯口' },
        west:  { kind: 'wall', max_objects: 2, appearance: '暖米白墙面配浅灰下半墙裙，整洁无杂物' },
      },
      ground_zones: [
        { id: 'walkway', kind: 'floor', label: '走廊地面', position: 'center', appearance: '浅灰光滑水磨石地面，带清晰的窗格斜射日光倒影，完全空旷无杂物' },
      ],
    },
    seedEdgeObjects: [
      { id: 'door_west', kind: 'door', slot: 'edge:west', count: 2, edge_pos: 'left', elevation: 'low', appearance: '原木色带窄竖窗的简洁教室门，浅灰门框' },
      { id: 'notice_west', kind: 'notice_board', slot: 'edge:west', edge_pos: 'center', elevation: 'mid', appearance: '一块完全空白的浅棕软木公告板，浅灰细边框，无纸张海报' },
      { id: 'window_east', kind: 'window', slot: 'edge:east', count: 2, edge_pos: 'center', elevation: 'mid', appearance: '连续浅灰框采光大窗，窗外柔焦校园操场与浅色教学楼' },
    ],
    seedGroundObjects: [],
    edgeOrder: ['edge:west', 'edge:north', 'edge:south', 'edge:east'],
    palette: ['暖米白墙面', '浅灰墙裙与地面', '原木教室门', '浅棕软木板', '窗外晴空'],
    lighting: { direction: 'east→west', quality: 'soft' },
    camera: { lens: '24mm', height_m: 1.4 },
    hasPodium: false,
    seating: { enabled: false, zone_id: 'walkway', facing: 'east', slot_preset: 'outdoor' },
    ban: ['成排储物柜', '宣传展板', '张贴海报纸张', '绿植盆栽群', '垃圾桶', '消防箱杂物', '人群'],
  },
  {
    id: 'school_gate',
    match: /校门|学校大门|大门外|school.?gate/i,
    identity: ['校门', '人行道'],
    space: {
      enclosure: 'semi_open',
      scale: 'exterior',
      front_direction: 'north',
      view_anchor: '校门外人行道中央平视校门与校园主楼',
      overhead: { kind: 'sky', appearance: '晴朗蓝天，少量柔和白云' },
      boundaries: {
        north: { kind: 'railing', max_objects: 2, appearance: '浅米色校门柱与蓝色铁艺校门，门内可见教学楼立面' },
        east:  { kind: 'railing', max_objects: 1, appearance: '低矮白墙与铁艺围栏，墙内探出绿树' },
        south: { kind: 'open', max_objects: 1, appearance: '平坦整洁的校外街道与对面绿树' },
        west:  { kind: 'railing', max_objects: 1, appearance: '低矮白墙与铁艺围栏，一棵高大梧桐树' },
      },
      ground_zones: [
        { id: 'pavement', kind: 'pavement', label: '人行道', position: 'south', appearance: '浅灰方砖人行道，干净平整' },
        { id: 'campus_path', kind: 'path', label: '校内主路', position: 'north', appearance: '浅灰石板主路延伸进校园' },
      ],
    },
    seedEdgeObjects: [
      { id: 'gate_north', kind: 'gate', slot: 'edge:north', edge_pos: 'center', elevation: 'low', appearance: '蓝色铁艺校门，浅米色门柱，无多余标语' },
      { id: 'tree_line_west', kind: 'tree_line', slot: 'edge:west', edge_pos: 'center', elevation: 'mid', appearance: '围栏内侧整齐绿树' },
    ],
    seedGroundObjects: [],
    edgeOrder: ['edge:north', 'edge:east', 'edge:west', 'edge:south'],
    palette: ['蓝色铁艺门', '浅米门柱', '浅灰地砖', '翠绿行道树', '晴朗蓝天'],
    lighting: { direction: 'east→west', quality: 'hard' },
    camera: { lens: '24mm', height_m: 1.4 },
    hasPodium: false,
    seating: { enabled: false, zone_id: 'pavement', facing: 'north', slot_preset: 'outdoor' },
    ban: ['停放车辆', '接送人群', '横幅标语', '摊贩', '多余路牌', '垃圾桶', '广告牌'],
  },

  /* ---------- open（开放户外 · 少物留白 + 柔和自然天际线） ---------- */
  {
    id: 'soccer_field',
    match: /足球场|绿茵场|soccer|football.?field|pitch/i,
    identity: ['绿茵草坪', '白色球门'],
    space: {
      enclosure: 'open',
      scale: 'exterior',
      front_direction: 'north',
      view_anchor: '球场中线南侧平视北端白色球门',
      overhead: { kind: 'sky', appearance: '清透浅蓝天空，少量柔和淡白云' },
      boundaries: {
        north: { kind: 'horizon', max_objects: 1, appearance: '球场北端草坪外延展至远方一排低矮柔和的柔焦绿树冠天际线，无看台与高楼' },
        east:  { kind: 'horizon', max_objects: 1, appearance: '开阔草坪向远方延伸，地平线为柔和低矮的柔焦绿树带' },
        south: { kind: 'horizon', max_objects: 1, appearance: '球场南端草坪延伸至远方柔和低矮的绿树冠天际线，完全空旷无球门' },
        west:  { kind: 'horizon', max_objects: 1, appearance: '开阔草坪向远方延伸，地平线为柔和低矮的柔焦绿树带' },
      },
      ground_zones: [
        { id: 'turf', kind: 'turf', label: '绿茵草坪', position: 'center', appearance: '平整清爽的翠绿足球草坪，清晰白色边线与禁区线，自然日光轻拂' },
      ],
    },
    seedEdgeObjects: [],
    seedGroundObjects: [
      { id: 'goal_1', kind: 'goal', slot: 'ground', zone_id: 'turf', facing: 'south', appearance: '简洁白色标准足球门配淡薄半透明球网，立于北端底线中央', position_tags: ['background', 'center', 'field_edge'], source: 'identity' },
    ],
    edgeOrder: ['edge:north', 'edge:south', 'edge:east', 'edge:west'],
    palette: ['翠绿草坪', '白色标线与球门', '柔焦远景树带', '清透蓝天'],
    lighting: { direction: 'east→west', quality: 'soft' },
    camera: { lens: '24mm', height_m: 1.4 },
    hasPodium: false,
    seating: { enabled: false, zone_id: 'turf', facing: 'north', slot_preset: 'outdoor' },
    ban: ['看台', '大型教学楼', '观众人群', '广告牌', '角旗', '器材架', '散落足球', '长椅', '高围墙'],
  },
  {
    id: 'basketball_court',
    match: /篮球场|篮筐|basketball|court/i,
    identity: ['篮球场标线', '篮球架'],
    space: {
      enclosure: 'open',
      scale: 'exterior',
      front_direction: 'north',
      view_anchor: '半场中线南侧平视北端篮球架',
      overhead: { kind: 'sky', appearance: '清透浅蓝天空，少量柔和淡白云' },
      boundaries: {
        north: { kind: 'horizon', max_objects: 1, appearance: '北端底线外为窄绿草边带与远方柔和低矮的柔焦树冠天际线，开阔明亮无高墙' },
        east:  { kind: 'horizon', max_objects: 1, appearance: '东侧边线外为平整绿草地与远方柔和低矮的柔焦树冠天际线' },
        south: { kind: 'horizon', max_objects: 1, appearance: '南侧为开阔球场延伸面与远方柔和低矮树冠天际线，此端不设篮球架' },
        west:  { kind: 'horizon', max_objects: 1, appearance: '西侧边线外为平整绿草地与远方柔和低矮的柔焦树冠天际线' },
      },
      ground_zones: [
        { id: 'court', kind: 'court', label: '篮球场地面', position: 'center', appearance: '干净平整的红褐色塑胶篮球场配浅蓝禁区，清晰白色三分线与边线，柔和日光质感' },
      ],
    },
    seedEdgeObjects: [],
    seedGroundObjects: [
      { id: 'hoop_1', kind: 'basketball_hoop', slot: 'ground', zone_id: 'court', facing: 'south', appearance: '单立柱白色矩形透明篮板配橙色篮筐与简洁白网，立于北端底线中央', position_tags: ['background', 'center', 'field_edge'], source: 'identity' },
    ],
    edgeOrder: ['edge:north', 'edge:south', 'edge:east', 'edge:west'],
    palette: ['红褐球场', '浅蓝禁区', '白色篮板', '橙色篮筐', '翠绿边草', '清透蓝天'],
    lighting: { direction: 'east→west', quality: 'soft' },
    camera: { lens: '24mm', height_m: 1.4 },
    hasPodium: false,
    seating: { enabled: false, zone_id: 'court', facing: 'north', slot_preset: 'outdoor' },
    ban: ['多层教学楼', '看台', '观众人群', '高围墙', '铁丝围网', '广告牌', '记分牌', '长椅', '散落篮球', '垃圾桶'],
  },
  {
    id: 'playground',
    match: /操场|跑道|运动场|球场|playground|track|field/i,
    identity: ['红色跑道', '绿色草坪', '白色球门'],
    space: {
      enclosure: 'open',
      scale: 'exterior',
      front_direction: 'north',
      view_anchor: '南端红色塑胶直道中央平视北端',
      overhead: { kind: 'sky', appearance: '清透浅蓝天空与少量柔和白云' },
      boundaries: {
        north: { kind: 'horizon', max_objects: 1, appearance: '跑道与草坪远端为远景柔和低矮树冠带，微微隐约一栋浅米色简洁校园平房轮廓，画面开阔清爽' },
        east:  { kind: 'horizon', max_objects: 1, appearance: '草坪远端为低矮柔和的柔焦绿树冠天际线，开阔通透无高墙' },
        south: { kind: 'horizon', max_objects: 1, appearance: '跑道向南平缓延伸至远方柔和低矮绿树冠天际线，开阔空旷' },
        west:  { kind: 'horizon', max_objects: 1, appearance: '跑道西侧边沿留有窄条绿草与一根简洁白色旗杆，远处为柔和低矮树冠天际线' },
      },
      ground_zones: [
        { id: 'track', kind: 'track', label: '跑道', position: 'west', appearance: '干净平整的红褐色塑胶直道，带 4 条清晰白色分道线，柔和日光质感' },
        { id: 'turf',  kind: 'turf',  label: '草坪', position: 'east', appearance: '修剪平整的翠绿内场草坪，自然柔和日光层次' },
      ],
    },
    seedEdgeObjects: [
      { id: 'flagpole_west', kind: 'flagpole', slot: 'edge:west', edge_pos: 'center', elevation: 'low', appearance: '单根简洁白色金属旗杆立于跑道西侧绿草边沿，身后为开阔低矮远景树带', source: 'identity' },
    ],
    seedGroundObjects: [
      { id: 'goal_1', kind: 'goal', slot: 'ground', zone_id: 'turf', facing: 'south', appearance: '简洁白色标准足球门框架立于内场草坪中远景偏右', position_tags: ['midground', 'right', 'field_edge'], source: 'identity' },
    ],
    edgeOrder: ['edge:north', 'edge:south', 'edge:east', 'edge:west'],
    palette: ['红褐跑道', '翠绿草坪', '白色标线与球门', '柔焦远景树带', '清透蓝天'],
    lighting: { direction: 'east→west', quality: 'soft' },
    camera: { lens: '24mm', height_m: 1.4 },
    hasPodium: false,
    seating: { enabled: false, zone_id: 'track', facing: 'east', slot_preset: 'outdoor' },
    ban: ['阶梯看台', '遮阳棚', '压迫感高围墙', '高大密叶近景树林', '铁丝护网', '人群', '广告牌', '器材架', '跨栏', '锥桶', '散落球类', '多余长椅', '场边杂物'],
  },
  {
    id: 'park',
    match: /公园|林荫|小径|花园|绿地|park|garden/i,
    identity: ['公园小径', '一棵大树', '木质长椅'],
    space: {
      enclosure: 'open',
      scale: 'exterior',
      front_direction: 'north',
      view_anchor: '公园石板小径南段平视前景大树、弯曲小径与中景长椅',
      overhead: { kind: 'sky', appearance: '清透浅蓝天空，少量柔和淡白云' },
      boundaries: {
        north: { kind: 'horizon', max_objects: 1, appearance: '开阔绿草地延伸至远方一条低矮柔和的柔焦绿树冠天际线' },
        east:  { kind: 'horizon', max_objects: 1, appearance: '开阔平整绿草地延伸至远方低矮柔和的柔焦绿树冠天际线' },
        south: { kind: 'horizon', max_objects: 1, appearance: '开阔绿草地与石板小径向后延伸至远方低矮柔焦树冠天际线' },
        west:  { kind: 'horizon', max_objects: 1, appearance: '开阔绿草地延伸至远方低矮柔和的柔焦绿树冠天际线' },
      },
      ground_zones: [
        { id: 'path', kind: 'path', label: '石板小径', position: 'center', appearance: '浅暖灰色整齐石板小径，优雅自然缓弯穿过草地，边缘利落干净' },
        { id: 'lawn', kind: 'grass', label: '开阔草坪', position: 'east', appearance: '平整清爽的翠绿公园草地，树冠在地面投下柔和自然树影，无杂物' },
      ],
    },
    seedEdgeObjects: [],
    seedGroundObjects: [
      { id: 'tree_1', kind: 'tree', slot: 'ground', zone_id: 'lawn', appearance: '仅此一棵姿态舒展的独立阔叶大树，立于小径左侧草地，枝叶层次清新，在草地和小径投下柔和树影', position_tags: ['foreground', 'left', 'along_path'], source: 'identity' },
    ],
    edgeOrder: ['edge:north', 'edge:south', 'edge:east', 'edge:west'],
    palette: ['翠绿草地', '浅暖灰石板小径', '深木暖棕长椅', '清新树冠绿', '清透蓝天'],
    lighting: { direction: 'west→east', quality: 'soft' },
    camera: { lens: '28mm', height_m: 1.4 },
    hasPodium: false,
    seating: {
      enabled: true, unit_kind: 'bench', seat_kind: null,
      seats_per_unit: 2, max_seats: 4, default_units: 1,
      zone_id: 'path', facing: 'south', slot_preset: 'outdoor',
    },
    ban: ['公园游客', '多余长椅', '第二棵大树', '成排灌木丛', '木栅栏', '高围墙', '垃圾桶', '指示牌群', '雕像喷泉', '杂色花坛', '自行车', '帐篷'],
  },
];

export const FALLBACK_TYPE = 'fallback';
const STRICT_BAN = ['成排家具', '装饰画', '海报', '时钟', '绿植群', '奖杯', '摆件', '地贴'];

const KNOWN_SCENE_TYPE_IDS = new Set(SCENE_TYPES.map(t => t.id));

/* ------------------------------ 工具函数 ------------------------------ */

const isText = v => typeof v === 'string' && v.trim().length > 0;

/** 座位在单元内的标签：多人单元追加 seat_a/seat_b…，单人单元沿用单元标签 */
const seatTags = (unitTags, index, seatsPerUnit) =>
  (seatsPerUnit > 1 ? [...unitTags, SEAT_LETTERS[index]] : [...unitTags]);

function listOf(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  return [];
}

/** 去掉中文常见修饰前缀，抽出核心名词（如"木质长椅"→"长椅"、"蓝色项圈"→"项圈"） */
const PROP_MODIFIER_PREFIX = /^(?:(?:浅|深|亮|暗|淡)?[红橙黄绿青蓝紫黑白灰棕金银粉米暖冷]?色|木质|木制|铁艺|金属|塑料|玻璃|石质|布艺|尼龙|红色|蓝色|白色|黑色|绿色|黄色|木色|大号|小号|旧的|新的|干净的|破旧的|大幅|小型|大型|靠窗的|墙上的|教室墙上的|教室里的|公园里的|操场上的)+/;

/** 通用词：避免"课桌"匹配到无关的"挤回座位旁课桌"或单字误伤 */
const GENERIC_PROP_TOKENS = new Set(['课桌', '椅子', '桌子', '门窗', '家具', '道具', '物体']);

/** 判断某个 in_scene 道具是否真的被剧情（visual_action + dialogues）用到 */
function referencedIn(text, prop) {
  if (!isText(text)) return false;
  const raw = [prop?.name, prop?.id].filter(isText);
  const tokens = new Set();
  for (const item of raw) {
    tokens.add(item);
    for (const part of item.split(/[\s的与和、／/·_+]+/)) {
      if (part.length >= 2) tokens.add(part);
      const core = part.replace(PROP_MODIFIER_PREFIX, '');
      if (core.length >= 2 && core !== part) tokens.add(core);
      // 4 字以上复合名词（如 "木质长椅" / "蓝色项圈"）取末 2 字作为核心名词候选
      if (/^[一-龥]{4,}$/.test(part)) {
        const tail2 = part.slice(-2);
        if (!GENERIC_PROP_TOKENS.has(tail2)) tokens.add(tail2);
      }
    }
  }
  for (const generic of GENERIC_PROP_TOKENS) tokens.delete(generic);
  for (const token of tokens) {
    if (text.includes(token)) return true;
  }
  return false;
}

/**
 * 按优先级匹配场景模板：
 *   1) location.name（最高优先级，避免 visual_detail 里写"窗外跑道"把教室误判成操场）
 *   2) location.type
 *   3) location.visual_detail（仅当前两者都未命中时才降级检查）
 */
function pickType(location, overrideSceneType) {
  if (isText(overrideSceneType)) {
    const manual = SCENE_TYPES.find(t => t.id === overrideSceneType);
    if (manual) return { type: manual, confidence: 'override', matched_by: 'override' };
  }
  const fields = [
    { key: 'name', text: location?.name || '' },
    { key: 'type', text: location?.type || '' },
    { key: 'visual_detail', text: location?.visual_detail || '' },
  ];
  for (const { key, text } of fields) {
    if (!isText(text)) continue;
    const hit = SCENE_TYPES.find(t => t.match.test(text));
    if (hit) return { type: hit, confidence: 'exact', matched_by: key };
  }
  return { type: null, confidence: 'fallback', matched_by: 'none' };
}

/** 根据地点名推测围合度，用于 needs_input 错误提示 */
function guessEnclosure(location) {
  const probe = `${location?.name || ''} ${location?.visual_detail || ''}`;
  if (OPEN_LOCATION_HINT.test(probe)) return 'open';
  if (SEMI_OPEN_LOCATION_HINT.test(probe)) return 'semi_open';
  return 'enclosed';
}

/** 构造显式 allow_fallback 时的保守兜底模板 */
function buildFallbackTemplate(guessedEnclosure) {
  if (guessedEnclosure === 'open') {
    return {
      id: FALLBACK_TYPE,
      identity: ['开阔场地'],
      space: {
        enclosure: 'open',
        scale: 'exterior',
        front_direction: 'north',
        view_anchor: '场地南侧中央平视北向开阔地面',
        overhead: { kind: 'sky', appearance: '晴朗蓝天，少量柔和白云' },
        boundaries: {
          north: { kind: 'open', max_objects: 1, appearance: '远处低矮树带与地平线' },
          east:  { kind: 'open', max_objects: 1, appearance: '开阔场地边缘' },
          south: { kind: 'open', max_objects: 1, appearance: '开阔场地边缘' },
          west:  { kind: 'open', max_objects: 1, appearance: '开阔场地边缘' },
        },
        ground_zones: [
          { id: 'main_ground', kind: 'pavement', label: '地面', position: 'center', appearance: '平整干净的户外地面' },
        ],
      },
      seedEdgeObjects: [],
      seedGroundObjects: [],
      edgeOrder: ['edge:north', 'edge:south', 'edge:east', 'edge:west'],
      palette: ['浅灰地面', '翠绿远景', '晴朗蓝天'],
      lighting: { direction: 'east→west', quality: 'hard' },
      camera: { lens: '24mm', height_m: 1.4 },
      hasPodium: false,
      seating: { enabled: false, zone_id: 'main_ground', facing: 'north', slot_preset: 'outdoor' },
      ban: STRICT_BAN,
    };
  }
  return {
    id: FALLBACK_TYPE,
    identity: ['门', '窗户'],
    space: {
      enclosure: 'enclosed',
      scale: 'room',
      front_direction: 'north',
      view_anchor: '房间南侧中央平视北面',
      overhead: { kind: 'ceiling', appearance: '白色平顶，简约顶灯' },
      boundaries: {
        north: { kind: 'wall', max_objects: 1, appearance: '白色空白墙面' },
        east:  { kind: 'wall', max_objects: 1, appearance: '白色墙面' },
        south: { kind: 'wall', max_objects: 1, appearance: '白色空白墙面' },
        west:  { kind: 'wall', max_objects: 1, appearance: '白色墙面' },
      },
      ground_zones: [
        { id: 'main_floor', kind: 'floor', label: '地面', position: 'center', appearance: '浅灰素色地面' },
      ],
    },
    seedEdgeObjects: [
      { id: 'window_east', kind: 'window', slot: 'edge:east', count: 1, edge_pos: 'center', elevation: 'mid', appearance: '素色窗帘' },
      { id: 'door_west', kind: 'door', slot: 'edge:west', edge_pos: 'center', elevation: 'low', appearance: '木色门' },
    ],
    seedGroundObjects: [],
    edgeOrder: ['edge:south', 'edge:north', 'edge:east', 'edge:west'],
    palette: ['白墙', '浅灰地面', '木色家具'],
    lighting: { direction: 'east→west', quality: 'soft' },
    camera: { lens: '28mm', height_m: 1.4 },
    hasPodium: false,
    seating: { enabled: false, zone_id: 'main_floor', facing: 'north', slot_preset: 'indoor' },
    ban: STRICT_BAN,
  };
}

/** 校验 kind 与目标 slot（以及该边界的 boundary.kind）是否合法 */
function validateKindSlot(kind, slot, boundaries) {
  const entry = KIND_CATALOG[kind];
  if (!entry) return `kind「${kind}」不在受控词表内`;
  const isEdge = EDGE_SLOTS.has(slot);
  const isGround = slot === 'ground';
  if (!isEdge && !isGround) return `slot 必须是 edge:north|east|south|west 或 ground，收到「${slot}」`;

  if (entry.category === 'ground_object' && !isGround) {
    return `地面物体 kind「${kind}」只能放在 ground，不能放到边界槽 ${slot}`;
  }
  if (entry.category !== 'ground_object' && !isEdge) {
    return `边界物体 kind「${kind}」只能放在 edge:*，不能放到 ground`;
  }
  if (isEdge && boundaries) {
    const dir = slot.slice(5);
    const bKind = boundaries[dir]?.kind;
    if (entry.category === 'wall_mount' && bKind !== 'wall') {
      return `贴墙物体 kind「${kind}」不能放到非实墙边界 ${slot}（当前边界类型为 ${bKind}）`;
    }
    if (entry.category === 'boundary_landmark' && bKind === 'wall') {
      return `边界地标 kind「${kind}」不能放到实墙边界 ${slot}`;
    }
  }
  return null;
}

/** 从剧情道具推导归属：贴墙道具（仅当有实墙）还是地面实体 */
function classifyProp(prop, space) {
  const name = prop?.name || '';
  const wallHint = WALL_PROP_HINTS.find(h => h.re.test(name));
  if (wallHint) {
    const hasWall = DIRECTIONS.some(d => space.boundaries[d]?.kind === 'wall');
    if (hasWall) {
      return {
        slot: wallHint.slot, kind: wallHint.kind,
        edge_pos: wallHint.edge_pos, elevation: wallHint.elevation,
      };
    }
  }
  const groundHint = GROUND_PROP_HINTS.find(h => h.re.test(name));
  if (groundHint) return { slot: 'ground', kind: groundHint.kind };
  return { slot: 'ground', kind: 'prop' };
}

/* --------------------------- overrides 校验 --------------------------- */

function normalizeOverrides(raw, knownLocationIds, knownCharacterIds) {
  const errors = [];
  const byLocation = {};
  if (raw === undefined || raw === null) return { byLocation, errors };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { byLocation, errors: ['overrides 必须是按地点 id 键控的对象'] };
  }
  for (const [locId, patch] of Object.entries(raw)) {
    if (!knownLocationIds.has(locId)) {
      errors.push(`overrides 引用了不存在的地点「${locId}」`);
      continue;
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      errors.push(`overrides.${locId} 必须是对象`);
      continue;
    }
    for (const key of Object.keys(patch)) {
      if (!OVERRIDE_KEYS.has(key)) errors.push(`overrides.${locId}.${key} 不在白名单内`);
    }
    if (patch.scene_type !== undefined) {
      if (!isText(patch.scene_type) || !KNOWN_SCENE_TYPE_IDS.has(patch.scene_type)) {
        errors.push(`overrides.${locId}.scene_type「${patch.scene_type}」不在内置模板内（可选：${[...KNOWN_SCENE_TYPE_IDS].join('、')}）`);
      }
    }
    if (patch.allow_fallback !== undefined && typeof patch.allow_fallback !== 'boolean') {
      errors.push(`overrides.${locId}.allow_fallback 必须是布尔值`);
    }
    if (patch.seat_count !== undefined) {
      if (!Number.isInteger(patch.seat_count) || patch.seat_count < 0) {
        errors.push(`overrides.${locId}.seat_count 必须是非负整数`);
      }
    }
    if (patch.seats_per_unit !== undefined) {
      if (!Number.isInteger(patch.seats_per_unit) || patch.seats_per_unit < 1 || patch.seats_per_unit > MAX_SEATS_PER_UNIT) {
        errors.push(`overrides.${locId}.seats_per_unit 必须是 1–${MAX_SEATS_PER_UNIT} 的整数`);
      }
    }
    if (patch.cast_ids !== undefined) {
      if (!Array.isArray(patch.cast_ids) || !patch.cast_ids.every(isText)) {
        errors.push(`overrides.${locId}.cast_ids 必须是角色 id 字符串数组`);
      } else {
        const unknown = patch.cast_ids.filter(id => !knownCharacterIds.has(id));
        if (unknown.length) errors.push(`overrides.${locId}.cast_ids 引用了不存在的角色：${unknown.join('、')}`);
      }
    }
    if (patch.add_objects !== undefined) {
      if (!Array.isArray(patch.add_objects)) errors.push(`overrides.${locId}.add_objects 必须是数组`);
      else {
        patch.add_objects.forEach((item, i) => {
          const where = `overrides.${locId}.add_objects[${i}]`;
          if (!item || typeof item !== 'object') { errors.push(`${where} 必须是对象`); return; }
          if (!isText(item.kind)) { errors.push(`${where}.kind 必填`); return; }
          const entry = KIND_CATALOG[item.kind];
          if (!entry) { errors.push(`${where}.kind「${item.kind}」不在受控词表内`); return; }
          if (entry.decorative) errors.push(`${where}.kind 不允许为装饰类（${item.kind}）`);
          if (item.count !== undefined && item.count !== 1) {
            errors.push(`${where}.count 必须为 1；要加多件请写多条并分别给位置标签`);
          }
          if (item.capacity !== undefined &&
            (!Number.isInteger(item.capacity) || item.capacity < 1 || item.capacity > MAX_SEATS_PER_UNIT)) {
            errors.push(`${where}.capacity 必须是 1–${MAX_SEATS_PER_UNIT} 的整数`);
          }
          const slotErr = validateKindSlot(item.kind, item.slot, null);
          if (slotErr) { errors.push(`${where}：${slotErr}`); return; }
          const isEdge = EDGE_SLOTS.has(item.slot);
          if (isEdge) {
            if (item.position_tags !== undefined) errors.push(`${where} 是边界物体，不应带 position_tags`);
            if (item.zone_id !== undefined) errors.push(`${where} 是边界物体，不应带 zone_id`);
            if (item.edge_pos !== undefined && !EDGE_POS_VALUES.has(item.edge_pos)) {
              errors.push(`${where}.edge_pos 必须是 left / center / right`);
            }
            if (item.elevation !== undefined && !ELEVATION_VALUES.has(item.elevation)) {
              errors.push(`${where}.elevation 必须是 low / mid / high`);
            }
          } else {
            if (!Array.isArray(item.position_tags) || !item.position_tags.length) {
              errors.push(`${where} 是地面物体，必须给 position_tags`);
            }
            if (item.facing !== undefined && !FACING_VALUES.has(item.facing)) {
              errors.push(`${where}.facing 必须是 north / east / south / west`);
            }
          }
        });
      }
    }
    if (patch.remove_objects !== undefined && !Array.isArray(patch.remove_objects)) {
      errors.push(`overrides.${locId}.remove_objects 必须是数组`);
    }
    if (patch.move_edge_element !== undefined) {
      const move = patch.move_edge_element;
      if (!move || typeof move !== 'object' || !isText(move.object_id) || !isText(move.slot)) {
        errors.push(`overrides.${locId}.move_edge_element 需要 object_id 与 slot`);
      } else if (!EDGE_SLOTS.has(move.slot)) {
        errors.push(`overrides.${locId}.move_edge_element.slot 必须是 edge:north|east|south|west`);
      }
      if (move?.edge_pos !== undefined && !EDGE_POS_VALUES.has(move.edge_pos)) {
        errors.push(`overrides.${locId}.move_edge_element.edge_pos 必须是 left / center / right`);
      }
      if (move?.elevation !== undefined && !ELEVATION_VALUES.has(move.elevation)) {
        errors.push(`overrides.${locId}.move_edge_element.elevation 必须是 low / mid / high`);
      }
    }
    if (patch.extra_forbidden !== undefined &&
      (!Array.isArray(patch.extra_forbidden) || !patch.extra_forbidden.every(isText))) {
      errors.push(`overrides.${locId}.extra_forbidden 必须是非空字符串数组`);
    }
    if (patch.palette !== undefined &&
      (!Array.isArray(patch.palette) || !patch.palette.every(isText) || patch.palette.length > 6)) {
      errors.push(`overrides.${locId}.palette 必须是 ≤6 项的非空字符串数组`);
    }
    byLocation[locId] = patch;
  }
  return { byLocation, errors };
}

/* ----------------------------- 单个地点 ----------------------------- */

function cloneSpace(space) {
  return {
    enclosure: space.enclosure,
    scale: space.scale,
    front_direction: space.front_direction,
    view_anchor: space.view_anchor,
    overhead: { ...space.overhead },
    boundaries: Object.fromEntries(
      DIRECTIONS.map(d => [d, { ...space.boundaries[d] }]),
    ),
    ground_zones: space.ground_zones.map(z => ({ ...z })),
  };
}

function buildLocation({ location, cast, castRule, props, beats, style, override }) {
  const errors = [];
  const warnings = [];
  const applied = {};

  const picked = pickType(location, override?.scene_type);
  if (override?.scene_type && picked.confidence === 'override') {
    applied.scene_type = override.scene_type;
  }

  let tpl = picked.type;
  let confidence = picked.confidence;
  let unrecognized = false;

  if (!tpl) {
    const guessed = guessEnclosure(location);
    if (override?.allow_fallback === true) {
      tpl = buildFallbackTemplate(guessed);
      confidence = 'fallback';
      applied.allow_fallback = true;
      warnings.push(`场景类型「${location.name}」未收录，已按 allow_fallback 以「${guessed}」兜底；建议补充 SCENE_TYPES 模板`);
    } else {
      // 默认不默默错画成空房间：标为 needs_input，仍构造一份基于推测围合度的预览外壳供人工参考
      unrecognized = true;
      tpl = buildFallbackTemplate(guessed);
      confidence = 'unrecognized';
      warnings.push(`场景类型「${location.name}」未收录（推测围合度：${guessed}）；请通过 overrides.${location.id}.scene_type 指定模板（可选：${[...KNOWN_SCENE_TYPE_IDS].join('、')}），或设 allow_fallback: true 显式兜底`);
    }
  }

  const space = cloneSpace(tpl.space);
  const zoneIds = new Set(space.ground_zones.map(z => z.id));
  const defaultZoneId = space.ground_zones[0].id;

  /* --- 角色与座位配置 --- */
  const teachers = cast.filter(c => TEACHER_ROLE.test(c.role || ''));
  const sitters = cast.filter(c => !TEACHER_ROLE.test(c.role || ''));
  const seating = {
    enabled: false, unit_kind: 'desk', seat_kind: 'chair',
    seats_per_unit: 1, max_seats: MAX_SEATS,
    zone_id: defaultZoneId, facing: space.front_direction, slot_preset: 'indoor',
    ...(tpl.seating || {}),
  };
  if (override?.seats_per_unit !== undefined) {
    seating.seats_per_unit = override.seats_per_unit;
    applied.seats_per_unit = override.seats_per_unit;
  }
  const seatsPerUnit = seating.seats_per_unit;

  // 若模板定义了 default_units（如公园默认 1 张长椅）且未覆盖 seat_count，则按需不超出模板默认上线
  const inferredSeats = seating.default_units
    ? Math.min(seating.max_seats, Math.max(seating.default_units * seatsPerUnit, Math.min(sitters.length, seating.default_units * seatsPerUnit)))
    : sitters.length;
  const seatCount = override?.seat_count ?? inferredSeats;
  if (override?.seat_count !== undefined) applied.seat_count = override.seat_count;

  if (seating.enabled && seatCount > seating.max_seats) {
    errors.push(`座位数 ${seatCount} 超过本场景上限 ${seating.max_seats}；请下调 overrides.seat_count 或座位数`);
  }
  if (!seating.enabled && override?.seat_count !== undefined) {
    warnings.push(`场景「${tpl.id}」不生成座位家具，overrides.seat_count 已忽略`);
  }
  if (!seating.enabled && sitters.length && !tpl.seedGroundObjects.some(o => o.seat_unit)) {
    warnings.push(`场景「${tpl.id}」不生成座位家具，${sitters.length} 名在场角色未分配座位`);
  }
  if (seating.enabled && seatCount === 0) warnings.push('无在座角色，未生成座位家具');

  /* --- 道具分类（同时检查 visual_action 与 dialogues 中文/英文文本） --- */
  const plotText = beats.map(b => [
    b.visual_action || '',
    ...(Array.isArray(b.dialogues) ? b.dialogues.map(d => `${d.text_zh || ''} ${d.text_en || ''}`) : []),
  ].join(' ')).join('\n');

  const inScene = props.filter(p =>
    p.placement === 'in_scene' && (!p.location_id || p.location_id === location.id));
  const kept = [];
  const dropped = [];
  const stateCandidates = [];
  for (const prop of inScene) {
    const used = referencedIn(plotText, prop);
    if (!used) { dropped.push(prop); continue; }
    if (FURNITURE_LIKE.test(prop.name || '')) { stateCandidates.push(prop); continue; }
    kept.push(prop);
  }
  if (!beats.length) {
    warnings.push('未提供 story_beats，in_scene 道具已全部按装饰处理，可能误删剧情道具');
    dropped.push(...kept.splice(0), ...stateCandidates.splice(0));
  }
  if (dropped.length) {
    warnings.push(`以下 in_scene 道具未被剧情引用，已丢弃：${dropped.map(p => p.name).join('、')}`);
  }

  /* --- 边界元素（每面支持 1..max_objects，默认 1，放宽至 2 时校验位置不重叠） --- */
  const edgeMap = new Map(DIRECTIONS.map(d => [`edge:${d}`, []]));
  const edgeLimit = slot => Math.min(MAX_EDGE_OBJECTS, space.boundaries[slot.slice(5)]?.max_objects ?? 1);
  const posKey = obj => `${obj.edge_pos || 'center'}|${obj.elevation || 'mid'}`;

  const canPlaceOnEdge = (slot, obj) => {
    const err = validateKindSlot(obj.kind, slot, space.boundaries);
    if (err) return { ok: false, reason: err };
    const list = edgeMap.get(slot);
    if (list.length >= edgeLimit(slot)) return { ok: false, reason: 'full' };
    if (list.length > 0 && list.some(o => posKey(o) === posKey(obj))) {
      return { ok: false, reason: 'overlap' };
    }
    return { ok: true };
  };

  for (const seed of tpl.seedEdgeObjects) {
    const list = edgeMap.get(seed.slot);
    list.push({
      ...seed,
      count: seed.count ?? 1,
      edge_pos: seed.edge_pos || 'center',
      elevation: seed.elevation || 'mid',
      source: 'identity',
    });
  }

  const placeEdgeObject = (obj, { strictSlot = false } = {}) => {
    const candidate = {
      ...obj,
      edge_pos: obj.edge_pos || 'center',
      elevation: obj.elevation || 'mid',
    };
    const slotErr = validateKindSlot(candidate.kind, candidate.slot, space.boundaries);
    if (slotErr) {
      errors.push(`${candidate.id}：${slotErr}`);
      return false;
    }

    let target = candidate.slot;
    const check = canPlaceOnEdge(target, candidate);
    if (check.ok) {
      edgeMap.get(target).push({ ...candidate, slot: target });
      return true;
    }

    if (strictSlot) {
      if (check.reason === 'overlap') {
        errors.push(`${candidate.id} 在 ${target} 上与已有元素位置重叠（${posKey(candidate)}）；请调整 edge_pos 或 elevation`);
      } else {
        errors.push(`${target} 已达到元素上限（${edgeLimit(target)}），无法安置 ${candidate.id}`);
      }
      return false;
    }

    // 自动放置允许将门顺移到空实墙，或把新物体顺移到其它合法空边界
    const list = edgeMap.get(target);
    const movableDoor = list.find(o => o.kind === 'door' && o.source === 'identity');
    if (movableDoor && check.reason === 'full') {
      const freeForDoor = tpl.edgeOrder.find(s => s !== target && canPlaceOnEdge(s, movableDoor).ok);
      if (freeForDoor) {
        list.splice(list.indexOf(movableDoor), 1);
        movableDoor.slot = freeForDoor;
        if (/^door_/.test(movableDoor.id)) movableDoor.id = `door_${freeForDoor.split(':')[1]}`;
        edgeMap.get(freeForDoor).push(movableDoor);
        edgeMap.get(target).push({ ...candidate, slot: target });
        warnings.push(`门被 ${candidate.id} 挤到 ${freeForDoor}`);
        return true;
      }
    }

    const free = tpl.edgeOrder.find(s => canPlaceOnEdge(s, candidate).ok);
    if (!free) {
      errors.push(`没有可用边界槽可安置 ${candidate.id}`);
      return false;
    }
    warnings.push(`${candidate.id} 的偏好边界 ${target} 不可用，改放 ${free}`);
    edgeMap.get(free).push({ ...candidate, slot: free });
    return true;
  };

  /* --- 剧情道具分流：固定布景（墙面/固定落地设施）进入空场 objects[]，便携/小件进入 transient_props[] --- */
  const groundProps = [];
  const transientProps = [];
  for (const prop of kept) {
    const cls = classifyProp(prop, space);
    const explicitFixed = prop.baked_in_set ?? prop.is_fixed;
    const isFixedSet = explicitFixed !== undefined
      ? Boolean(explicitFixed)
      : (EDGE_SLOTS.has(cls.slot) || cls.kind !== 'prop');

    if (!isFixedSet) {
      transientProps.push({
        id: prop.id,
        name: prop.name || prop.id,
        appearance: (prop.appearance || prop.name || '').slice(0, 40),
        zone_id: defaultZoneId,
        ...(prop.needs_reference_image ? { needs_reference_image: true } : {}),
        reason: '非固定布景小件，不画入空场底图，交由下游关键帧按镜头合成',
      });
      continue;
    }

    const base = {
      id: `prop_${prop.id}`,
      kind: cls.kind,
      slot: cls.slot,
      count: 1,
      appearance: (prop.appearance || prop.name || '').slice(0, 40),
      source: `prop:${prop.id}`,
      ...(prop.needs_reference_image ? { needs_reference_image: true } : {}),
    };
    if (EDGE_SLOTS.has(cls.slot)) {
      placeEdgeObject({ ...base, edge_pos: cls.edge_pos, elevation: cls.elevation });
    } else {
      groundProps.push({
        ...base,
        label_name: prop.name,
        zone_id: defaultZoneId,
        position_tags: space.enclosure === 'enclosed'
          ? ['row2', 'center']
          : ['midground', 'center', 'along_path'],
      });
    }
  }

  /* --- 地面物体：模板固定家具 + 讲台 + 座位单元 + 地面剧情道具 --- */
  const groundObjects = tpl.seedGroundObjects.map(o => ({
    ...o,
    count: o.count ?? 1,
    zone_id: o.zone_id || defaultZoneId,
    position_tags: [...o.position_tags],
  }));

  if (tpl.hasPodium && teachers.length) {
    groundObjects.push({
      id: 'podium_1', kind: 'podium', slot: 'ground', zone_id: defaultZoneId, count: 1,
      facing: space.front_direction,
      appearance: '木色台面，保持空',
      position_tags: ['front', 'left', 'near_board'], source: 'furniture',
    });
  }

  const slotTable = seating.slot_preset === 'outdoor' ? OUTDOOR_SEAT_SLOTS : INDOOR_SEAT_SLOTS;
  const unitsNeeded = seating.enabled && seatCount > 0
    ? Math.ceil(seatCount / seatsPerUnit)
    : 0;
  if (unitsNeeded > slotTable.length) {
    errors.push(`座位布局槽不足：需要 ${unitsNeeded} 个座位单元，目前只有 ${slotTable.length} 个槽位`);
  }
  const generatedUnits = Math.min(unitsNeeded, slotTable.length);
  const unitAppearance = UNIT_APPEARANCE[seating.unit_kind] || '浅木色桌';
  const unitIdAt = i => `${seating.unit_kind}_${i + 1}`;

  for (let u = 0; u < generatedUnits; u++) {
    groundObjects.push({
      id: unitIdAt(u), kind: seating.unit_kind, slot: 'ground',
      zone_id: seating.zone_id || defaultZoneId,
      count: 1, capacity: seatsPerUnit, seat_unit: true,
      facing: seating.facing || space.front_direction,
      appearance: unitAppearance,
      position_tags: [...slotTable[u]], source: 'furniture',
    });
  }
  if (seating.enabled && seating.seat_kind) {
    const seatKind = seating.seat_kind;
    for (let i = 0; i < generatedUnits * seatsPerUnit; i++) {
      const unitIndex = Math.floor(i / seatsPerUnit);
      groundObjects.push({
        id: `${seatKind}_${i + 1}`, kind: seatKind, slot: 'ground',
        zone_id: seating.zone_id || defaultZoneId,
        count: 1,
        facing: seating.facing || space.front_direction,
        appearance: seatKind === 'chair' ? '配套木椅' : '配套座椅',
        position_tags: seatTags(slotTable[unitIndex], i % seatsPerUnit, seatsPerUnit),
        attached_to: unitIdAt(unitIndex),
        ...(seatsPerUnit > 1 ? { seat_index: (i % seatsPerUnit) + 1 } : {}),
        source: 'furniture',
      });
    }
  }
  const actualSeats = generatedUnits * seatsPerUnit;
  if (seating.enabled && actualSeats > seatCount) {
    warnings.push(`座位数 ${seatCount} 按每${KIND_LABELS[seating.unit_kind] || '单元'} ${seatsPerUnit} 人排布 → ${generatedUnits} 个单元共 ${actualSeats} 个座位，多出 ${actualSeats - seatCount} 个空位`);
  }

  for (const gp of groundProps) {
    const { label_name: _ignored, ...clean } = gp;
    groundObjects.push(clean);
  }

  /* --- 人工新增 --- */
  if (override?.add_objects) {
    const addedSeatUnits = [];
    for (const [i, item] of override.add_objects.entries()) {
      if (!item || typeof item !== 'object' || !KIND_CATALOG[item.kind] || !isText(item.slot)) continue;
      if (KIND_CATALOG[item.kind].decorative) continue;
      const isEdge = EDGE_SLOTS.has(item.slot);
      if (!isEdge && (!Array.isArray(item.position_tags) || !item.position_tags.length)) continue;

      if (isEdge) {
        const obj = {
          id: item.id || `override_${i + 1}`,
          kind: item.kind,
          slot: item.slot,
          count: item.count ?? 1,
          edge_pos: item.edge_pos || 'center',
          elevation: item.elevation || 'mid',
          ...(isText(item.appearance) ? { appearance: item.appearance } : {}),
          source: 'override',
        };
        placeEdgeObject(obj, { strictSlot: true });
      } else {
        const zone = item.zone_id || defaultZoneId;
        if (!zoneIds.has(zone)) {
          errors.push(`overrides.${location.id}.add_objects[${i}].zone_id「${zone}」不在本场景地面分区内（可选：${[...zoneIds].join('、')}）`);
          continue;
        }
        const isSeatUnit = Boolean(KIND_CATALOG[item.kind].seatUnit);
        const obj = {
          id: item.id || `override_${i + 1}`,
          kind: item.kind,
          slot: 'ground',
          zone_id: zone,
          count: item.count ?? 1,
          ...(isText(item.facing) ? { facing: item.facing } : {}),
          ...(isText(item.appearance) ? { appearance: item.appearance } : {}),
          position_tags: [...item.position_tags],
          ...(isSeatUnit ? { capacity: item.capacity ?? 1, seat_unit: true } : {}),
          source: 'override',
        };
        groundObjects.push(obj);
        if (isSeatUnit) addedSeatUnits.push(obj);
      }
    }
    if (seating.seat_kind && addedSeatUnits.length) {
      let chairSeq = groundObjects.filter(o => o.kind === seating.seat_kind).length;
      for (const unit of addedSeatUnits) {
        const cap = unit.capacity ?? 1;
        for (let k = 0; k < cap; k++) {
          chairSeq += 1;
          groundObjects.push({
            id: `${seating.seat_kind}_${chairSeq}`, kind: seating.seat_kind,
            slot: 'ground', zone_id: unit.zone_id, count: 1,
            ...(unit.facing ? { facing: unit.facing } : {}),
            appearance: seating.seat_kind === 'chair' ? '配套木椅' : '配套座椅',
            position_tags: seatTags(unit.position_tags, k, cap),
            attached_to: unit.id,
            ...(cap > 1 ? { seat_index: k + 1 } : {}),
            source: 'furniture',
          });
        }
      }
    }
    applied.add_objects = override.add_objects.length;
  }

  /* --- 删除 --- */
  if (override?.remove_objects) {
    const ids = new Set(override.remove_objects);
    for (const id of ids) {
      let removed = false;
      for (const list of edgeMap.values()) {
        const idx = list.findIndex(o => o.id === id);
        if (idx >= 0) { list.splice(idx, 1); removed = true; break; }
      }
      if (!removed) {
        const idx = groundObjects.findIndex(o => o.id === id);
        if (idx >= 0) { groundObjects.splice(idx, 1); removed = true; }
      }
      if (!removed) errors.push(`remove_objects 引用了不存在的 id：${id}`);
    }
    applied.remove_objects = [...ids];
  }

  /* --- 移动边界元素 --- */
  if (override?.move_edge_element) {
    const { object_id, slot, edge_pos, elevation } = override.move_edge_element;
    let foundFrom = null;
    let foundObj = null;
    for (const [s, list] of edgeMap.entries()) {
      const hit = list.find(o => o.id === object_id);
      if (hit) { foundFrom = s; foundObj = hit; break; }
    }
    if (!foundObj) {
      errors.push(`move_edge_element 的 object_id 不存在或不在边界上：${object_id}`);
    } else {
      const nextObj = {
        ...foundObj,
        slot,
        edge_pos: edge_pos || foundObj.edge_pos || 'center',
        elevation: elevation || foundObj.elevation || 'mid',
      };
      const slotErr = validateKindSlot(nextObj.kind, slot, space.boundaries);
      if (slotErr) {
        errors.push(`move_edge_element：${slotErr}`);
      } else {
        const targetList = edgeMap.get(slot);
        const others = slot === foundFrom ? targetList.filter(o => o.id !== object_id) : targetList;
        if (others.length >= edgeLimit(slot)) {
          errors.push(`move_edge_element 的目标边界 ${slot} 已达到元素上限（${edgeLimit(slot)}）`);
        } else if (others.some(o => posKey(o) === posKey(nextObj))) {
          errors.push(`move_edge_element 在 ${slot} 上与已有元素位置重叠（${posKey(nextObj)}）`);
        } else {
          const fromList = edgeMap.get(foundFrom);
          fromList.splice(fromList.indexOf(foundObj), 1);
          targetList.push(nextObj);
          applied.move_edge_element = { object_id, from: foundFrom, to: slot };
        }
      }
    }
  }

  /* --- 座位派生 --- */
  const seatUnits = groundObjects.filter(o => o.seat_unit === true);
  const chairs = seating.seat_kind
    ? groundObjects.filter(o => o.kind === seating.seat_kind && o.attached_to)
    : [];
  const seats = [];
  for (const unit of seatUnits) {
    const capacity = unit.capacity ?? 1;
    // 只有依赖独立椅子的座位单元（如 desk/table）才校验椅子；bench/sofa 直接坐人
    const needsChair = Boolean(seating.seat_kind) && (unit.kind === 'desk' || unit.kind === 'table');
    for (let k = 0; k < capacity; k++) {
      const chair = needsChair
        ? chairs.find(c => c.attached_to === unit.id && (c.seat_index ?? 1) === k + 1)
        : null;
      if (needsChair && !chair) {
        warnings.push(`座位单元 ${unit.id} 的第 ${k + 1} 个座位缺少${KIND_LABELS[seating.seat_kind] || '座椅'}`);
      }
      seats.push({
        seat_id: `seat_${seats.length + 1}`,
        unit_id: unit.id,
        desk_id: unit.id, // 保留旧字段名便于过渡
        ...(chair ? { chair_id: chair.id } : {}),
        ...(capacity > 1 ? { seat_index: k + 1 } : {}),
        zone_id: unit.zone_id,
        position_tags: seatTags(unit.position_tags, k, capacity),
      });
    }
  }
  const seenSeatKeys = new Set();
  for (const seat of seats) {
    const key = `${seat.zone_id}|${seat.position_tags.join('|')}`;
    if (seenSeatKeys.has(key)) errors.push(`两个座位的 position_tags 完全相同：${key}`);
    seenSeatKeys.add(key);
  }

  /* --- 状态道具（家具类剧情道具映射到已有家具，保留原始 appearance 语义） --- */
  const CARRIER_HINTS = [
    { re: /靠窗|窗边|窗旁/, tag: 'near_window' },
    { re: /后排|最后|后面/, tags: ['row2', 'row3', 'back'] },
    { re: /前排|最前|前面/, tags: ['row1', 'front'] },
    { re: /靠门|门边/, tag: 'near_door' },
    { re: /靠黑板|讲台旁/, tag: 'near_board' },
    { re: /长椅|长凳|bench/i, kind: 'bench' },
    { re: /沙发|sofa/i, kind: 'sofa' },
  ];
  const pickCarrier = (name) => {
    for (const hint of CARRIER_HINTS) {
      if (!hint.re.test(name)) continue;
      if (hint.kind) {
        const hit = groundObjects.find(o => o.kind === hint.kind);
        if (hit) return hit;
      } else {
        const tags = hint.tags || [hint.tag];
        const hit = seatUnits.find(d => tags.some(t => d.position_tags.includes(t)));
        if (hit) return hit;
      }
    }
    return seatUnits[0] || groundObjects.find(o => o.kind === 'table' || o.kind === 'bench');
  };
  const stateProps = [];
  for (const prop of stateCandidates) {
    const target = pickCarrier(prop.name || '');
    if (!target) {
      warnings.push(`道具「${prop.name}」需要家具承载，但本场景没有对应家具，已丢弃`);
      continue;
    }
    const stateDesc = isText(prop.appearance)
      ? `${prop.name}：${prop.appearance.slice(0, 40)}`
      : `${prop.name}（无人使用时为空置状态）`;
    stateProps.push({
      id: prop.id,
      expressed_by: target.id,
      state: stateDesc,
    });
  }

  /* --- 配色 --- */
  let palette = [...tpl.palette];
  if (override?.palette) {
    const allowed = new Set(tpl.palette);
    const illegal = override.palette.filter(c => !allowed.has(c));
    if (illegal.length) errors.push(`overrides.palette 含非本场景配色：${illegal.join('、')}`);
    else { palette = [...override.palette]; applied.palette = palette.length; }
  }

  /* --- 汇总与 allowed_terms 自动派生 --- */
  const edgeObjects = [...edgeMap.values()].flat();
  const bounds = { ...(TEMPLATE_BOUNDS[tpl.id] || DEFAULT_BOUNDS) };
  const objects = [...edgeObjects, ...groundObjects]
    .map(o => ({ ...o }))
    .sort((a, b) => a.id.localeCompare(b.id));
  attachGeometry(objects, space, bounds);

  const forbidden = [...new Set([
    ...tpl.ban,
    ...dropped.map(p => p.name),
    ...(override?.extra_forbidden || []),
  ])];
  if (override?.extra_forbidden) applied.extra_forbidden = override.extra_forbidden.length;

  const boundaryTerms = DIRECTIONS
    .map(d => BOUNDARY_LABELS[space.boundaries[d]?.kind])
    .filter(Boolean);
  const overheadTerm = OVERHEAD_LABELS[space.overhead?.kind];
  const zoneTerms = space.ground_zones.map(z => z.label).filter(isText);
  const propNames = [...groundProps.map(p => p.label_name), ...transientProps.map(p => p.name)].filter(isText);

  const allowedTerms = [...new Set([
    ...objects.filter(o => o.kind !== 'prop').map(o => KIND_LABELS[o.kind]).filter(Boolean),
    ...propNames,
    ...boundaryTerms,
    ...zoneTerms,
    ...(overheadTerm ? [overheadTerm] : []),
  ])];
  const overlap = allowedTerms.filter(t => forbidden.includes(t));
  if (overlap.length) warnings.push(`allowed_terms 与禁止项存在重叠：${overlap.join('、')}`);

  return {
    unrecognized,
    insufficient: !unrecognized && seating.enabled && cast.length === 0 && inScene.length === 0
      && override?.seat_count === undefined && !seating.default_units,
    layout: {
      location_id: location.id,
      name: location.name,
      type: tpl.id,
      type_confidence: confidence,
      complexity: {
        mode: 'minimal_items',
        surface_style: 'clean_soft_lighting',
        edge_object_count: edgeObjects.length,
        ground_object_count: groundObjects.length,
      },
      space: { ...space, bounds },
      identity_tokens: [...tpl.identity],
      palette,
      lighting: {
        time_of_day: location.time_of_day || '',
        direction: tpl.lighting.direction,
        quality: tpl.lighting.quality,
      },
      camera: { ...tpl.camera, note: '仅作为下游默认参考，不是机位决定' },
      objects,
      seats,
      state_props: stateProps,
      transient_props: transientProps,
      forbidden_elements: forbidden,
      allowed_terms: allowedTerms,
      evidence: {
        type_match_rule: `matched_by=${picked.matched_by} → ${tpl.id}（${confidence}）`,
        seat_count_rule: seatCount === 0
          ? '无在座角色 → 不生成座位家具'
          : seating.enabled
            ? `在场角色 ${sitters.length} 人${override?.seat_count !== undefined ? `（人工覆盖为 ${seatCount}）` : ''} → 每${KIND_LABELS[seating.unit_kind] || '单元'} ${seatsPerUnit} 人 × ${generatedUnits} = ${seats.length} 个座位`
            : `场景「${tpl.id}」不生成座位家具`,
        cast_rule: `${castRule} → 在场 ${cast.length} 人`,
        prop_relevance: Object.fromEntries([
          ...kept.filter(p => !transientProps.some(t => t.id === p.id)).map(p => [p.id, 'story_beats 引用（固定布景）']),
          ...transientProps.map(p => [p.id, 'story_beats 引用（临时道具，不入空场底图）']),
          ...stateCandidates.map(p => [p.id, 'story_beats 引用（家具状态）']),
        ]),
        ignored_fields: ['locations[].visual_detail'],
        applied_overrides: applied,
      },
      warnings,
    },
    errors,
    style,
  };
}

/* ------------------------------- 主入口 ------------------------------- */

export function deriveSceneLayout(input) {
  const errors = [];
  const warnings = [];

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fail(['输入必须是对象']);
  }
  if (input.schema_version !== undefined && input.schema_version !== SCHEMA_VERSION) {
    errors.push(`schema_version 应为 ${SCHEMA_VERSION}，收到 ${input.schema_version}`);
  }
  const outline = input.outline;
  if (!outline || typeof outline !== 'object') {
    return fail(['缺少 outline（需要大纲节点的完整输出）']);
  }

  const locations = listOf(outline.locations);
  if (!locations.length) return fail(['outline.locations 至少需要一个地点']);

  const characters = listOf(outline.characters);
  const props = listOf(outline.props);
  const beats = listOf(outline.story_beats);
  const visualStyle = outline.direction?.visual_style || {};

  const knownIds = new Set(locations.map(l => l.id));
  const knownCharacterIds = new Set(characters.map(c => c.id));
  const { byLocation, errors: overrideErrors } = normalizeOverrides(input.overrides, knownIds, knownCharacterIds);
  errors.push(...overrideErrors);

  const wanted = Array.isArray(input.location_ids) && input.location_ids.length
    ? locations.filter(l => input.location_ids.includes(l.id))
    : locations;
  if (!wanted.length) errors.push('location_ids 没有匹配到任何地点');

  /* --- 在场角色解析 --- */
  const primaryLocation = wanted.find(l => l.is_primary === true) || wanted[0] || null;
  const charBindings = new Map();
  let boundCount = 0;
  for (const c of characters) {
    const ids = [];
    if (isText(c.location_id)) ids.push(c.location_id);
    if (Array.isArray(c.location_ids)) for (const id of c.location_ids) if (isText(id)) ids.push(id);
    if (ids.length) boundCount += 1;
    charBindings.set(c.id, ids);
  }
  const anyBound = boundCount > 0;
  for (const [id, ids] of charBindings) {
    for (const locId of ids) {
      if (!knownIds.has(locId)) warnings.push(`角色「${id}」绑定了不存在的地点「${locId}」`);
    }
  }
  const unboundNames = characters.filter(c => !(charBindings.get(c.id) || []).length).map(c => c.name || c.id);
  if (primaryLocation && wanted.length > 1 && !anyBound) {
    warnings.push(`角色未声明地点归属，已全部归入主地点「${primaryLocation.name}」；其它地点按 0 角色处理（可在 characters[].location_id 或 overrides.cast_ids 指定）`);
  } else if (primaryLocation && anyBound && unboundNames.length) {
    warnings.push(`以下角色未声明地点归属，已归入主地点「${primaryLocation.name}」：${unboundNames.join('、')}`);
  }

  const castFor = (location, override) => {
    if (override?.cast_ids) {
      const set = new Set(override.cast_ids);
      return { cast: characters.filter(c => set.has(c.id)), rule: 'overrides.cast_ids 指定' };
    }
    if (anyBound) {
      const cast = characters.filter(c => {
        const ids = charBindings.get(c.id) || [];
        return ids.length ? ids.includes(location.id) : location.id === primaryLocation?.id;
      });
      return { cast, rule: 'characters[].location_id 绑定' };
    }
    if (wanted.length === 1) return { cast: characters, rule: '单一地点 → 全部角色' };
    return {
      cast: location.id === primaryLocation?.id ? characters : [],
      rule: '未声明归属 → 归入主地点',
    };
  };

  const style = {
    label: visualStyle.label || '',
    details: visualStyle.details || '',
    palette: [],
  };

  const built = [];
  const allErrors = [];
  const insufficientLocations = [];
  const unrecognizedLocations = [];
  for (const location of wanted) {
    const { cast, rule } = castFor(location, byLocation[location.id]);
    const result = buildLocation({
      location, cast, castRule: rule, props, beats, style,
      override: byLocation[location.id],
    });
    built.push(result.layout);
    allErrors.push(...result.errors);
    if (result.unrecognized) unrecognizedLocations.push(location);
    if (result.insufficient) insufficientLocations.push(location.id);
    warnings.push(...result.layout.warnings);
  }

  const seen = new Set();
  for (const loc of built) {
    for (const color of loc.palette) {
      if (seen.has(color)) continue;
      seen.add(color);
      style.palette.push(color);
    }
  }

  errors.push(...allErrors);

  let status = 'ready';
  if (errors.length) {
    status = 'invalid_input';
  } else if (unrecognizedLocations.length || insufficientLocations.length) {
    status = 'needs_input';
    if (unrecognizedLocations.length) {
      const desc = unrecognizedLocations
        .map(l => `「${l.name}」(${l.id}，推测 ${guessEnclosure(l)})`)
        .join('、');
      errors.push(`地点 ${desc} 未命中内置模板，请通过 overrides.<loc>.scene_type 指定模板（可选：${[...KNOWN_SCENE_TYPE_IDS].join('、')}）或设 allow_fallback: true`);
    }
    if (insufficientLocations.length) {
      errors.push(`地点 ${insufficientLocations.join('、')} 既无角色也无道具，无法判断规模，请补充或指定 seat_count`);
    }
  }

  return {
    schema_version: SCHEMA_VERSION,
    status,
    source: {
      outline_title: outline.meta?.title_zh || '',
      session_id: input.session_id || '',
    },
    style,
    locations: status === 'invalid_input' ? [] : built,
    errors,
    warnings: [...new Set(warnings)],
  };

  function fail(messages) {
    return {
      schema_version: SCHEMA_VERSION,
      status: 'invalid_input',
      source: { outline_title: outline?.meta?.title_zh || '', session_id: input?.session_id || '' },
      style: { label: '', details: '', palette: [] },
      locations: [],
      errors: messages,
      warnings: [],
    };
  }
}

export default deriveSceneLayout;
