/**
 * 场景图集解析器。
 *
 * 输入是 scene_layout_node_v1 的阶段结果（或任意带 locations 的数组），
 * 按「场景类型 × 风格」在预置图集里找一组已验收的四视图，输出与
 * art_asset_node_v1 完全同构的 downstream_bindings.scene_views_by_location：
 *
 *   {
 *     classroom: [
 *       { id: 'classroom-front', angle: '正视图…', image: '/abs/.../front.png',
 *         adjacent_view_ids: ['classroom-left', 'classroom-right'] },
 *       … left / right / back
 *     ]
 *   }
 *
 * 只有四张图都存在且可读的条目才会被命中；没命中的地点原样返回，
 * 由流水线回落到美术节点即时生成。
 */
import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADJACENT_DIRECTIONS,
  BASELINE_ANGLES,
  SCENE_TYPES,
  VIEW_DIRECTIONS,
  isSceneType,
} from './types.mjs';
import { ATLAS_STYLES, STYLE_ORDER, getStyle } from './styles.mjs';

export const ATLAS_DIR = dirname(fileURLToPath(import.meta.url));
export const INDEX_PATH = join(ATLAS_DIR, 'index.json');
export const SCHEMA_VERSION = '1.0.0';

const VALID_STATUS = new Set(['ready', 'planned', 'disabled']);

function fail(message) {
  throw new Error(`场景图集索引无效：${message}`);
}

/** 校验索引结构；只做结构校验，不碰文件系统。 */
export function validateIndex(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) fail('根节点必须是对象');
  if (index.schema_version !== SCHEMA_VERSION) fail(`schema_version 必须是 ${SCHEMA_VERSION}`);
  if (!Array.isArray(index.entries)) fail('entries 必须是数组');
  const seen = new Set();
  for (const [i, entry] of index.entries.entries()) {
    const p = `entries[${i}]`;
    if (!entry || typeof entry !== 'object') fail(`${p} 必须是对象`);
    if (typeof entry.atlas_id !== 'string' || !entry.atlas_id.trim()) fail(`${p}.atlas_id 不能为空`);
    if (seen.has(entry.atlas_id)) fail(`${p}.atlas_id 重复：${entry.atlas_id}`);
    seen.add(entry.atlas_id);
    if (!isSceneType(entry.scene_type)) fail(`${p}.scene_type「${entry.scene_type}」不在 12 套模板内`);
    if (!getStyle(entry.style)) fail(`${p}.style「${entry.style}」未在 styles.mjs 中定义`);
    if (typeof entry.variant !== 'string' || !entry.variant.trim()) fail(`${p}.variant 不能为空`);
    if (!VALID_STATUS.has(entry.status)) fail(`${p}.status 必须是 ready / planned / disabled`);
    if (entry.status !== 'ready') continue;
    if (!entry.views || typeof entry.views !== 'object') fail(`${p}.views 必须是对象`);
    for (const dir of VIEW_DIRECTIONS) {
      const view = entry.views[dir];
      if (!view || typeof view !== 'object') fail(`${p}.views.${dir} 缺失`);
      if (typeof view.image !== 'string' || !view.image.trim()) fail(`${p}.views.${dir}.image 不能为空`);
      if (typeof view.angle !== 'string' || !view.angle.trim()) fail(`${p}.views.${dir}.angle 不能为空`);
    }
  }
  return index;
}

export async function loadAtlasIndex({ atlasDir = ATLAS_DIR } = {}) {
  const raw = await readFile(join(atlasDir, 'index.json'), 'utf8');
  return validateIndex(JSON.parse(raw));
}

/** 把索引里的相对路径解析成绝对路径（相对 scene_atlas_v1/ 目录）。 */
export function resolveAtlasPath(relPath, { atlasDir = ATLAS_DIR } = {}) {
  if (isAbsolute(relPath)) return relPath;
  return resolve(atlasDir, relPath);
}

function extractLocations(input) {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  if (Array.isArray(input.locations)) return input.locations;
  if (Array.isArray(input.layout?.locations)) return input.layout.locations;
  return [];
}

function locationIdOf(location) {
  return location?.location_id ?? location?.id ?? null;
}

function readyEntriesFor(index, sceneType, styleId) {
  return index.entries.filter(entry =>
    entry.status === 'ready' && entry.scene_type === sceneType && entry.style === styleId);
}

function pickVariant(entries, variant) {
  if (!entries.length) return null;
  if (variant) {
    const exact = entries.find(entry => entry.variant === variant);
    if (exact) return exact;
  }
  return entries.find(entry => entry.default) || entries[0];
}

async function usableFile(path) {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function entryIsUsable(entry, { atlasDir, checkFiles }) {
  if (!checkFiles) return { ok: true, missing: [] };
  const missing = [];
  for (const dir of VIEW_DIRECTIONS) {
    const abs = resolveAtlasPath(entry.views[dir].image, { atlasDir });
    if (!(await usableFile(abs))) missing.push(dir);
  }
  return { ok: missing.length === 0, missing };
}

function buildBindings(location, entry, { atlasDir }) {
  const locationId = locationIdOf(location);
  return VIEW_DIRECTIONS.map(dir => {
    const view = entry.views[dir];
    return {
      id: `${locationId}-${dir}`,
      angle: (view.angle || BASELINE_ANGLES[dir]).trim(),
      image: resolveAtlasPath(view.image, { atlasDir }),
      adjacent_view_ids: ADJACENT_DIRECTIONS[dir].map(adj => `${locationId}-${adj}`),
    };
  });
}

/**
 * 解析图集覆盖情况。
 *
 * @param {object|array} input  scene_layout 阶段结果、场景契约数组或 { locations }
 * @param {object} options
 * @param {string} [options.style='auto']        指定风格 id；auto 按 STYLE_ORDER 依次尝试
 * @param {boolean} [options.allowAnyStyle=false] 指定风格缺图时是否允许换风格兜底
 * @param {string} [options.variant]              指定变体（default 优先）
 * @param {Record<string, string>} [options.atlasByLocation] 按地点 ID 指定完整图集 ID
 * @param {boolean} [options.checkFiles=true]     是否校验图片文件真实存在
 * @param {string} [options.atlasDir]
 */
export async function resolveSceneAtlas(input, {
  style = 'auto',
  allowAnyStyle = false,
  variant = undefined,
  atlasByLocation = {},
  checkFiles = true,
  atlasDir = ATLAS_DIR,
} = {}) {
  if (style !== 'auto' && !getStyle(style)) {
    throw new Error(`未知图集风格「${style}」，可选：auto、${STYLE_ORDER.join('、')}`);
  }
  const index = await loadAtlasIndex({ atlasDir });
  const locations = extractLocations(input);
  const bindings = {};
  const matched = [];
  const unmatched = [];

  for (const location of locations) {
    const locationId = locationIdOf(location);
    const sceneType = location?.type ?? location?.scene_type ?? null;
    if (!locationId) {
      unmatched.push({ location_id: null, name: location?.name ?? null, type: sceneType, reason: 'missing_location_id' });
      continue;
    }
    if (!isSceneType(sceneType)) {
      unmatched.push({
        location_id: locationId,
        name: location?.name ?? null,
        type: sceneType,
        reason: 'unrecognized_scene_type',
      });
      continue;
    }

    const selectedId = atlasByLocation && Object.hasOwn(atlasByLocation, locationId)
      ? atlasByLocation[locationId] : undefined;
    const styleQueue = style === 'auto'
      ? STYLE_ORDER
      : [style, ...(allowAnyStyle ? STYLE_ORDER.filter(id => id !== style) : [])];

    let chosen = null;
    let lastReason = 'no_ready_entry';
    const candidates = selectedId === undefined
      ? styleQueue.map(styleId => pickVariant(readyEntriesFor(index, sceneType, styleId), variant))
      : [index.entries.find(entry => entry.atlas_id === selectedId
          && entry.status === 'ready' && entry.scene_type === sceneType)];
    for (const entry of candidates) {
      if (!entry) continue;
      const usability = await entryIsUsable(entry, { atlasDir, checkFiles });
      if (!usability.ok) {
        lastReason = `files_missing:${usability.missing.join(',')}`;
        continue;
      }
      chosen = entry;
      break;
    }

    if (!chosen) {
      if (selectedId !== undefined) {
        throw new Error(`「${location.name || locationId}」的指定图集不可用：${selectedId}。请重新选择图集。`);
      }
      unmatched.push({
        location_id: locationId,
        name: location?.name ?? null,
        type: sceneType,
        reason: lastReason,
      });
      continue;
    }

    bindings[locationId] = buildBindings(location, chosen, { atlasDir });
    matched.push({
      location_id: locationId,
      name: location?.name ?? null,
      scene_type: sceneType,
      atlas_id: chosen.atlas_id,
      style: chosen.style,
      variant: chosen.variant,
    });
  }

  const status = matched.length === locations.length && locations.length > 0
    ? 'ready'
    : matched.length > 0 ? 'partial' : 'none';

  return {
    status,
    style_requested: style,
    styles_used: [...new Set(matched.map(item => item.style))],
    matched_location_ids: matched.map(item => item.location_id),
    matched,
    unmatched,
    bindings,
  };
}

/**
 * 合并图集绑定和美术节点即时生成的绑定：图集优先，生成结果补未覆盖地点。
 * 只接受形如 [4 个 view] 的数组。
 */
export function mergeSceneBindings(atlasBindings = {}, generatedBindings = {}) {
  const merged = {};
  for (const [locationId, views] of Object.entries(generatedBindings || {})) {
    if (Array.isArray(views) && views.length === 4) merged[locationId] = views;
  }
  for (const [locationId, views] of Object.entries(atlasBindings || {})) {
    if (Array.isArray(views) && views.length === 4) merged[locationId] = views;
  }
  return merged;
}

/** 把一条 ready 条目写回索引（同 atlas_id 覆盖），供 build.mjs 登记新生成的图。 */
export async function registerEntry(entry, { atlasDir = ATLAS_DIR } = {}) {
  const indexPath = join(atlasDir, 'index.json');
  const index = validateIndex(JSON.parse(await readFile(indexPath, 'utf8')));
  const next = { ...index, updated_at: new Date().toISOString().slice(0, 10) };
  const i = next.entries.findIndex(item => item.atlas_id === entry.atlas_id);
  if (i >= 0) next.entries[i] = entry;
  else next.entries.push(entry);
  validateIndex(next);
  await writeFile(indexPath, JSON.stringify(next, null, 2) + '\n');
  return next;
}

/** 「地点名+风格」命名，例如 图书馆+3d动漫风。 */
export function atlasName(sceneType, styleId) {
  const typeLabel = SCENE_TYPES[sceneType]?.label || sceneType;
  const style = ATLAS_STYLES[styleId];
  return `${typeLabel}+${style?.short || style?.label || styleId}`;
}

/** 图集对一组地点的覆盖摘要，便于日志/前端展示。 */
export function summarizeAtlas(resolution) {
  const matchedTypes = resolution.matched.map(item => `${item.location_id}→${item.atlas_id}`);
  const missedTypes = resolution.unmatched.map(item => `${item.location_id}(${item.type || '未知'}:${item.reason})`);
  return {
    status: resolution.status,
    matched: matchedTypes,
    unmatched: missedTypes,
    styles: resolution.styles_used,
  };
}

export { ATLAS_STYLES, STYLE_ORDER, SCENE_TYPES };
