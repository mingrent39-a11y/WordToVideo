import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { validateInput } from '../seedance生成节点/seedance-node-v1/core.mjs';
import { validateSource } from './input.mjs';
import { checkFirstFrame } from './first-frame.mjs';
import { checkOpeningCamera } from './opening-camera.mjs';
import { checkCameraSpec } from './camera-spec.mjs';

const isText = value => typeof value === 'string' && value.trim().length > 0;
const TRANSITIONS = new Set(['continuous', 'cut', 'scene_end']);
const CAMERA_CHANGES = new Set([
  'establish',
  'same_frame_action_only',
  'slight_dolly_in',
  'slight_dolly_out',
  'slight_pan_left',
  'slight_pan_right',
  'slight_truck_left',
  'slight_truck_right',
  'new_setup',
]);

// 检查输入与分镜输出之间的契约关系；不调用大模型、不生成分镜。
export function check(input, output, { requireOpeningCamera = true, requireFirstFrame = true } = {}) {
  const errors = validateSource(input);
  if (errors.length) return errors;
  const actions = input?.action_sequence;
  const shots = output?.shots;
  if (!Array.isArray(actions) || !actions.length) return ['输入必须包含非空的 action_sequence 数组'];
  if (!Array.isArray(shots) || !shots.length) return ['输出必须包含非空的 shots 数组'];

  const appearances = new Map(actions.flatMap(a => a.characters.map(c => [c.id, c.appearance])));
  // 构图里不应出现具名角色：用输入角色 id 做数据驱动的检查，不再硬编码教室人物名。
  const characterNames = [...new Set([...appearances.keys(), ...(Array.isArray(input.character_names) ? input.character_names : [])])];
  const room = input.room && ['width_m', 'length_m', 'height_m'].every(k => Number.isFinite(input.room[k]))
    ? input.room
    : null;
  const landmarks = Array.isArray(input.landmarks) ? input.landmarks : [];
  const shotIds = new Set();
  let next = 0;

  for (const [n, item] of shots.entries()) {
    const label = `镜头 ${n + 1}`;
    const isLastShot = n === shots.length - 1;

    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`${label} 必须是对象`);
      continue;
    }

    if (!isText(item.shot_id)) {
      errors.push(`${label} 缺少非空 shot_id`);
    } else if (shotIds.has(item.shot_id.trim())) {
      errors.push(`${label} 的 shot_id 重复：${item.shot_id}`);
    } else {
      shotIds.add(item.shot_id.trim());
    }

    if (!isText(item.grouping_reason)) errors.push(`${label} 缺少分组理由 grouping_reason`);

    if (!TRANSITIONS.has(item.transition_to_next)) {
      errors.push(`${label} 的 transition_to_next 必须是 continuous、cut 或 scene_end`);
    } else if (isLastShot && item.transition_to_next !== 'scene_end') {
      errors.push(`${label} 是本场最后一个镜头，transition_to_next 必须为 scene_end`);
    } else if (!isLastShot && item.transition_to_next === 'scene_end') {
      errors.push(`${label} 不是本场最后一个镜头，transition_to_next 不能为 scene_end`);
    }

    if (Object.hasOwn(item, 'last_frame')) errors.push(`${label} 不应包含已废弃的 last_frame 字段`);
    if (Object.hasOwn(item, 'closing_camera')) errors.push(`${label} 不应包含已废弃的 closing_camera 字段`);
    if (Object.hasOwn(item, 'camera_change') && !CAMERA_CHANGES.has(item.camera_change)) {
      errors.push(`${label} 的 camera_change 不受支持：${item.camera_change}`);
    }

    const indices = item.source_action_indices;
    const spec = item.shot_spec;
    const list = spec?.shot?.action_sequence;
    if (!Array.isArray(indices) || !indices.length || !Array.isArray(list) || indices.length !== list.length) {
      errors.push(`${label} 的动作索引与动作列表不匹配`);
      continue;
    }

    const referenceFrames = item.transition_to_next === 'continuous'
      ? { first_frame: 'placeholder.png', last_frame: 'placeholder.png' }
      : { first_frame: 'placeholder.png', last_frame: null };
    const checked = validateInput({ shot_spec: spec, reference_frames: referenceFrames });
    for (const error of checked.errors) errors.push(`${label}: ${error.field} ${error.message}`);

    const duration = spec?.shot?.duration_seconds;
    const min = input.shot_constraints?.min_duration_seconds;
    const max = input.shot_constraints?.max_duration_seconds;
    if (Number.isFinite(duration) && min !== undefined && duration < min) errors.push(`${label} 的总时长小于输入的最小时长 ${min} 秒`);
    if (Number.isFinite(duration) && max !== undefined && duration > max) errors.push(`${label} 的总时长超过输入的最大时长 ${max} 秒`);

    const characters = Array.isArray(spec?.shot?.characters) ? spec.shot.characters : [];
    const ids = new Set(characters.map(c => c?.id));

    if (requireFirstFrame || Object.hasOwn(item, 'first_frame')) {
      for (const issue of checkFirstFrame(item.first_frame, ids)) errors.push(`${label}：${issue}`);
    }
    if (requireOpeningCamera || input.scene_views || input.scene_views_by_location || Object.hasOwn(item, 'opening_camera')) {
      for (const issue of checkOpeningCamera(item.opening_camera, {
        sceneViews: input.scene_views,
        sceneViewsByLocation: input.scene_views_by_location,
        location: input.location
      })) {
        errors.push(`${label}：${issue}`);
      }
      // 数值机位是唯一真源：必须始终通过 camera-spec 硬校验，不再等模型自愿输出 position。
      if (item.opening_camera) {
        for (const issue of checkCameraSpec(item.opening_camera, { room, characterNames, landmarks })) {
          errors.push(`${label}：${issue}`);
        }
      }
    }

    for (const c of characters) {
      if (!appearances.has(c?.id)) errors.push(`${label} 包含上游未提供的角色 ${c?.id}`);
      else if (c.appearance !== appearances.get(c.id)) errors.push(`${label} 角色 ${c.id} 的 appearance 与上游不一致`);
    }

    for (const [j, index] of indices.entries()) {
      if (index !== next) errors.push(`${label} 动作 ${j + 1}：动作遗漏、重复或顺序发生变化，预期索引 ${next}`);
      next++;
      const source = actions[index];
      const target = list[j];
      if (!source || !target) { errors.push(`${label} 引用了不存在的动作`); continue; }
      if (
        source.action !== target.action ||
        source.speaker !== target.speaker ||
        source.line !== target.line ||
        source.props !== target.props
      ) {
        errors.push(`${label} 动作 ${j + 1} 的 action、speaker、line 或 props 与上游不一致`);
      }
    }

    // continuous 使用下一镜首帧作为尾帧，前后两镜须有同一地点和参考视角。
    if (!isLastShot && item.transition_to_next === 'continuous') {
      const nextShot = shots[n + 1];
      // transition_to_next 描述本镜 → 下一镜；camera_change 描述上一镜 → 本镜。
      // 因此要检查下一镜的变化意图，本镜从新机位切入后仍可以连续接到下一镜。
      if (nextShot?.camera_change === 'new_setup') {
        errors.push(`${label} 到镜头 ${n + 2} 标记了 continuous，但下一镜 camera_change 为 new_setup：连续衔接不能切到新机位，应改为 cut 或调整下一镜机位`);
      }
      const curCam = item.opening_camera;
      const nextCam = nextShot?.opening_camera;
      if (curCam && nextCam) {
        if (isText(curCam.location_id) && isText(nextCam.location_id) && curCam.location_id.trim() !== nextCam.location_id.trim()) {
          errors.push(`${label} 标记了 continuous，但与下一镜 location_id 不一致（${curCam.location_id} → ${nextCam.location_id}），跨地点应标 cut`);
        }
        if (isText(curCam.reference_view_id) && isText(nextCam.reference_view_id) && curCam.reference_view_id.trim() !== nextCam.reference_view_id.trim()) {
          errors.push(`${label} 标记了 continuous，但与下一镜切换了参考视角 reference_view_id（${curCam.reference_view_id} → ${nextCam.reference_view_id}），切换机位视角应标 cut 以避免融帧畸变`);
        }
      }
    }
  }

  if (next !== actions.length) errors.push(`上游共有 ${actions.length} 个动作，输出对应 ${next} 个`);
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(await readFile(process.argv[2] || new URL('./input.example.json', import.meta.url), 'utf8'));
    const output = JSON.parse(await readFile(process.argv[3] || new URL('./output.example.json', import.meta.url), 'utf8'));
    const errors = check(input, output);
    console.log(JSON.stringify({ valid: errors.length === 0, errors }, null, 2));
    if (errors.length) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
