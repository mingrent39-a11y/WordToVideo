import { createHash } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createArtAssets } from '../art_asset_node_v1/node.mjs';
import { createCameraSetup } from '../camera_setup_node_v1/node.mjs';
import { createCameraFallback, loadCameraFraming } from '../camera_setup_fallback_node_v1/node.mjs';
import { inferSeatTargets, seatCameraFraming } from '../camera_setup_fallback_node_v1/seat-framing.mjs';
import { createKeyframe } from '../keyframe_node_v1/node.mjs';
import { deriveSceneLayout, SCHEMA_VERSION as SCENE_LAYOUT_SCHEMA_VERSION } from '../scene_layout_node_v1/node.mjs';
import { layoutsToManifests } from '../scene_layout_node_v1/from_layout.mjs';
import { resolveSceneAtlas, mergeSceneBindings } from '../scene_atlas_v1/node.mjs';
import { resolveSceneFrameState } from './scene-frame-state.mjs';
import { imageRequestSize, isGptImage2Model } from '../shared/seedream.mjs';

async function record(dir, name, value) {
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name + '.json'), JSON.stringify(value, null, 2) + '\n');
}

const DEFAULT_KEYFRAME_CONCURRENCY = (() => {
  const value = Number(process.env.KEYFRAME_CONCURRENCY);
  return Number.isSafeInteger(value) && value > 0 ? value : 3;
})();

/** 固定窗口并发池：同时最多跑 max 个任务，其余排队。 */
function createLimiter(max) {
  const size = Number.isSafeInteger(max) && max > 0 ? max : 1;
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < size && queue.length) {
      const { task, resolve, reject } = queue.shift();
      active += 1;
      Promise.resolve().then(task).then(resolve, reject)
        .finally(() => { active -= 1; pump(); });
    }
  };
  return task => new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    pump();
  });
}

/**
 * 确定性空间契约前置阶段：
 *   outline → scene_layout_node_v1 (Schema 2.0) → scene_layout_node_v1 manifest（按地点键控）
 * 只有 ready 的契约才可翻译并送入生图，未识别地点须先人工确认。
 */
export async function runSceneLayoutStage(outline, {
  overrides = undefined,
  locationIds = undefined,
  runDir = null,
  onEvent = () => {},
} = {}) {
  const started = Date.now();
  if (!outline) return null;
  const layoutInput = {
    schema_version: SCENE_LAYOUT_SCHEMA_VERSION,
    outline,
    ...(Array.isArray(locationIds) && locationIds.length ? { location_ids: locationIds } : {}),
    ...(overrides !== undefined ? { overrides } : {}),
  };
  const layout = deriveSceneLayout(layoutInput);
  const manifests = layout.status === 'ready' ? layoutsToManifests(layout) : [];
  const manifestsByLocation = Object.fromEntries(manifests.map(manifest => [manifest.derived_from.location_id, manifest]));
  const unmatchedLocations = (layout.locations || [])
    .filter(loc => loc.type_confidence === 'unrecognized')
    .map(loc => ({ location_id: loc.location_id, name: loc.name, enclosure: loc.space.enclosure }));
  const dir = runDir && join(runDir, '01_scene_layout');
  await record(dir, 'scene_layout', layout);
  await record(dir, 'scene_manifests', manifestsByLocation);
  await onEvent({
    type: 'scene_layout_done',
    stage: 'scene_layout',
    status: layout.status,
    total_locations: (layout.locations || []).length,
    deterministic_locations: Object.keys(manifestsByLocation),
    unmatched_locations: unmatchedLocations.map(l => l.location_id),
    ...(layout.errors.length ? { error: layout.errors.join('；') } : {}),
  });
  return {
    layout,
    manifests_by_location: manifestsByLocation,
    unmatched_locations: unmatchedLocations,
    duration_ms: Date.now() - started,
  };
}

/**
 * 场景图集兜底阶段：
 *   空间契约 locations → scene_atlas_v1 预置四视图
 * 命中的地点直接产出与美术节点同构的绑定；未命中的交给美术节点即时生成。
 */
export async function runSceneAtlasStage(sceneLayoutStage, {
  style = 'auto',
  allowAnyStyle = false,
  variant = undefined,
  atlasByLocation = undefined,
  runDir = null,
  onEvent = () => {},
} = {}) {
  const started = Date.now();
  const locations = sceneLayoutStage?.layout?.locations || [];
  if (!locations.length) return null;
  const resolution = await resolveSceneAtlas(sceneLayoutStage, { style, allowAnyStyle, variant, atlasByLocation });
  const dir = runDir && join(runDir, '01_scene_atlas');
  await record(dir, 'atlas_resolution', {
    status: resolution.status,
    style_requested: resolution.style_requested,
    styles_used: resolution.styles_used,
    matched: resolution.matched,
    unmatched: resolution.unmatched,
  });
  await onEvent({
    type: 'scene_atlas_done',
    stage: 'scene_atlas',
    status: resolution.status,
    matched_locations: resolution.matched,
    unmatched_locations: resolution.unmatched,
  });
  return { ...resolution, duration_ms: Date.now() - started };
}

export async function runArtStage(artInput, models, {
  runDir,
  checkpoint,
  onEvent = () => {},
  outline = null,
  sceneLayoutOverrides = undefined,
  sceneLayoutStage = null,
  skipLocationIds = [],
  sceneAtlasStage = null,
  enableSceneAtlas = true,
  sceneAtlasStyle = 'auto',
  sceneAtlasAllowAnyStyle = false,
  sceneAtlasVariant = undefined,
  sceneAtlasByLocation = undefined,
} = {}) {
  const started = Date.now();
  const dir = runDir && join(runDir, '05_media', 'art');
  const layoutStage = sceneLayoutStage
    || (outline ? await runSceneLayoutStage(outline, { overrides: sceneLayoutOverrides, runDir, onEvent }) : null);
  const sceneManifests = layoutStage?.manifests_by_location;
  const payload = {
    art_input: artInput,
    ...(sceneManifests ? { scene_manifests: sceneManifests } : {}),
  };
  await record(dir, 'input', payload);
  if (layoutStage && layoutStage.layout.status !== 'ready') {
    return {
      status: layoutStage.layout.status,
      stage: 'scene_layout',
      issue: layoutStage.layout.errors.join('；'),
      scene_layout_stage: layoutStage,
      all_ready: false,
      duration_ms: Date.now() - started,
    };
  }

  // 图集优先：命中的地点直接复用已验收四视图，不再即时生成场景图。
  let atlasStage = sceneAtlasStage;
  if (!atlasStage && enableSceneAtlas && layoutStage) {
    atlasStage = await runSceneAtlasStage(layoutStage, {
      style: sceneAtlasStyle,
      allowAnyStyle: sceneAtlasAllowAnyStyle,
      variant: sceneAtlasVariant,
      atlasByLocation: sceneAtlasByLocation,
      runDir,
      onEvent,
    });
  }
  const atlasLocationIds = atlasStage?.matched_location_ids || [];
  const allSkipLocationIds = [...new Set([...skipLocationIds, ...atlasLocationIds])];

  const result = await (models.artAssetsFn || createArtAssets)(payload, {
    ...models.artConfig,
    outputDir: dir,
    checkpoint,
    resumePartial: Boolean(dir),
    onProgress: onEvent,
    ...(allSkipLocationIds.length ? { skipLocationIds: allSkipLocationIds } : {}),
  });
  if (atlasStage && Object.keys(atlasStage.bindings || {}).length) {
    result.downstream_bindings = {
      ...result.downstream_bindings,
      scene_views_by_location: mergeSceneBindings(
        atlasStage.bindings,
        result.downstream_bindings?.scene_views_by_location,
      ),
    };
  }
  return {
    ...result,
    ...(layoutStage ? { scene_layout_stage: layoutStage } : {}),
    ...(atlasStage ? { scene_atlas_stage: atlasStage } : {}),
    all_ready: result.status === 'succeeded',
    duration_ms: Date.now() - started,
  };
}

async function runShotStage(stage, shots, runShot, {
  runDir, onEvent = () => {}, previous, checkpoint, dependencies, rerun, repairRevisions, onlyShotId, onlyShotIds,
  continuousRefs, concurrency,
} = {}) {
  const started = Date.now();
  const dir = runDir && join(runDir, '05_media', stage);
  const saved = new Map((previous?.results || []).map(result => [result.shot_id, result]));
  const targetIds = onlyShotIds ?? (onlyShotId ? new Set([onlyShotId]) : null);
  const targeted = id => Boolean(targetIds?.has(id));
  const limit = createLimiter(Number.isSafeInteger(concurrency) && concurrency > 0
    ? concurrency
    : DEFAULT_KEYFRAME_CONCURRENCY);
  // 只有多选重跑走并发池；整段首帧生成仍按原样全部同时发起（依赖链负责串行的那几处）。
  const pool = targetIds ? limit : task => task();
  const processShot = async (shot, index, predecessor) => {
    const prior = saved.get(shot.shot_id);
    if (targetIds && !targeted(shot.shot_id)) return prior;
    const checkpointKey = 'shot-' + index;
    const stored = await checkpoint?.read(checkpointKey);
    const image = stored?.camera_base_image || stored?.first_frame_image || stored?.first_frame?.file_path;
    const imageFile = typeof image === 'string' ? await stat(image).catch(() => null) : null;
    const forced = targeted(shot.shot_id) || rerun?.has(shot.shot_id);
    const referenceMatches = !continuousRefs?.has(shot.shot_id)
      || (predecessor?.status === 'succeeded' && stored?.continuity_reference_image
        && stored.continuity_reference_image === (predecessor.first_frame_image || predecessor.first_frame?.file_path));
    let result = referenceMatches && imageFile?.isFile() && imageFile.size > 0 ? stored : null;
    if (!result && !forced) result = prior;
    if (result?.status !== 'succeeded') {
      await onEvent({ type: 'visual_shot_start', stage, shot_id: shot.shot_id });
      try {
        result = await pool(() => runShot(shot, dir, predecessor, prior));
      } catch (error) {
        result = { status: 'failed', issue: error.message };
      }
    }
    result = { ...result, shot_id: shot.shot_id };
    if (forced) {
      if (result.status === 'succeeded') {
        if (repairRevisions?.[shot.shot_id]) result.repair_revision = repairRevisions[shot.shot_id];
      } else {
        const priorImage = prior?.first_frame_image || prior?.first_frame?.file_path || prior?.previous_frame_image;
        if (priorImage) result.previous_frame_image = priorImage;
      }
    }
    if (result.status === 'succeeded') await checkpoint?.write(checkpointKey, result);
    await record(dir, shot.shot_id + '_result', result);
    await onEvent({ type: 'visual_shot_done', stage, shot_id: shot.shot_id, status: result.status });
    return result;
  };
  let results;
  if (stage === 'keyframe') {
    // 等所有已发起的请求完成落盘后再结束节点，避免重跑时与剩余任务重叠。
    // 先等参考镜头产出，再让本镜进入并发池，避免连续镜头拿到本轮已替换的旧图。
    const pending = new Map();
    for (const [index, shot] of shots.entries()) {
      const dependencyId = dependencies?.get(shot.shot_id);
      const useSaved = dependencyId && targeted(dependencyId) && !continuousRefs?.has(shot.shot_id);
      const dependency = dependencyId && !useSaved && pending.get(dependencyId);
      const task = dependency
        ? dependency.then(result => processShot(shot, index, result), () => processShot(shot, index))
        : processShot(shot, index, useSaved ? saved.get(dependencyId) : undefined);
      pending.set(shot.shot_id, task);
    }
    const settled = await Promise.allSettled(pending.values());
    results = settled.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
  } else {
    results = [];
    for (const [index, shot] of shots.entries()) {
      results.push(await processShot(shot, index));
    }
  }
  if (targetIds?.size) {
    const attempts = new Map();
    for (const id of targetIds) {
      const index = shots.findIndex(shot => shot.shot_id === id);
      const attempt = results[index];
      const prior = saved.get(id);
      if (attempt && attempt.status !== 'succeeded' && prior?.status === 'succeeded') results[index] = prior;
      attempts.set(id, attempt ?? { shot_id: id, status: 'failed', issue: '本镜不在当前分镜表内' });
    }
    const shot_attempts = [...attempts.values()];
    const summary = summarizeShots(results.filter(Boolean), shots.length);
    return {
      ...summary,
      shot_attempts,
      ...(shot_attempts.length === 1 && { shot_attempt: shot_attempts[0] }),
      duration_ms: Date.now() - started,
    };
  }
  return { ...summarizeShots(results), duration_ms: Date.now() - started };
}

function summarizeShots(results, expected = results.length) {
  const present = results.filter(Boolean);
  const failed_shots = present.filter(result => result.status !== 'succeeded')
    .map(result => ({ shot_id: result.shot_id, status: result.status, issue: result.issue || result.status }));
  return { results: present, all_ready: !failed_shots.length && present.length > 0 && present.length === expected, failed_shots };
}

export async function restoreSavedKeyframes(stage, sheet, camera) {
  if (!stage?.results?.some(result => result?.status === 'needs_review' && result.candidate_image)) return stage;
  const results = await Promise.all(stage.results.map(async result => {
    if (result?.status !== 'needs_review' || typeof result.candidate_image !== 'string') return result;
    const image = await stat(result.candidate_image).catch(() => null);
    if (!image?.isFile() || !image.size) return result;
    const { candidate_image, stage: _stage, issue: _issue, ...saved } = result;
    return { ...saved, status: 'succeeded', first_frame_image: candidate_image, first_frame: { file_path: candidate_image } };
  }));
  const restored = { ...stage, ...summarizeShots(results, sheet?.shots?.length ?? results.length) };
  if (sheet?.shots && sheet?.scenes) restored.storyboard_sheet = attachVisualResults(sheet, camera, restored);
  return restored;
}

export function runCameraStage(shots, art, models, options) {
  return runShotStage('camera', shots, async (shot, dir) => {
    const { shot_id, opening_camera } = shot;
    const input = {
      visual_style: art.visual_style,
      scene_views_by_location: art.downstream_bindings.scene_views_by_location,
      storyboard_shot: { shot_id, opening_camera },
    };
    await record(dir, shot_id + '_input', input);
    return (models.cameraSetupFn || createCameraSetup)(input, {
      ...models.cameraConfig,
      outputDir: dir,
    });
  }, options);
}

export function cameraFramingRevision(shots) {
  const storyboard = shots.map(({ shot_id, opening_camera, first_frame, shot_spec }) =>
    [shot_id, opening_camera, first_frame, shot_spec]);
  return createHash('sha256').update(JSON.stringify(storyboard)).digest('hex');
}

function applyCameraFraming(shot, framing) {
  if (!framing) return shot;
  const { opening_camera, scene_layout, frame_layout, character_states, camera_movement = shot.camera_movement } = framing;
  return {
    ...shot,
    opening_camera: { location_id: shot.opening_camera.location_id, ...opening_camera },
    scene_layout,
    camera_movement,
    shot_spec: { ...shot.shot_spec, scene_layout, camera_movement },
    first_frame: {
      ...shot.first_frame,
      frame_layout,
      characters: shot.first_frame.characters.map(character => ({
        ...character, state: character_states?.[character.id] ?? character.state,
      })),
    },
  };
}

async function frameFallbackShot(shot, sceneViews, profiles, dir, framing, target) {
  const { shot_id, opening_camera, first_frame } = applyCameraFraming(shot, framing);
  const input = {
    scene_views_by_location: sceneViews,
    storyboard_shot: { shot_id, opening_camera, first_frame: { frame_layout: first_frame?.frame_layout } },
    ...(framing && { lock_reference_view: true }),
    ...(!framing && target && { seat_target: target }),
  };
  await record(dir, shot_id + '_input', input);
  const camera = await createCameraFallback(input, { outputDir: dir, profiles });
  const applied = framing || seatCameraFraming(shot, camera.meta);
  return applied && camera.status === 'succeeded' ? { ...camera, framing: applied } : camera;
}

export async function runCameraFallbackStage(shots, art, { framingPlan, ...options } = {}) {
  const profiles = await loadCameraFraming();
  const sceneViews = art.downstream_bindings.scene_views_by_location;
  const targets = inferSeatTargets(shots, sceneViews, profiles);
  const planMatches = framingPlan?.storyboard_revision === cameraFramingRevision(shots);
  const framings = planMatches ? framingPlan.shots : null;
  const result = await runShotStage('camera_fallback', shots, (shot, dir) =>
    frameFallbackShot(shot, sceneViews, profiles, dir, framings?.[shot.shot_id], targets.get(shot.shot_id)), options);
  return framingPlan && !planMatches ? { ...result, framing_note: '取景方案对应旧分镜，本次按当前分镜自动取景。' } : result;
}

export function keyframePlacementContext(shot, camera, profile, placement = {}, frameState, repair) {
  const scene = placement?.scenes?.[shot.scene_id];
  const sceneSeats = scene?.seat_assignments || {};
  const shotCharacters = placement?.shots?.[shot.shot_id]?.characters || [];
  const assignedSeats = new Set(Object.values(sceneSeats));
  const explicit = new Map((shot.first_frame?.characters || []).map(person => [person.id, person]));
  const sceneActors = new Map((frameState?.characters || []).map(person => [person.id, person]));
  const characters = new Map([...sceneActors.values()].filter(person => !['offscreen', 'absent'].includes(person.scope))
    .map(({ id, state, anchor_id, scope }) => [id, { id, state: explicit.get(id)?.state || state,
      required: scope === 'required', ...(anchor_id && { anchor_id }) }]));
  for (const person of shotCharacters) characters.set(person.id, { ...characters.get(person.id), ...person });
  if (repair?.required_character_ids !== undefined) {
    const ids = repair.required_character_ids;
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
      throw new Error('修补的 required_character_ids 需要唯一的角色 ID 列表');
    }
    for (const id of ids) {
      const actor = characters.get(id);
      const tracked = sceneActors.get(id);
      const state = explicit.get(id)?.state || scene?.seated_states?.[id] || tracked?.state;
      characters.set(id, { id, state, ...actor, required: true,
        ...(actor?.anchor_id || tracked?.anchor_id ? { anchor_id: actor?.anchor_id || tracked.anchor_id } : {}) });
    }
  }
  for (const actor of shot.first_frame?.characters || []) {
    const anchor = sceneSeats[actor.id];
    if (anchor) characters.set(actor.id, { id: actor.id, anchor_id: anchor, ...characters.get(actor.id) });
  }
  for (const [id, person] of characters) {
    if (sceneSeats[id] && !Object.hasOwn(person, 'anchor_id')) {
      characters.set(id, { ...person, anchor_id: sceneSeats[id] });
    }
  }

  const boxes = profile?.anchors || {};
  const seats = profile?.seats || {};
  const ids = new Set([...Object.keys(boxes), ...Object.keys(seats), ...assignedSeats,
    ...[...characters.values()].map(person => person.anchor_id).filter(Boolean)]);
  const { crop_box: crop, source_size: size } = camera.meta || {};
  const anchors = [...ids].map(id => {
    const seat = seats[id];
    const box = boxes[seat?.upper_anchor] || boxes[id];
    const anchor = { id, label: seat?.label || profile?.aliases?.[id]?.[0] || id,
      ...((seat || assignedSeats.has(id)) && { exclusive: true }) };
    if (!box || !crop || !size) return anchor;
    const [left, top, right, bottom] = box;
    const x = (left + right) * size.width / 2 - crop.x;
    const y = (top + bottom) * size.height / 2 - crop.y;
    const visible = x >= 0 && x < crop.width && y >= 0 && y < crop.height;
    return { ...anchor, visible, ...(visible && { center: [x / crop.width, y / crop.height] }) };
  });
  const seatAnchors = new Map(anchors.filter(anchor => anchor.exclusive).map(anchor => [anchor.id, anchor]));
  for (const [id, person] of characters) {
    if (seatAnchors.get(person.anchor_id)?.visible === true && !person.required) {
      characters.set(id, { ...person, required: true });
    }
  }
  for (const id of new Set([...sceneActors.keys(), ...Object.keys(scene?.seated_states || {})])) {
    const tracked = sceneActors.get(id);
    if (characters.has(id) || tracked?.scope === 'absent') continue;
    const anchor_id = tracked?.anchor_id || sceneSeats[id];
    const seat = seatAnchors.get(anchor_id);
    if (!seat || seat.visible === false) continue;
    const state = scene?.seated_states?.[id] || tracked?.state;
    if (state) characters.set(id, { id, state, anchor_id, required: seat.visible === true });
  }
  const props = frameState?.props.filter(prop => prop.scope === 'if_visible');
  return { characters: [...characters.values()], anchors, ...(props?.length && { props }) };
}

function cameraRelationship(previous, current) {
  if (!previous?.camera_base_image || !current?.camera_base_image) return null;
  if (previous.camera_base_image === current.camera_base_image) return 'edit';
  const a = previous.meta;
  const b = current.meta;
  if (!a?.reference_view_id || a.reference_view_id !== b?.reference_view_id) return null;
  if (a.source_image && a.source_image === b.source_image && a.crop_box && isDeepStrictEqual(a.crop_box, b.crop_box)) {
    return 'edit';
  }
  return 'reference';
}

function visualTransition(transition, camera, next) {
  const changedView = (camera?.meta?.seat_framing || next?.meta?.seat_framing)
    && camera?.meta?.reference_view_id && next?.meta?.reference_view_id
    && camera.meta.reference_view_id !== next.meta.reference_view_id;
  return transition === 'continuous' && changedView ? 'cut' : transition;
}

export function keyframeRepairRevisions(placement, shots) {
  if (!placement || (placement.storyboard_revision && placement.storyboard_revision !== cameraFramingRevision(shots))) return {};
  const byId = new Map(shots.map(shot => [shot.shot_id, shot]));
  return Object.fromEntries(Object.entries(placement.shot_repairs || {}).filter(([id]) => byId.has(id))
    .map(([id, repair]) => {
      const state = [repair, placement.shots?.[id], placement.scenes?.[byId.get(id).scene_id],
        placement.image_size, placement.existing_frame_size];
      return [id, createHash('sha256').update(JSON.stringify(state)).digest('hex')];
    }));
}

export async function runKeyframeStage(shots, art, camera, models, options = {}) {
  const onlyShotIds = options.onlyShotIds ?? (options.onlyShotId ? new Set([options.onlyShotId]) : null);
  const unknown = onlyShotIds && [...onlyShotIds].find(id => !shots.some(shot => shot.shot_id === id));
  if (unknown) throw new Error('找不到指定镜头：' + unknown);
  const cameras = new Map(camera.results.map(result => [result.shot_id, result]));
  const revision = cameraFramingRevision(shots);
  const wantsFraming = options.framingPlan?.storyboard_revision === revision;
  const frames = wantsFraming ? options.framingPlan?.shots : null;
  const profiles = camera.results.some(result => result.meta?.source_image && result.meta?.crop_box)
    || frames
    ? await loadCameraFraming() : new Map();
  const placement = options.placement;
  const stalePlacement = placement?.storyboard_revision && placement.storyboard_revision !== revision;
  const currentPlacement = stalePlacement ? undefined : placement;
  const keyframeModel = models.keyframeConfig?.model;
  const fixedWideFrame = isGptImage2Model(keyframeModel);
  const configuredSize = imageRequestSize(keyframeModel, currentPlacement?.image_size ?? models.keyframeConfig?.size);
  const byId = new Map(shots.map(shot => [shot.shot_id, shot]));
  const repairs = options.repairRevisions ? currentPlacement?.shot_repairs : null;
  const scenes = new Map((options.scenes || []).map(scene => [scene.scene_id, scene]));
  const states = new Map();
  const profileFor = camera => camera?.meta?.source_image && profiles.get(resolve(camera.meta.source_image));
  const stateFor = shot => {
    const scene = scenes.get(shot.scene_id);
    if (!scene || !models.keyframeSceneModel) return null;
    if (!states.has(shot.scene_id)) {
      const sceneShots = shots.filter(item => item.scene_id === shot.scene_id);
      states.set(shot.scene_id, resolveSceneFrameState(scene, sceneShots, id => {
        const profile = profileFor(cameras.get(id));
        return [...Object.keys(profile?.seats || {}), ...Object.keys(profile?.anchors || {})].map(id => ({
          id, ...(profile?.seats?.[id]?.label || profile?.aliases?.[id]?.[0]
            ? { label: profile.seats?.[id]?.label || profile.aliases[id][0] } : {}),
        }));
      }, models.keyframeSceneModel, options.checkpoint));
    }
    return states.get(shot.scene_id);
  };
  const dependencies = new Map();
  const continuousRefs = new Map();
  const seen = new Set();
  for (const [index, shot] of shots.entries()) {
    const previous = shots[index - 1];
    const explicit = repairs?.[shot.shot_id]?.reference_shot_id;
    const transition = previous && (options.videoModes?.[previous.shot_id] ?? visualTransition(
      previous.transition_to_next, cameras.get(previous.shot_id), cameras.get(shot.shot_id)));
    const continuous = transition === 'continuous' && previous.scene_id && previous.scene_id === shot.scene_id;
    const reference = explicit ? byId.get(explicit) : continuous ? previous : null;
    if (continuous && reference?.shot_id === previous.shot_id) continuousRefs.set(shot.shot_id, previous.shot_id);
    if (reference?.scene_id && reference.scene_id === shot.scene_id && seen.has(reference.shot_id)
        && (continuousRefs.has(shot.shot_id) || frames?.[shot.shot_id] || frames?.[reference.shot_id]
          || cameraRelationship(cameras.get(reference.shot_id), cameras.get(shot.shot_id)))) {
      dependencies.set(shot.shot_id, reference.shot_id);
    }
    seen.add(shot.shot_id);
  }
  const result = await runShotStage('keyframe', shots, async (shot, dir, predecessor, prior) => {
    let cameraResult = cameras.get(shot.shot_id);
    if (cameraResult?.status !== 'succeeded' || !cameraResult.camera_base_image) {
      return { status: 'blocked', issue: '本镜的无人机位底图尚未生成' };
    }
    const framing = frames?.[shot.shot_id];
    let cameraOverride;
    if (framing && !isDeepStrictEqual(cameraResult.framing, framing)) {
      cameraOverride = await frameFallbackShot(shot, art.downstream_bindings.scene_views_by_location, profiles,
        dir && join(dir, 'reframed'), framing);
      if (cameraOverride.status !== 'succeeded') {
        return { status: 'needs_reframe', issue: cameraOverride.issue };
      }
      cameraResult = cameraOverride;
    }
    const continuityId = continuousRefs.get(shot.shot_id);
    const savedImage = async path => typeof path === 'string' && await stat(path).then(file => file.isFile() && file.size > 0, () => false);
    const previousImage = predecessor?.status === 'succeeded' && (predecessor.first_frame_image || predecessor.first_frame?.file_path);
    const hasPreviousImage = await savedImage(previousImage);
    if (continuityId && !hasPreviousImage) {
      return { status: 'blocked', stage: 'continuity_reference', issue: `连续镜头需要 ${continuityId} 的可用首帧，请先生成该镜头` };
    }
    let frameState;
    try {
      frameState = (await stateFor(shot))?.get(shot.shot_id);
    } catch (error) {
      return { status: 'failed', stage: 'scene_state', issue: `场次状态校验失败：${error.message}` };
    }
    const render = async () => {
      const framedShot = applyCameraFraming(shot, cameraResult.framing);
      const { shot_id, first_frame, shot_spec } = framedShot;
      const profile = profileFor(cameraResult);
      const shotPlacement = currentPlacement?.shots?.[shot_id];
      const trackedProps = frameState?.props || [];
      const declarations = new Map(trackedProps.filter(prop => prop.scope === 'required').map(prop => [prop.item, prop]));
      for (const prop of first_frame?.props || []) declarations.set(prop.item, {
        ...prop, appearance: prop.appearance || declarations.get(prop.item)?.appearance || '',
      });
      for (const prop of shotPlacement?.props || []) {
        if (!declarations.has(prop.item)) declarations.set(prop.item, prop);
      }
      const props = [...declarations.values()].map(({ item, appearance, state }) => ({ item, appearance, state }));
      const repair = repairs?.[shot_id];
      const context = keyframePlacementContext(framedShot, cameraResult, profile, currentPlacement, frameState, repair);
      if (context.props) context.props = context.props.filter(prop => !declarations.has(prop.item));
      const original = repair?.edit_existing && (prior?.first_frame_image || prior?.first_frame?.file_path || prior?.previous_frame_image);
      const previousShot = byId.get(predecessor?.shot_id);
      const previousCamera = predecessor?.camera_override
        || ((!predecessor?.camera_source || predecessor.camera_source === options.cameraSource) && cameras.get(predecessor?.shot_id));
      const mode = hasPreviousImage && (cameraRelationship(previousCamera, cameraResult) ?? (continuityId ? 'reference' : null));
      const previousSize = predecessor?.image_size || currentPlacement?.existing_frame_size;
      const keepReferenceSize = !fixedWideFrame && mode === 'edit' && repair?.reference_shot_id && previousSize;
      const targetSize = keepReferenceSize || configuredSize;
      const compatibleSize = !targetSize || !previousSize || targetSize === previousSize
        || (fixedWideFrame && imageRequestSize(keyframeModel, previousSize) === previousSize);
      const canEditPrevious = mode === 'edit' && compatibleSize;
      let editReference;
      let continuityReference;
      if (await savedImage(original)) {
        editReference = { shot_id, image: original, mode: 'repair', instructions: repair.instructions };
        if (continuityId) continuityReference = { shot_id: continuityId, image: previousImage };
      } else if (mode) {
        editReference = {
          shot_id: previousShot.shot_id, image: previousImage, mode: canEditPrevious ? 'edit' : 'reference',
          characters: predecessor.prompt_fields?.characters || [],
          props: predecessor.prompt_fields?.props || [],
          instructions: repair?.instructions,
          ...(continuityId && {
            continuous: true,
            offscreen_props: trackedProps.filter(prop => prop.scope === 'offscreen').map(prop => prop.item),
          }),
        };
      }
      const input = {
        camera_base_image: cameraResult.camera_base_image,
        visual_style: art.visual_style,
        character_images: art.downstream_bindings.character_images,
        prop_images: art.downstream_bindings.prop_images,
        storyboard_shot: { shot_id, first_frame: first_frame && { ...first_frame, props }, shot_spec },
        placement_context: context,
        ...(editReference && { edit_reference: editReference }),
        ...(continuityReference && { continuity_reference: continuityReference }),
        ...(repair?.instructions && !editReference && { edit_instructions: repair.instructions }),
        ...(repair?.placement_on_timeout && { placement_on_timeout: repair.placement_on_timeout }),
      };
      await record(dir, shot_id + '_input', input);
      const size = !fixedWideFrame && editReference?.mode === 'repair'
        ? prior?.image_size || currentPlacement?.existing_frame_size || targetSize
        : targetSize;
      const frame = await (models.keyframeFn || createKeyframe)(input, {
        ...models.keyframeConfig,
        ...(size && { size }),
        outputDir: dir || models.keyframeConfig?.outputDir,
      });
      return {
        ...frame,
        ...(options.cameraSource && { camera_source: options.cameraSource }),
        ...(frameState && { scene_frame_state: frameState }),
        ...(cameraOverride || (onlyShotIds && options.previous
          && options.cameraSource !== (options.previous.camera_source ?? 'camera'))
          ? { camera_override: cameraOverride || cameraResult } : {}),
        ...(editReference && { edit_reference: { mode: editReference.mode, shot_id: editReference.shot_id } }),
        ...(continuityId && { continuity_reference_shot_id: continuityId, continuity_reference_image: previousImage }),
      };
    };
    const firstResult = await render();
    const { method, reference_view_id, required_anchors } = cameraResult.meta || {};
    const profile = profileFor(cameraResult);
    const missing = [...(firstResult.placement_plan?.missing || []), ...(firstResult.placement_plan?.missing_props || [])];
    if (firstResult.status !== 'needs_reframe' || method !== 'crop' || !profile
        || !missing.some(person => person.reason_code === 'out_of_frame'
          || (person.anchor_id && profile.anchors[profile.seats?.[person.anchor_id]?.upper_anchor || person.anchor_id]))) {
      return firstResult;
    }
    const effective = applyCameraFraming(shot, cameraResult.framing);
    const widened = await frameFallbackShot(shot, art.downstream_bindings.scene_views_by_location, profiles,
      dir && join(dir, 'reframed'), {
        opening_camera: { ...effective.opening_camera, reference_view_id, required_anchors, crop_scale: 1,
          shot_size: '全景', fov_deg: 62, empty_composition: '沿用当前视角并保留完整场景取景，以容纳必入画主体。' },
        frame_layout: effective.first_frame.frame_layout,
        scene_layout: effective.scene_layout,
      });
    if (widened.status !== 'succeeded') return firstResult;
    cameraResult = cameraOverride = widened;
    return { ...await render(), reframe_reason: firstResult.issue };
  }, { ...options, dependencies, continuousRefs });
  return stalePlacement ? { ...result, placement_note: '项目座位和逐镜摆位要求对应旧分镜，本次按当前分镜安排。' } : result;
}

export function attachVisualResults(sheet, camera, keyframe) {
  const bind = stage => new Map((stage?.results || []).map(result => [result.shot_id, result]));
  const cameras = bind(camera);
  const keyframes = bind(keyframe);
  const cameraFor = id => keyframes.get(id)?.camera_override || cameras.get(id);
  const attach = (shot, index, shots) => {
    const camera = cameraFor(shot.shot_id);
    const next = cameraFor(shots[index + 1]?.shot_id);
    const transition = visualTransition(shot.transition_to_next, camera, next);
    return {
      ...applyCameraFraming(shot, camera?.framing),
      ...(transition !== shot.transition_to_next && { transition_to_next: transition }),
      media: { camera_setup: camera || null, keyframe: keyframes.get(shot.shot_id) || null },
    };
  };
  return {
    ...sheet,
    shots: sheet.shots.map(attach),
    scenes: sheet.scenes.map(scene => ({
      ...scene,
      shots: scene.shots.map(attach),
    })),
  };
}

export function artFailure(art) {
  const failed = [...(art.characters || []), ...(art.props || []), ...(art.locations || [])]
    .filter(asset => !['succeeded', 'skipped'].includes(asset.status))
    .map(asset => `${asset.id}：${asset.issue || asset.status}`);
  return [art.issue, ...failed].filter(Boolean).join('；') || `美术资产未就绪：${art.status}`;
}
