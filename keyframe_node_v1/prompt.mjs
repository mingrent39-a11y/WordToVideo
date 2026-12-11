import { readFile } from 'node:fs/promises';
import { checkFirstFrame } from '../storyboard_node_v1/first-frame.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;

const rules = JSON.parse(await readFile(new URL('./system_prompt.json', import.meta.url), 'utf8'));
if (!isText(rules.role) || !isText(rules.image_rules) || !Array.isArray(rules.writing_rules) ||
    !rules.writing_rules.length || !rules.writing_rules.every(isText)) {
  throw new Error('system_prompt.json 需要有效的 role、image_rules 和 writing_rules');
}
export const systemPrompt = [rules.role, rules.image_rules, ...rules.writing_rules].join('\n');
const purpose = '视频静帧画面';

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

function normalizeCharacterImages(raw) {
  if (!isObject(raw)) throw new Error('character_images 需要按角色 ID 提供参考图对象，空镜可填 {}');
  const normalized = new Map();
  for (const [id, value] of Object.entries(raw)) {
    if (!isText(id)) throw new Error('character_images 的键必须是非空角色 ID');
    if (typeof value === 'string') {
      if (!isText(value)) throw new Error(`character_images.${id} 图片路径不能为空`);
      normalized.set(id.trim(), { id: id.trim(), appearance: '', images: [value.trim()] });
      continue;
    }
    if (Array.isArray(value)) {
      if (!value.length || !value.every(isText)) {
        throw new Error(`character_images.${id} 需要非空图片路径数组`);
      }
      normalized.set(id.trim(), { id: id.trim(), appearance: '', images: value.map(v => v.trim()) });
      continue;
    }
    if (!isObject(value)) throw new Error(`character_images.${id} 应为路径、路径数组或 { id, appearance, images[] }`);
    const images = Array.isArray(value.images)
      ? value.images
      : (isText(value.image) ? [value.image] : null);
    if (!images || !images.length || !images.every(isText)) {
      throw new Error(`character_images.${id}.images 需要非空图片路径数组`);
    }
    normalized.set(id.trim(), {
      id: id.trim(),
      appearance: typeof value.appearance === 'string' ? value.appearance.trim() : '',
      images: images.map(v => v.trim()),
    });
  }
  return normalized;
}

function normalizePropImages(raw) {
  if (raw === undefined || raw === null) return new Map();
  if (!isObject(raw)) throw new Error('prop_images 应为对象（可选）');
  const normalized = new Map();
  for (const [id, value] of Object.entries(raw)) {
    if (!isText(id)) throw new Error('prop_images 的键必须是非空道具 ID');
    if (typeof value === 'string') {
      if (!isText(value)) throw new Error(`prop_images.${id} 图片路径不能为空`);
      normalized.set(id.trim(), { id: id.trim(), name: id.trim(), image: value.trim() });
      continue;
    }
    if (!isObject(value) || !isText(value.image)) {
      throw new Error(`prop_images.${id} 需要 { id, name, image } 或图片路径字符串`);
    }
    normalized.set(id.trim(), {
      id: id.trim(),
      name: isText(value.name) ? value.name.trim() : id.trim(),
      image: value.image.trim(),
    });
  }
  return normalized;
}

function resolveFirstFrame(input) {
  if (Object.hasOwn(input, 'scene_image')) {
    throw new Error('scene_image 已更名为 camera_base_image，请使用 camera_base_image');
  }
  if (!isText(input?.camera_base_image)) {
    throw new Error('camera_base_image 需要一张已架好机位的 0 秒空场地底图');
  }

  let shotId = isText(input.shot_id) ? input.shot_id.trim() : null;
  let frame = input.first_frame;
  let castAppearances = null;

  if (Object.hasOwn(input, 'storyboard_shot')) {
    const entry = input.storyboard_shot;
    if (!isObject(entry)) throw new Error('storyboard_shot 必须是对象');
    if (Object.hasOwn(entry, 'shot_id')) {
      if (!isText(entry.shot_id)) throw new Error('storyboard_shot.shot_id 必须是非空字符串');
      shotId = entry.shot_id.trim();
    }
    if (!Object.hasOwn(entry, 'first_frame')) {
      throw new Error('storyboard_shot 必须提供 first_frame（旧版仅靠 action_sequence 推断已废弃）');
    }
    frame = entry.first_frame;
    const cast = entry.shot_spec?.shot?.characters;
    if (Array.isArray(cast)) {
      castAppearances = new Map();
      for (const character of cast) {
        if (!isText(character?.id) || typeof character.appearance !== 'string') {
          throw new Error('shot_spec.shot.characters 需要非空 id 与字符串 appearance');
        }
        if (castAppearances.has(character.id)) {
          throw new Error(`shot_spec.shot.characters 角色 ID 重复：${character.id}`);
        }
        castAppearances.set(character.id, character.appearance.trim());
      }
    }
  }

  if (!isObject(frame)) throw new Error('first_frame 必须是对象');
  if (Object.hasOwn(frame, 'scene_layout')) {
    throw new Error('first_frame.scene_layout 已更名为 first_frame.frame_layout，请使用 frame_layout');
  }

  return { shotId, frame, castAppearances };
}

export function prepareKeyframe(input, placements, visibleProps = []) {
  if (!isObject(input)) throw new Error('节点输入必须是对象');
  const visual_style = resolveVisualStyle(input.visual_style);
  const { shotId, frame, castAppearances } = resolveFirstFrame(input);
  const characterImages = normalizeCharacterImages(input.character_images ?? {});
  const propImages = normalizePropImages(input.prop_images);

  const allowedIds = castAppearances
    ? new Set(castAppearances.keys())
    : new Set(characterImages.keys());
  // 空镜时允许 first_frame.characters=[]，即使 character_images 也为 {}
  if (!castAppearances && Array.isArray(frame.characters) && frame.characters.length) {
    for (const ch of frame.characters) {
      if (isText(ch?.id)) allowedIds.add(ch.id.trim());
    }
  }

  const issues = checkFirstFrame(frame, allowedIds.size ? allowedIds : new Set(
    (Array.isArray(frame.characters) ? frame.characters : [])
      .map(c => c?.id)
      .filter(isText),
  ));
  if (issues.length) throw new Error(issues.join('；'));

  const characters = placements
    ? placements.map(person => ({ id: person.character_id, state: person.pose }))
    : frame.characters;
  for (const { id } of characters) {
    if (!characterImages.has(id)) {
      throw new Error(`character_images 缺少入画角色 ${id} 的参考图`);
    }
  }

  const roles = [{
    image_number: 1,
    role: 'scene',
    image: input.camera_base_image.trim(),
  }];
  const editReference = input.edit_reference;
  if (editReference !== undefined) {
    if (!isObject(editReference) || !isText(editReference.image)
        || !['edit', 'reference', 'repair'].includes(editReference.mode)) {
      throw new Error('edit_reference 需要有效图片与编辑方式');
    }
    const reference = { role: 'previous_frame', image: editReference.image.trim() };
    if (editReference.mode === 'reference') roles.push(reference);
    else roles.unshift(reference);
    roles.forEach((role, index) => { role.image_number = index + 1; });
  }
  const continuity = input.continuity_reference;
  if (continuity !== undefined
      && (!isObject(continuity) || !isText(continuity.image) || editReference?.mode !== 'repair')) {
    throw new Error('continuity_reference 需要有效前镜图片和本镜修图底图');
  }

  for (const { id } of characters) {
    const reference = characterImages.get(id);
    const appearance = reference.appearance
      || castAppearances?.get(id)
      || '';
    for (const image of reference.images) {
      roles.push({
        image_number: roles.length + 1,
        role: 'character',
        id,
        appearance,
        image,
      });
    }
  }

  const props = [...frame.props, ...visibleProps];
  // 按道具名称尝试挂载独立参考图（可选）
  for (const prop of props) {
    const matched = [...propImages.values()].find(p =>
      p.id === prop.item || p.name === prop.item || p.id === prop.id);
    if (!matched) continue;
    roles.push({
      image_number: roles.length + 1,
      role: 'prop',
      id: matched.id,
      appearance: prop.appearance || matched.name,
      image: matched.image,
    });
  }

  if (continuity) roles.push({ image_number: roles.length + 1, role: 'continuity_frame', image: continuity.image.trim() });
  const sceneNumber = roles.find(role => role.role === 'scene').image_number;
  const continuityRule = '以该帧为连续场景的状态基准。共同可见区域的固定物件、装饰和小字贴必须沿用其有无、数量、样式及相对地标的位置，即使道具表没有逐一列出。只按本镜第0秒状态调整明确变化的角色和道具，并遵守本镜取景、透视和遮挡。';
  const referenceRoles = roles.map(({ image_number, role, id, appearance }) => ({
    image_number,
    role,
    subject: role === 'scene' ? '已架好机位的无人空场地底图'
      : role === 'continuity_frame' ? '前镜已生成首帧'
      : role === 'previous_frame' ? editReference.mode === 'repair' ? '本镜待修正首帧' : '前镜已生成首帧' : id,
    use: role === 'scene'
      ? `${sceneNumber === 1 ? rules.image_rules : '核对本镜固定地标、家具数量和原始空间关系。'} 画风锁定：${visual_style.label}${visual_style.details ? `（${visual_style.details}）` : ''}。`
      : role === 'previous_frame'
        ? (image_number === 1
          ? '以此为编辑底图，保留透视、光影和未要求改变的内容，输出画幅以请求尺寸为准。'
          : '参考人物的动作衔接、道具和场景状态。角色固定外观以该角色的专用参考图为准，本镜的透视和裁切以图1为准。')
          + (editReference.continuous ? continuityRule : '')
      : role === 'continuity_frame' ? continuityRule
      : role === 'prop'
        ? `仅提取图中道具的单体外形、材质、图案与配色，按本帧透视自然摆放或握持（严禁照搬三视图多格排布）。道具特征：${appearance || id}`
        : `仅提取图中角色的脸型、发型、身高体型与整套服装配饰，按本帧姿态自然融入图1底图光影与前后遮挡关系（严禁照搬多视图立正站姿或拼格）。外观描述：${appearance || id}`,
  }));

  const context = {
    opening_state_source: 'first_frame',
    visual_style,
    reference_roles: referenceRoles,
    frame_layout: frame.frame_layout,
    characters,
    props,
    ...(editReference && { edit_reference: editReference }),
    ...(isText(input.edit_instructions) && { edit_instructions: input.edit_instructions.trim() }),
  };

  return {
    shot_id: shotId,
    roles,
    context: structuredClone(context),
    opening_state_source: 'first_frame',
    visual_style,
  };
}

export function previewFields({ context }) {
  return {
    purpose,
    reference_roles: context.reference_roles,
    content: '<根据实际底图与摆位表生成第 0 秒描述>',
    characters: context.characters.map(c => ({ name: c.id, pose: '<姿态>', position: '<站位>' })),
    props: context.props.map(({ item, appearance, state }) => ({ item, appearance, state })),
  };
}

function exactFields(value, keys) {
  return isObject(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

export function assembleFields(plan, written) {
  if (!exactFields(written, ['content', 'characters', 'props']) || !isText(written.content) ||
      !Array.isArray(written.characters) || !Array.isArray(written.props)) {
    throw new Error('填词结果需要 content、characters 和 props');
  }
  const { context } = plan;
  const remaining = new Set(context.characters.map(c => c.id));
  for (const c of written.characters) {
    if (!exactFields(c, ['name', 'pose', 'position']) || !remaining.delete(c.name) ||
        typeof c.pose !== 'string' || typeof c.position !== 'string') {
      throw new Error('人物需要绑定唯一有效的 name，pose 和 position 必须为字符串');
    }
  }
  if (remaining.size) throw new Error('填词结果遗漏首帧的入画角色');
  if (written.props.length !== context.props.length) {
    throw new Error(`道具数量应与输入一致（预期 ${context.props.length} 件）`);
  }
  const props = [];
  for (const [idx, prop] of written.props.entries()) {
    if (!exactFields(prop, ['item', 'appearance', 'state']) || !isText(prop.item) ||
        typeof prop.appearance !== 'string' || typeof prop.state !== 'string') {
      throw new Error('道具字段无效');
    }
    const sourceProp = context.props[idx];
    if (prop.item.trim() !== sourceProp.item.trim()) {
      throw new Error(`第 ${idx + 1} 件道具名称应沿用输入：${sourceProp.item}`);
    }
    props.push({
      item: sourceProp.item,
      appearance: prop.appearance.trim() || sourceProp.appearance,
      state: prop.state.trim() || sourceProp.state,
    });
  }
  return {
    purpose,
    reference_roles: context.reference_roles,
    content: written.content.trim(),
    characters: written.characters.map(({ name, pose, position }) => ({ name, pose, position })),
    props,
  };
}

export function fieldsFromPlacement(plan, placement) {
  const characters = placement.placements.map(person => {
    const center = person.anchor_center?.map(value => Math.round(value * 100));
    const anchorPosition = center ? `锚点约在画面左侧起 ${center[0]}%、顶部起 ${center[1]}%` : '';
    return {
      name: person.character_id,
      pose: person.pose,
      position: [person.anchor_label, anchorPosition, person.position, person.occlusion].filter(Boolean).join('。'),
    };
  });
  const cast = characters.map(({ name }) => name).join('、');
  const characterRefs = new Map();
  for (const role of plan.context.reference_roles) {
    if (role.role !== 'character') continue;
    if (!characterRefs.has(role.subject)) characterRefs.set(role.subject, []);
    characterRefs.get(role.subject).push(`图${role.image_number}`);
  }
  const props = plan.context.props.map(({ item, appearance, state }) => ({ item, appearance, state }));
  const ref = plan.context.edit_reference;
  const baseInstruction = ref?.mode === 'repair'
    ? '按图1的原机位和透视编辑第0秒静帧，输出画幅以请求尺寸为准，锁定原有建筑和家具；指定要修正的家具位置以图2为准。'
    : '按图1原机位、画幅和透视编辑第0秒静帧，锁定原有建筑、家具及其数量和位置。';
  let content = baseInstruction
    + (cast ? `画面仅出现以下 ${characters.length} 人，每人一次：${cast}，按 characters 对应的位置摆放。` : '画面保持无人。');
  if (cast) {
    const identityMap = characters.map(({ name }) => `${name} 对应 ${characterRefs.get(name).join('、')}`).join('；');
    content += `每个位置的角色身份固定：${identityMap}。脸型、发型、体型和服装以对应参考图为准，角色与固定锚点不可互换。若编辑底图已有其他外观的人占用这个位置，用该角色替换，保持每人只出现一次。`;
  }
  if (props.length) content += `以下道具必须在指定位置表现出来，每件一次，保留合理遮挡：${props.map(prop => prop.item).join('、')}。`;
  if (ref?.mode === 'edit') {
    const exited = (ref.characters || []).map(person => person.name).filter(name => !characters.some(person => person.name === name));
    const removed = (ref.continuous ? ref.offscreen_props || [] : (ref.props || []).map(prop => prop.item))
      .filter(name => !props.some(prop => prop.item === name));
    content += '在前镜原图上做最小改动。对照本镜第0秒的角色和道具要求，保留身份、外观、姿态和位置均符合要求的区域。'
      + (exited.length || removed.length ? `移除已经出画的主体：${[...exited, ...removed].join('、')}。` : '');
  }
  if (placement.scene_edit) content += `场景和道具编辑（人物仍按上方身份对应关系摆放）：${placement.scene_edit}`;
  if (ref?.mode === 'repair') content += '保留本镜原成图的构图和光影，画内人物以本镜的角色名单和参考图为准。';
  return assembleFields(plan, { content, characters, props });
}
