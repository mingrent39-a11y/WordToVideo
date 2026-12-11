import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildArtInput,
  buildDirectionSpec,
  buildFinalBundle,
  buildScriptInput,
  buildScriptNodeInput,
  createSession as createOutlineSession,
  runTurn as runOutlineTurn,
} from '../outline_node_v1/node.mjs';
import {
  buildActionInputs,
  createScript,
  validateOutline,
} from '../script_node_v1/node.mjs';
import { createActionSequence } from '../action_sequence_node_v2/node.mjs';
import {
  buildStoryboardInput,
  createStoryboard,
} from '../storyboard_node_v1/node.mjs';
import { check as checkStoryboard } from '../storyboard_node_v1/check.mjs';
import { createCameraSetup } from '../camera_setup_node_v1/node.mjs';
import { createKeyframe } from '../keyframe_node_v1/node.mjs';
import { artFailure, runArtStage, runCameraStage, runKeyframeStage, runSceneAtlasStage, runSceneLayoutStage } from './visual-stages.mjs';
import { ATLAS_STYLES, mergeSceneBindings } from '../scene_atlas_v1/node.mjs';

async function saveJson(filePath, value) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(tmpPath, filePath);
}

function pad3(index) {
  return String(index + 1).padStart(3, '0');
}

function pad2(num) {
  return String(num).padStart(2, '0');
}

export {
  buildArtInput,
  buildDirectionSpec,
  buildFinalBundle,
  buildScriptInput,
  buildScriptNodeInput,
  createOutlineSession,
};

/**
 * 封装一轮大纲多轮交互，直接复用 outline_node_v1（方案 B 双步架构）
 */
export async function stepOutlineTurn(session, turnInput, models, hooks = {}) {
  const outlineModels = models?.complete
    ? models
    : {
        updaterModel: models.outlineUpdaterModel || models.updaterModel,
        guideModel: models.outlineGuideModel || models.guideModel,
      };
  return runOutlineTurn(session, turnInput, outlineModels, hooks);
}

function normalizePipelineModels(models) {
  if (models && typeof models.complete === 'function') {
    return {
      scriptModel: models,
      actionModel: models,
      storyboardModel: models,
      imageConfig: {},
      cameraSetupFn: createCameraSetup,
      keyframeFn: createKeyframe,
    };
  }
  return {
    scriptModel: models.scriptModel,
    actionModel: models.actionModel,
    storyboardModel: models.storyboardModel,
    imageConfig: models.imageConfig || {},
    cameraSetupFn: models.cameraSetupFn || createCameraSetup,
    keyframeFn: models.keyframeFn || createKeyframe,
  };
}

/**
 * 将大纲、剧本、动作序列和逐场分镜汇总为面向用户的统一分镜表结构
 */
export function assembleStoryboardSheet({
  outline = null,
  script_outline,
  script,
  action_results,
  storyboard_results,
  media_results = [],
}) {
  const mediaByShotId = new Map(media_results.map(item => [item.shot_id, item]));
  const flatShots = [];
  const sceneSummaries = [];
  let totalDuration = 0;

  for (const [sceneIndex, scene] of script.scenes.entries()) {
    const actionRes = action_results[sceneIndex];
    const sbRes = storyboard_results[sceneIndex];
    const sceneShots = [];

    for (const [shotIndex, shot] of (sbRes?.shots || []).entries()) {
      const shotId = `S${pad2(sceneIndex + 1)}-${pad2(shotIndex + 1)}`;
      const spec = shot.shot_spec;
      const duration = spec?.shot?.duration_seconds ?? 0;
      totalDuration += duration;
      const media = mediaByShotId.get(shotId) || null;

      const entry = {
        shot_id: shotId,
        raw_shot_id: shot.shot_id || shotId,
        global_index: flatShots.length + 1,
        scene_index: sceneIndex + 1,
        scene_id: scene.id,
        location: scene.location,
        shot_index_in_scene: shotIndex + 1,
        duration_seconds: duration,
        transition_to_next: shot.transition_to_next || null,
        ...(shot.camera_change && { camera_change: shot.camera_change }),
        source_action_indices: shot.source_action_indices,
        grouping_reason: shot.grouping_reason,
        opening_camera: shot.opening_camera,
        first_frame: shot.first_frame || null,
        camera_movement: spec.camera_movement,
        scene_layout: spec.scene_layout,
        music: spec.music ?? false,
        action_sequence: spec.shot.action_sequence,
        characters: spec.shot.characters,
        continuity_locks: spec.shot.continuity_locks,
        shot_spec: spec,
        media: media
          ? {
              camera_setup: media.camera_setup || null,
              keyframe: media.keyframe || null,
            }
          : null,
      };
      sceneShots.push(entry);
      flatShots.push(entry);
    }

    sceneSummaries.push({
      scene_index: sceneIndex + 1,
      scene_id: scene.id,
      location: scene.location,
      spatial_context: scene.spatial_context,
      characters: scene.characters,
      props: scene.props,
      script: scene.script,
      action_count: actionRes?.action_sequence?.length ?? 0,
      shot_count: sceneShots.length,
      duration_seconds: sceneShots.reduce((sum, s) => sum + s.duration_seconds, 0),
      shots: sceneShots,
    });
  }

  return {
    generated_at: new Date().toISOString(),
    meta: {
      title_zh: outline?.meta?.title_zh || '剧本分镜表',
      title_en: outline?.meta?.title_en || '',
      logline: outline?.meta?.logline || '',
      teaching_context: outline?.meta?.teaching_context || '',
      visual_style: outline?.direction?.visual_style || null,
      camera_feel: outline?.direction?.camera_feel || null,
      target_duration_range: outline?.direction?.duration_range || null,
      total_scenes: sceneSummaries.length,
      total_shots: flatShots.length,
      estimated_total_duration_seconds: totalDuration,
    },
    script_outline,
    outline,
    scenes: sceneSummaries,
    shots: flatShots,
  };
}

/**
 * 将完整分镜表渲染为易读的 Markdown 表格，方便复制到飞书/Notion/文档
 */
export function renderStoryboardMarkdown(sheet) {
  const m = sheet.meta;
  const lines = [];
  lines.push(`# ${m.title_zh}${m.title_en ? `（${m.title_en}）` : ''} — 完整分镜表`);
  lines.push('');
  if (m.logline) lines.push(`- **梗概**：${m.logline}`);
  if (m.visual_style?.label) lines.push(`- **画面风格**：${m.visual_style.label}（${m.visual_style.details || ''}）`);
  if (m.camera_feel?.label) lines.push(`- **镜头感**：${m.camera_feel.label}（${m.camera_feel.details || ''}）`);
  if (m.target_duration_range) {
    lines.push(`- **目标时长范围**：约 ${m.target_duration_range.min_sec}~${m.target_duration_range.max_sec} 秒`);
  }
  lines.push(`- **分镜统计**：共 ${m.total_scenes} 场 / ${m.total_shots} 个镜头 / 估算总时长 ${m.estimated_total_duration_seconds} 秒`);
  lines.push('');

  const esc = s => String(s ?? '').replaceAll('|', '\\|').replaceAll('\n', '<br>');

  for (const scene of sheet.scenes) {
    lines.push(`## 第 ${scene.scene_index} 场：${scene.scene_id} · ${scene.location.name}（${scene.shot_count} 镜 / ${scene.duration_seconds}s）`);
    lines.push('');
    lines.push(`> **空间说明**：${scene.spatial_context || '无'}`);
    lines.push(`> **本场剧本**：${scene.script}`);
    lines.push('');
    lines.push('| 镜号 | 时长 | 景别与开场机位 | 构图与首帧布局 | 运镜 | 动作时间轴与道具 | 出场人物 | 分组切点理由 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const shot of scene.shots) {
      const cam = `${shot.opening_camera.shot_size}；${shot.opening_camera.angle}`;
      const comp = [shot.opening_camera.empty_composition ?? shot.opening_camera.composition, shot.first_frame?.frame_layout || shot.first_frame?.scene_layout].filter(Boolean).join(' / ');
      const actions = shot.action_sequence
        .map(a => {
          const dlg = a.speaker && a.line ? ` [${a.speaker}: "${a.line}"]` : '';
          return `[${a.start_seconds}-${a.end_seconds}s] ${a.action}${dlg}${a.props ? `（道具：${a.props}）` : ''}`;
        })
        .join('<br>');
      const chars = shot.characters.map(c => `${c.id}${c.appearance ? `(${c.appearance})` : ''}`).join('、') || '空镜';
      lines.push(
        `| ${esc(shot.shot_id)} | ${shot.duration_seconds}s | ${esc(cam)} | ${esc(comp)} | ${esc(shot.camera_movement)} | ${esc(actions)} | ${esc(chars)} | ${esc(shot.grouping_reason)} |`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * 端到端执行下游流水线：
 * script_outline → script_node_v1 → action_sequence_node_v2 → storyboard_node_v1 → (可选) camera_setup / keyframe
 */
export async function runDownstreamPipeline(input, models, options = {}) {
  const {
    runDir = null,
    shotConstraints = undefined,
    maxAttempts = 2,
    media: mediaOptions = {},
    onEvent = () => {},
  } = options;

  const {
    scriptModel,
    actionModel,
    storyboardModel,
    imageConfig,
    cameraSetupFn,
    keyframeFn,
  } = normalizePipelineModels(models);

  const outline = input?.draft_outline || input?.outline || null;
  let scriptInput;
  if (input?.script_input && typeof input.script_input === 'object') {
    scriptInput = structuredClone(input.script_input);
  } else if (typeof input?.script_outline === 'string') {
    scriptInput = {};
    for (const key of ['script_outline', 'characters', 'locations', 'locked_dialogue', 'target_duration_range']) {
      if (input[key] !== undefined) scriptInput[key] = structuredClone(input[key]);
    }
  } else {
    scriptInput = buildScriptInput(outline);
  }
  validateOutline(scriptInput);

  const directionSpec = options.directionSpec
    ?? input?.direction_spec
    ?? (outline?.direction?.camera_feel?.label ? buildDirectionSpec(outline) : undefined);

  const emit = async (type, payload = {}) => {
    await onEvent({ type, timestamp: new Date().toISOString(), ...payload });
  };

  if (runDir) {
    await mkdir(join(runDir, '02_script', 'scenes'), { recursive: true });
    await mkdir(join(runDir, '03_actions'), { recursive: true });
    await mkdir(join(runDir, '04_storyboard'), { recursive: true });
    if (outline) await saveJson(join(runDir, '01_outline.json'), outline);
    await saveJson(join(runDir, '01_script_input.json'), scriptInput);
    if (directionSpec) await saveJson(join(runDir, '01_direction_spec.json'), directionSpec);
  }

  // ==================== Step 0: scene_layout_node_v1（空间契约推导） ====================
  const sceneLayoutOverrides = input?.scene_layout_overrides ?? options.sceneLayoutOverrides;
  const sceneLayoutStage = outline ? await runSceneLayoutStage(outline, {
    overrides: sceneLayoutOverrides,
    runDir,
    onEvent: ({ type, ...event }) => emit(type, event),
  }) : null;

  // ==================== Step 0.5: scene_atlas_v1（预置场景图集兜底） ====================
  // 图集优先：命中的地点直接拿已验收四视图，未命中的才回落美术节点生成。
  // 只在开启画面生成时介入；纯文本分镜表保持原行为，不被图集视角约束。
  const visualRequested = Boolean(
    mediaOptions.enable_art_assets || mediaOptions.enable_camera_setup || mediaOptions.enable_keyframe,
  );
  const atlasEnabled = visualRequested
    && mediaOptions.enable_scene_atlas !== false
    && input?.scene_atlas !== false
    && Boolean(sceneLayoutStage);
  const sceneAtlasStage = atlasEnabled
    ? await runSceneAtlasStage(sceneLayoutStage, {
        style: mediaOptions.scene_atlas_style ?? input?.scene_atlas?.style ?? 'auto',
        allowAnyStyle: Boolean(mediaOptions.scene_atlas_allow_any_style ?? input?.scene_atlas?.allow_any_style),
        variant: mediaOptions.scene_atlas_variant ?? input?.scene_atlas?.variant,
        atlasByLocation: mediaOptions.scene_atlas_by_location ?? input?.scene_atlas?.atlas_by_location,
        runDir,
        onEvent: ({ type, ...event }) => emit(type, event),
      })
    : null;

  // ==================== Step 1: script_node_v1 ====================
  await emit('stage_start', { stage: 'script', label: '剧本拆场与扩写（script_node_v1）' });
  let plannedScenes = [];
  const script = await createScript(scriptInput, scriptModel, {
    async onPlan(plans) {
      plannedScenes = plans;
      if (runDir) await saveJson(join(runDir, '02_script', 'scene_plan.json'), { scene_plan: plans });
      await emit('script_planned', {
        stage: 'script',
        total_scenes: plans.length,
        scene_ids: plans.map(p => p.id),
      });
    },
    async onScene(scene, index) {
      if (runDir) await saveJson(join(runDir, '02_script', 'scenes', pad3(index) + '.json'), scene);
      await emit('script_scene_done', {
        stage: 'script',
        scene_index: index + 1,
        total_scenes: plannedScenes.length,
        scene_id: scene.id,
        location: scene.location?.name,
      });
    },
  });
  if (runDir) await saveJson(join(runDir, '02_script', 'script.json'), script);
  const actionInputs = buildActionInputs(script);
  await emit('stage_done', {
    stage: 'script',
    total_scenes: script.scenes.length,
  });

  // ==================== Step 2: action_sequence_node_v2 ====================
  await emit('stage_start', {
    stage: 'action_sequence',
    label: '动作单元拆解（action_sequence_node_v2）',
    total_scenes: actionInputs.length,
  });
  const actionResults = [];
  for (const [index, actionInput] of actionInputs.entries()) {
    if (runDir) await saveJson(join(runDir, '03_actions', `${pad3(index)}_input.json`), actionInput);
    await emit('action_scene_start', {
      stage: 'action_sequence',
      scene_index: index + 1,
      total_scenes: actionInputs.length,
      scene_id: actionInput.scene.id,
    });

    const actionRes = await createActionSequence(actionInput, actionModel, { maxAttempts });
    if (runDir) await saveJson(join(runDir, '03_actions', `${pad3(index)}_result.json`), actionRes);

    if (actionRes.status !== 'ready') {
      const reason = `场次 ${actionInput.scene.id} 动作拆解未就绪（${actionRes.status}）：${(actionRes.issues || []).join('；')}`;
      await emit('stage_error', { stage: 'action_sequence', scene_id: actionInput.scene.id, error: reason });
      throw new Error(reason);
    }

    actionResults.push(actionRes);
    await emit('action_scene_done', {
      stage: 'action_sequence',
      scene_index: index + 1,
      total_scenes: actionInputs.length,
      scene_id: actionRes.scene_id,
      action_count: actionRes.action_sequence.length,
    });
  }
  await emit('stage_done', {
    stage: 'action_sequence',
    total_actions: actionResults.reduce((s, r) => s + r.action_sequence.length, 0),
  });

  let media = mediaOptions;
  let artResult = null;
  if (mediaOptions.enable_art_assets) {
    const artInput = input.art_input || (outline && buildArtInput(outline));
    if (!artInput) throw new Error('生成美术资产需要定稿大纲或 art_input');
    await emit('stage_start', { stage: 'art', label: '生成美术资产' });
    artResult = await runArtStage(artInput, models, {
      runDir,
      onEvent,
      outline,
      sceneLayoutOverrides,
      sceneLayoutStage,
      sceneAtlasStage,
      enableSceneAtlas: atlasEnabled,
      skipLocationIds: sceneAtlasStage?.matched_location_ids || [],
    });
    if (!artResult.all_ready) {
      const error = artFailure(artResult);
      await emit('stage_error', { stage: 'art', error });
      throw new Error(error);
    }
    await emit('stage_done', { stage: 'art' });
    media = { ...mediaOptions, ...artResult.downstream_bindings, visual_style: artResult.visual_style };
  }

  // 图集绑定优先于即时生成结果；美术节点未开启时也能为分镜/机位提供场景参考图。
  if (sceneAtlasStage && Object.keys(sceneAtlasStage.bindings).length) {
    const atlasVisualStyle = sceneAtlasStage.styles_used
      .map(id => ATLAS_STYLES[id]?.prompt)
      .filter(Boolean)
      .join('；');
    media = {
      ...media,
      scene_views_by_location: mergeSceneBindings(sceneAtlasStage.bindings, media.scene_views_by_location),
      ...(media.visual_style || !atlasVisualStyle ? {} : { visual_style: atlasVisualStyle }),
    };
  }

  // ==================== Step 3: storyboard_node_v1 ====================
  await emit('stage_start', {
    stage: 'storyboard',
    label: '分镜与运镜规划（storyboard_node_v1）',
    total_scenes: actionResults.length,
  });
  const storyboardResults = [];
  const storyboardInputs = [];

  for (const [index, actionInput] of actionInputs.entries()) {
    const actionRes = actionResults[index];
    const hasViewsByLoc = media.scene_views_by_location
      && typeof media.scene_views_by_location === 'object'
      && Object.keys(media.scene_views_by_location).length > 0;
    const sbExtra = {};
    if (shotConstraints !== undefined) sbExtra.shotConstraints = shotConstraints;
    if (directionSpec !== undefined) sbExtra.directionSpec = directionSpec;
    if (hasViewsByLoc) sbExtra.sceneViewsByLocation = media.scene_views_by_location;

    const sbInput = buildStoryboardInput(
      actionInput,
      actionRes,
      Object.keys(sbExtra).length ? sbExtra : undefined,
    );
    if (!hasViewsByLoc && Array.isArray(media.scene_views) && media.scene_views.length === 4) {
      sbInput.scene_views = media.scene_views.map(({ id, angle, adjacent_view_ids }) =>
        adjacent_view_ids === undefined ? { id, angle } : { id, angle, adjacent_view_ids });
    }
    storyboardInputs.push(sbInput);

    if (runDir) await saveJson(join(runDir, '04_storyboard', `${pad3(index)}_input.json`), sbInput);
    await emit('storyboard_scene_start', {
      stage: 'storyboard',
      scene_index: index + 1,
      total_scenes: actionResults.length,
      scene_id: actionInput.scene.id,
    });

    const sbRes = await createStoryboard(sbInput, storyboardModel, {
      maxAttempts,
      onProgress: event => emit('storyboard_model_progress', { stage: 'storyboard', scene_id: sbInput.scene_id, ...event }),
      onAttempt: event => emit('storyboard_attempt', { stage: 'storyboard', scene_id: sbInput.scene_id, ...event }),
    });
    if (runDir) await saveJson(join(runDir, '04_storyboard', `${pad3(index)}_result.json`), sbRes);

    if (sbRes.status !== 'ready') {
      const reason = `场次 ${actionInput.scene.id} 分镜规划未就绪（${sbRes.status}）：${(sbRes.issues || []).join('；')}`;
      await emit('stage_error', { stage: 'storyboard', scene_id: actionInput.scene.id, error: reason });
      throw new Error(reason);
    }

    storyboardResults.push(sbRes);
    await emit('storyboard_scene_done', {
      stage: 'storyboard',
      scene_index: index + 1,
      total_scenes: actionResults.length,
      scene_id: actionInput.scene.id,
      shot_count: sbRes.shots.length,
    });
  }
  await emit('stage_done', {
    stage: 'storyboard',
    total_shots: storyboardResults.reduce((s, r) => s + r.shots.length, 0),
  });

  // ==================== Step 4 (Optional): camera_setup & keyframe ====================
  const enableCameraSetup = Boolean(media.enable_camera_setup);
  const enableKeyframe = Boolean(media.enable_keyframe);
  const mediaResults = [];

  let visualAllReady = true;
  if (artResult && (enableCameraSetup || enableKeyframe)) {
    const { shots, scenes } = assembleStoryboardSheet({
      outline, script_outline: scriptInput.script_outline, script,
      action_results: actionResults, storyboard_results: storyboardResults,
    });
    const runOptions = { runDir, onEvent, scenes, placement: media.keyframe_placement };
    await emit('stage_start', { stage: 'media', label: '生成机位底图与首帧' });
    const camera = await runCameraStage(shots, artResult, models, runOptions);
    const keyframe = enableKeyframe ? await runKeyframeStage(shots, artResult, camera, models, runOptions) : null;
    const keyframes = new Map((keyframe?.results || []).map(result => [result.shot_id, result]));
    for (const result of camera.results) {
      mediaResults.push({ shot_id: result.shot_id, camera_setup: result, keyframe: keyframes.get(result.shot_id) || null });
    }
    visualAllReady = camera.all_ready && (!keyframe || keyframe.all_ready);
    if (runDir) await saveJson(join(runDir, '05_media_results.json'), mediaResults);
    await emit(visualAllReady ? 'stage_done' : 'stage_error', {
      stage: 'media', total_processed: mediaResults.length,
      ...(visualAllReady ? {} : { error: [...camera.failed_shots, ...(keyframe?.failed_shots || [])]
        .map(shot => shot.shot_id + '：' + shot.issue).join('；') }),
    });
  } else if (enableCameraSetup || enableKeyframe) {
    await emit('stage_start', {
      stage: 'media',
      label: '可选画面生成（机位图 / 首帧关键帧）',
      enable_camera_setup: enableCameraSetup,
      enable_keyframe: enableKeyframe,
    });

    const shots = storyboardResults.flatMap((result, sceneIndex) => result.shots.map((shot, shotIndex) => ({
      ...shot, scene_id: result.scene_id, shot_id: `S${pad2(sceneIndex + 1)}-${pad2(shotIndex + 1)}`,
    })));
    const reportShot = entry => emit('media_shot_done', {
      stage: 'media',
      shot_id: entry.shot_id,
      camera_status: entry.camera_setup?.status || 'disabled',
      keyframe_status: entry.keyframe?.status || 'disabled',
    });
    const viewsByLoc = media.scene_views_by_location;
    const legacyViews = media.scene_views;
    const hasByLoc = viewsByLoc && typeof viewsByLoc === 'object'
      && Object.values(viewsByLoc).some(v => Array.isArray(v) && v.length === 4);
    const hasLegacy = Array.isArray(legacyViews) && legacyViews.length === 4;

    for (const shot of shots) {
      const entry = { shot_id: shot.shot_id, camera_setup: null, keyframe: null };
      if (enableCameraSetup && (hasByLoc || hasLegacy)) {
        entry.camera_setup = await cameraSetupFn(
          {
            visual_style: media.visual_style,
            ...(hasByLoc ? { scene_views_by_location: viewsByLoc } : { scene_views: legacyViews }),
            storyboard_shot: shot,
          },
          {
            apiKey: media.camera_api_key || imageConfig.cameraApiKey,
            apiUrl: media.image_api_url || imageConfig.imageApiUrl,
            model: media.image_model || imageConfig.imageModel,
            outputDir: runDir ? join(runDir, '05_media', 'camera_setups') : undefined,
          },
        );
      } else if (enableCameraSetup) {
        entry.camera_setup = {
          status: 'skipped',
          issue: '未提供 scene_views_by_location（或兼容 scene_views）参考图，已跳过机位生图',
        };
      }
      mediaResults.push(entry);
      if (!enableKeyframe) await reportShot(entry);
    }

    if (enableKeyframe) {
      const visualStyle = media.visual_style || outline?.direction?.visual_style || null;
      const camera = {
        results: mediaResults.map(({ shot_id, camera_setup }) => {
          const camera_base_image = camera_setup?.camera_base_image || camera_setup?.camera_image?.file_path
            || media.camera_base_image || media.scene_image;
          return { ...camera_setup, shot_id, camera_base_image, status: camera_base_image ? 'succeeded' : 'blocked' };
        }),
      };
      const frames = visualStyle ? await runKeyframeStage(shots, {
        visual_style: visualStyle,
        downstream_bindings: { character_images: media.character_images || {}, prop_images: media.prop_images || {} },
      }, camera, {
        keyframeFn,
        keyframeSceneModel: models.keyframeSceneModel,
        keyframeConfig: {
          apiKey: media.keyframe_api_key || imageConfig.keyframeApiKey,
          apiUrl: media.image_api_url || imageConfig.imageApiUrl,
          model: media.image_model || imageConfig.imageModel,
          textApiKey: media.text_api_key || imageConfig.textApiKey,
          textApiUrl: media.text_api_url || imageConfig.textApiUrl,
          textModel: media.text_model || imageConfig.textModel,
          visionModel: imageConfig.visionModel,
          visionApiUrl: imageConfig.visionApiUrl,
          visionApiKey: imageConfig.visionApiKey,
          outputDir: runDir ? join(runDir, '05_media', 'keyframes') : undefined,
        },
      }, { scenes: script.scenes.map(scene => ({ ...scene, scene_id: scene.id })), placement: media.keyframe_placement }) : null;
      for (const [index, entry] of mediaResults.entries()) {
        if (!camera.results[index].camera_base_image) {
          entry.keyframe = {
            status: 'skipped',
            issue: '缺少机位底图（camera_base_image 或上游机位图），已跳过首帧生图',
          };
        } else {
          entry.keyframe = frames?.results[index] || {
            status: 'skipped',
            issue: '缺少 visual_style，已跳过首帧生图',
          };
        }
        await reportShot(entry);
      }
    }

    if (runDir) await saveJson(join(runDir, '05_media_results.json'), mediaResults);
    await emit('stage_done', { stage: 'media', total_processed: mediaResults.length });
  }

  // ==================== Final: Assemble Storyboard Sheet ====================
  const sheet = assembleStoryboardSheet({
    outline,
    script_outline: scriptInput.script_outline,
    script,
    action_results: actionResults,
    storyboard_results: storyboardResults,
    media_results: mediaResults,
  });
  const markdown = renderStoryboardMarkdown(sheet);

  if (runDir) {
    await saveJson(join(runDir, '05_final_storyboard_sheet.json'), sheet);
    await writeFile(join(runDir, '05_final_storyboard_sheet.md'), markdown, 'utf8');
  }

  if (visualAllReady) await emit('workflow_complete', {
    total_scenes: sheet.meta.total_scenes,
    total_shots: sheet.meta.total_shots,
    estimated_total_duration_seconds: sheet.meta.estimated_total_duration_seconds,
  });

  return {
    script_input: scriptInput,
    direction_spec: directionSpec || null,
    scene_layout: sceneLayoutStage?.layout || null,
    scene_manifests: sceneLayoutStage?.manifests_by_location || {},
    scene_plan: plannedScenes,
    script,
    action_inputs: actionInputs,
    action_results: actionResults,
    storyboard_inputs: storyboardInputs,
    storyboard_results: storyboardResults,
    art_result: artResult,
    media_results: mediaResults,
    visual_all_ready: visualAllReady,
    storyboard_sheet: sheet,
    storyboard_markdown: markdown,
  };
}

/**
 * 解析上游输入，生成标准 script_input 与可选 direction_spec
 */
export function resolveScriptStageInput(input, options = {}) {
  const outline = input?.draft_outline || input?.outline || null;
  let scriptInput;
  if (input?.script_input && typeof input.script_input === 'object') {
    scriptInput = structuredClone(input.script_input);
  } else if (typeof input?.script_outline === 'string') {
    scriptInput = {};
    for (const key of ['script_outline', 'characters', 'locations', 'locked_dialogue', 'target_duration_range']) {
      if (input[key] !== undefined) scriptInput[key] = structuredClone(input[key]);
    }
  } else {
    scriptInput = buildScriptInput(outline);
  }
  validateOutline(scriptInput);

  const directionSpec = options.directionSpec
    ?? input?.direction_spec
    ?? (outline?.direction?.camera_feel?.label ? buildDirectionSpec(outline) : undefined);

  return { outline, scriptInput, directionSpec };
}

/**
 * 单独执行：剧本 node（script_node_v1）
 */
export async function runScriptStage(input, scriptModel, options = {}) {
  const startedAt = Date.now();
  const { runDir = null, onEvent = () => {}, checkpoint } = options;
  const { outline, scriptInput, directionSpec } = resolveScriptStageInput(input, options);
  const emit = async (type, payload = {}) => {
    await onEvent({ type, timestamp: new Date().toISOString(), ...payload });
  };

  if (runDir) {
    await mkdir(join(runDir, '02_script', 'scenes'), { recursive: true });
    if (outline) await saveJson(join(runDir, '01_outline.json'), outline);
    await saveJson(join(runDir, '01_script_input.json'), scriptInput);
    if (directionSpec) await saveJson(join(runDir, '01_direction_spec.json'), directionSpec);
  }

  await emit('stage_start', { stage: 'script', label: '剧本拆场与扩写（script_node_v1）' });
  let plannedScenes = [];
  const script = await createScript(scriptInput, scriptModel, {
    savedPlan: await checkpoint?.read('plan'),
    loadScene: index => checkpoint?.read('scene-' + pad3(index)),
    async onPlan(plans) {
      plannedScenes = plans;
      await checkpoint?.write('plan', plans);
      if (runDir) await saveJson(join(runDir, '02_script', 'scene_plan.json'), { scene_plan: plans });
      await emit('script_planned', {
        stage: 'script',
        total_scenes: plans.length,
        scene_ids: plans.map(p => p.id),
      });
    },
    async onScene(scene, index) {
      await checkpoint?.write('scene-' + pad3(index), scene);
      if (runDir) await saveJson(join(runDir, '02_script', 'scenes', pad3(index) + '.json'), scene);
      await emit('script_scene_done', {
        stage: 'script',
        scene_index: index + 1,
        total_scenes: plannedScenes.length,
        scene_id: scene.id,
        location: scene.location?.name,
      });
    },
  });
  if (runDir) await saveJson(join(runDir, '02_script', 'script.json'), script);
  const actionInputs = buildActionInputs(script);
  await emit('stage_done', {
    stage: 'script',
    total_scenes: script.scenes.length,
  });

  return {
    script_input: scriptInput,
    direction_spec: directionSpec || null,
    scene_plan: plannedScenes,
    script,
    action_inputs: actionInputs,
    duration_ms: Date.now() - startedAt,
  };
}

/**
 * 单独执行：Action node（action_sequence_node_v2）
 */
export async function runActionStage(actionInputs, actionModel, options = {}) {
  const startedAt = Date.now();
  const { runDir = null, maxAttempts = 2, onEvent = () => {}, checkpoint } = options;
  const emit = async (type, payload = {}) => {
    await onEvent({ type, timestamp: new Date().toISOString(), ...payload });
  };

  if (runDir) {
    await mkdir(join(runDir, '03_actions'), { recursive: true });
  }

  await emit('stage_start', {
    stage: 'action_sequence',
    label: '动作单元拆解（action_sequence_node_v2）',
    total_scenes: actionInputs.length,
  });

  const actionResults = [];
  const failedScenes = [];
  for (const [index, actionInput] of actionInputs.entries()) {
    if (runDir) await saveJson(join(runDir, '03_actions', `${pad3(index)}_input.json`), actionInput);
    const sceneStart = Date.now();
    await emit('action_scene_start', {
      stage: 'action_sequence',
      scene_index: index + 1,
      total_scenes: actionInputs.length,
      scene_id: actionInput.scene.id,
    });

    const checkpointKey = 'scene-' + pad3(index);
    const saved = await checkpoint?.read(checkpointKey);
    const actionRes = saved ?? await createActionSequence(actionInput, actionModel, { maxAttempts });
    const enrichedRes = saved ?? { ...actionRes, duration_ms: Date.now() - sceneStart };
    if (!saved && actionRes.status === 'ready') await checkpoint?.write(checkpointKey, enrichedRes);
    if (runDir) await saveJson(join(runDir, '03_actions', `${pad3(index)}_result.json`), enrichedRes);
    actionResults.push(enrichedRes);

    if (actionRes.status !== 'ready') {
      const reason = `场次 ${actionInput.scene.id} 动作拆解未就绪（${actionRes.status}）：${(actionRes.issues || []).join('；')}`;
      failedScenes.push({ scene_id: actionInput.scene.id, status: actionRes.status, issues: actionRes.issues || [], reason });
      await emit('stage_error', { stage: 'action_sequence', scene_id: actionInput.scene.id, error: reason });
    } else {
      await emit('action_scene_done', {
        stage: 'action_sequence',
        scene_index: index + 1,
        total_scenes: actionInputs.length,
        scene_id: actionRes.scene_id,
        action_count: actionRes.action_sequence.length,
      });
    }
  }

  const totalActions = actionResults.reduce((s, r) => s + (r.action_sequence?.length || 0), 0);
  await emit('stage_done', {
    stage: 'action_sequence',
    total_actions: totalActions,
    all_ready: failedScenes.length === 0,
  });

  return {
    action_inputs: actionInputs,
    action_results: actionResults,
    all_ready: failedScenes.length === 0,
    failed_scenes: failedScenes,
    duration_ms: Date.now() - startedAt,
  };
}

/**
 * 单独执行：分镜 node（storyboard_node_v1）并汇总分镜表
 */
export async function runStoryboardStage(params, storyboardModel, options = {}) {
  const startedAt = Date.now();
  const {
    outline = null,
    scriptInput = null,
    script,
    actionInputs,
    actionResults,
    directionSpec = undefined,
    shotConstraints = undefined,
    media = {},
  } = params;
  const { runDir = null, maxAttempts = 2, onEvent = () => {}, checkpoint } = options;
  if (!Array.isArray(script?.scenes) || !script.scenes.length || !Array.isArray(actionInputs) || !Array.isArray(actionResults)
      || script.scenes.length !== actionInputs.length || actionInputs.length !== actionResults.length) {
    throw new Error('分镜需要对应的剧本场次、动作输入和动作结果，请检查上游场次数量');
  }
  for (const [index, scene] of script.scenes.entries()) {
    if (!scene?.id || actionInputs[index]?.scene?.id !== scene.id || actionResults[index]?.scene_id !== scene.id) {
      throw new Error(`第 ${index + 1} 场的剧本和动作序列场次不一致，请检查上游场次顺序`);
    }
  }
  const emit = async (type, payload = {}) => {
    await onEvent({ type, timestamp: new Date().toISOString(), ...payload });
  };

  if (runDir) {
    await mkdir(join(runDir, '04_storyboard'), { recursive: true });
  }

  await emit('stage_start', {
    stage: 'storyboard',
    label: '分镜与运镜规划（storyboard_node_v1）',
    total_scenes: actionInputs.length,
  });

  const storyboardInputs = [];
  const storyboardResults = [];
  const failedScenes = [];

  for (const [index, actionInput] of actionInputs.entries()) {
    const actionRes = actionResults[index];
    const hasViewsByLoc = media.scene_views_by_location
      && typeof media.scene_views_by_location === 'object'
      && Object.keys(media.scene_views_by_location).length > 0;
    const sbExtra = {};
    if (shotConstraints !== undefined) sbExtra.shotConstraints = shotConstraints;
    if (directionSpec !== undefined) sbExtra.directionSpec = directionSpec;
    if (hasViewsByLoc) sbExtra.sceneViewsByLocation = media.scene_views_by_location;

    const sbInput = buildStoryboardInput(
      actionInput,
      actionRes,
      Object.keys(sbExtra).length ? sbExtra : undefined,
    );
    if (!hasViewsByLoc && Array.isArray(media.scene_views) && media.scene_views.length === 4) {
      sbInput.scene_views = media.scene_views.map(({ id, angle, adjacent_view_ids }) =>
        adjacent_view_ids === undefined ? { id, angle } : { id, angle, adjacent_view_ids });
    }
    storyboardInputs.push(sbInput);

    if (runDir) await saveJson(join(runDir, '04_storyboard', `${pad3(index)}_input.json`), sbInput);
    const sceneStart = Date.now();
    await emit('storyboard_scene_start', {
      stage: 'storyboard',
      scene_index: index + 1,
      total_scenes: actionInputs.length,
      scene_id: actionInput.scene.id,
    });

    const checkpointKey = 'scene-' + pad3(index);
    const candidate = await checkpoint?.read(checkpointKey);
    const saved = candidate?.status === 'ready' && candidate.scene_id === sbInput.scene_id
      && !checkStoryboard(sbInput, candidate).length ? candidate : null;
    const sbRes = saved ?? await createStoryboard(sbInput, storyboardModel, {
      maxAttempts,
      onProgress: event => emit('storyboard_model_progress', { stage: 'storyboard', scene_id: sbInput.scene_id, ...event }),
      onAttempt: event => emit('storyboard_attempt', { stage: 'storyboard', scene_id: sbInput.scene_id, ...event }),
    });
    const enrichedRes = saved ?? {
      ...sbRes,
      scene_id: actionInput.scene.id,
      duration_ms: Date.now() - sceneStart,
    };
    if (!saved && sbRes.status === 'ready') await checkpoint?.write(checkpointKey, enrichedRes);
    if (runDir) await saveJson(join(runDir, '04_storyboard', `${pad3(index)}_result.json`), enrichedRes);
    storyboardResults.push(enrichedRes);

    if (sbRes.status !== 'ready') {
      const reason = `场次 ${actionInput.scene.id} 分镜规划未就绪（${sbRes.status}）：${(sbRes.issues || []).join('；')}`;
      failedScenes.push({ scene_id: actionInput.scene.id, status: sbRes.status, issues: sbRes.issues || [], reason });
      await emit('stage_error', { stage: 'storyboard', scene_id: actionInput.scene.id, error: reason });
    } else {
      await emit('storyboard_scene_done', {
        stage: 'storyboard',
        scene_index: index + 1,
        total_scenes: actionInputs.length,
        scene_id: actionInput.scene.id,
        shot_count: sbRes.shots.length,
      });
    }
  }

  const allReady = failedScenes.length === 0;
  let sheet = null;
  let markdown = '';
  if (allReady) {
    sheet = assembleStoryboardSheet({
      outline,
      script_outline: scriptInput?.script_outline || script.script_outline,
      script,
      action_results: actionResults,
      storyboard_results: storyboardResults,
      media_results: [],
    });
    markdown = renderStoryboardMarkdown(sheet);
    if (runDir) {
      await saveJson(join(runDir, '05_final_storyboard_sheet.json'), sheet);
      await writeFile(join(runDir, '05_final_storyboard_sheet.md'), markdown, 'utf8');
    }
  }

  await emit(allReady ? 'stage_done' : 'stage_error', {
    stage: 'storyboard',
    total_shots: storyboardResults.reduce((s, r) => s + (r.shots?.length || 0), 0),
    all_ready: allReady,
    ...(!allReady && { error: failedScenes.map(scene => scene.reason).join('；') }),
  });

  return {
    storyboard_inputs: storyboardInputs,
    storyboard_results: storyboardResults,
    all_ready: allReady,
    failed_scenes: failedScenes,
    storyboard_sheet: sheet,
    storyboard_markdown: markdown,
    duration_ms: Date.now() - startedAt,
  };
}
