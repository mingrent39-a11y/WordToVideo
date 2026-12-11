const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;

// Selects the on-screen cast at 0 seconds from the cast of the whole shot.
export function checkFirstFrame(frame, characterIds) {
  if (!isObject(frame)) return ['first_frame 必须是对象'];
  const issues = [];
  if (Object.hasOwn(frame, 'scene_layout')) {
    issues.push('first_frame.scene_layout 已更名为 first_frame.frame_layout，请使用 frame_layout');
  }
  if (typeof frame.frame_layout !== 'string') issues.push('first_frame.frame_layout 必须是字符串');
  if (!Array.isArray(frame.characters)) issues.push('first_frame.characters 必须是数组，空镜填 []');
  if (!Array.isArray(frame.props)) issues.push('first_frame.props 必须是数组，无关键道具填 []');

  const seen = new Set();
  for (const [index, character] of (Array.isArray(frame.characters) ? frame.characters : []).entries()) {
    const field = `first_frame.characters[${index}]`;
    if (!isObject(character) || !isText(character.id) || !isText(character.state)) {
      issues.push(`${field} 需要非空 id 和 state`);
      continue;
    }
    if (!characterIds.has(character.id)) issues.push(`${field}.id 不在当前镜头的角色表中`);
    if (seen.has(character.id)) issues.push(`${field}.id 重复`);
    seen.add(character.id);
  }
  for (const [index, prop] of (Array.isArray(frame.props) ? frame.props : []).entries()) {
    if (!isObject(prop) || !isText(prop.item) || typeof prop.appearance !== 'string' || !isText(prop.state)) {
      issues.push(`first_frame.props[${index}] 需要 item、appearance 和 state，未知 appearance 可留空`);
    }
  }
  return issues;
}
