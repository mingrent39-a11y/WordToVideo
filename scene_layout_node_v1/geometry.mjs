/**
 * 场景清单 → 四机位逐件判定（确定性，无模型调用）
 *
 * 输入是 scene_library manifest（由 scene_layout 的逐件 geometry 翻译而来）。
 * 对每个机位算出：物体是否可见、落在画面左/中/右、正面朝向镜头还是背对、由近到远次序。
 * 缺 geometry 或 bounds 的旧 manifest 返回 null，由调用方回退到旧文案。
 */
const COMPASS = ['north', 'east', 'south', 'west'];
const DIR_VEC = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };

const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const unit = vec => {
  const len = Math.hypot(vec[0], vec[1]) || 1;
  return [vec[0] / len, vec[1] / len];
};
const hfovDeg = lens => (2 * Math.atan(18 / lens) * 180) / Math.PI;

function resolveCompass(frontDir = 'north') {
  const i = Math.max(0, COMPASS.indexOf(frontDir));
  return {
    front: COMPASS[i],
    right: COMPASS[(i + 1) % 4],
    back: COMPASS[(i + 2) % 4],
    left: COMPASS[(i + 3) % 4],
  };
}

function cameraPose(view, compass, bounds) {
  const insetX = bounds.width_m * 0.04;
  const insetZ = bounds.depth_m * 0.04;
  if (view === 'front') return { pos: [0, bounds.depth_m / 2 - insetZ], look: compass.front };
  if (view === 'back') return { pos: [0, -bounds.depth_m / 2 + insetZ], look: compass.back };
  if (view === 'left') return { pos: [bounds.width_m / 2 - insetX, 0], look: compass.left };
  return { pos: [-bounds.width_m / 2 + insetX, 0], look: compass.right };
}

function project(item, pose, bounds) {
  const f = unit(DIR_VEC[pose.look]);
  const r = [-f[1], f[0]];
  const delta = [item.geometry.x_m - pose.pos[0], item.geometry.z_m - pose.pos[1]];
  const forward = dot(delta, f);
  const lateral = dot(delta, r);
  const half = Math.tan((hfovDeg(bounds.lens) * Math.PI) / 360) * Math.max(forward, 0.001);
  const margin = (item.geometry.width_m || 0.8) * 0.5;
  // 定性标签推出的坐标偏粗，视锥边缘外放 1.5 倍仍视为可见（可能只露出一部分）
  const visible = forward > 0.8 && Math.abs(lateral) - margin <= half * 1.5;
  if (!visible) {
    return { ...item, visible: false, reason: forward <= 0.8 ? 'behind' : 'fov', forward, lateral };
  }
  const centerBand = Math.max(0.7, forward * 0.1);
  const side = Math.abs(lateral) < centerBand ? 'center' : lateral > 0 ? 'right' : 'left';
  let facing = null;
  if (item.facingVec) {
    const d = dot(item.facingVec, f);
    facing = d < -0.6 ? 'toward' : d > 0.6 ? 'away' : 'side';
  }
  return { ...item, visible: true, side, facing, edge: Math.abs(lateral) > half, forward, lateral };
}

/**
 * @param {object} manifest - scene_library manifest
 * @returns {null | { compass, bounds, cells: Array<{view, look, visible, out}> }}
 */
export function analyzeManifest(manifest) {
  const space = manifest?.space;
  const bounds = space?.bounds;
  if (!bounds || !Number.isFinite(bounds.width_m) || !Number.isFinite(bounds.depth_m)) return null;
  const furniture = (manifest.furniture || []).filter(
    f => Array.isArray(f.items) && f.items.length && f.items.every(i => i.geometry),
  );
  if (!furniture.length) return null;

  const lens = Number.parseFloat(manifest.camera?.lens) || 24;
  const cameraBounds = { ...bounds, lens };
  const compass = resolveCompass(space.front_direction);
  const items = furniture.flatMap(f => f.items.map(i => ({
    id: i.id,
    kind: i.kind,
    label: i.label || f.type || i.kind,
    count: i.count ?? 1,
    geometry: i.geometry,
    facingVec: i.facing ? unit(DIR_VEC[i.facing]) : null,
  })));

  const cells = ['front', 'left', 'right', 'back'].map(view => {
    const pose = cameraPose(view, compass, cameraBounds);
    const projected = items.map(item => project(item, pose, cameraBounds));
    return {
      view,
      look: pose.look,
      visible: projected.filter(i => i.visible).sort((a, b) => a.forward - b.forward),
      out: projected.filter(i => !i.visible),
    };
  });

  return { compass, bounds: cameraBounds, cells };
}
