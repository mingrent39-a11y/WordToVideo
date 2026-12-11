/**
 * 可执行机位规格（camera spec v2）
 *
 * 取代原来的纯散文 opening_camera.angle：
 * 机位用室内坐标 + 朝向角 + 俯仰 + 视场描述，角度文字与参考视角 ID 全部由数值派生，
 * 因此不会再出现"字段写朝西、构图要窗在右侧"这类自相矛盾。
 *
 * 坐标系（右手，单位米，以输入 room 为准；ROOM 仅作缺省参考，不代表具体场景）：
 *   x: 0 → width（向东），y: 0 → length（向北），z: 地面向上
 *   朝向 yaw：0 = 正北，90 = 正东，180 = 正南，270 = 正西，允许 -180..180。
 */

export const ROOM = { width_m: 8, length_m: 10, height_m: 3.2 };

export const SHOT_SIZE_FOV = {
  '大远景': 74, '远景': 66, '全景': 62, '中全景': 52,
  '中景': 42, '中近景': 32, '近景': 26, '特写': 18,
};

const VIEW_BY_QUADRANT = [
  { from: 315, to: 360, id: 'front', label: '朝北' },    // 北墙：黑板
  { from: 0, to: 45, id: 'front', label: '朝北' },
  { from: 45, to: 135, id: 'right', label: '朝东' },     // 东墙：窗
  { from: 135, to: 225, id: 'back', label: '朝南' },     // 南墙：板报
  { from: 225, to: 315, id: 'left', label: '朝西' },     // 西墙：地图/门
];

const wrap = deg => ((deg % 360) + 540) % 360 - 180;
const norm360 = deg => ((deg % 360) + 360) % 360;
const round1 = n => Math.round(n * 10) / 10;

const quadrantOf = deg => VIEW_BY_QUADRANT.find(q => deg >= q.from && deg < q.to)
  || VIEW_BY_QUADRANT[1];

/** 由朝向角推出主参考视角；视场较宽时再补一个相邻墙作为辅参考。 */
export function viewForYaw(yaw, fov = 42) {
  const d = norm360(Number(yaw));
  const hit = quadrantOf(d);
  let support = null;
  if (fov >= 60) {
    const l = quadrantOf(norm360(d - 45));
    const r = quadrantOf(norm360(d + 45));
    if (l.id !== hit.id) support = { id: l.id, side: 'left' };
    else if (r.id !== hit.id) support = { id: r.id, side: 'right' };
  }
  return { primary: hit.id, directionLabel: hit.label, support };
}

/** 朝向角 → 中文方位（0=正北，顺时针）。 */
export function describeYaw(yaw) {
  const d = norm360(Number(yaw));
  const r = Math.round(d * 10) / 10;
  if (r === 0) return '正北';
  if (r === 90) return '正东';
  if (r === 180) return '正南';
  if (r === 270) return '正西';
  if (r < 90) return `北偏东 ${r}°`;
  if (r < 180) return `东偏南 ${round1(r - 90)}°`;
  if (r < 270) return `南偏西 ${round1(r - 180)}°`;
  return `西偏北 ${round1(360 - r)}°`;
}

/** 把坐标翻译成人能读的机位描述。 */
export function describePlacement(pos, yaw, { pitch = 0, room = ROOM } = {}) {
  const { x, y, z } = pos;
  const fromW = round1(x);
  const fromE = round1(room.width_m - x);
  const fromS = round1(y);
  const fromN = round1(room.length_m - y);
  const parts = [];
  parts.push(fromS <= fromN ? `距南墙 ${fromS} m` : `距北墙 ${fromN} m`);
  parts.push(fromW <= fromE ? `距西墙 ${fromW} m` : `距东墙 ${fromE} m`);
  const tilt = Math.abs(pitch) < 1 ? '平视'
    : pitch < 0 ? `俯拍 ${round1(-pitch)}°` : `仰拍 ${round1(pitch)}°`;
  return `机位${parts.join('、')}，视高 ${round1(z)} m，镜头${describeYaw(yaw)}，${tilt}`;
}

/** 组装一条完整 opening_camera；angle / reference_view_id 由数值派生，不接受手写。 */
export function makeCamera({
  location_id, shot_size, position, yaw_deg, pitch_deg = 0, fov_deg,
  empty_composition, shot_index = null, room = ROOM,
}) {
  const issues = [];
  const fov = fov_deg ?? SHOT_SIZE_FOV[shot_size];
  if (!Number.isFinite(fov)) issues.push(`shot_size「${shot_size}」没有对应的视场角，请显式给 fov_deg`);
  const view = viewForYaw(yaw_deg, fov ?? 42);
  const camera = {
    location_id,
    shot_size,
    position: { x: round1(position.x), y: round1(position.y), z: round1(position.z) },
    yaw_deg: round1(wrap(yaw_deg)),
    pitch_deg: round1(pitch_deg),
    fov_deg: round1(fov ?? 42),
    reference_view_id: `${location_id ? `${location_id}-` : ''}${view.primary}`,
    empty_composition,
    angle: describePlacement(position, yaw_deg, { pitch: pitch_deg, room }),
  };
  if (shot_index !== null) camera.shot_index = shot_index;
  return { camera, issues, derived: view };
}

const DEFAULT_VIEW_LABELS = { front: '朝北', back: '朝南', left: '朝西', right: '朝东' };

/**
 * 校验机位规格：数值完整、视场与景别一致、构图是否混入人物。
 *
 * room 为 null 时跳过房间边界（户外/非教室场景没有统一米制尺寸），
 * 但仍校验数值完整性和视场与景别的一致性。
 * landmarks 为数据驱动的场景地标规则（不再硬编码黑板/板报），例如：
 *   [{ label: '黑板', patterns: [/黑板|讲台/], forbid_views: ['back'] }]
 */
export function checkCameraSpec(camera, { room = null, characterNames = [], landmarks = [] } = {}) {
  const issues = [];
  if (!camera || typeof camera !== 'object') return ['opening_camera 必须是对象'];
  const { position, yaw_deg, pitch_deg, fov_deg, shot_size } = camera;

  if (!position || !['x', 'y', 'z'].every(k => Number.isFinite(position[k]))) {
    issues.push('opening_camera.position 需要数值 x / y / z（米）');
  } else if (room) {
    const { x, y } = position;
    if (x < 0.4 || x > room.width_m - 0.4) issues.push(`position.x（${x}）需要在 0.4–${room.width_m - 0.4} m`);
    if (y < 0.4 || y > room.length_m - 0.4) issues.push(`position.y（${y}）需要在 0.4–${room.length_m - 0.4} m`);
  }
  if (!Number.isFinite(yaw_deg) || yaw_deg < -180 || yaw_deg > 180) issues.push('yaw_deg 需要在 -180–180');
  if (!Number.isFinite(pitch_deg) || pitch_deg < -20 || pitch_deg > 20) issues.push('pitch_deg 需要在 -20–20');
  if (!Number.isFinite(fov_deg) || fov_deg < 15 || fov_deg > 80) issues.push('fov_deg 需要在 15–80');
  if (!Object.hasOwn(SHOT_SIZE_FOV, String(shot_size))) issues.push(`shot_size「${shot_size}」不是受支持的景别`);
  else if (Number.isFinite(fov_deg) && Math.abs(SHOT_SIZE_FOV[shot_size] - fov_deg) > 12) {
    issues.push(`shot_size「${shot_size}」与 fov_deg ${fov_deg} 不匹配（应约 ${SHOT_SIZE_FOV[shot_size]}）`);
  }

  const composition = camera.empty_composition ?? camera.composition;
  if (typeof composition !== 'string' || !composition.trim()) {
    issues.push('empty_composition（或兼容 composition）必须是非空字符串（只写空间与留白，不写人物）');
  } else {
    if (characterNames.length) {
      const hit = characterNames.find(name => composition.includes(name));
      if (hit) issues.push(`empty_composition 不应写人物（出现「${hit}」），人物属于 first_frame`);
    }
    if (Number.isFinite(yaw_deg)) {
      const v = viewForYaw(yaw_deg, fov_deg).primary;
      for (const rule of landmarks) {
        const patterns = Array.isArray(rule.patterns) ? rule.patterns : [rule.patterns];
        const matched = patterns.some(p => (p instanceof RegExp ? p.test(composition) : composition.includes(p)));
        if (!matched) continue;
        const forbid = Array.isArray(rule.forbid_views) ? rule.forbid_views : [];
        if (forbid.includes(v)) {
          issues.push(`构图写到${rule.label || '该地标'}，但机位朝向${DEFAULT_VIEW_LABELS[v]}，二者矛盾`);
        }
      }
    }
  }
  return issues;
}

/**
 * 机位克制检查（一致性优先，不鼓励为每镜换角度）。
 * 输入可以是 opening_camera 数组，也可以是带 opening_camera / transition_to_next 的镜头数组。
 * 只给告警，不阻断。
 */
const coverageHeightTier = z => (!Number.isFinite(z) ? 'unknown' : z < 1.0 ? 'low' : z < 1.45 ? 'seated' : 'standing');
const coverageFamily = camera => {
  const view = viewForYaw(camera.yaw_deg ?? 0, camera.fov_deg);
  return `${camera.location_id ?? 'loc'}|${view.primary}|${coverageHeightTier(camera.position?.z)}`;
};

export function checkCoverage(shotsOrCameras, { maxFamilies = 4 } = {}) {
  const items = (shotsOrCameras || [])
    .map(item => ({ camera: item?.opening_camera ?? item, transition: item?.transition_to_next }))
    .filter(item => item.camera && Number.isFinite(item.camera.yaw_deg));
  const warnings = [];
  if (!items.length) return warnings;

  const families = items.map(({ camera }) => coverageFamily(camera));
  const unique = new Set(families);
  if (unique.size > maxFamilies) {
    warnings.push(`本场用了 ${unique.size} 个机位族（建议 ≤${maxFamilies}）：碎片化换机位会成倍增加底图与链帧成本`);
  }
  for (let i = 0; i + 1 < items.length; i++) {
    if (families[i] === families[i + 1] && items[i].transition && items[i].transition !== 'continuous') {
      warnings.push(`镜头 ${i + 1} 与 ${i + 2} 同机位族却标了 ${items[i].transition}：可改为 continuous 省一张底图并消除跳点`);
    }
  }
  return warnings;
}

