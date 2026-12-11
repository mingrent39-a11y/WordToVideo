import { readFile } from 'node:fs/promises';
import { checkSceneViews } from '../storyboard_node_v1/opening-camera.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;

export const VIEW_ORDER = ['front', 'left', 'right', 'back'];
export const VIEW_LABELS = {
  front: '正面机位（正视角）',
  left: '左侧机位（左视角）',
  right: '右侧机位（右视角）',
  back: '背面机位（反视角）',
};

export const ADJACENT_DIRECTIONS = {
  front: ['left', 'right'],
  left: ['front', 'back'],
  right: ['front', 'back'],
  back: ['left', 'right'],
};

/**
 * 经实测验证的对角防吸附 2×2 四宫格排布（F_v2_diagonal）：
 * 左上=front / 右上=left / 左下=right / 右下=back，
 * 物理切断相邻两格共享同一侧墙边缘导致的中缝对称粘连。
 */
export const LOCATION_GRID_SLOT_LAYOUT = [
  { slot: 'top_left', label: '左上 (正)', direction: 'front' },
  { slot: 'top_right', label: '右上 (左)', direction: 'left' },
  { slot: 'bottom_left', label: '左下 (右)', direction: 'right' },
  { slot: 'bottom_right', label: '右下 (反)', direction: 'back' },
];

export const plannerSystemPrompt = await readFile(
  new URL('./prompts/plan_assets.txt', import.meta.url),
  'utf8',
);

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function exactFields(value, keys, path) {
  requireValue(
    isObject(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)),
    `${path} 的字段应为 ${keys.join('、')}`,
  );
}

function extractVisualStyleFromOutline(outline) {
  if (!isText(outline)) return null;
  const match = outline.match(/【画面风格】([^\n]+)/);
  if (!match) return null;
  const raw = match[1].trim();
  if (!raw) return null;
  const sepIndex = raw.search(/[。；;：:]/);
  if (sepIndex > 0) {
    const label = raw.slice(0, sepIndex).trim();
    const details = raw.slice(sepIndex + 1).trim();
    if (label) return { label, details };
  }
  return { label: raw, details: '' };
}

export function resolveVisualStyle(input, config = {}) {
  const source = config.visualStyle
    ?? input?.visual_style
    ?? input?.art_input?.visual_style
    ?? extractVisualStyleFromOutline(input?.script_outline);
  if (source === undefined || source === null) {
    throw new Error('缺少上游 visual_style（画面风格），请提供 art_input.visual_style / visual_style，或在 script_outline 中写明【画面风格】');
  }
  if (typeof source === 'string') {
    requireValue(isText(source), 'visual_style 不能为空字符串');
    return { label: source.trim(), details: '' };
  }
  requireValue(isObject(source), 'visual_style 应为字符串或包含 label 的对象');
  requireValue(
    Object.keys(source).every(k => k === 'label' || k === 'details') && isText(source.label),
    'visual_style 应包含非空 label（可选字符串 details）',
  );
  if (Object.hasOwn(source, 'details')) {
    requireValue(typeof source.details === 'string', 'visual_style.details 应为字符串');
  }
  return { label: source.label.trim(), details: (source.details ?? '').trim() };
}

export function formatVisualStyle(visualStyle) {
  return visualStyle.details
    ? `${visualStyle.label}（${visualStyle.details}）`
    : visualStyle.label;
}

function normalizeStringPropId(rawName) {
  return rawName.normalize('NFKC').trim().replace(/\s+/gu, '_');
}

function clipText(text, maxLen = 140) {
  const clean = String(text ?? '').trim().replace(/\s+/g, ' ');
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen)}…`;
}

const PROP_PLACEMENTS = new Set(['in_scene', 'held_by_character']);

/**
 * 从 Outline 确认后的 art_input 收集美术实体（全链路 ID 原样复用）。
 */
export function collectArtInput(input, config = {}) {
  requireValue(isObject(input), '美术资产节点输入必须是对象');
  const art = isObject(input.art_input) ? input.art_input : input;
  requireValue(isObject(art), 'art_input 必须是对象');

  const visual_style = resolveVisualStyle(
    { visual_style: art.visual_style ?? input.visual_style },
    config,
  );

  requireValue(Array.isArray(art.characters) && art.characters.length > 0,
    'art_input.characters 至少应有 1 个角色');
  requireValue(Array.isArray(art.locations) && art.locations.length > 0,
    'art_input.locations 至少应有 1 个地点');
  requireValue(Array.isArray(art.props), 'art_input.props 应为数组');

  const characters = [];
  const seenChars = new Set();
  for (const [idx, ch] of art.characters.entries()) {
    const p = `art_input.characters[${idx}]`;
    requireValue(isObject(ch), `${p} 应为对象`);
    requireValue(isText(ch.id) && !seenChars.has(ch.id.trim()), `${p}.id 缺失或重复`);
    requireValue(isText(ch.appearance) || isText(ch.visual_detail),
      `${p} 需要 appearance 或 visual_detail`);
    seenChars.add(ch.id.trim());
    const appearance = [ch.appearance, ch.visual_detail].filter(isText).map(s => s.trim()).join('；');
    characters.push({
      id: ch.id.trim(),
      name: isText(ch.name) ? ch.name.trim() : ch.id.trim(),
      appearance,
      scene_ids: ['art_input'],
      scene_excerpts: [],
    });
  }

  const locations = [];
  const seenLocs = new Set();
  let primaryCount = 0;
  for (const [idx, loc] of art.locations.entries()) {
    const p = `art_input.locations[${idx}]`;
    requireValue(isObject(loc), `${p} 应为对象`);
    requireValue(isText(loc.id) && !seenLocs.has(loc.id.trim()), `${p}.id 缺失或重复`);
    requireValue(isText(loc.name), `${p}.name 不能为空`);
    seenLocs.add(loc.id.trim());
    if (loc.is_primary === true) primaryCount += 1;
    const detailParts = [
      isText(loc.time_of_day) ? `时段：${loc.time_of_day.trim()}` : '',
      isText(loc.visual_detail) ? loc.visual_detail.trim() : '',
    ].filter(Boolean);
    locations.push({
      id: loc.id.trim(),
      name: loc.name.trim(),
      is_primary: Boolean(loc.is_primary),
      description: detailParts.join('。'),
      scene_ids: ['art_input'],
      spatial_contexts: detailParts,
      scene_excerpts: [],
    });
  }
  requireValue(primaryCount <= 1, 'art_input.locations 中 is_primary=true 至多 1 个');

  const props = [];
  const seenProps = new Set();
  const locIds = new Set(locations.map(l => l.id));
  for (const [idx, prop] of art.props.entries()) {
    const p = `art_input.props[${idx}]`;
    requireValue(isObject(prop), `${p} 应为对象`);
    requireValue(isText(prop.id) && !seenProps.has(prop.id.trim()), `${p}.id 缺失或重复`);
    requireValue(isText(prop.name), `${p}.name 不能为空`);
    requireValue(PROP_PLACEMENTS.has(prop.placement),
      `${p}.placement 必须是 in_scene 或 held_by_character`);
    requireValue(isText(prop.location_id) && locIds.has(prop.location_id.trim()),
      `${p}.location_id 必须引用 locations 中的有效 ID`);
    seenProps.add(prop.id.trim());
    const appearance = [prop.appearance, prop.visual_detail].filter(isText).map(s => s.trim()).join('；');
    props.push({
      id: prop.id.trim(),
      name: prop.name.trim(),
      appearance,
      placement: prop.placement,
      location_id: prop.location_id.trim(),
      needs_reference_image: prop.needs_reference_image !== false,
      scene_ids: ['art_input'],
    });
  }

  return {
    source: 'art_input',
    script_outline: '',
    visual_style,
    characters,
    props,
    locations,
  };
}

/**
 * 统一入口：优先 art_input（Outline 三包），否则回退到旧 script.scenes 收集。
 */
export function collectAssets(input, config = {}) {
  requireValue(isObject(input), '美术资产节点输入必须是对象');
  if (isObject(input.art_input)
      || (Array.isArray(input.characters) && Array.isArray(input.locations) && Array.isArray(input.props)
        && isObject(input.visual_style) && !Array.isArray(input.scenes))) {
    return collectArtInput(input, config);
  }
  return collectScriptAssets(input, config);
}

/**
 * 确定性校验并整理上游剧本输出中出现的所有人物、道具、场景与视觉风格。
 * @deprecated 新链路请使用 collectArtInput / collectAssets；保留以兼容旧 script.json 测试。
 */
export function collectScriptAssets(input, config = {}) {
  requireValue(isObject(input), '美术资产节点输入必须是对象');
  requireValue(Array.isArray(input.scenes) && input.scenes.length > 0, '输入需要至少一场戏（scenes 非空数组）');
  if (input.script_outline !== undefined) {
    requireValue(isText(input.script_outline), 'script_outline 存在时必须是非空字符串');
  }

  const visual_style = resolveVisualStyle(input, config);
  const characters = new Map();
  const props = new Map();
  const locations = new Map();

  for (const [sceneIdx, scene] of input.scenes.entries()) {
    const path = `scenes[${sceneIdx}]`;
    requireValue(isObject(scene), `${path} 必须是对象`);
    requireValue(isText(scene.id), `${path}.id 必须是非空字符串`);
    const sceneId = scene.id.trim();

    // 1. 地点（场景）
    requireValue(isObject(scene.location), `${path}.location 必须是对象`);
    requireValue(isText(scene.location.id) && isText(scene.location.name), `${path}.location 需要非空 id 和 name`);
    if (Object.hasOwn(scene.location, 'description')) {
      requireValue(typeof scene.location.description === 'string', `${path}.location.description 应为字符串`);
    }
    const locId = scene.location.id.trim();
    const locName = scene.location.name.trim();
    const locDesc = (scene.location.description ?? '').trim();
    if (locations.has(locId)) {
      const existing = locations.get(locId);
      requireValue(existing.name === locName, `${path} 的场景 ${locId} 名称与前场不一致（${existing.name} vs ${locName}）`);
      if (existing.description && locDesc) {
        requireValue(existing.description === locDesc, `${path} 的场景 ${locId} 环境描述与前场不一致`);
      } else if (!existing.description && locDesc) {
        existing.description = locDesc;
      }
      if (!existing.scene_ids.includes(sceneId)) existing.scene_ids.push(sceneId);
      if (isText(scene.spatial_context)) existing.spatial_contexts.push(`${sceneId}：${scene.spatial_context.trim()}`);
      if (isText(scene.script)) existing.scene_excerpts.push(`${sceneId}：${clipText(scene.script)}`);
    } else {
      locations.set(locId, {
        id: locId,
        name: locName,
        description: locDesc,
        scene_ids: [sceneId],
        spatial_contexts: isText(scene.spatial_context) ? [`${sceneId}：${scene.spatial_context.trim()}`] : [],
        scene_excerpts: isText(scene.script) ? [`${sceneId}：${clipText(scene.script)}`] : [],
      });
    }

    // 2. 人物（固定唯一形象，跨场不可变更）
    requireValue(Array.isArray(scene.characters), `${path}.characters 必须是数组`);
    const sceneCharIds = new Set();
    for (const ch of scene.characters) {
      requireValue(isObject(ch) && isText(ch.id) && typeof ch.appearance === 'string',
        `${path}.characters[] 需要非空 id 和字符串 appearance`);
      const charId = ch.id.trim();
      const appearance = ch.appearance.trim();
      requireValue(!sceneCharIds.has(charId), `${path} 中人物 ID 重复：${charId}`);
      sceneCharIds.add(charId);
      if (characters.has(charId)) {
        const existing = characters.get(charId);
        requireValue(
          existing.appearance === appearance,
          `${path} 中人物 ${charId} 的外观与前场不一致，全剧人物形象须固定唯一`,
        );
        if (!existing.scene_ids.includes(sceneId)) existing.scene_ids.push(sceneId);
        if (isText(scene.script)) existing.scene_excerpts.push(`${sceneId}：${clipText(scene.script, 100)}`);
      } else {
        characters.set(charId, {
          id: charId,
          appearance,
          scene_ids: [sceneId],
          scene_excerpts: isText(scene.script) ? [`${sceneId}：${clipText(scene.script, 100)}`] : [],
        });
      }
    }

    // 3. 道具（兼容对象数组与字符串数组）
    requireValue(Array.isArray(scene.props), `${path}.props 必须是数组`);
    const scenePropIds = new Set();
    for (const rawProp of scene.props) {
      let propId;
      let propName;
      let propAppearance;
      if (typeof rawProp === 'string') {
        requireValue(isText(rawProp), `${path}.props[] 字符串不能为空`);
        propName = rawProp.trim();
        propId = normalizeStringPropId(propName);
        propAppearance = '';
      } else if (isObject(rawProp)) {
        requireValue(isText(rawProp.id) && isText(rawProp.name) && typeof rawProp.appearance === 'string',
          `${path}.props[] 对象需要非空 id、name 和字符串 appearance`);
        propId = rawProp.id.trim();
        propName = rawProp.name.trim();
        propAppearance = rawProp.appearance.trim();
      } else {
        throw new Error(`${path}.props[] 元素必须是非空字符串或 {id, name, appearance} 对象`);
      }
      requireValue(!scenePropIds.has(propId), `${path} 中道具 ID 重复：${propId}`);
      scenePropIds.add(propId);
      if (props.has(propId)) {
        const existing = props.get(propId);
        requireValue(existing.name === propName, `${path} 中道具 ${propId} 名称与前场不一致`);
        if (existing.appearance && propAppearance) {
          requireValue(existing.appearance === propAppearance, `${path} 中道具 ${propId} 外观与前场不一致`);
        } else if (!existing.appearance && propAppearance) {
          existing.appearance = propAppearance;
        }
        if (!existing.scene_ids.includes(sceneId)) existing.scene_ids.push(sceneId);
      } else {
        props.set(propId, {
          id: propId,
          name: propName,
          appearance: propAppearance,
          placement: 'held_by_character',
          location_id: locId,
          needs_reference_image: true,
          scene_ids: [sceneId],
        });
      }
    }
  }

  return {
    source: 'script_scenes',
    script_outline: isText(input.script_outline) ? input.script_outline.trim() : '',
    visual_style,
    characters: [...characters.values()],
    props: [...props.values()],
    locations: [...locations.values()],
  };
}

export function buildPlannerPayload(collected) {
  return {
    source: collected.source || 'unknown',
    visual_style: collected.visual_style,
    script_outline: collected.script_outline,
    characters: collected.characters.map(({ id, name, appearance, scene_ids, scene_excerpts }) => ({
      id,
      ...(name ? { name } : {}),
      appearance,
      scene_ids,
      scene_excerpts: (scene_excerpts || []).slice(0, 3),
    })),
    props: collected.props.map(({ id, name, appearance, placement, location_id, needs_reference_image, scene_ids }) => ({
      id,
      name,
      appearance,
      placement: placement || 'held_by_character',
      location_id: location_id || null,
      needs_reference_image: needs_reference_image !== false,
      scene_ids,
    })),
    locations: collected.locations.map(({ id, name, description, is_primary, scene_ids, spatial_contexts, scene_excerpts }) => ({
      id,
      name,
      description,
      ...(typeof is_primary === 'boolean' ? { is_primary } : {}),
      scene_ids,
      spatial_contexts,
      scene_excerpts: (scene_excerpts || []).slice(0, 4),
    })),
  };
}

export function plannerMessages(collected) {
  return [
    { role: 'system', content: plannerSystemPrompt },
    { role: 'user', content: JSON.stringify(buildPlannerPayload(collected)) },
  ];
}

/**
 * 校验并标准化 LLM 产出的 asset_plan，并复用下游 checkSceneViews 做四视角契约核验。
 */
export function validateAssetPlan(plan, collected) {
  exactFields(plan, ['characters', 'props', 'locations'], '资产规划结果');
  requireValue(Array.isArray(plan.characters), 'characters 必须是数组');
  requireValue(Array.isArray(plan.props), 'props 必须是数组');
  requireValue(Array.isArray(plan.locations), 'locations 必须是数组');

  // 1. Characters
  const expectedChars = new Map(collected.characters.map(c => [c.id, c]));
  const seenChars = new Set();
  const normalizedCharacters = [];
  for (const [idx, ch] of plan.characters.entries()) {
    const p = `characters[${idx}]`;
    exactFields(ch, ['id', 'fixed_appearance', 'side_and_back_details'], p);
    requireValue(isText(ch.id), `${p}.id 不能为空`);
    const id = ch.id.trim();
    requireValue(expectedChars.has(id), `${p}.id（${id}）不在上游剧本人物表中`);
    requireValue(!seenChars.has(id), `${p}.id 重复：${id}`);
    seenChars.add(id);
    requireValue(isText(ch.fixed_appearance), `${p}.fixed_appearance 不能为空`);
    requireValue(isText(ch.side_and_back_details), `${p}.side_and_back_details 不能为空`);
    normalizedCharacters.push({
      id,
      scene_ids: [...expectedChars.get(id).scene_ids],
      fixed_appearance: ch.fixed_appearance.trim(),
      side_and_back_details: ch.side_and_back_details.trim(),
    });
  }
  requireValue(seenChars.size === expectedChars.size,
    `characters 遗漏了上游人物：${[...expectedChars.keys()].filter(id => !seenChars.has(id)).join('、')}`);

  // 2. Props
  const expectedProps = new Map(collected.props.map(pr => [pr.id, pr]));
  const seenProps = new Set();
  const normalizedProps = [];
  for (const [idx, pr] of plan.props.entries()) {
    const p = `props[${idx}]`;
    exactFields(pr, ['id', 'name', 'fixed_appearance', 'view_details'], p);
    requireValue(isText(pr.id) && isText(pr.name), `${p} 需要非空 id 和 name`);
    const id = pr.id.trim();
    const expected = expectedProps.get(id);
    requireValue(expected, `${p}.id（${id}）不在上游剧本道具表中`);
    requireValue(!seenProps.has(id), `${p}.id 重复：${id}`);
    requireValue(pr.name.trim() === expected.name, `${p}.name 应沿用上游道具名称：${expected.name}`);
    seenProps.add(id);
    requireValue(isText(pr.fixed_appearance), `${p}.fixed_appearance 不能为空`);
    exactFields(pr.view_details, ['front', 'side', 'back'], `${p}.view_details`);
    for (const face of ['front', 'side', 'back']) {
      requireValue(isText(pr.view_details[face]), `${p}.view_details.${face} 不能为空`);
    }
    normalizedProps.push({
      id,
      name: expected.name,
      scene_ids: [...expected.scene_ids],
      placement: expected.placement || 'held_by_character',
      location_id: expected.location_id || null,
      needs_reference_image: expected.needs_reference_image !== false,
      fixed_appearance: pr.fixed_appearance.trim(),
      view_details: {
        front: pr.view_details.front.trim(),
        side: pr.view_details.side.trim(),
        back: pr.view_details.back.trim(),
      },
    });
  }
  requireValue(seenProps.size === expectedProps.size,
    `props 遗漏了上游道具：${[...expectedProps.keys()].filter(id => !seenProps.has(id)).join('、')}`);

  // 3. Locations + Spatial Blueprint + 4 Views
  const expectedLocs = new Map(collected.locations.map(l => [l.id, l]));
  const seenLocs = new Set();
  const normalizedLocations = [];
  for (const [idx, loc] of plan.locations.entries()) {
    const p = `locations[${idx}]`;
    exactFields(loc, ['id', 'name', 'spatial_blueprint'], p);
    requireValue(isText(loc.id) && isText(loc.name), `${p} 需要非空 id 和 name`);
    const id = loc.id.trim();
    const expected = expectedLocs.get(id);
    requireValue(expected, `${p}.id（${id}）不在上游剧本场景表中`);
    requireValue(!seenLocs.has(id), `${p}.id 重复：${id}`);
    requireValue(loc.name.trim() === expected.name, `${p}.name 应沿用上游场景名称：${expected.name}`);
    seenLocs.add(id);

    const bp = loc.spatial_blueprint;
    requireValue(isObject(bp), `${p}.spatial_blueprint 必须是对象`);
    const allowedBpKeys = new Set(['overall_description', 'floor_and_ceiling', 'lighting', 'fixed_states', 'camera_lens', 'walls', 'views']);
    requireValue(
      Object.keys(bp).every(k => allowedBpKeys.has(k)) &&
      ['overall_description', 'floor_and_ceiling', 'lighting', 'walls', 'views'].every(k => Object.hasOwn(bp, k)),
      `${p}.spatial_blueprint 需包含 overall_description、floor_and_ceiling、lighting、walls、views（可选 fixed_states、camera_lens）`,
    );
    for (const field of ['overall_description', 'floor_and_ceiling', 'lighting']) {
      requireValue(isText(bp[field]), `${p}.spatial_blueprint.${field} 不能为空`);
    }
    if (Object.hasOwn(bp, 'fixed_states')) {
      requireValue(typeof bp.fixed_states === 'string', `${p}.spatial_blueprint.fixed_states 应为字符串`);
    }
    if (Object.hasOwn(bp, 'camera_lens')) {
      requireValue(typeof bp.camera_lens === 'string', `${p}.spatial_blueprint.camera_lens 应为字符串`);
    }
    exactFields(bp.walls, ['front', 'back', 'left', 'right'], `${p}.spatial_blueprint.walls`);
    for (const wall of ['front', 'back', 'left', 'right']) {
      requireValue(isText(bp.walls[wall]), `${p}.spatial_blueprint.walls.${wall} 不能为空`);
    }
    requireValue(Array.isArray(bp.views) && bp.views.length === 4, `${p}.spatial_blueprint.views 必须恰好包含 4 个机位`);

    const viewsByDir = new Map();
    const allowedViewKeys = new Set([
      'direction', 'angle', 'camera_position', 'view_geometry',
      'visible_left', 'visible_center', 'visible_right', 'lighting_in_view',
    ]);
    for (const [vIdx, view] of bp.views.entries()) {
      const vp = `${p}.spatial_blueprint.views[${vIdx}]`;
      requireValue(
        isObject(view) &&
        Object.keys(view).every(k => allowedViewKeys.has(k)) &&
        ['direction', 'angle', 'camera_position', 'visible_left', 'visible_center', 'visible_right', 'lighting_in_view']
          .every(k => Object.hasOwn(view, k)),
        `${vp} 需包含 direction、angle、camera_position、visible_left、visible_center、visible_right、lighting_in_view（可选 view_geometry）`,
      );
      const dir = typeof view.direction === 'string' ? view.direction.trim() : '';
      requireValue(VIEW_ORDER.includes(dir), `${vp}.direction 必须是 front、left、right 或 back`);
      requireValue(!viewsByDir.has(dir), `${p} 中机位方向重复：${dir}`);
      for (const field of ['angle', 'camera_position', 'visible_left', 'visible_center', 'visible_right', 'lighting_in_view']) {
        requireValue(isText(view[field]), `${vp}.${field} 不能为空`);
      }
      if (Object.hasOwn(view, 'view_geometry')) {
        requireValue(typeof view.view_geometry === 'string', `${vp}.view_geometry 应为字符串`);
      }
      const fallbackGeom = `${view.camera_position.trim()}。画面左侧：${view.visible_left.trim()}；画面中央：${view.visible_center.trim()}；画面右侧：${view.visible_right.trim()}`;
      viewsByDir.set(dir, {
        id: `${id}-${dir}`,
        direction: dir,
        angle: view.angle.trim(),
        camera_position: view.camera_position.trim(),
        view_geometry: isText(view.view_geometry) ? view.view_geometry.trim() : fallbackGeom,
        visible_left: view.visible_left.trim(),
        visible_center: view.visible_center.trim(),
        visible_right: view.visible_right.trim(),
        lighting_in_view: view.lighting_in_view.trim(),
        adjacent_view_ids: ADJACENT_DIRECTIONS[dir].map(adj => `${id}-${adj}`),
      });
    }
    requireValue(VIEW_ORDER.every(dir => viewsByDir.has(dir)), `${p} 必须同时包含 front、left、right、back 四个机位`);

    const orderedViews = VIEW_ORDER.map(dir => viewsByDir.get(dir));
    const viewIssues = checkSceneViews(orderedViews);
    requireValue(!viewIssues.length, `${p} 四机位未通过下游校验：${viewIssues.join('；')}`);

    normalizedLocations.push({
      id,
      name: expected.name,
      scene_ids: [...expected.scene_ids],
      spatial_blueprint: {
        overall_description: bp.overall_description.trim(),
        floor_and_ceiling: bp.floor_and_ceiling.trim(),
        lighting: bp.lighting.trim(),
        fixed_states: isText(bp.fixed_states) ? bp.fixed_states.trim() : '',
        camera_lens: isText(bp.camera_lens) ? bp.camera_lens.trim() : '24mm广角平视镜头',
        walls: {
          front: bp.walls.front.trim(),
          back: bp.walls.back.trim(),
          left: bp.walls.left.trim(),
          right: bp.walls.right.trim(),
        },
        views: orderedViews,
      },
    });
  }
  requireValue(seenLocs.size === expectedLocs.size,
    `locations 遗漏了上游场景：${[...expectedLocs.keys()].filter(id => !seenLocs.has(id)).join('、')}`);

  return {
    visual_style: structuredClone(collected.visual_style),
    characters: normalizedCharacters,
    props: normalizedProps,
    locations: normalizedLocations,
  };
}

const WHITE_TURNAROUND_BACKGROUND = '【最高优先级｜纯白不透明底】整幅画布的空白区域必须是不透明的纯白 #FFFFFF（RGB 255,255,255）。主体外和三视图之间都用同一片纯白。画风、配色及灯光只作用于主体，禁止透明底、米白、灰底、渐变、地平线、底座或投影。四周留足纯白边缘。';

/**
 * 构建人物纯白底正/侧/反三视图生图提示词（单张直出，纯文生图）。
 */
export function buildCharacterTurnaroundPlan(character, visualStyle) {
  const prompt = [
    WHITE_TURNAROUND_BACKGROUND,
    '生成一张影视与动画角色设定三视图（Character Turnaround Sheet），整张图横幅构图，水平并排展示同一个角色的三个完整全身站立视图：最左侧为正面向前全身图，正中间为90度正侧面全身图，最右侧为正背面全身图。',
    `【统一视觉风格】${formatVisualStyle(visualStyle)}`,
    `【角色身份与固定形象（全剧不变）】角色：${character.id}。${character.fixed_appearance}`,
    `【侧面与背面结构细节】${character.side_and_back_details}`,
    '【背景与构图铁律】纯白色无缝背景（#FFFFFF），画面极致干净；三个全身视图从左到右间距均匀，头顶线、肩线、腰线与脚底线严格水平对齐，身高体型完全一致；角色采用中性自然直立站姿，双臂自然垂于身体两侧，全身从头到脚完整入画且上下留白。',
    '【一致性与光影】三视图必须是完全同一个人、同一张脸、同一发型、同一套固定服装与鞋饰，左右不对称配饰在正面与背面位置逻辑严格一致。采用均匀柔和的摄影棚无影平光，无强烈戏剧投影、无场景背景、无多余道具、无文字标注、无色卡、无边框或分割线。',
  ].join('\n');
  return { roles: [], prompt };
}

/**
 * 构建道具纯白底正/侧/反三视图生图提示词（单张直出，纯文生图）。
 */
export function buildPropTurnaroundPlan(prop, visualStyle) {
  const prompt = [
    WHITE_TURNAROUND_BACKGROUND,
    '生成一张美术道具设定三视图（Prop Turnaround Sheet），整张图横幅构图，水平并排展示同一件道具的三个独立完整视图：最左侧为正面视图，正中间为90度侧面视图，最右侧为背面视图。',
    `【统一视觉风格】${formatVisualStyle(visualStyle)}`,
    `【道具名称与固定设定】道具：${prop.name}（ID：${prop.id}）。${prop.fixed_appearance}`,
    `【正/侧/背三面外观要求】正面视图：${prop.view_details.front}；侧面视图：${prop.view_details.side}；背面视图：${prop.view_details.back}。`,
    '【背景与构图铁律】纯白色无缝背景（#FFFFFF），画面干净无杂物；三个视图从左到右间距均匀，物体高度与比例尺严格一致且水平对齐，上下左右留白充足。',
    '【一致性与光影】三视图严格保持同一尺寸、材质纹理、色彩和工艺细节，准确体现正、侧、背不同面的差异（不得在背面错误复制正面图案）。均匀柔和的摄影棚平光，无人手托举、无人物、无场景环境、无文字标注、无边框、无分割线或水印。',
  ].join('\n');
  return { roles: [], prompt };
}

/**
 * 构建场景四机位递进闭环的生图计划：
 * - front: 纯文生图（建立主视基准）
 * - left:  参考 [front]，原地左转 90°
 * - right: 参考 [front]，原地右转 90°（禁镜像）
 * - back:  参考 [front, left, right] 三图闭环（左墙落画面右侧、右墙落画面左侧）
 */
export function buildLocationViewPlan(location, view, visualStyle, referenceImages = {}) {
  const bp = location.spatial_blueprint;
  const dir = view.direction;
  const frontId = `${location.id}-front`;
  const leftId = `${location.id}-left`;
  const rightId = `${location.id}-right`;

  const roles = [];
  const referenceLines = [];

  if (dir === 'left') {
    roles.push({ image_number: 1, role: 'front_anchor', id: frontId, direction: 'front', image: referenceImages.front ?? `<${frontId}>` });
    referenceLines.push(
      '【参考图1（正面机位基准）】图1是同一场景的正面机位视角。必须严格沿用图1的画风、建筑制式、地面与天花材质、色调和唯一光源。',
      `【90°左转衔接规则】相机从图1的正面朝向原地向左旋转90度，面向场景左侧面（${bp.walls.left}）平视拍摄。图1画面左侧已经露出的墙体、门窗、地面和固定家具，在本图画面右侧必须自然连贯衔接，不可凭空改样。`,
    );
  } else if (dir === 'right') {
    roles.push({ image_number: 1, role: 'front_anchor', id: frontId, direction: 'front', image: referenceImages.front ?? `<${frontId}>` });
    referenceLines.push(
      '【参考图1（正面机位基准）】图1是同一场景的正面机位视角。必须严格沿用图1的画风、建筑制式、地面与天花材质、色调和唯一光源。',
      `【90°右转衔接规则】相机从图1的正面朝向原地向右旋转90度，面向场景右侧面（${bp.walls.right}）平视拍摄。图1画面右侧已经露出的墙体、门窗、地面和固定家具，在本图画面左侧必须自然连贯衔接；严禁左右镜像复制左侧墙面。`,
    );
  } else if (dir === 'back') {
    roles.push(
      { image_number: 1, role: 'front_anchor', id: frontId, direction: 'front', image: referenceImages.front ?? `<${frontId}>` },
      { image_number: 2, role: 'left_wall_anchor', id: leftId, direction: 'left', image: referenceImages.left ?? `<${leftId}>` },
      { image_number: 3, role: 'right_wall_anchor', id: rightId, direction: 'right', image: referenceImages.right ?? `<${rightId}>` },
    );
    referenceLines.push(
      '【参考图1（正面机位基准）】提供全场景的画风、色调、材质、层高和唯一光源基准。本机位是图1视线的正对面（原地旋转180度反向回望）。',
      `【参考图2（左侧机位基准）】展示场景左侧面（${bp.walls.left}）。由于本图是反向回望，图2中的侧墙结构、门窗与固定设施必须准确延续并落在当前画面的【右侧】。`,
      `【参考图3（右侧机位基准）】展示场景右侧面（${bp.walls.right}）。由于本图是反向回望，图3中的侧墙结构、门窗与固定设施必须准确延续并落在当前画面的【左侧】。`,
      '【空间闭环铁律】将图2与图3两侧边界在后方自然闭合成同一完整房间/空间，保持比例、材质和光影高度统一，不在后方随意新增多余门窗或违和大型家具。',
    );
  }

  const prompt = [
    `生成一张电影级无人空场场景参考图：${location.name} — ${VIEW_LABELS[dir]}。整张图来自一台固定相机的单一平视全景视点，画面铺满16:9画幅。`,
    `【统一视觉风格】${formatVisualStyle(visualStyle)}`,
    ...referenceLines,
    `【场景整体与材质基准】${bp.overall_description}。地面与顶面：${bp.floor_and_ceiling}。`,
    `【本机位站位与朝向】${view.angle}。${view.camera_position}`,
    `【本机位画面空间分布】画面左侧：${view.visible_left}；画面中央：${view.visible_center}；画面右侧：${view.visible_right}。`,
    `【全局唯一光源与本视角光向】场景唯一固定光源：${bp.lighting}。在本机位下光线表现为：${view.lighting_in_view}。`,
    '【严禁内容】画面必须完全无人（严禁出现任何角色或路人），无临时剧情道具，无分格拼接、无多视角拼图、无俯视地图、无文字标注、无边框或水印。',
  ].join('\n');

  return {
    roles,
    prompt,
    reference_view_ids: roles.map(r => r.id),
  };
}

/**
 * 构建场景 2×2 对角防吸附四宫格生图计划（实测通关的 F_v2_diagonal 黄金配方）：
 * 1 次生图产出 2×2 规整四宫格（左上=正 / 右上=左 / 左下=右 / 右下=反），
 * 随后由 ffmpeg 按安全内边距自动裁切为 4 张独立场景机位图。
 */
export function buildLocationGridPlan(location, visualStyle, options = {}) {
  const bp = location.spatial_blueprint;
  const byDir = new Map(bp.views.map(v => [v.direction, v]));
  const front = byDir.get('front');
  const left = byDir.get('left');
  const right = byDir.get('right');
  const back = byDir.get('back');
  const lens = bp.camera_lens || '24mm广角平视镜头';
  const inSceneProps = Array.isArray(options.inSceneProps) ? options.inSceneProps : [];
  const inSceneLine = inSceneProps.length
    ? `- 允许出现的场景内固定道具（in_scene，四格一致）：${inSceneProps.map(p => `${p.name}（${p.fixed_appearance || p.appearance || ''}）`).join('；')}。`
    : '- 本场景无额外 in_scene 道具清单；只保留建筑与固定家具。';

  const prompt = [
    '【版式与独立隔离铁律】',
    '一张横向摄影师接触表（Contact Sheet），严格均分为2×2规整四宫格（2行2列，四格面积和比例完全相等，无外边框）。四格之间用清晰干净的窄纯白分隔条（约8px细白缝）明确隔开。四格是四张互不连续的独立实拍相机照片，严禁跨格拼接、严禁漫画排版、严禁格中套格；整图严禁任何文字、数字、字母编号、角标或水印。',
    '',
    '【全局唯一物理空间锁定（四格严格共享同一个真实三维场景，以下事实全程不变）】',
    `- 统一视觉风格：${formatVisualStyle(visualStyle)}。`,
    `- 空间与材质：${location.name}，${bp.overall_description}。完全无人空场（严禁人物与 held_by_character 手持/随身道具）。地面与顶面/天空：${bp.floor_and_ceiling}。`,
    `- 物理四面固定地标（绝不移动、互换或镜像）：北面=${bp.walls.front}；南面=${bp.walls.back}；西面=${bp.walls.left}；东面=${bp.walls.right}。`,
    inSceneLine,
    ...(bp.fixed_states ? [`- 固定表面状态（四格完全一致，不自由增删装饰）：${bp.fixed_states}。`] : []),
    `- 唯一固定光源与镜头：${bp.lighting}。四格保持同一曝光、色温、材质与${lens}平视透视。`,
    '',
    '【四格严格几何投影（对角错开排布，每格按真实三维透视、由前景近处到远处顺序呈现）】',
    `- 左上格（正面视角 · 朝北面拍）：${front.view_geometry}。光向：${front.lighting_in_view}。`,
    `- 右上格（左侧视角 · 朝西面拍）：${left.view_geometry}。光向：${left.lighting_in_view}。`,
    `- 左下格（右侧视角 · 朝东面拍，与右上格180°正对，绝不镜像）：${right.view_geometry}。光向：${right.lighting_in_view}。`,
    `- 右下格（反面视角 · 朝南面拍，与左上格180°正对）：${back.view_geometry}。光向：${back.lighting_in_view}。`,
    '',
    '【物理几何红线】',
    '1. 方向性家具与设施（如课桌椅、吧台、看台、讲台）在三维空间中位置与朝向绝对固定，绝不随镜头转动——右下格反视角必须真实翻转露出物体正面，绝不沿用左上格的背影。',
    '2. 侧墙上多个地标必须严格服从每格写明的“由前景近处到远处”真实透视顺序，绝不前后颠倒。',
    '3. 严禁左右镜像、严禁跨格增删装饰物、严禁出现任何人物、手持道具或文字编号。',
  ].join('\n');

  return {
    roles: [],
    slot_layout: LOCATION_GRID_SLOT_LAYOUT,
    prompt,
  };
}
