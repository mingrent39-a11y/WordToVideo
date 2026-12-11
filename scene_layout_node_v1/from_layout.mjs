/**
 * scene_layout_node_v1 (Schema 2.0) → manifest 翻译器
 *
 * 职责：把确定性空间契约无损翻译为 build.mjs 可直接消费的"施工单" manifest。
 * 全程确定性、无模型调用、无网络。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { KIND_LABELS, DIRECTIONS } from './node.mjs';

const DIR_ZH = { north: '北面', east: '东面', south: '南面', west: '西面' };
const POS_ZH = { left: '偏左', center: '居中', right: '偏右' };
const ELEV_ZH = { low: '低位落地', mid: '中位', high: '高位' };
const TAG_ZH = {
  front: '最前方',
  row1: '第一排',
  row2: '第二排',
  row3: '第三排',
  back: '后排',
  foreground: '前景',
  midground: '中景',
  background: '远景',
  left: '偏左',
  center: '居中',
  right: '偏右',
  near_window: '靠窗',
  near_door: '靠门',
  near_board: '靠黑板',
  against_north_wall: '紧靠北墙',
  against_east_wall: '紧靠东墙',
  against_south_wall: '紧靠南墙',
  against_west_wall: '紧靠西墙',
  along_path: '沿小径边',
  field_edge: '场地边缘',
  under_tree: '树荫下',
  near_entrance: '靠近入口',
  near_goal: '靠近球门',
  seat_a: '左侧座',
  seat_b: '右侧座',
  seat_c: '第三座',
  seat_d: '第四座',
};

const LIGHT_DIR_ZH = {
  'east→west': '光线从东侧斜射向西侧',
  'west→east': '光线从西侧斜射向东侧',
  'north→south': '光线从北侧斜射向南侧',
  'south→north': '光线从南侧斜射向北侧',
};

const LIGHT_QUALITY_ZH = {
  soft: '光线柔和均匀，阴影浅淡自然',
  hard: '日光清晰明亮，投下干净短阴影',
};

/** 汇总单面边界的自然语言描述（边界基底 + 挂载在该面的 0..2 个物体） */
function describeBoundary(dir, boundary, edgeObjects) {
  const base = boundary?.appearance || '';
  if (!edgeObjects.length) {
    if (boundary?.kind === 'wall') {
      return base ? `${base}，整面留白不挂任何装饰` : '整面留白墙面，不挂任何装饰';
    }
    return base || '开阔边界，保持简洁';
  }
  const items = edgeObjects.map(obj => {
    const label = KIND_LABELS[obj.kind] || obj.kind;
    const countText = obj.count > 1 ? `${obj.count} 处${label}` : `1 处${label}`;
    const pos = POS_ZH[obj.edge_pos] || '';
    const elev = obj.elevation === 'high' ? '、高位' : '';
    const detail = obj.appearance ? `（${obj.appearance}）` : '';
    return `${pos}${elev}${countText}${detail}`;
  });
  // 户外/远景地标的边界外观本身就描述了同一地标，避免把相似描述拼两遍
  if (boundary?.kind !== 'wall' && edgeObjects.length === 1 && edgeObjects[0].source === 'identity') {
    const obj = edgeObjects[0];
    return obj.appearance || base || items[0];
  }
  const suffix = boundary?.kind === 'wall' ? '，其余墙面保持留白' : '';
  return base ? `${base}；该侧设${items.join('与')}${suffix}` : `设${items.join('与')}${suffix}`;
}

/** 将 ground 物体的 position_tags / zone / facing / capacity 转为可读的摆放描述 */
function describeGroundPlacement(obj, zoneById, objectsById) {
  const parts = [];
  const zone = zoneById.get(obj.zone_id);
  if (zone && zoneById.size > 1) parts.push(`位于「${zone.label}」区`);
  if (obj.attached_to && objectsById.has(obj.attached_to)) {
    const parent = objectsById.get(obj.attached_to);
    const parentLabel = KIND_LABELS[parent.kind] || parent.kind;
    const seatSuffix = obj.seat_index ? `第 ${obj.seat_index} 座` : '';
    parts.push(`配套置于${parentLabel}（${obj.attached_to}）后方${seatSuffix}`);
  } else if (Array.isArray(obj.position_tags) && obj.position_tags.length) {
    const readableTags = obj.position_tags.map(t => TAG_ZH[t] || t).join('、');
    parts.push(readableTags);
  }
  if (obj.facing && DIR_ZH[obj.facing]) {
    parts.push(`正面朝向${DIR_ZH[obj.facing]}`);
  }
  if (obj.capacity && obj.capacity > 1) {
    parts.push(`${obj.capacity}人位`);
  }
  if (obj.appearance && obj.kind !== 'prop') {
    parts.push(obj.appearance);
  }
  return parts.join('，');
}

/** 汇总所有地面分区的一句话描述 */
function describeGround(zones) {
  if (!zones?.length) return '平整简洁地面，无杂物';
  if (zones.length === 1) return zones[0].appearance || zones[0].label;
  return zones.map(z => `${z.label}（${z.appearance}）`).join('；毗邻');
}

/** 把同 kind 的地面物体聚合成清单条目，既保留总数又逐件交代位置与朝向 */
function buildFurnitureList(groundObjects, zoneById, objectsById) {
  const groups = new Map();
  for (const obj of groundObjects) {
    const key = obj.kind === 'prop' ? `prop:${obj.id}` : obj.kind;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(obj);
  }

  const list = [];
  for (const [, items] of groups) {
    const first = items[0];
    const isCustomProp = first.kind === 'prop';
    const label = isCustomProp
      ? (first.appearance || first.id)
      : (KIND_LABELS[first.kind] || first.kind);
    const totalCount = items.reduce((sum, o) => sum + (o.count ?? 1), 0);

    // 若同组全部是配套椅子，写得更紧凑不易被模型数错
    const allAttached = items.length > 1 && items.every(o => o.attached_to);
    let placement;
    if (allAttached) {
      const parentKind = KIND_LABELS[objectsById.get(first.attached_to)?.kind] || '家具';
      const facing = first.facing ? `，均朝向${DIR_ZH[first.facing]}` : '';
      const appearance = first.appearance ? `（${first.appearance}）` : '';
      placement = `严格配套置于对应${parentKind}后方，共 ${totalCount} 把不多不少${facing}${appearance}`;
    } else if (items.length === 1) {
      placement = describeGroundPlacement(first, zoneById, objectsById);
    } else {
      placement = items
        .map((o, i) => `第 ${i + 1} 件：${describeGroundPlacement(o, zoneById, objectsById)}`)
        .join('；');
    }

    list.push({
      kind: first.kind,
      type: label,
      count: totalCount,
      ids: items.map(o => o.id),
      facing: first.facing || null,
      zone_id: first.zone_id || null,
      position_tags: [...(first.position_tags || [])],
      placement,
      // 逐件保留身份与几何：下游按机位计算每个物体在哪一侧、朝哪、是否出画
      items: items.map(o => ({
        id: o.id,
        kind: o.kind,
        label,
        count: o.count ?? 1,
        facing: o.facing || null,
        zone_id: o.zone_id || null,
        position_tags: [...(o.position_tags || [])],
        geometry: o.geometry ? { ...o.geometry } : null,
      })),
    });
  }
  return list;
}

/**
 * 将单个 location layout（来自 scene_layout_node_v1 2.0）翻译为 scene_library manifest。
 *
 * @param {object} locationLayout - deriveSceneLayout().locations[i]
 * @param {object} [ctx] - 可选上下文：{ source, style, id }
 */
export function layoutToManifest(locationLayout, ctx = {}) {
  if (!locationLayout || typeof locationLayout !== 'object') {
    throw new Error('layoutToManifest 需要单个 location layout 对象');
  }
  const space = locationLayout.space;
  if (!space || !space.boundaries || !Array.isArray(space.ground_zones)) {
    throw new Error(`地点「${locationLayout.location_id || 'unknown'}」缺少 Schema 2.0 的 space 字段`);
  }

  const objects = Array.isArray(locationLayout.objects) ? locationLayout.objects : [];
  const objectsById = new Map(objects.map(o => [o.id, o]));
  const zoneById = new Map(space.ground_zones.map(z => [z.id, z]));

  const edgeByDir = Object.fromEntries(DIRECTIONS.map(d => [d, []]));
  const groundObjects = [];
  for (const obj of objects) {
    if (obj.slot?.startsWith('edge:')) {
      const dir = obj.slot.slice(5);
      if (edgeByDir[dir]) edgeByDir[dir].push(obj);
    } else if (obj.slot === 'ground') {
      groundObjects.push(obj);
    }
  }

  const architecture = {};
  for (const d of DIRECTIONS) {
    architecture[d] = describeBoundary(d, space.boundaries[d], edgeByDir[d]);
  }

  const furniture = buildFurnitureList(groundObjects, zoneById, objectsById);

  const lightingParts = [];
  if (locationLayout.lighting?.time_of_day) lightingParts.push(locationLayout.lighting.time_of_day);
  if (LIGHT_DIR_ZH[locationLayout.lighting?.direction]) lightingParts.push(LIGHT_DIR_ZH[locationLayout.lighting.direction]);
  if (LIGHT_QUALITY_ZH[locationLayout.lighting?.quality]) lightingParts.push(LIGHT_QUALITY_ZH[locationLayout.lighting.quality]);

  const designRule = space.enclosure === 'enclosed'
    ? '每面墙严格按清单限制元素数量；家具只保留剧情必需的数量；不画任何装饰性重复物。'
    : '四向地标与地面分区严格锁定不移动不镜像；落地实体数量为硬上限；严禁多余杂物与人群。';

  return {
    id: ctx.id || `${locationLayout.location_id}_${locationLayout.type}`,
    name: locationLayout.name || locationLayout.location_id,
    version: '2.0.0',
    schema_version: '2.0',
    derived_from: {
      outline_title: ctx.source?.outline_title || '',
      session_id: ctx.source?.session_id || '',
      location_id: locationLayout.location_id,
      location_name: locationLayout.name,
      scene_type: locationLayout.type,
      type_confidence: locationLayout.type_confidence,
    },
    readable_as: `${locationLayout.identity_tokens.join('与')}构成的${locationLayout.name}`,
    design_rule: designRule,
    complexity: locationLayout.complexity || { mode: 'minimal_items', surface_style: 'clean_soft_lighting' },
    space,
    identity_tokens: [...locationLayout.identity_tokens],
    palette: [...locationLayout.palette],
    architecture,
    floor: describeGround(space.ground_zones),
    ceiling: space.overhead?.appearance || '',
    furniture,
    allowed_terms: [...(locationLayout.allowed_terms || [])],
    forbidden_elements: [
      ...new Set([
        ...(locationLayout.forbidden_elements || []),
        ...(locationLayout.transient_props || []).map(p => p.name).filter(Boolean),
      ]),
    ],
    lighting: lightingParts.join('；') || '白天自然光，四格色温与曝光统一',
    lighting_meta: { ...(locationLayout.lighting || {}) },
    camera: {
      lens: `${locationLayout.camera?.lens || '24mm'} 广角平视`,
      height_m: locationLayout.camera?.height_m ?? 1.4,
    },
    seats: locationLayout.seats || [],
    state_props: locationLayout.state_props || [],
    transient_props: locationLayout.transient_props || [],
    derived_evidence: locationLayout.evidence || {},
    visual_style_hint: ctx.style?.details || ctx.style?.label || '',
  };
}

/**
 * 将 deriveSceneLayout() 的完整输出转为 manifest 数组。
 * 若 layoutResult.status !== 'ready'，默认抛错以免把无效/未确认空间送去生图。
 */
export function layoutsToManifests(layoutResult, { allowNeedsInput = false } = {}) {
  if (!layoutResult || typeof layoutResult !== 'object') {
    throw new Error('layoutsToManifests 需要 deriveSceneLayout() 的输出对象');
  }
  if (layoutResult.status === 'invalid_input') {
    throw new Error(`空间契约校验未通过（invalid_input）：${(layoutResult.errors || []).join('；')}`);
  }
  if (layoutResult.status === 'needs_input' && !allowNeedsInput) {
    throw new Error(`空间契约需要人工确认（needs_input）：${(layoutResult.errors || []).join('；')}`);
  }
  return (layoutResult.locations || []).map(loc =>
    layoutToManifest(loc, { source: layoutResult.source, style: layoutResult.style }),
  );
}

const COMPASS_RING = ['north', 'east', 'south', 'west'];
const DIR_SHORT_ZH = { north: '北侧', east: '东侧', south: '南侧', west: '西侧' };

function resolveCompass(frontDir = 'north') {
  const idx = COMPASS_RING.indexOf(frontDir);
  const f = idx >= 0 ? idx : 0;
  return {
    front: COMPASS_RING[f],
    right: COMPASS_RING[(f + 1) % 4],
    back:  COMPASS_RING[(f + 2) % 4],
    left:  COMPASS_RING[(f + 3) % 4],
  };
}

function viewLightText(lightDirection, facingDir) {
  if (!lightDirection || !lightDirection.includes('→')) return '与全场景保持统一的自然光向与色温';
  const [srcDir] = lightDirection.split('→');
  const s = COMPASS_RING.indexOf(srcDir);
  const f = COMPASS_RING.indexOf(facingDir);
  if (s < 0 || f < 0) return '与全场景保持统一的自然光向与色温';
  const delta = (s - f + 4) % 4;
  if (delta === 0) return `微逆光，主光来自画面正前方（${DIR_SHORT_ZH[srcDir]}）`;
  if (delta === 1) return `侧光，主光来自画面右侧（${DIR_SHORT_ZH[srcDir]}），向画面左侧投下柔和阴影`;
  if (delta === 2) return `顺光，主光来自镜头背后（${DIR_SHORT_ZH[srcDir]}），正面受光均匀明亮`;
  return `侧光，主光来自画面左侧（${DIR_SHORT_ZH[srcDir]}），向画面右侧投下柔和阴影`;
}

/**
 * 将 scene_library manifest 转为 art_asset_node_v1 兼容的 spatial_blueprint，
 * 让下游分镜/机位/首帧节点沿用原有四视角契约，无需再调用 LLM 自由规划空间蓝图。
 */
export function manifestToSpatialBlueprint(manifest) {
  const space = manifest.space || {};
  const compass = resolveCompass(space.front_direction || 'north');
  const arch = manifest.architecture || {};
  const frontDesc = arch[compass.front] || `${DIR_ZH[compass.front]}主视面`;
  const leftDesc  = arch[compass.left]  || `${DIR_ZH[compass.left]}左侧面`;
  const rightDesc = arch[compass.right] || `${DIR_ZH[compass.right]}右侧面`;
  const backDesc  = arch[compass.back]  || `${DIR_ZH[compass.back]}反面`;
  const lightDir  = manifest.lighting_meta?.direction || '';
  const viewAnchor = space.view_anchor || `位于${DIR_SHORT_ZH[compass.back]}平视${DIR_ZH[compass.front]}`;

  const furnitureSummary = (manifest.furniture || []).length
    ? `核心实体：${manifest.furniture.map(f => `${f.count}件${f.type}`).join('、')}`
    : '地面空旷无多余家具';

  const fixedStates = (manifest.state_props || [])
    .map(p => p.state)
    .filter(Boolean)
    .join('；');

  return {
    overall_description: `${manifest.readable_as || manifest.name}。${furnitureSummary}`,
    floor_and_ceiling: `地面：${manifest.floor || '平整简洁地面'}；顶部：${manifest.ceiling || '自然顶面'}`,
    lighting: manifest.lighting || '白天自然光，四格色温与曝光统一',
    fixed_states: fixedStates,
    camera_lens: manifest.camera?.lens || '24mm 广角平视镜头',
    walls: {
      front: frontDesc,
      back: backDesc,
      left: leftDesc,
      right: rightDesc,
    },
    views: [
      {
        direction: 'front',
        angle: `正面机位，平视${DIR_ZH[compass.front]}（${frontDesc.slice(0, 28)}）`,
        camera_position: `相机位于${viewAnchor}`,
        visible_left: `${DIR_ZH[compass.left]}边缘（${leftDesc}）`,
        visible_center: `${DIR_ZH[compass.front]}（${frontDesc}）；${furnitureSummary}`,
        visible_right: `${DIR_ZH[compass.right]}边缘（${rightDesc}）`,
        lighting_in_view: viewLightText(lightDir, compass.front),
      },
      {
        direction: 'left',
        angle: `左侧机位，左转90°平视${DIR_ZH[compass.left]}（${leftDesc.slice(0, 28)}）`,
        camera_position: `相机位于${DIR_SHORT_ZH[compass.right]}平视${DIR_ZH[compass.left]}`,
        visible_left: `${DIR_ZH[compass.back]}边缘（${backDesc}）`,
        visible_center: `${DIR_ZH[compass.left]}（${leftDesc}）`,
        visible_right: `${DIR_ZH[compass.front]}边缘（${frontDesc}）`,
        lighting_in_view: viewLightText(lightDir, compass.left),
      },
      {
        direction: 'right',
        angle: `右侧机位，右转90°平视${DIR_ZH[compass.right]}（${rightDesc.slice(0, 28)}）`,
        camera_position: `相机位于${DIR_SHORT_ZH[compass.left]}平视${DIR_ZH[compass.right]}`,
        visible_left: `${DIR_ZH[compass.front]}边缘（${frontDesc}）`,
        visible_center: `${DIR_ZH[compass.right]}（${rightDesc}）`,
        visible_right: `${DIR_ZH[compass.back]}边缘（${backDesc}）`,
        lighting_in_view: viewLightText(lightDir, compass.right),
      },
      {
        direction: 'back',
        angle: `背面机位，180°反向平视${DIR_ZH[compass.back]}（${backDesc.slice(0, 28)}）`,
        camera_position: `相机位于${DIR_SHORT_ZH[compass.front]}反向平视${DIR_ZH[compass.back]}`,
        visible_left: `${DIR_ZH[compass.right]}边缘（${rightDesc}）`,
        visible_center: `${DIR_ZH[compass.back]}（${backDesc}）`,
        visible_right: `${DIR_ZH[compass.left]}边缘（${leftDesc}）`,
        lighting_in_view: viewLightText(lightDir, compass.back),
      },
    ],
  };
}

/* ------------------------------- CLI ------------------------------- */

if (process.argv[1]?.endsWith('from_layout.mjs')) {
  const inputFile = process.argv[2];
  const outputFile = process.argv[3];
  if (!inputFile || inputFile === '-h' || inputFile === '--help') {
    console.log('用法：node from_layout.mjs <scene_layout输出.json> [manifest输出.json]');
    process.exit(0);
  }
  const layoutResult = JSON.parse(await readFile(resolve(inputFile), 'utf8'));
  const manifests = layoutsToManifests(layoutResult);
  const payload = manifests.length === 1 ? manifests[0] : manifests;
  const text = JSON.stringify(payload, null, 2) + '\n';
  if (outputFile) {
    await writeFile(resolve(outputFile), text);
    console.error(`已写入 ${resolve(outputFile)}（${manifests.length} 份 manifest）`);
  } else {
    process.stdout.write(text);
  }
}
