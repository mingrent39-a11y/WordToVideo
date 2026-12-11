import { checkSceneViews } from './opening-camera.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);

export function validateSource(input) {
  const errors = [];
  if (!isObject(input)) return ['输入必须是对象'];
  if (!isText(input.script_outline)) errors.push('缺少 script_outline');
  if (!isText(input.scene_script)) errors.push('缺少 scene_script');
  if (input.scene_id !== undefined && !isText(input.scene_id)) errors.push('scene_id 必须是非空字符串');
  if (input.spatial_context !== undefined && typeof input.spatial_context !== 'string') errors.push('spatial_context 必须是字符串');

  if (input.location !== undefined) {
    if (!isObject(input.location) || !isText(input.location.id) || !isText(input.location.name)) {
      errors.push('location 必须是包含非空 id 和 name 的对象');
    }
  }

  if (input.direction_spec !== undefined) {
    const d = input.direction_spec;
    if (!isObject(d)) {
      errors.push('direction_spec 必须是对象');
    } else {
      if (d.camera_feel !== undefined) {
        if (!isObject(d.camera_feel) || !isText(d.camera_feel.label) || typeof d.camera_feel.details !== 'string') {
          errors.push('direction_spec.camera_feel 必须包含非空 label 和字符串 details');
        }
      }
      if (d.target_duration_range !== undefined) {
        const r = d.target_duration_range;
        if (!isObject(r) || !isFiniteNumber(r.min_sec) || !isFiniteNumber(r.max_sec) || r.min_sec <= 0 || r.max_sec < r.min_sec) {
          errors.push('direction_spec.target_duration_range 需要有效的 min_sec 和 max_sec');
        }
      }
    }
  }

  if (input.scene_views !== undefined) errors.push(...checkSceneViews(input.scene_views));

  if (input.scene_views_by_location !== undefined) {
    if (!isObject(input.scene_views_by_location) || !Object.keys(input.scene_views_by_location).length) {
      errors.push('scene_views_by_location 必须是非空对象（按 location_id 映射视角数组）');
    } else {
      for (const [locId, views] of Object.entries(input.scene_views_by_location)) {
        if (!isText(locId)) {
          errors.push('scene_views_by_location 的键必须是非空 location_id');
          continue;
        }
        for (const issue of checkSceneViews(views)) {
          errors.push(`scene_views_by_location.${locId}：${issue}`);
        }
      }
    }
  }

  if (input.shot_constraints !== undefined) {
    const c = input.shot_constraints;
    if (!isObject(c)) errors.push('shot_constraints 必须是对象');
    else {
      const allowed = ['min_duration_seconds', 'max_duration_seconds'];
      for (const key of Object.keys(c)) {
        if (!allowed.includes(key)) errors.push(`shot_constraints 包含未知字段：${key}`);
        else if (!Number.isInteger(c[key]) || c[key] < 1) errors.push(`shot_constraints.${key} 必须是正整数`);
      }
      if (Number.isInteger(c.min_duration_seconds) && Number.isInteger(c.max_duration_seconds) && c.min_duration_seconds > c.max_duration_seconds) {
        errors.push('最短镜头时长不能大于最长镜头时长');
      }
    }
  }

  if (input.room !== undefined) {
    if (!isObject(input.room)) errors.push('room 必须是对象');
    else {
      for (const key of ['width_m', 'length_m', 'height_m']) {
        if (!isFiniteNumber(input.room[key]) || input.room[key] <= 0) errors.push(`room.${key} 必须是正数（米）`);
      }
    }
  }

  if (input.landmarks !== undefined) {
    if (!Array.isArray(input.landmarks)) errors.push('landmarks 必须是数组');
    else {
      for (const [i, rule] of input.landmarks.entries()) {
        if (!isObject(rule) || !(rule.patterns instanceof RegExp || (Array.isArray(rule.patterns) && rule.patterns.length))
            || (Array.isArray(rule.patterns) && !rule.patterns.every(p => p instanceof RegExp || isText(p)))) {
          errors.push(`landmarks[${i}] 需要 patterns（RegExp 或字符串数组）`);
        }
      }
    }
  }

  if (!Array.isArray(input.action_sequence) || !input.action_sequence.length) {
    return [...errors, 'action_sequence 必须是非空数组'];
  }

  const appearances = new Map();
  let prevEnd = 0;
  input.action_sequence.forEach((a, i) => {
    if (
      !isObject(a) ||
      !isFiniteNumber(a.start_seconds) ||
      !isFiniteNumber(a.end_seconds) ||
      a.start_seconds < 0 ||
      a.end_seconds <= a.start_seconds ||
      !isText(a.action) ||
      typeof a.speaker !== 'string' ||
      typeof a.line !== 'string' ||
      typeof a.props !== 'string'
    ) {
      errors.push(`动作 ${i} 必须包含有效时间、非空 action 及字符串 speaker、line、props`);
    } else {
      if (i > 0 && a.start_seconds < prevEnd) {
        errors.push(`动作 ${i} 与上一条动作时间重叠（${a.start_seconds} < ${prevEnd}）；动作必须严格串行不重叠`);
      }
      prevEnd = a.end_seconds;
      const hasSpeaker = a.speaker.trim().length > 0;
      const hasLine = a.line.trim().length > 0;
      if (hasSpeaker !== hasLine) {
        errors.push(`动作 ${i} 的 speaker 与 line 必须同时非空或同时为空字符串`);
      }
    }

    if (!Array.isArray(a?.characters)) {
      errors.push(`动作 ${i} 的 characters 必须是 {id, appearance} 对象数组（空镜可填 []）`);
      return;
    }
    const ids = new Set();
    for (const c of a.characters) {
      if (!isObject(c) || Object.keys(c).length !== 2 || !isText(c.id) || typeof c.appearance !== 'string') {
        errors.push(`动作 ${i} 的角色必须只包含非空 id 和字符串 appearance`);
        continue;
      }
      if (ids.has(c.id)) errors.push(`动作 ${i} 中角色 ID 重复：${c.id}`);
      ids.add(c.id);
      if (appearances.has(c.id) && appearances.get(c.id) !== c.appearance) {
        errors.push(`角色 ${c.id} 在不同动作中的 appearance 不一致`);
      }
      appearances.set(c.id, c.appearance);
    }
  });
  return errors;
}

// 原始 action 输入提供上下文；ready 结果提供动作。纯数据组装，不调用模型。
// 第 3 参数兼容直接传 shotConstraints，或传 { shotConstraints, directionSpec, sceneViewsByLocation, location }。
export function buildStoryboardInput(actionInput, actionResult, extraOptions) {
  if (!isObject(actionInput?.scene) || !isText(actionInput.scene.id)) throw new Error('原始 action 输入缺少 scene.id');
  if (!isObject(actionResult) || actionResult.status !== 'ready' || !Array.isArray(actionResult.issues) || actionResult.issues.length) {
    throw new Error('只能接收 action node 的 ready 结果，且 issues 必须为空');
  }
  if (actionResult.scene_id !== actionInput.scene.id) throw new Error('action 结果的 scene_id 与原始场戏不一致');

  const isLegacyConstraints = isObject(extraOptions) &&
    (Object.hasOwn(extraOptions, 'min_duration_seconds') || Object.hasOwn(extraOptions, 'max_duration_seconds')) &&
    !Object.hasOwn(extraOptions, 'shotConstraints') &&
    !Object.hasOwn(extraOptions, 'directionSpec') &&
    !Object.hasOwn(extraOptions, 'sceneViewsByLocation') &&
    !Object.hasOwn(extraOptions, 'location');

  const opts = isLegacyConstraints ? { shotConstraints: extraOptions } : (extraOptions ?? {});

  const normalizedActions = Array.isArray(actionResult.action_sequence)
    ? actionResult.action_sequence.map(a => (
      isObject(a)
        ? {
            start_seconds: a.start_seconds,
            end_seconds: a.end_seconds,
            action: a.action,
            speaker: a.speaker ?? '',
            line: a.line ?? '',
            props: a.props,
            characters: a.characters
          }
        : a
    ))
    : actionResult.action_sequence;

  const input = {
    script_outline: actionInput.script_outline,
    scene_script: actionInput.scene.script,
    scene_id: actionResult.scene_id,
    spatial_context: actionInput.scene.spatial_context ?? '',
    action_sequence: normalizedActions
  };
  const location = opts.location ?? actionInput.scene.location;
  if (location !== undefined) input.location = location;
  if (opts.directionSpec !== undefined) input.direction_spec = opts.directionSpec;
  if (opts.sceneViewsByLocation !== undefined) input.scene_views_by_location = opts.sceneViewsByLocation;
  if (opts.shotConstraints !== undefined) input.shot_constraints = opts.shotConstraints;
  if (opts.room !== undefined) input.room = opts.room;
  if (opts.landmarks !== undefined) input.landmarks = opts.landmarks;
  if (opts.characterNames !== undefined) input.character_names = opts.characterNames;

  const errors = validateSource(input);
  if (errors.length) throw new Error(errors.join('；'));
  return structuredClone(input);
}
