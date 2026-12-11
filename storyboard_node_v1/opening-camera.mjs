const isText = value => typeof value === 'string' && value.trim().length > 0;

export function checkSceneViews(views) {
  if (!Array.isArray(views) || views.length !== 4 ||
      ![...views].every(view => isText(view?.id) && isText(view?.angle))) {
    return ['scene_views 需要四个视角，每个视角提供 id 和 angle'];
  }
  const ids = new Set(views.map(view => view.id.trim()));
  const angles = new Set(views.map(view => view.angle.trim()));
  if (ids.size !== views.length || angles.size !== views.length) {
    return ['scene_views 的 id 和 angle 需要各不相同'];
  }

  const issues = [];
  for (const view of views) {
    const neighbors = view.adjacent_view_ids;
    if (neighbors === undefined) continue;
    if (!Array.isArray(neighbors) || ![...neighbors].every(id =>
      isText(id) && ids.has(id.trim()) && id.trim() !== view.id.trim()) ||
      new Set(neighbors.map(id => id.trim())).size !== neighbors.length) {
      issues.push(`scene_views 中 ${view.id} 的 adjacent_view_ids 需要是不重复的其他视角 ID`);
    }
  }
  return issues;
}

export function checkOpeningCamera(camera, options = {}) {
  // Backward compatible: allow passing sceneViews array directly as 2nd arg.
  const opts = Array.isArray(options) ? { sceneViews: options } : (options ?? {});
  const { sceneViews, sceneViewsByLocation, location } = opts;

  if (!camera || typeof camera !== 'object' || Array.isArray(camera)) {
    return ['opening_camera 需要镜头 0 秒的 angle、shot_size 和 composition'];
  }
  const issues = [];
  const requireLocationId = Boolean(location?.id || sceneViewsByLocation);
  if (requireLocationId) {
    if (!isText(camera.location_id)) {
      issues.push('opening_camera.location_id 在提供 location 或 scene_views_by_location 时必须是非空字符串');
    } else if (location?.id && camera.location_id.trim() !== location.id.trim()) {
      issues.push(`opening_camera.location_id (${camera.location_id}) 与输入 location.id (${location.id}) 不一致`);
    }
  } else if (Object.hasOwn(camera, 'location_id') && !isText(camera.location_id)) {
    issues.push('opening_camera.location_id 必须是非空字符串');
  }

  for (const field of ['angle', 'shot_size']) {
    if (!isText(camera[field])) issues.push(`opening_camera.${field} 必须是非空字符串`);
  }
  // 新版用 empty_composition（不含人物）；旧版用 composition。两者都接受。
  if (!isText(camera.composition) && !isText(camera.empty_composition)) {
    issues.push('opening_camera.composition 或 empty_composition 必须是非空字符串');
  }
  for (const field of ['reference_view_id', 'support_view_id', 'support_view_detail']) {
    if (Object.hasOwn(camera, field) && !isText(camera[field])) {
      issues.push(`opening_camera.${field} 必须是非空字符串`);
    }
  }
  if (Object.hasOwn(camera, 'support_view_id') !== Object.hasOwn(camera, 'support_view_detail')) {
    issues.push('opening_camera 需要同时提供 support_view_id 和 support_view_detail');
  }

  let activeViews = sceneViews;
  if (sceneViewsByLocation) {
    const locKey = camera.location_id?.trim();
    if (!locKey || !Object.hasOwn(sceneViewsByLocation, locKey)) {
      if (locKey) issues.push(`opening_camera.location_id (${locKey}) 在 scene_views_by_location 中不存在`);
      return issues;
    }
    activeViews = sceneViewsByLocation[locKey];
  }

  if (issues.length || !activeViews) return issues;

  const primary = activeViews.find(view => view.id.trim() === camera.reference_view_id?.trim());
  if (!primary) {
    issues.push('opening_camera.reference_view_id 需要指向场景视角清单中的一张主参考');
  } else if (camera.support_view_id && !primary.adjacent_view_ids?.some(id => id.trim() === camera.support_view_id.trim())) {
    issues.push('opening_camera.support_view_id 需要选自主参考的 adjacent_view_ids');
  }
  return issues;
}
