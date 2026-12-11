import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { probeImageDimensions } from '../art_asset_node_v1/crop_grid.mjs';
import { loadAtlasIndex, resolveAtlasPath } from '../scene_atlas_v1/node.mjs';
import { checkSceneViews } from '../storyboard_node_v1/opening-camera.mjs';

const exec = promisify(execFile);
const scales = { 大远景: 1, 远景: 1, 全景: 1, 中全景: 0.88, 中景: 0.76, 中近景: 0.64, 近景: 0.55, 特写: 0.45 };
const directions = { front: 0, right: 90, back: 180, left: -90 };
const localImage = /\.(png|jpe?g|webp)$/i;
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

export async function loadCameraFraming() {
  const { entries } = await loadAtlasIndex();
  const profiles = new Map();
  for (const entry of entries) {
    if (entry.status !== 'ready' || !entry.framing_aliases) continue;
    for (const [direction, view] of Object.entries(entry.views)) {
      profiles.set(resolveAtlasPath(view.image), {
        direction: directions[direction],
        aliases: entry.framing_aliases,
        anchors: view.framing_anchors || {},
        seats: entry.framing_seats,
        faces: view.framing_faces,
      });
    }
  }
  return profiles;
}

function planView(input, profiles) {
  const { opening_camera: camera, first_frame: frame } = input.storyboard_shot || {};
  const location = camera?.location_id;
  const views = input.scene_views_by_location?.[location];
  const issues = checkSceneViews(views);
  if (issues.length) throw new Error(location ? `${location}：${issues.join('；')}` : '分镜缺少开场地点 location_id');
  const files = views.map(view => view.image?.trim());
  if (!files.every(file => file && localImage.test(file) && !/^[a-z]+:\/\//i.test(file))
      || new Set(files.map(file => resolve(file))).size !== views.length) {
    throw new Error('当前地点需要四张不同的本地 PNG、JPEG 或 WebP 场景图');
  }
  const candidates = views.map((view, index) => {
    const image = resolve(files[index]);
    const profile = profiles.get(image);
    const direction = profile?.direction ?? directions[view.id.trim().split('-').at(-1)];
    return { id: view.id.trim(), angle: view.angle, image, profile, direction };
  });
  const requested = camera.reference_view_id?.trim();
  const yaw = camera.yaw_deg;
  const pickedByAngle = candidates.find(view => view.angle.trim() === camera.angle?.trim());
  const preferred = candidates.find(view => view.id === requested) ?? pickedByAngle;
  const targetYaw = Number.isFinite(yaw) ? yaw : preferred?.direction;
  if (!preferred && (!Number.isFinite(targetYaw) || !candidates.some(view => Number.isFinite(view.direction)))) {
    throw new Error('请在分镜中指定当前四视图之一作为 reference_view_id');
  }
  const distance = direction => Number.isFinite(targetYaw) && Number.isFinite(direction)
    ? Math.abs((((direction - targetYaw) % 360) + 540) % 360 - 180)
    : 360;
  candidates.sort((a, b) => Number(b === preferred) - Number(a === preferred)
    || distance(a.direction) - distance(b.direction));

  const described = [camera.empty_composition ?? camera.composition, frame?.frame_layout].filter(Boolean).join('\n');
  const aliases = candidates.find(view => view.profile)?.profile.aliases || {};
  const explicit = camera.required_anchors;
  const scale = camera.crop_scale;
  if (scale !== undefined && (!Number.isFinite(scale) || scale <= 0 || scale > 1)) {
    throw new Error('crop_scale 必须是大于 0 且不超过 1 的原图取景比例');
  }
  if (explicit !== undefined && (!Array.isArray(explicit) || explicit.some(id => typeof id !== 'string' || !id.trim()))) {
    throw new Error('required_anchors 必须是地标 ID 数组');
  }
  const target = input.seat_target;
  if (!input.lock_reference_view && explicit === undefined && target) {
    const matching = candidates.filter(view => {
      const seat = view.profile?.seats?.[target.seatId];
      return view.profile?.faces && seat && view.profile.anchors[seat.upper_anchor]
        && (!target.showFloor || view.profile.anchors[seat.floor_anchor]);
    });
    if (matching.length) {
      return { location, requested, matching, target, shotSize: target.showFloor ? '中景' : '近景',
        scale: scale ?? (target.showFloor ? 0.55 : target.moreHeadroom ? 0.43 : 0.38) };
    }
  }
  const required = [...new Set(explicit?.map(id => id.trim()) ?? Object.keys(aliases)
    .filter(id => aliases[id].some(word => described.includes(word))))];
  if (input.lock_reference_view && !candidates.some(view => view.id === requested)) {
    throw new Error(`取景方案指定的场景图不存在：${requested}`);
  }
  const matching = candidates.filter(view => (!input.lock_reference_view || view.id === requested)
    && required.every(id => Object.hasOwn(view.profile?.anchors || {}, id)));
  if (!matching.length && input.lock_reference_view) {
    throw new Error(`指定场景图 ${requested} 无法覆盖必需地标：${required.join('、')}`);
  }
  if (!matching.length) throw new Error(`四视图中没有一张同时覆盖必需地标：${required.join('、')}`);
  return { location, requested, matching, required, scale, shotSize: camera.shot_size?.trim() ?? '' };
}

function cropBox({ width, height }, boxes, scale) {
  const full = { x: 0, y: 0, width, height };
  if (!boxes.length || scale === 1) return full;
  const edge = (axis, extreme) => extreme(...boxes.map(box => box[axis]));
  const left = Math.floor(clamp(edge(0, Math.min) - 0.025, 0, 1) * width);
  const top = Math.floor(clamp(edge(1, Math.min) - 0.025, 0, 1) * height);
  const right = Math.ceil(clamp(edge(2, Math.max) + 0.025, 0, 1) * width);
  const bottom = Math.ceil(clamp(edge(3, Math.max) + 0.025, 0, 1) * height);
  const maxUnits = Math.floor(Math.min(width / 16, height / 9));
  const units = Math.max(Math.ceil(scale * maxUnits), Math.ceil((right - left) / 16), Math.ceil((bottom - top) / 9));
  if (units >= maxUnits) return full;
  const w = 16 * units;
  const h = 9 * units;
  const x = clamp(Math.round((left + right - w) / 2), Math.max(0, right - w), Math.min(left, width - w));
  const y = clamp(Math.round((top + bottom - h) / 2), Math.max(0, bottom - h), Math.min(top, height - h));
  return { x, y, width: w, height: h };
}

export async function createCameraFallback(input, { outputDir = 'runs/camera-fallback', profiles } = {}) {
  const shotId = input.storyboard_shot?.shot_id ?? null;
  let plan;
  try {
    plan = planView(input, profiles ?? await loadCameraFraming());
  } catch (error) {
    return { status: 'needs_input', shot_id: shotId, issue: error.message };
  }

  let source;
  for (const view of plan.matching) {
    const info = await stat(view.image).catch(() => null);
    if (info?.isFile() && info.size > 0) {
      source = view;
      break;
    }
  }
  if (!source) return { status: 'needs_input', shot_id: shotId, issue: '满足构图的场景原图找不到或为空' };

  let jobDir;
  try {
    const size = await probeImageDimensions(source.image);
    const seat = source.profile?.seats?.[plan.target?.seatId];
    const required = seat
      ? [seat.upper_anchor, ...(plan.target.showFloor ? [seat.floor_anchor] : [])] : plan.required;
    const boxes = required.map(id => source.profile.anchors[id]);
    const shotSize = Object.keys(scales).find(key => plan.shotSize.startsWith(key));
    const scale = plan.scale ?? scales[shotSize] ?? 1;
    const box = cropBox(size, boxes, scale);
    const original = box.width === size.width && box.height === size.height;
    const root = resolve(outputDir);
    await mkdir(root, { recursive: true });
    jobDir = await mkdtemp(join(root, 'crop-'));
    const path = join(jobDir, 'camera_base' + (original ? extname(source.image).toLowerCase() : '.png'));
    if (original) await copyFile(source.image, path);
    else {
      await exec('ffmpeg', [
        '-nostdin', '-v', 'error', '-noautorotate', '-i', source.image,
        '-vf', `format=rgba,crop=${box.width}:${box.height}:${box.x}:${box.y}:exact=1`,
        '-frames:v', '1', path,
      ], { timeout: 30_000 });
    }
    return {
      status: 'succeeded',
      shot_id: shotId,
      camera_base_image: path,
      camera_image: { file_path: path },
      meta: {
        method: original ? 'original' : 'crop',
        location_id: plan.location,
        requested_view_id: plan.requested ?? null,
        reference_view_id: source.id,
        source_image: source.image,
        source_size: size,
        crop_box: box,
        required_anchors: required,
        target_shot_size: plan.shotSize,
        ...(seat && { seat_framing: {
          seat_id: plan.target.seatId, label: seat.label, show_floor: plan.target.showFloor,
          angle: source.profile.faces.angle, background: source.profile.faces.background,
          yaw_deg: source.direction,
        } }),
        ...(original && scale < 1 && {
          note: boxes.length ? '保留整图，缩小取景会切掉必需地标。' : '保留整图，此镜没有已定位的必需地标。',
        }),
      },
    };
  } catch (error) {
    if (jobDir) await rm(jobDir, { recursive: true, force: true }).catch(() => {});
    return { status: 'failed', shot_id: shotId, issue: error.code === 'ENOENT'
      ? '需要可执行的 ffprobe 和 ffmpeg' : error.message };
  }
}
