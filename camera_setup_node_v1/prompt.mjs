import { checkOpeningCamera, checkSceneViews } from '../storyboard_node_v1/opening-camera.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;
const normalizeAngle = value => value.normalize('NFKC').trim().replace(/\s+/gu, '').replace(/[。.!！]+$/u, '');

function resolveVisualStyle(source) {
  if (typeof source === 'string' && source.trim()) {
    return { label: source.trim(), details: '' };
  }
  if (!isObject(source) || !isText(source.label)) {
    throw new Error('visual_style 需要非空 label（可选 details）');
  }
  if (Object.hasOwn(source, 'details') && typeof source.details !== 'string') {
    throw new Error('visual_style.details 应为字符串');
  }
  return { label: source.label.trim(), details: (source.details ?? '').trim() };
}

function selectShot(input) {
  if (Object.hasOwn(input, 'opening_camera') && !Object.hasOwn(input, 'storyboard_shot')
      && !Object.hasOwn(input, 'storyboard')) {
    return { shot: { opening_camera: input.opening_camera, shot_id: input.shot_id }, direct: true };
  }
  if (Object.hasOwn(input, 'storyboard_shot')) {
    if (Object.hasOwn(input, 'storyboard') || Object.hasOwn(input, 'shot_index')) {
      throw new Error('请传入 storyboard_shot，或传入 storyboard 和 shot_index 选择镜头');
    }
    return { shot: input.storyboard_shot };
  }
  const table = input.storyboard;
  if (!Array.isArray(table?.shots) || !table.shots.length) {
    throw new Error('storyboard.shots 需要至少一个分镜条目，或直接提供 opening_camera');
  }
  if (table.status !== undefined && table.status !== 'ready') {
    throw new Error('storyboard 状态需要为 ready');
  }
  const index = Object.hasOwn(input, 'shot_index')
    ? input.shot_index
    : (table.shots.length === 1 ? 0 : undefined);
  if (!Number.isInteger(index) || index < 0 || index >= table.shots.length) {
    throw new Error('请用 shot_index 指定数组中的镜头序号，从 0 开始');
  }
  return { shot: table.shots[index], shot_index: index };
}

function resolveSceneViews(input, camera) {
  if (isObject(input.scene_views_by_location)) {
    const locKey = camera.location_id?.trim();
    if (!isText(locKey)) {
      throw new Error('使用 scene_views_by_location 时 opening_camera.location_id 必填');
    }
    if (!Object.hasOwn(input.scene_views_by_location, locKey)) {
      throw new Error(`opening_camera.location_id (${locKey}) 在 scene_views_by_location 中不存在`);
    }
    const views = input.scene_views_by_location[locKey];
    const viewIssues = checkSceneViews(views);
    if (viewIssues.length) throw new Error(viewIssues.join('；'));
    if (!views.every(view => isText(view.image))
        || new Set(views.map(view => view.image.trim())).size !== views.length) {
      throw new Error(`scene_views_by_location.${locKey} 需要四张独立的图片，每张填写不同的 image`);
    }
    return { views, locationId: locKey, byLocation: true };
  }

  // 兼容单地点旧输入 scene_views
  const views = input.scene_views;
  const viewIssues = checkSceneViews(views);
  if (viewIssues.length) throw new Error(viewIssues.join('；'));
  if (!views.every(view => isText(view.image))
      || new Set(views.map(view => view.image.trim())).size !== views.length) {
    throw new Error('scene_views 需要四张独立的图片，每张填写不同的 image');
  }
  return {
    views,
    locationId: isText(camera.location_id) ? camera.location_id.trim() : null,
    byLocation: false,
  };
}

export function prepareCameraSetup(input) {
  if (!isObject(input)) throw new Error('节点输入必须是对象');
  const visual_style = resolveVisualStyle(input.visual_style);

  const { shot, ...selection } = selectShot(input);
  if (!isObject(shot)) throw new Error('分镜条目必须是对象');
  if (Object.hasOwn(shot, 'shot_id') && !isText(shot.shot_id)) {
    throw new Error('shot_id 必须是非空字符串');
  }

  const camera = shot.opening_camera;
  const { views, locationId, byLocation } = resolveSceneViews(input, camera || {});

  // 先做结构字段校验（不绑视角库），以便缺 reference_view_id 时可回退到 angle 匹配。
  const structuralIssues = checkOpeningCamera(camera, byLocation
    ? { location: { id: locationId } }
    : {});
  if (structuralIssues.length) throw new Error(structuralIssues.join('；'));

  let primaryId = camera.reference_view_id?.trim();
  if (!primaryId) {
    const matches = views.filter(view => normalizeAngle(view.angle) === normalizeAngle(camera.angle));
    if (matches.length !== 1) {
      const error = new Error('需要用 opening_camera.reference_view_id 指定最接近目标机位的场景图');
      error.code = 'MISSING_PRIMARY_VIEW';
      throw error;
    }
    primaryId = matches[0].id.trim();
  }
  const referenceIssues = checkOpeningCamera(
    { ...camera, reference_view_id: primaryId },
    byLocation
      ? { sceneViewsByLocation: input.scene_views_by_location }
      : { sceneViews: views },
  );
  if (referenceIssues.length) throw new Error(referenceIssues.join('；'));

  const selectedIds = camera.support_view_id
    ? [primaryId, camera.support_view_id.trim()]
    : [primaryId];
  const viewsById = new Map(views.map(view => [view.id.trim(), view]));
  const roles = selectedIds.map((id, index) => ({
    image_number: index + 1,
    role: index === 0 ? 'primary' : 'support',
    id,
    angle: viewsById.get(id).angle.trim(),
    image: viewsById.get(id).image.trim(),
  }));
  const [main, support] = roles;
  const styleText = visual_style.details
    ? `${visual_style.label}（${visual_style.details}）`
    : visual_style.label;
  const shotSizeText = camera.shot_size.trim();
  const compositionText = (camera.empty_composition ?? camera.composition ?? '').trim();
  const isTighterShot = /(?:特写|近景|中近景|中景)/.test(shotSizeText)
    && !/(?:全景|远景)/.test(shotSizeText);
  const framingRule = isTighterShot
    ? `本镜要求「${shotSizeText}」，虚拟摄影机必须从图1原机位明显向前推进或拉长焦段，显著放大目标主体并拉近透视；不在该景别视野内的侧墙、边缘门窗或身后家具必须自然退到画幅之外，绝不可维持图1的原全景视野。`
    : `按目标机位与「${shotSizeText}」真实移动并旋转虚拟摄影机，产生自然准确的三维透视变化，不要死板照搬图1的原构图角度。`;

  const prompt = [
    '【任务：冻结三维场地 · 仅移动虚拟摄影机重拍】基于参考图所示的同一个真实物理空间，把场地内所有固定建筑、家具、材质、光线与画风完全冻结不变，仅移动、旋转或变焦虚拟摄影机，重新拍摄一张镜头切入 0 秒的无人空场地机位底图。整张图来自一台相机的单一连续视点，满画幅输出。',
    `【统一视觉风格】${styleText}（严格保持与图1一致的线条、上色质感、色温与主光方向）。`,
    `【主空间基准·图1】图1为原机位参考（${main.angle}）。它定义这个空间的建筑制式、门窗样式、固定家具外观/数量/三维坐标以及光线方向，但不是本镜头的最终构图。`,
    ...(support ? [
      `【相邻结构证据·图2】图2（${support.angle}）是同一空间相邻角度的实拍证据，只用于核对并补全转向后新露出区域的「${camera.support_view_detail.trim()}」。绝不套用图2的机位视角，绝不将两图拼贴或分格。`,
    ] : []),
    `【相机变换与目标机位（唯一允许变化）】目标机位：${camera.angle.trim()}；目标景别：${shotSizeText}。${framingRule}`,
    `【目标构图与留位】${compositionText}。按构图给后续入画人物和手持物品留出净空位置，生成时这些位置必须保持为空。`,
    '【场景几何与数量铁律】严格锁定图1中已有建筑、门窗、桌椅、书架、柜体与固定摆件的造型、朝向、相对坐标和精确数量：严禁为了凑前景构图而凭空多画或复制同类桌椅/家具，也严禁把仍处于当前视线范围内的原有固定家具凭空抹掉（只有当相机物理前移越过或视野裁切出画外时才不出现）；门窗五金、窗格数、摆件细节忠于图1，绝不左右镜像、绝不出现多格拼接或俯视地图。',
    '【洁净空场铁律】画面完全无人，严禁任何人物、身影或人物手持/随身物品；保留该空间原本固定的设施与环境摆件；画面中严禁出现任何文字、标签、编号、边框或水印。',
  ].join('\n');

  return {
    selection: {
      shot_id: shot.shot_id ?? (isText(input.shot_id) ? input.shot_id.trim() : null),
      ...selection,
    },
    meta: {
      shot_id: shot.shot_id ?? (isText(input.shot_id) ? input.shot_id.trim() : null),
      location_id: locationId,
      reference_view_id: primaryId,
    },
    visual_style,
    roles,
    prompt,
  };
}
