import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { generateSeedreamImage, previewSeedreamRequest } from '../shared/seedream.mjs';
import { cropFourGridImage, DEFAULT_GRID_TRIM_RATIO } from './crop_grid.mjs';
import { buildMinimalGridPrompt } from '../scene_layout_node_v1/build.mjs';
import { manifestToSpatialBlueprint } from '../scene_layout_node_v1/from_layout.mjs';
import {
  buildCharacterTurnaroundPlan,
  buildLocationGridPlan,
  buildPropTurnaroundPlan,
  collectArtInput,
  collectAssets,
  collectScriptAssets,
  formatVisualStyle,
  LOCATION_GRID_SLOT_LAYOUT,
  plannerMessages,
  plannerSystemPrompt,
  validateAssetPlan,
} from './prompt.mjs';

const DEFAULT_SEEDREAM_TURNAROUND_SIZE = '2560x1440';
const DEFAULT_SEEDREAM_GRID_SIZE = '3840x2160';
const DEFAULT_OPENAI_IMAGE_SIZE = '1536x1024';

const PLAN_FIELDS = ['characters', 'props', 'locations'];
const BATCH_SIZES = { characters: 2, props: 3, locations: 1 };

class PlanningError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export { collectArtInput, collectAssets, collectScriptAssets, validateAssetPlan };

function extractBalancedJsonObject(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function unwrapJsonFence(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  const exactFence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (exactFence) return exactFence[1].trim();
  const embeddedFence = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (embeddedFence) return embeddedFence[1].trim();
  return extractBalancedJsonObject(trimmed) ?? trimmed;
}

function safeSlug(id, usedSlugs) {
  const cleaned = String(id)
    .normalize('NFKC')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 64) || 'asset';
  if (!usedSlugs.has(cleaned)) {
    usedSlugs.add(cleaned);
    return cleaned;
  }
  const suffix = createHash('sha1').update(String(id)).digest('hex').slice(0, 6);
  const candidate = `${cleaned}_${suffix}`;
  usedSlugs.add(candidate);
  return candidate;
}

async function saveJson(filePath, value) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(tmpPath, filePath);
}

function createTextGateway(config) {
  const { textModel, fetchImpl = fetch } = config;
  if (typeof textModel !== 'string' || !textModel.trim()) {
    throw new Error('请设置 ART_ASSET_TEXT_MODEL（或 SCRIPT_MODEL）用于美术设定与空间蓝图规划');
  }
  const textUrl = config.textApiUrl || 'https://newapi.yuaiweiwu.com/v1/chat/completions';
  const endpoint = new URL(textUrl);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('规划文本接口需要不含凭据的 HTTPS 地址');
  }
  const apiKey = config.textApiKey;
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('请设置 ART_ASSET_TEXT_API_KEY（或 SCRIPT_API_KEY）');
  }
  return {
    async complete({ system, input, previous, feedback }) {
      const messages = [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify(input) },
      ];
      if (feedback) {
        if (previous) messages.push({ role: 'assistant', content: previous });
        messages.push({ role: 'user', content: '请根据校验反馈重新输出完整合法 JSON。反馈：' + feedback });
      }
      const maxTokens = Number.isInteger(config.textMaxTokens) && config.textMaxTokens > 0
        ? config.textMaxTokens
        : 16384;
      const response = await fetchImpl(endpoint.href, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(240_000),
        headers: {
          Authorization: `Bearer ${apiKey.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: textModel.trim(), messages, max_tokens: maxTokens }),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`规划模型 HTTP ${response.status}`);
      }
      const data = await response.json();
      const choice = data?.choices?.[0];
      if (choice?.finish_reason === 'length') {
        const requestId = response.headers.get('x-request-id');
        throw new PlanningError('ART_PLAN_TRUNCATED',
          `模型输出被截断（finish_reason=length，max_tokens=${maxTokens}${requestId ? `，请求 ID ${requestId}` : ''}）`);
      }
      const text = choice?.message?.content;
      if (typeof text !== 'string') throw new Error('规划模型响应缺少文本内容');
      return text;
    },
  };
}

function resolvePlannerModel(modelOrConfig) {
  if (modelOrConfig && typeof modelOrConfig.complete === 'function') return modelOrConfig;
  if (modelOrConfig?.plannerModel && typeof modelOrConfig.plannerModel.complete === 'function') {
    return modelOrConfig.plannerModel;
  }
  return createTextGateway(modelOrConfig ?? {});
}

function splitPlanInput(collected) {
  const entries = PLAN_FIELDS.flatMap(field => collected[field].map(asset => ({ field, asset })));
  if (collected.locations.length <= 1 && collected.characters.length <= 2 && collected.props.length <= 2) {
    return [entries];
  }
  return PLAN_FIELDS.flatMap(field => {
    const matching = entries.filter(entry => entry.field === field);
    const batches = [];
    for (let index = 0; index < matching.length; index += BATCH_SIZES[field]) {
      batches.push(matching.slice(index, index + BATCH_SIZES[field]));
    }
    return batches;
  });
}

async function planBatch(entries, collected, model, onProgress, compact = false) {
  const targets = Object.fromEntries(PLAN_FIELDS.map(field => [
    field, entries.filter(entry => entry.field === field).map(entry => entry.asset),
  ]));
  const batch = { ...collected, ...targets };
  const payload = JSON.parse(plannerMessages(batch)[1].content);
  // Keep scene dressing available when the corresponding props are planned in another request.
  const locationIds = new Set(targets.locations.map(location => location.id));
  const targetPropIds = new Set(targets.props.map(prop => prop.id));
  const sceneProps = collected.props.filter(prop => prop.placement === 'in_scene'
    && locationIds.has(prop.location_id) && !targetPropIds.has(prop.id));
  if (sceneProps.length) {
    payload.scene_context_props = sceneProps.map(({ id, name, appearance, location_id }) => ({
      id, name, appearance, location_id,
    }));
  }
  const ids = entries.map(({ asset }) => asset.id);
  const system = compact ? [
    plannerSystemPrompt,
    '本次请用最精简的单行 JSON。每个描述字段只写一句具体且不重复的短句，优先保留已给定的特征、家具朝向和照明；四个机位及其必填字段仍须完整。',
  ].join('\n\n') : plannerSystemPrompt;
  await onProgress({ type: 'art_plan_batch', ids, compact });
  let previous = null;
  let feedback = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw;
    try {
      raw = await model.complete({ system, input: structuredClone(payload), previous, feedback });
    } catch (error) {
      if (error.code !== 'ART_PLAN_TRUNCATED') {
        throw new Error(`美术资产规划调用失败（${ids.join('、')}）：${error.message}`, { cause: error });
      }
      if (entries.length > 1 || !compact) {
        return retryPlanBatch(entries, collected, model, onProgress, ids, error.message);
      }
      throw new Error(`美术资产规划仍被截断（${ids.join('、')}）：${error.message}`, { cause: error });
    }
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(unwrapJsonFence(raw)) : raw;
      validateAssetPlan(parsed, batch);
      return parsed;
    } catch (error) {
      const isSyntaxError = error instanceof SyntaxError;
      feedback = isSyntaxError ? '请仅返回完整合法的 JSON，检查字符串、数组和对象是否全部闭合' : error.message;
      if (attempt === 2 && isSyntaxError && (entries.length > 1 || !compact)) {
        return retryPlanBatch(entries, collected, model, onProgress, ids, feedback);
      }
      if (attempt === 2) {
        const position = isSyntaxError && error.message.match(/position (\d+)/)?.[1];
        throw new Error(`美术资产规划未通过校验（${ids.join('、')}）：${feedback}${position ? `（解析位置 ${position}）` : ''}`);
      }
      previous = isSyntaxError ? null : (typeof raw === 'string' ? raw : JSON.stringify(raw));
    }
  }
}

async function retryPlanBatch(entries, collected, model, onProgress, ids, issue) {
  await onProgress({ type: 'art_plan_retry', ids, issue });
  if (entries.length === 1) return planBatch(entries, collected, model, onProgress, true);

  const midpoint = Math.ceil(entries.length / 2);
  const first = await planBatch(entries.slice(0, midpoint), collected, model, onProgress, true);
  const second = await planBatch(entries.slice(midpoint), collected, model, onProgress, true);
  return Object.fromEntries(PLAN_FIELDS.map(field => [field, [...first[field], ...second[field]]]));
}

function extractManifestMap(input, collected) {
  if (input?.scene_manifests === undefined) return new Map();
  const manifests = input.scene_manifests;
  if (!manifests || typeof manifests !== 'object' || Array.isArray(manifests)) {
    throw new Error('scene_manifests 必须按地点 ID 键控');
  }
  return new Map(collected.locations.map(({ id }) => {
    const manifest = Object.hasOwn(manifests, id) ? manifests[id] : null;
    if (manifest?.schema_version !== '2.0' || manifest.derived_from?.location_id !== id || !manifest.space) {
      throw new Error(`地点「${id}」缺少匹配的 Schema 2.0 场景清单`);
    }
    return [id, manifest];
  }));
}

function applySceneManifests(plan, collected, manifestMap) {
  if (manifestMap.size === 0) return plan;
  return {
    ...plan,
    locations: collected.locations.map(({ id, name }) => ({
      id,
      name,
      spatial_blueprint: manifestToSpatialBlueprint(manifestMap.get(id)),
    })),
  };
}

function planLocationGrid(location, assetPlan, manifest) {
  if (manifest) {
    return {
      roles: [],
      slot_layout: LOCATION_GRID_SLOT_LAYOUT,
      prompt: buildMinimalGridPrompt(manifest, { visualStyle: formatVisualStyle(assetPlan.visual_style) }),
    };
  }
  const inSceneProps = assetPlan.props.filter(p => p.placement === 'in_scene' && p.location_id === location.id);
  return buildLocationGridPlan(location, assetPlan.visual_style, { inSceneProps });
}

/** 规划美术资产并在合并后统一校验全部 ID 与场景视角。 */
export async function planArtAssets(input, modelOrConfig = {}) {
  const config = typeof modelOrConfig?.complete === 'function' ? {} : (modelOrConfig ?? {});
  const collected = collectAssets(input, config);
  const manifestMap = extractManifestMap(input, collected);
  const planningAssets = manifestMap.size ? { ...collected, locations: [] } : collected;
  const result = Object.fromEntries(PLAN_FIELDS.map(field => [field, []]));
  if (PLAN_FIELDS.every(field => !planningAssets[field].length)) {
    return validateAssetPlan(applySceneManifests(result, collected, manifestMap), collected);
  }

  const model = resolvePlannerModel(modelOrConfig);
  const onProgress = config.onProgress ?? (() => {});
  const batches = splitPlanInput(planningAssets);
  // Limit simultaneous requests. A batch only returns a plan after all of its entities pass validation.
  for (let index = 0; index < batches.length; index += 3) {
    const settled = await Promise.allSettled(
      batches.slice(index, index + 3).map(batch => planBatch(batch, planningAssets, model, onProgress)),
    );
    for (const batch of settled) {
      if (batch.status === 'rejected') throw batch.reason;
      for (const field of PLAN_FIELDS) result[field].push(...batch.value[field]);
    }
  }
  return validateAssetPlan(applySceneManifests(result, collected, manifestMap), collected);
}

function defaultSizeFor(config, kind) {
  const model = config.model || 'doubao-seedream-5-0-lite-260128';
  const isSeedream = /seedream/i.test(model);
  if (!isSeedream) return DEFAULT_OPENAI_IMAGE_SIZE;
  return kind === 'location_grid' ? DEFAULT_SEEDREAM_GRID_SIZE : DEFAULT_SEEDREAM_TURNAROUND_SIZE;
}

function imageSettings(config, sizeOverride, kind) {
  return { ...config, size: sizeOverride ?? config.size ?? defaultSizeFor(config, kind) };
}

/**
 * 离线预览节点计划：
 * - 若 input 中未提供 asset_plan，展示整理好的实体汇总与规划提示词（零模型调用）；
 * - 若 input 中已提供 asset_plan，直接预览全部生图请求（人物三视图 + 道具三视图 + 场景 2×2 四宫格及裁切映射）。
 */
export function previewArtAssets(input, config = {}) {
  const collected = collectAssets(input, config);
  const hasPlan = input?.asset_plan !== undefined && input?.asset_plan !== null;
  const trimRatio = config.gridTrimRatio ?? DEFAULT_GRID_TRIM_RATIO;
  const propsToGenerate = collected.props.filter(p => p.needs_reference_image !== false);

  if (!hasPlan) {
    return {
      preview_only: true,
      stage: 'plan',
      visual_style: collected.visual_style,
      source: collected.source,
      summary: {
        characters: collected.characters.length,
        props: collected.props.length,
        props_to_generate: propsToGenerate.length,
        locations: collected.locations.length,
        planned_api_calls: collected.characters.length + propsToGenerate.length + collected.locations.length,
        planned_output_images: collected.characters.length + propsToGenerate.length + collected.locations.length * 4,
      },
      collected_assets: {
        characters: collected.characters.map(({ id, appearance, scene_ids }) => ({ id, appearance, scene_ids })),
        props: collected.props,
        locations: collected.locations.map(({ id, name, description, scene_ids }) => ({ id, name, description, scene_ids })),
      },
      planner_messages: plannerMessages(collected),
    };
  }

  const manifestMap = extractManifestMap(input, collected);
  const assetPlan = validateAssetPlan(applySceneManifests(input.asset_plan, collected, manifestMap), collected);
  const charCfg = imageSettings(config, config.characterSize, 'turnaround');
  const propCfg = imageSettings(config, config.propSize, 'turnaround');
  const locCfg = imageSettings(config, config.locationSize, 'location_grid');
  const plannedProps = assetPlan.props.filter(p => p.needs_reference_image !== false);

  return {
    preview_only: true,
    stage: 'generate',
    visual_style: assetPlan.visual_style,
    summary: {
      characters: assetPlan.characters.length,
      props: assetPlan.props.length,
      props_to_generate: plannedProps.length,
      locations: assetPlan.locations.length,
      planned_api_calls: assetPlan.characters.length + plannedProps.length + assetPlan.locations.length,
      planned_output_images: assetPlan.characters.length + plannedProps.length + assetPlan.locations.length * 4,
    },
    characters: assetPlan.characters.map(ch => {
      const plan = buildCharacterTurnaroundPlan(ch, assetPlan.visual_style);
      return {
        id: ch.id,
        scene_ids: ch.scene_ids,
        view_layout: 'front_side_back_white_bg',
        request: previewSeedreamRequest(plan, charCfg, true),
      };
    }),
    props: plannedProps.map(pr => {
      const plan = buildPropTurnaroundPlan(pr, assetPlan.visual_style);
      return {
        id: pr.id,
        name: pr.name,
        placement: pr.placement,
        scene_ids: pr.scene_ids,
        view_layout: 'front_side_back_white_bg',
        request: previewSeedreamRequest(plan, propCfg, true),
      };
    }),
    locations: assetPlan.locations.map(loc => {
      const sceneManifest = manifestMap.get(loc.id);
      const gridPlan = planLocationGrid(loc, assetPlan, sceneManifest);
      return {
        id: loc.id,
        name: loc.name,
        scene_ids: loc.scene_ids,
        generation_strategy: 'diagonal_2x2_grid_crop',
        prompt_source: sceneManifest ? 'scene_layout_node_v1' : 'art_planner',
        slot_layout: gridPlan.slot_layout,
        trim_ratio: trimRatio,
        grid_request: previewSeedreamRequest(gridPlan, locCfg, true),
        views: loc.spatial_blueprint.views.map(({ id, direction, angle, adjacent_view_ids }) => ({
          id,
          direction,
          angle,
          adjacent_view_ids,
        })),
      };
    }),
  };
}

export function artAssetResumeKey(input, config) {
  const apiUrl = config.apiUrl ? new URL(config.apiUrl) : null;
  const settings = [
    config.model, apiUrl?.origin, apiUrl?.pathname, config.size,
    config.characterSize, config.propSize, config.locationSize,
    config.gridTrimRatio ?? DEFAULT_GRID_TRIM_RATIO,
  ];
  return createHash('sha256').update(JSON.stringify([input, settings])).digest('hex');
}

function validateSavedPlan(plan, collected) {
  return validateAssetPlan({
    characters: plan.characters.map(({ id, fixed_appearance, side_and_back_details }) =>
      ({ id, fixed_appearance, side_and_back_details })),
    props: plan.props.map(({ id, name, fixed_appearance, view_details }) =>
      ({ id, name, fixed_appearance, view_details })),
    locations: plan.locations.map(({ id, name, spatial_blueprint }) => ({
      id, name,
      spatial_blueprint: {
        ...spatial_blueprint,
        views: spatial_blueprint.views.map(({ id: _id, adjacent_view_ids: _adjacent, ...view }) => view),
      },
    })),
  }, collected);
}

async function readArtResume(rootDir, resumeKey, collected) {
  try {
    const manifest = JSON.parse(await readFile(join(rootDir, 'art_assets.json'), 'utf8'));
    if (manifest.resume_key !== resumeKey || !['partial', 'failed'].includes(manifest.status)) return null;
    return { manifest, plan: validateSavedPlan(manifest.asset_plan, collected) };
  } catch (error) {
    if (error.code && error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function usableAssetFile(root, path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  try {
    const real = await realpath(path);
    const rel = relative(root, real);
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return false;
    const info = await stat(real);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function runImageJobs(jobs, concurrency) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (next < jobs.length) {
      const index = next++;
      await jobs[index]();
    }
  });
  const settled = await Promise.allSettled(workers);
  const failed = settled.find(worker => worker.status === 'rejected');
  if (failed) throw failed.reason;
}

/** 规划通过后并行生成参考图，裁切四宫格并构建下游资产绑定。 */
export async function createArtAssets(input, config = {}) {
  const {
    outputDir = 'runs/art-assets',
    seedreamFn = generateSeedreamImage,
    cropFn = cropFourGridImage,
    gridTrimRatio = DEFAULT_GRID_TRIM_RATIO,
    imageConcurrency = 3,
    onProgress = () => {},
  } = config;

  let collected;
  let manifestMap;
  try {
    collected = collectAssets(input, config);
    manifestMap = extractManifestMap(input, collected);
  } catch (error) {
    return {
      status: 'invalid_input',
      stage: 'validate',
      issue: error.message,
      visual_style: null,
      asset_plan: null,
      characters: [],
      props: [],
      locations: [],
      downstream_bindings: { character_images: {}, prop_images: {}, scene_views_by_location: {} },
    };
  }

  const rootDir = resolve(outputDir);
  const resumeKey = config.resumePartial && !input?.asset_plan ? artAssetResumeKey(input, config) : null;
  const cached = resumeKey && await readArtResume(rootDir, resumeKey, collected);
  const checkpoint = config.checkpoint;
  const savedPlan = await checkpoint?.read('art-plan');
  let assetPlan;
  try {
    if (savedPlan?.resume_key === resumeKey && savedPlan?.plan) {
      assetPlan = validateSavedPlan(savedPlan.plan, collected);
    } else if (cached) {
      assetPlan = cached.plan;
    } else if (input?.asset_plan) {
      const { characters, props, locations } = input.asset_plan;
      assetPlan = validateAssetPlan(applySceneManifests({ characters, props, locations }, collected, manifestMap), collected);
    } else {
      assetPlan = await planArtAssets(input, config);
    }
  } catch (error) {
    return {
      status: 'failed',
      stage: 'plan',
      issue: error.message,
      visual_style: collected.visual_style,
      asset_plan: null,
      characters: [],
      props: [],
      locations: [],
      downstream_bindings: { character_images: {}, prop_images: {}, scene_views_by_location: {} },
    };
  }
  await checkpoint?.write('art-plan', { resume_key: resumeKey, plan: assetPlan });

  // 场景图集已覆盖的地点不再即时生成场景四视图；人物与道具仍按原计划生成。
  const skipLocationIds = new Set((config.skipLocationIds || []).map(String));
  if (skipLocationIds.size) {
    assetPlan = {
      ...assetPlan,
      locations: assetPlan.locations.filter(loc => !skipLocationIds.has(loc.id)),
    };
  }

  const charsDir = join(rootDir, 'characters');
  const propsDir = join(rootDir, 'props');
  const locsDir = join(rootDir, 'locations');
  await mkdir(rootDir, { recursive: true });
  if (assetPlan.characters.length) await mkdir(charsDir, { recursive: true });
  if (assetPlan.props.length) await mkdir(propsDir, { recursive: true });
  if (assetPlan.locations.length) await mkdir(locsDir, { recursive: true });
  await saveJson(join(rootDir, 'asset_plan.json'), assetPlan);
  const cachedByKind = {
    character: new Map((cached?.manifest.characters || []).map(asset => [asset.id, asset])),
    prop: new Map((cached?.manifest.props || []).map(asset => [asset.id, asset])),
    location_grid: new Map((cached?.manifest.locations || []).map(asset => [asset.id, asset])),
  };
  if (cached) await onProgress({ type: 'art_plan_reused' });
  const canonicalRoot = cached || checkpoint ? await realpath(rootDir) : null;
  let reusedImages = 0;
  const assetCheckpointKey = (kind, id) => kind + '-' + createHash('sha256').update(id).digest('hex');
  const reuse = async (kind, id) => {
    const saved = savedPlan?.resume_key === resumeKey ? await checkpoint?.read(assetCheckpointKey(kind, id)) : null;
    const asset = saved?.asset ?? cachedByKind[kind].get(id);
    if (asset?.status !== 'succeeded') return null;
    const files = kind === 'location_grid'
      ? (asset.scene_views?.length === 4 ? [asset.grid_image, ...asset.scene_views.map(view => view.image)] : [])
      : [asset.image];
    if (!files.length || !(await Promise.all(files.map(path => usableAssetFile(canonicalRoot, path)))).every(Boolean)) return null;
    reusedImages += kind === 'location_grid' ? 4 : 1;
    await onProgress({ type: 'asset_done', kind, id, status: 'reused' });
    return asset;
  };

  const charCfg = imageSettings(config, config.characterSize, 'turnaround');
  const propCfg = imageSettings(config, config.propSize, 'turnaround');
  const locCfg = imageSettings(config, config.locationSize, 'location_grid');

  const concurrency = Number.isInteger(imageConcurrency) && imageConcurrency > 0 ? imageConcurrency : 3;
  let totalApiCalls = 0;
  const generate = async (plan, settings, meta) => {
    totalApiCalls++;
    try {
      return await seedreamFn(plan, settings, meta);
    } catch (error) {
      return { status: 'failed', stage: 'generate', issue: error.message };
    }
  };

  // 1. 生成人物纯白底三视图（1 张 / 角色）
  const usedCharSlugs = new Set();
  const characterJobs = assetPlan.characters.map(ch => {
    const plan = buildCharacterTurnaroundPlan(ch, assetPlan.visual_style);
    const slug = safeSlug(ch.id, usedCharSlugs);
    return async () => {
      const previous = await reuse('character', ch.id);
      if (previous) return previous;
      await onProgress({ type: 'asset_start', kind: 'character', id: ch.id });
      const res = await generate(
        plan,
        { ...charCfg, outputDir: charsDir },
        {
          dirPrefix: 'char-',
          basename: slug,
          label: `人物三视图（${ch.id}）`,
          apiKeySetting: 'ART_ASSET_API_KEY',
          singleImage: true,
          exactDir: true,
          whiteBackground: true,
        },
      );
      const entry = {
        id: ch.id,
        scene_ids: ch.scene_ids,
        fixed_appearance: ch.fixed_appearance,
        side_and_back_details: ch.side_and_back_details,
        view_layout: 'front_side_back_white_bg',
        status: res.status,
        image: res.status === 'succeeded' ? res.file_path : null,
        ...(res.status !== 'succeeded' ? { stage: res.stage, issue: res.issue } : {}),
        prompt: plan.prompt,
      };
      await onProgress({ type: 'asset_done', kind: 'character', id: ch.id, status: entry.status, image: entry.image });
      return entry;
    };
  });

  // 2. 生成道具纯白底三视图（仅 needs_reference_image !== false）
  const usedPropSlugs = new Set();
  const propJobs = assetPlan.props.map(pr => {
    if (pr.needs_reference_image === false) {
      return async () => ({
        id: pr.id,
        name: pr.name,
        scene_ids: pr.scene_ids,
        placement: pr.placement,
        location_id: pr.location_id,
        needs_reference_image: false,
        fixed_appearance: pr.fixed_appearance,
        view_details: pr.view_details,
        status: 'skipped',
        image: null,
        issue: 'needs_reference_image=false，跳过独立道具参考图',
      });
    }
    const plan = buildPropTurnaroundPlan(pr, assetPlan.visual_style);
    const slug = safeSlug(pr.id, usedPropSlugs);
    return async () => {
      const previous = await reuse('prop', pr.id);
      if (previous) return previous;
      await onProgress({ type: 'asset_start', kind: 'prop', id: pr.id, name: pr.name });
      const res = await generate(
        plan,
        { ...propCfg, outputDir: propsDir },
        {
          dirPrefix: 'prop-',
          basename: slug,
          label: `道具三视图（${pr.name}）`,
          apiKeySetting: 'ART_ASSET_API_KEY',
          singleImage: true,
          exactDir: true,
          whiteBackground: true,
        },
      );
      const entry = {
        id: pr.id,
        name: pr.name,
        scene_ids: pr.scene_ids,
        placement: pr.placement,
        location_id: pr.location_id,
        needs_reference_image: true,
        fixed_appearance: pr.fixed_appearance,
        view_details: pr.view_details,
        view_layout: 'front_side_back_white_bg',
        status: res.status,
        image: res.status === 'succeeded' ? res.file_path : null,
        ...(res.status !== 'succeeded' ? { stage: res.stage, issue: res.issue } : {}),
        prompt: plan.prompt,
      };
      await onProgress({ type: 'asset_done', kind: 'prop', id: pr.id, status: entry.status, image: entry.image });
      return entry;
    };
  });

  // 3. 生成场景 2×2 对角防吸附四宫格（1 次生图/场景）+ ffmpeg 安全裁切出 4 张独立机位图
  const usedLocSlugs = new Set();
  const locationJobs = assetPlan.locations.map(loc => {
    const locSlug = safeSlug(loc.id, usedLocSlugs);
    const locOutDir = join(locsDir, locSlug);

    const sceneManifest = manifestMap.get(loc.id);
    const gridPlan = planLocationGrid(loc, assetPlan, sceneManifest);
    return async () => {
      const previous = await reuse('location_grid', loc.id);
      if (previous) return previous;
      await mkdir(locOutDir, { recursive: true });
      if (sceneManifest) {
        await saveJson(join(locOutDir, 'scene_manifest.json'), sceneManifest);
      }
      await onProgress({ type: 'asset_start', kind: 'location_grid', location_id: loc.id, name: loc.name });
      const genRes = await generate(
        gridPlan,
        { ...locCfg, outputDir: locOutDir },
        {
          dirPrefix: 'loc-grid-',
          basename: 'grid',
          label: `场景四宫格图（${loc.name}）`,
          apiKeySetting: 'ART_ASSET_API_KEY',
          singleImage: true,
          exactDir: true,
        },
      );

      if (genRes.status !== 'succeeded') {
        const failedViews = loc.spatial_blueprint.views.map(view => ({
          id: view.id,
          direction: view.direction,
          angle: view.angle,
          camera_position: view.camera_position,
          adjacent_view_ids: view.adjacent_view_ids,
          status: 'skipped',
          image: null,
          issue: `场景四宫格生成失败（${genRes.issue}）`,
        }));
        const entry = {
          id: loc.id,
          name: loc.name,
          scene_ids: loc.scene_ids,
          generation_strategy: 'diagonal_2x2_grid_crop',
          slot_layout: LOCATION_GRID_SLOT_LAYOUT,
          spatial_blueprint: loc.spatial_blueprint,
          status: genRes.status,
          stage: genRes.stage,
          issue: genRes.issue,
          grid_image: null,
          grid_prompt: gridPlan.prompt,
          scene_views: failedViews,
        };
        await onProgress({ type: 'asset_done', kind: 'location_grid', location_id: loc.id, status: genRes.status });
        return entry;
      }

      let cropRes;
      try {
        cropRes = await cropFn(genRes.file_path, locOutDir, gridPlan.slot_layout, { trimRatio: gridTrimRatio });
      } catch (error) {
        const failedViews = loc.spatial_blueprint.views.map(view => ({
          id: view.id,
          direction: view.direction,
          angle: view.angle,
          camera_position: view.camera_position,
          adjacent_view_ids: view.adjacent_view_ids,
          status: 'failed',
          image: null,
          issue: error.message,
        }));
        const entry = {
          id: loc.id,
          name: loc.name,
          scene_ids: loc.scene_ids,
          generation_strategy: 'diagonal_2x2_grid_crop',
          slot_layout: LOCATION_GRID_SLOT_LAYOUT,
          spatial_blueprint: loc.spatial_blueprint,
          status: 'failed',
          stage: 'crop',
          issue: error.message,
          grid_image: genRes.file_path,
          grid_prompt: gridPlan.prompt,
          scene_views: failedViews,
        };
        await onProgress({ type: 'asset_done', kind: 'location_grid', location_id: loc.id, status: 'failed' });
        return entry;
      }

      const cropByDir = new Map(cropRes.crops.map(c => [c.direction, c]));
      const viewResults = loc.spatial_blueprint.views.map(view => {
        const cropped = cropByDir.get(view.direction);
        return {
          id: view.id,
          direction: view.direction,
          slot: cropped.slot,
          angle: view.angle,
          camera_position: view.camera_position,
          adjacent_view_ids: view.adjacent_view_ids,
          status: 'succeeded',
          image: cropped.file_path,
          width: cropped.width,
          height: cropped.height,
        };
      });
      const entry = {
        id: loc.id,
        name: loc.name,
        scene_ids: loc.scene_ids,
        generation_strategy: 'diagonal_2x2_grid_crop',
        ...(sceneManifest ? { prompt_source: 'scene_layout_node_v1', scene_manifest: sceneManifest } : {}),
        slot_layout: LOCATION_GRID_SLOT_LAYOUT,
        trim_ratio: gridTrimRatio,
        spatial_blueprint: loc.spatial_blueprint,
        status: 'succeeded',
        grid_image: genRes.file_path,
        grid_size: cropRes.source_size,
        grid_prompt: gridPlan.prompt,
        scene_views: viewResults,
      };
      await onProgress({
        type: 'asset_done',
        kind: 'location_grid',
        location_id: loc.id,
        status: 'succeeded',
        grid_image: genRes.file_path,
      });
      return entry;
    };
  });

  // Start the slower scene requests alongside early character and prop requests.
  const groups = [locationJobs, characterJobs, propJobs];
  const kinds = ['location_grid', 'character', 'prop'];
  const resultsByGroup = groups.map(group => new Array(group.length));
  const jobs = [];
  for (let index = 0; index < Math.max(...groups.map(group => group.length)); index++) {
    for (const [groupIndex, group] of groups.entries()) {
      if (group[index]) {
        jobs.push(async () => {
          const result = await group[index]();
          if (result.status === 'succeeded') {
            await checkpoint?.write(assetCheckpointKey(kinds[groupIndex], result.id), { asset: result });
          }
          resultsByGroup[groupIndex][index] = result;
        });
      }
    }
  }
  await runImageJobs(jobs, concurrency);
  const [locationResults, characterResults, propResults] = resultsByGroup;
  const generatedProps = propResults.filter(prop => prop.needs_reference_image);
  const totalPlannedOutputs = characterResults.length + generatedProps.length + 4 * locationResults.length;
  const succeeded = results => results.filter(result => result.status === 'succeeded').length;
  const totalSucceededOutputs = succeeded(characterResults) + succeeded(generatedProps) + 4 * succeeded(locationResults);
  const totalFailedOutputs = totalPlannedOutputs - totalSucceededOutputs;

  // 4. 构建下游即插即用绑定表（camera_setup_node_v1 / keyframe_node_v1 锁版契约）
  const character_images = Object.fromEntries(
    characterResults
      .filter(c => c.status === 'succeeded' && c.image)
      .map(c => [c.id, {
        id: c.id,
        appearance: c.fixed_appearance,
        images: [c.image],
      }]),
  );
  const prop_images = Object.fromEntries(
    propResults
      .filter(p => p.status === 'succeeded' && p.image)
      .map(p => [p.id, {
        id: p.id,
        name: p.name,
        image: p.image,
      }]),
  );
  const scene_views_by_location = Object.fromEntries(
    locationResults
      .filter(loc => loc.status === 'succeeded')
      .map(loc => [
        loc.id,
        loc.scene_views.map(({ id, angle, image, adjacent_view_ids }) => ({
          id,
          angle,
          image,
          adjacent_view_ids,
        })),
      ]),
  );

  const overallStatus =
    totalFailedOutputs === 0
      ? 'succeeded'
      : totalSucceededOutputs > 0
        ? 'partial'
        : 'failed';

  const manifest = {
    status: overallStatus,
    ...(resumeKey ? { resume_key: resumeKey } : {}),
    output_dir: rootDir,
    visual_style: assetPlan.visual_style,
    summary: {
      total_api_calls: totalApiCalls,
      ...(reusedImages ? { reused_images: reusedImages } : {}),
      total_planned_images: totalPlannedOutputs,
      succeeded_images: totalSucceededOutputs,
      failed_or_skipped_images: totalFailedOutputs,
      characters: characterResults.length,
      props: propResults.length,
      locations: locationResults.length,
    },
    asset_plan: assetPlan,
    characters: characterResults,
    props: propResults,
    locations: locationResults,
    downstream_bindings: {
      character_images,
      prop_images,
      scene_views_by_location,
    },
  };

  await saveJson(join(rootDir, 'art_assets.json'), manifest);
  return manifest;
}
