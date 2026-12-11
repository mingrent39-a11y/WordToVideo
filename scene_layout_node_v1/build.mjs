/**
 * 极简场景四宫格生成器（支持 enclosed / semi_open / open 三类空间）
 *
 * 与 art_asset_node_v1 的自由蓝图不同：这里的场景由 manifest 的"空间外壳 + 白名单 + 黑名单"
 * 驱动。按 space.enclosure 自动切换室内/半开放/户外四宫格提示词骨架，同时向后兼容
 * 早期无 space 字段的室内 manifest（如 classroom_min.json）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cropFourGridImage } from '../art_asset_node_v1/crop_grid.mjs';
import { layoutsToManifests } from './from_layout.mjs';
import { analyzeManifest } from './geometry.mjs';

const SLOTS = [
  { slot: 'top_left', label: '左上 (正)', direction: 'front' },
  { slot: 'top_right', label: '右上 (左)', direction: 'left' },
  { slot: 'bottom_left', label: '左下 (右)', direction: 'right' },
  { slot: 'bottom_right', label: '右下 (反)', direction: 'back' },
];

/** 顺时针方向环：用于根据主视正面算出左/右/反三个视角对应的真实世界方位 */
const COMPASS = ['north', 'east', 'south', 'west'];
const DIR_NAME = { north: '北面', east: '东面', south: '南面', west: '西面' };
const DIR_SHORT = { north: '北侧', east: '东侧', south: '南侧', west: '西侧' };

const list = items => items.map(item => `「${item}」`).join('、');

const SIDE_ZH = { left: '左侧', center: '中央', right: '右侧' };
const FACE_ZH = { toward: '正面朝向镜头', away: '背对镜头（露出背面）', side: '侧面可见' };

/**
 * 把某个机位的逐件判定写成一句话。mirror=true 用于反拍格，显式写出与左上格相反，
 * 避免模型沿用正面视角的左右。
 */
function describeCellFurniture(cell, compass, { mirror = false } = {}) {
  if (!cell) return '';
  const hasRight = cell.visible.some(item => item.side === 'right');
  const hasLeft = cell.visible.some(item => item.side === 'left');
  const sideLock = cell.visible.length && hasRight && !hasLeft
    ? '本视角所有地面实体都位于画面中线右侧，严禁出现在画面左侧'
    : cell.visible.length && hasLeft && !hasRight
      ? '本视角所有地面实体都位于画面中线左侧，严禁出现在画面右侧'
      : '';
  const visible = cell.visible.map(item => {
    const side = `画面${SIDE_ZH[item.side]}`;
    const mirrorNote = mirror && item.side !== 'center' ? `（与左上格相反，必须位于${side}）` : '';
    const edgeNote = item.edge ? '·画面边缘' : '';
    const face = item.facing ? FACE_ZH[item.facing] : '无明确朝向';
    return `${item.count}件「${item.label}」（${side}${mirrorNote}${edgeNote}，${face}，距约 ${item.forward.toFixed(1)} 米）`;
  }).join('；');
  const out = cell.out.map(item => {
    const reason = item.reason === 'behind'
      ? `位于${DIR_NAME[compass.front]}镜头身后，本视角不出画，严禁在${DIR_NAME[compass.back]}重复绘制`
      : '位于视锥之外，本视角不出画';
    return `${item.count}件「${item.label}」（${reason}）`;
  }).join('；');
  const parts = [];
  if (sideLock) parts.push(sideLock);
  if (visible) parts.push(`可见实体由近到远：${visible}`);
  if (out) parts.push(`不出画实体：${out}`);
  return parts.join('。') || '本视角无地面实体';
}

/** 取某视角朝向的世界方位：front=主视正面，left=逆时针90°，right=顺时针90°，back=180°正对 */
function resolveViewCompass(frontDir = 'north') {
  const idx = COMPASS.indexOf(frontDir);
  const f = idx >= 0 ? idx : 0;
  return {
    front: COMPASS[f],
    right: COMPASS[(f + 1) % 4],
    back:  COMPASS[(f + 2) % 4],
    left:  COMPASS[(f + 3) % 4],
  };
}

/** 给定世界光照来源方向（如 east→west 中的 east）和当前相机朝向，推算光在画面中的相对方向 */
function relativeLightPhrase(lightDirection, facingDir) {
  if (!lightDirection || !lightDirection.includes('→')) return '保持与其余三格完全一致的光向与色温';
  const [srcDir] = lightDirection.split('→');
  const s = COMPASS.indexOf(srcDir);
  const f = COMPASS.indexOf(facingDir);
  if (s < 0 || f < 0) return '保持与其余三格完全一致的光向与色温';
  const delta = (s - f + 4) % 4;
  if (delta === 0) return `微逆光，主光来自画面正前方（${DIR_SHORT[srcDir]}），向镜头方向投下自然阴影`;
  if (delta === 1) return `侧光，主光来自画面右侧（${DIR_SHORT[srcDir]}），物体向画面左侧投下统一阴影`;
  if (delta === 2) return `顺光视角，主光来自镜头背后（${DIR_SHORT[srcDir]}），正面受光均匀明亮`;
  return `侧光，主光来自画面左侧（${DIR_SHORT[srcDir]}），物体向画面右侧投下统一阴影`;
}

/** 对没有 space 字段的旧 manifest（如 classroom_min.json）补出默认室内空间信息 */
function normalizeSpace(manifest) {
  if (manifest.space) return manifest.space;
  return {
    enclosure: 'enclosed',
    scale: 'room',
    front_direction: 'north',
    view_anchor: '房间南侧中央平视北面',
    overhead: { kind: 'ceiling', appearance: manifest.ceiling || '白色平顶' },
    boundaries: {
      north: { kind: 'wall', max_objects: 1 },
      east:  { kind: 'wall', max_objects: 1 },
      south: { kind: 'wall', max_objects: 1 },
      west:  { kind: 'wall', max_objects: 1 },
    },
    ground_zones: [
      { id: 'main_floor', kind: 'floor', label: '地面', position: 'center', appearance: manifest.floor || '' },
    ],
  };
}

/** 计算地面分区在当前视角下的由近到远顺序，防止侧视角把跑道/草坪顺序画反 */
function describeZonesForView(zones, facingDir, compass) {
  if (!zones?.length) return '';
  if (zones.length === 1) return `前景至中景为「${zones[0].label}」（${zones[0].appearance}）`;

  const opposite = dir => COMPASS[(COMPASS.indexOf(dir) + 2) % 4];
  // 沿左右横拍时（如朝西或朝东），根据 zone.position 给出明确由近到远层次
  const nearDir = opposite(facingDir);
  const farDir = facingDir;
  const nearZone = zones.find(z => z.position === nearDir);
  const midZone  = zones.find(z => z.position === 'center');
  const farZone  = zones.find(z => z.position === farDir);

  if (nearZone || farZone) {
    const ordered = [nearZone, midZone, farZone].filter(Boolean);
    if (ordered.length >= 2) {
      return `由近到远严格分层：前景近处为「${ordered[0].label}」，远端紧邻${DIR_NAME[facingDir]}边界为「${ordered[ordered.length - 1].label}」（顺序绝不颠倒）`;
    }
  }
  // 朝北/朝南纵拍时给出左右方位
  const leftDir = facingDir === compass.front ? compass.left : compass.right;
  const rightDir = facingDir === compass.front ? compass.right : compass.left;
  const leftZone = zones.find(z => z.position === leftDir);
  const rightZone = zones.find(z => z.position === rightDir);
  if (leftZone && rightZone) {
    return `地面左右分区严格锁定：画面左侧为「${leftZone.label}」，画面右侧为「${rightZone.label}」`;
  }
  if (midZone && (leftZone || rightZone)) {
    const side = leftZone ? `左侧为「${leftZone.label}」` : `右侧为「${rightZone.label}」`;
    return `地面分区：中央为「${midZone.label}」，画面${side}`;
  }
  return `前景与中景铺展${zones.map(z => `「${z.label}」`).join('与')}`;
}

/** 计算单个地面物体在反面视角（180° 翻转）中的可见性、左右位置与相对朝向 */
function describeFlippedFurniture(furniture, compass) {
  if (!furniture?.length) return '';
  const visible = [];
  const behindCamera = [];
  const frontWallTag = `against_${compass.front}_wall`;

  for (const f of furniture) {
    const tags = f.position_tags || [];
    // 紧贴主视远端（如北端球门、北端单侧篮球架、靠北墙的书架/橱柜/舞台）在相机站北侧朝南反打时位于镜头身后
    const isAtFrontEnd = tags.includes('background') || tags.includes('front') || tags.includes(frontWallTag);
    if (isAtFrontEnd) {
      behindCamera.push(`${f.type}（位于${DIR_NAME[compass.front]}镜头身后，本视角不出画，严禁在${DIR_NAME[compass.back]}重复绘制）`);
      continue;
    }

    let sideFlip = '';
    if (tags.includes('left')) sideFlip = '（与左上格相反，此时必须位于画面右侧）';
    else if (tags.includes('right')) sideFlip = '（与左上格相反，此时必须位于画面左侧）';
    else if (tags.includes('center')) sideFlip = '（位于画面中央）';

    let facingNote = '';
    if (f.facing === compass.front) facingNote = '，朝向远端（对镜头露背面）';
    else if (f.facing === compass.back) facingNote = '，正面朝向镜头';
    else if (f.facing === compass.right) facingNote = '，正面朝向画面左侧';
    else if (f.facing === compass.left) facingNote = '，正面朝向画面右侧';

    visible.push(`${f.count}件${f.type}${sideFlip}${facingNote}`);
  }

  const parts = [];
  if (visible.length) parts.push(`可见实体严格 180° 翻转：${visible.join('；')}`);
  if (behindCamera.length) parts.push(`不出画实体：${behindCamera.join('；')}`);
  return parts.join('。');
}

/** 构造四格严格几何投影段落（按室内 / 半开放 / 户外分别组织透视描述） */
function buildFourViewProjection(manifest, space, compass) {
  const arch = manifest.architecture || {};
  const lightDir = manifest.lighting_meta?.direction || '';
  const enclosure = space.enclosure;

  const frontDesc = arch[compass.front] || '';
  const leftDesc  = arch[compass.left]  || '';
  const rightDesc = arch[compass.right] || '';
  const backDesc  = arch[compass.back]  || '';

  const furnitureNote = manifest.furniture?.length
    ? manifest.furniture.map(f => `${f.count}件${f.type}`).join('、')
    : '空旷无多余实体';
  const flippedNote = describeFlippedFurniture(manifest.furniture, compass);
  const analysis = analyzeManifest(manifest);
  const cellOf = view => analysis?.cells.find(c => c.view === view);
  const cellText = (view, options) => describeCellFurniture(cellOf(view), compass, options);

  if (enclosure === 'enclosed') {
    const front = cellText('front') || `前景至中景按清单呈现${furnitureNote}`;
    const left = cellText('left') || '地面家具按真实侧面透视呈现';
    const right = cellText('right') || '地面家具按真实另一侧面透视呈现';
    const back = cellText('back', { mirror: true }) || flippedNote || '所有方向性家具必须真实翻转露出反面';
    return [
      '【四格严格几何投影（对角错开排布，绝不镜像）】',
      `- 左上格（正面视角 · 朝${DIR_NAME[compass.front]}拍）：相机位于${space.view_anchor}。正对${DIR_NAME[compass.front]}（${frontDesc}）；画面左侧带出${DIR_NAME[compass.left]}边缘，画面右侧带出${DIR_NAME[compass.right]}边缘；${front}。光向：${relativeLightPhrase(lightDir, compass.front)}。`,
      `- 右上格（左侧视角 · 朝${DIR_NAME[compass.left]}拍）：相机站在${DIR_SHORT[compass.right]}平视${DIR_NAME[compass.left]}（${leftDesc}）；画面左缘带出${DIR_NAME[compass.back]}一角，画面右缘带出${DIR_NAME[compass.front]}一角；${left}。光向：${relativeLightPhrase(lightDir, compass.left)}。`,
      `- 左下格（右侧视角 · 朝${DIR_NAME[compass.right]}拍，与右上格 180° 正对，绝不镜像）：相机站在${DIR_SHORT[compass.left]}平视${DIR_NAME[compass.right]}（${rightDesc}）；画面左缘带出${DIR_NAME[compass.front]}一角，画面右缘带出${DIR_NAME[compass.back]}一角；${right}。光向：${relativeLightPhrase(lightDir, compass.right)}。`,
      `- 右下格（反面视角 · 朝${DIR_NAME[compass.back]}拍，与左上格 180° 正对）：相机站在${DIR_SHORT[compass.front]}反向平视${DIR_NAME[compass.back]}（${backDesc}）；画面左侧为${DIR_NAME[compass.right]}边缘，画面右侧为${DIR_NAME[compass.left]}边缘；${back}。光向：${relativeLightPhrase(lightDir, compass.back)}。`,
    ];
  }

  // open（户外）与 semi_open（半开放）：显式锁定每格地面分区顺序 + 反视角左右翻转位置
  const zones = space.ground_zones || [];
  const overheadBrief = space.overhead?.appearance || manifest.ceiling || '纯净浅蓝天空';
  const spaceKindLabel = enclosure === 'open' ? '极简开阔户外空间' : '极简半开放空间';

  const frontZones = describeZonesForView(zones, compass.front, compass);
  const leftZones  = describeZonesForView(zones, compass.left, compass);
  const rightZones = describeZonesForView(zones, compass.right, compass);
  const backZones  = describeZonesForView(zones, compass.back, compass);

  const frontParsed = cellText('front') || `中景按清单呈现${furnitureNote}`;
  const leftParsed = cellText('left') || '地面实体按真实侧面透视呈现';
  const rightParsed = cellText('right') || '地面实体按真实另一侧面透视呈现';
  const backParsed = cellText('back', { mirror: true }) || flippedNote || '地面完全空旷，所有方向性实体必须真实翻转';

  return [
    `【四格严格几何投影（${spaceKindLabel}，对角错开排布，每格保持极致简洁与严格物理一致）】`,
    `- 左上格（正面视角 · 朝${DIR_NAME[compass.front]}拍）：相机位于${space.view_anchor}。${frontZones}；${frontParsed}；远端正对${DIR_NAME[compass.front]}（${frontDesc}）；画面左侧为${DIR_NAME[compass.left]}（${leftDesc}），画面右侧为${DIR_NAME[compass.right]}（${rightDesc}）；上方为${overheadBrief}。光向：${relativeLightPhrase(lightDir, compass.front)}。`,
    `- 右上格（左侧视角 · 朝${DIR_NAME[compass.left]}拍）：相机位于${DIR_SHORT[compass.right]}平视${DIR_NAME[compass.left]}。${leftZones}；${leftParsed}；中央正对${DIR_NAME[compass.left]}（${leftDesc}）；画面左缘远端带出${DIR_NAME[compass.back]}，画面右缘远端带出${DIR_NAME[compass.front]}。光向：${relativeLightPhrase(lightDir, compass.left)}。`,
    `- 左下格（右侧视角 · 朝${DIR_NAME[compass.right]}拍，与右上格 180° 正对，绝不镜像）：相机位于${DIR_SHORT[compass.left]}平视${DIR_NAME[compass.right]}。${rightZones}；${rightParsed}；中央正对${DIR_NAME[compass.right]}（${rightDesc}）；画面左缘远端带出${DIR_NAME[compass.front]}，画面右缘远端带出${DIR_NAME[compass.back]}。光向：${relativeLightPhrase(lightDir, compass.right)}。`,
    `- 右下格（反面视角 · 朝${DIR_NAME[compass.back]}拍，与左上格 180° 正对）：相机位于${DIR_SHORT[compass.front]}反向平视${DIR_NAME[compass.back]}。${backZones}；远端正对${DIR_NAME[compass.back]}（${backDesc}）；画面左侧为${DIR_NAME[compass.right]}，画面右侧为${DIR_NAME[compass.left]}；${backParsed}。光向：${relativeLightPhrase(lightDir, compass.back)}。`,
  ];
}

/**
 * 把 manifest 转成四宫格提示词。
 * 按 space.enclosure 自动选择封闭室内 / 半开放 / 户外骨架，全程白名单 + 黑名单锁死。
 */
export function buildMinimalGridPrompt(manifest, { visualStyle = '' } = {}) {
  const space = normalizeSpace(manifest);
  const enclosure = space.enclosure;
  const compass = resolveViewCompass(space.front_direction);
  const arch = manifest.architecture || {};

  const sceneTitle = manifest.name || manifest.readable_as || manifest.id || '极简场景';
  const styleText = (visualStyle
    || manifest.visual_style_hint
    || '清新柔和的 3D 动画电影场景风格，温暖通透的自然日光与斜射柔和投影，干净细腻的木纹与地面材质，大片留白、色彩清爽治愈').replace(/[。.]+\s*$/, '');

  const overheadLabel = space.overhead?.kind === 'sky'
    ? '天空'
    : (space.overhead?.kind === 'canopy' ? '顶部与天空' : '顶面');

  const groundZonesLine = space.ground_zones?.length > 1
    ? `地面分区（位置固定绝不互换）：${space.ground_zones.map(z => `「${z.label}」(${z.appearance})`).join('；')}`
    : `地面：${manifest.floor || space.ground_zones?.[0]?.appearance || '平整简洁地面'}`;

  const boundaryHeader = enclosure === 'enclosed'
    ? '【物理四面墙（严格锁定，绝不移动、互换或镜像）】'
    : '【物理四向边界与远景地标（严格锁定，绝不移动、互换或镜像）】';

  const furnitureBlock = manifest.furniture?.length
    ? [
        '【实体清单（数量是硬上限，多一件都不行，位置与朝向四格绝对固定）】',
        ...manifest.furniture.map(f => `- 严格 ${f.count} 件「${f.type}」：${f.placement}`),
      ]
    : [
        '【地面与场地表面状态】',
        '- 地面完全空旷洁净，不放置任何额外家具、临时器材或装饰摆件。',
      ];

  const transientBanNames = new Set((manifest.transient_props || []).map(p => p.name).filter(Boolean));
  const allowedList = (manifest.allowed_terms?.length
    ? manifest.allowed_terms
    : [...(manifest.furniture || []).map(f => f.type), ...(manifest.identity_tokens || [])]
  ).filter(t => !transientBanNames.has(t));

  const spaceTag = enclosure === 'open'
    ? '完全开放的室外场景（严禁出现室内墙壁、门框、窗帘或天花板）'
    : enclosure === 'semi_open'
      ? '半开放空间（实墙与敞开/护栏边界严格按下方四向清单区分）'
      : '封闭室内空间（四面实墙围合，严格极简不堆装饰）';

  return [
    '【版式与独立隔离铁律】',
    '一张横向摄影师接触表（Contact Sheet），严格均分为 2×2 规整四宫格（2 行 2 列，四格面积和比例完全相等，无外边框）。四格之间用清晰干净的窄纯白分隔条（约 8px 细白缝）明确隔开。四格是同一真实三维空间的四张互不连续独立相机照片，严禁跨格拼接、严禁漫画排版、严禁格中套格；整图严禁任何文字、数字、字母编号、角标或水印。',
    '',
    `【全局唯一物理空间锁定：${sceneTitle}】`,
    `- 空间属性：${spaceTag}。完全无人空场（严禁出现任何人物、人影或使用痕迹）。`,
    `- 全局统一画风：${styleText}。`,
    '- 少物体高留白与自然质感铁律：本图的核心原则是“严格减少场景内的物品件数、杜绝杂物、保持大片留白”，但必须保留干净高级的动画场景审美——呈现柔和通透的自然日光与斜射投影、细腻干净的木纹/草地/地面质感与柔焦远景天际线，严禁把画面降级成简陋粗糙的纯色平涂白模。',
    `- 识别锚点：观众只要看到${list(manifest.identity_tokens || [])}，就能一眼认出这是「${sceneTitle}」；只保留清单内核心主体，其余零散杂物一律不画。`,
    `- 配色只用：${(manifest.palette || []).join('、')}。`,
    `- ${groundZonesLine}。${overheadLabel}：${space.overhead?.appearance || manifest.ceiling || ''}。`,
    `- 唯一固定光源：${manifest.lighting || '自然日光，四格色温与曝光统一'}。`,
    `- 统一镜头：${manifest.camera?.lens || '24mm 广角平视'}，视高约 ${manifest.camera?.height_m ?? 1.4} 米，平视透视。`,
    '',
    boundaryHeader,
    `- ${DIR_NAME[compass.front]}（主视方向）：${arch[compass.front] || ''}。`,
    `- ${DIR_NAME[compass.right]}（右侧方向）：${arch[compass.right] || ''}。`,
    `- ${DIR_NAME[compass.back]}（反面方向）：${arch[compass.back] || ''}。`,
    `- ${DIR_NAME[compass.left]}（左侧方向）：${arch[compass.left] || ''}。`,
    '',
    ...furnitureBlock,
    '',
    ...buildFourViewProjection(manifest, space, compass),
    '',
    '【物理几何红线与绝对禁止（违反任何一条即视为不合格）】',
    '1. 方向性实体（课桌椅、长椅、沙发、看台、球门等）在三维空间中的位置与朝向绝对固定，绝不随镜头转动——反面视角必须真实翻转露出另一面。',
    '2. 严禁左右镜像、严禁跨格增删物体或更改地面分区边界。',
    `3. 本图白名单仅允许出现：${list([...new Set(allowedList)])}。`,
    `4. 严禁出现：${list(manifest.forbidden_elements || [])}。`,
    '5. 严禁出现任何人物、人影、动物、书包、水杯或临时剧情道具。',
    '6. 座椅类必须紧贴其所属桌子的背侧（远离主视方向的一侧），严禁把椅子摆到桌子左右两端。',
    '7. 四格中的窗、门、黑板必须始终落在其所属墙面上，同一个门窗不得换墙，也不得在另一格新增。',
    '8. 反拍格（右下格）中，椅子位于课桌远离镜头的一侧并被桌体遮挡，严禁画到课桌靠近镜头的一侧。',
  ].join('\n');
}

async function requestGrid(prompt, config) {
  const { apiKey, apiUrl, model, size = '1536x1024' } = config;
  const body = { model, prompt, size };
  const response = await fetch(apiUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(600_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}：${text.slice(0, 300)}`);
  const payload = JSON.parse(text);
  const item = payload?.data?.[0];
  if (item?.b64_json) return Buffer.from(item.b64_json, 'base64');
  if (item?.url) {
    const bin = await fetch(item.url, { redirect: 'error', signal: AbortSignal.timeout(300_000) });
    if (!bin.ok) throw new Error(`图片下载失败 HTTP ${bin.status}`);
    return Buffer.from(await bin.arrayBuffer());
  }
  throw new Error('接口未返回图片数据');
}

/** 生成一个场景：四宫格 + 裁切出 4 张视角图 + 落盘 manifest 副本。支持 dryRun 只写 manifest 与 prompt。 */
export async function buildScene(manifest, config = {}, { outDir = 'out', dryRun = false } = {}) {
  const dir = resolve(outDir, manifest.id);
  await mkdir(dir, { recursive: true });
  const prompt = buildMinimalGridPrompt(manifest, { visualStyle: config.visualStyle });
  await writeFile(join(dir, 'prompt.txt'), prompt);
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  if (dryRun) {
    return { dir, dryRun: true, prompt, manifestPath: join(dir, 'manifest.json'), promptPath: join(dir, 'prompt.txt') };
  }
  const bytes = await requestGrid(prompt, config);
  const gridPath = join(dir, 'grid.png');
  await writeFile(gridPath, bytes);
  await cropFourGridImage(gridPath, dir, SLOTS, { trimRatio: config.trimRatio ?? 0.016 });
  return { dir, gridPath, prompt, views: ['front', 'left', 'right', 'back'].map(v => join(dir, `${v}.png`)) };
}

/** 直接从 scene_layout_node_v1 的输出构建全部地点 */
export async function buildFromLayout(layoutResult, config = {}, { allowNeedsInput = false, ...opts } = {}) {
  const manifests = layoutsToManifests(layoutResult, { allowNeedsInput });
  const results = [];
  for (const manifest of manifests) {
    results.push(await buildScene(manifest, config, opts));
  }
  return results;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { loadEnvFile } = await import('node:process');
  try { loadEnvFile(new URL('../.env', import.meta.url)); } catch {}

  const rawArgs = process.argv.slice(2);
  const dryRun = rawArgs.includes('--dry-run');
  const layoutIdx = rawArgs.indexOf('--from-layout');
  const config = {
    apiKey: process.env.WORKFLOW_IMAGE_API_KEY,
    apiUrl: process.env.WORKFLOW_IMAGE_API_URL,
    model: process.env.WORKFLOW_IMAGE_MODEL,
    visualStyle: process.env.SCENE_VISUAL_STYLE,
  };
  const outDir = fileURLToPath(new URL('./out', import.meta.url));

  const allowNeedsInput = rawArgs.includes('--allow-needs-input');
  if (layoutIdx >= 0) {
    const layoutPath = resolve(rawArgs[layoutIdx + 1]);
    const layoutResult = JSON.parse(await readFile(layoutPath, 'utf8'));
    const results = await buildFromLayout(layoutResult, config, { outDir, dryRun, allowNeedsInput });
    console.log(JSON.stringify(results, null, 2));
  } else {
    const target = rawArgs.find(a => !a.startsWith('-')) || 'classroom_min';
    const manifestPath = target.endsWith('.json')
      ? resolve(target)
      : fileURLToPath(new URL(`./manifests/${target}.json`, import.meta.url));
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const result = await buildScene(manifest, config, { outDir, dryRun });
    console.log(JSON.stringify(result, null, 2));
  }
}
