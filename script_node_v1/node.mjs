import { readFile } from 'node:fs/promises';

const [planPrompt, expandPrompt] = await Promise.all([
  readFile(new URL('./prompts/plan_scenes.txt', import.meta.url), 'utf8'),
  readFile(new URL('./prompts/expand_scene.txt', import.meta.url), 'utf8'),
]);

function requireValue(condition, issue) {
  if (!condition) throw new Error(issue);
}

function fields(value, expected, path, optional = []) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), path + ' 应为对象');
  const keys = Object.keys(value);
  const allowed = new Set([...expected, ...optional]);
  requireValue(
    expected.every(k => Object.hasOwn(value, k)) && keys.every(k => allowed.has(k)),
    path + ' 的字段应为 ' + expected.join('、') + (optional.length ? '（可选 ' + optional.join('、') + '）' : ''),
  );
}

const hasText = value => typeof value === 'string' && value.trim().length > 0;
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isFiniteNum = value => typeof value === 'number' && Number.isFinite(value);

function checkDurationRange(range, path) {
  fields(range, ['min_sec', 'max_sec'], path);
  requireValue(
    isFiniteNum(range.min_sec) && isFiniteNum(range.max_sec) && range.min_sec > 0 && range.max_sec >= range.min_sec,
    path + ' 必须包含有效的正数 min_sec 和 max_sec（且 max_sec >= min_sec）',
  );
}

function checkLocation(location, path, allowedLocations = null) {
  fields(location, ['id', 'name'], path + '.location');
  requireValue(hasText(location.id) && hasText(location.name), path + ' 需要非空地点 id 和 name');
  if (allowedLocations) {
    const expected = allowedLocations.get(location.id);
    requireValue(Boolean(expected), `${path}.location.id (${location.id}) 不在输入的 locations 列表中`);
    requireValue(expected.name === location.name, `${path}.location.name (${location.name}) 与输入地点名称 (${expected.name}) 不一致`);
  }
}

function checkCharacters(characters, path, allowedCharacters = null) {
  requireValue(Array.isArray(characters), path + '.characters 应为数组');
  const appearances = new Map();
  for (const character of characters) {
    fields(character, ['id', 'appearance'], path + '.characters[]');
    requireValue(hasText(character.id) && typeof character.appearance === 'string', path + ' 的人物资料不完整');
    requireValue(!appearances.has(character.id), path + ' 中人物 ID 重复：' + character.id);
    if (allowedCharacters) {
      requireValue(allowedCharacters.has(character.id), `${path} 角色 ${character.id} 不在输入的 characters 列表中（群演请留在正文，勿写入 characters）`);
      requireValue(
        allowedCharacters.get(character.id) === character.appearance,
        `${path} 角色 ${character.id} 的 appearance 必须逐字沿用输入，不得改写或编造`,
      );
    }
    appearances.set(character.id, character.appearance);
  }
  return appearances;
}

function checkLockedDialogueList(list, path, cast) {
  requireValue(Array.isArray(list), path + '.locked_dialogue 应为数组');
  for (const item of list) {
    fields(item, ['speaker', 'line'], path + '.locked_dialogue[]');
    requireValue(hasText(item.speaker) && hasText(item.line), path + '.locked_dialogue 每项需要非空 speaker 和 line');
    if (cast) {
      requireValue(cast.has(item.speaker), `${path} 台词说话人 ${item.speaker} 应在本场人物表中`);
    }
  }
}

export function validateOutline(input) {
  requireValue(isPlainObject(input), '输入应为对象');
  requireValue(hasText(input.script_outline), 'script_outline 应为非空文本');

  let charMap = null;
  if (input.characters !== undefined) {
    charMap = checkCharacters(input.characters, '输入');
  }

  let locMap = null;
  if (input.locations !== undefined) {
    requireValue(Array.isArray(input.locations) && input.locations.length > 0, '输入 locations 应为非空数组');
    locMap = new Map();
    for (const [i, loc] of input.locations.entries()) {
      fields(loc, ['id', 'name'], `输入.locations[${i}]`, ['is_primary']);
      requireValue(hasText(loc.id) && hasText(loc.name), `输入.locations[${i}] 需要非空 id 和 name`);
      if (Object.hasOwn(loc, 'is_primary')) {
        requireValue(typeof loc.is_primary === 'boolean', `输入.locations[${i}].is_primary 应为布尔值`);
      }
      requireValue(!locMap.has(loc.id), `输入 locations 中地点 ID 重复：${loc.id}`);
      locMap.set(loc.id, { id: loc.id, name: loc.name });
    }
  }

  if (input.locked_dialogue !== undefined) {
    checkLockedDialogueList(input.locked_dialogue, '输入', charMap);
  }

  if (input.target_duration_range !== undefined) {
    checkDurationRange(input.target_duration_range, '输入.target_duration_range');
  }

  return { charMap, locMap };
}

const CONTINUOUS_TIME_RE = /(?:紧接|紧随|话音刚落|随即|下一秒|承接上一场|同上一场)/;
const TIME_JUMP_RE = /(?:第二天|次日|隔天|几天后|数日后|数天后|一周后|几周后|一个月后|数月后|一年后|数年后|几天前|几年前|以前|曾经|后来|不久后|过了一会|一会儿后|半小时后|一小时后|几小时后|下午|傍晚|黄昏|晚上|夜晚|夜间|深夜|次晨|清晨|次周|放学后|课后|午休|周末|回忆|倒叙)/;

function checkPlan(result, input, { charMap, locMap }) {
  fields(result, ['scene_plan'], '拆场结果');
  requireValue(Array.isArray(result.scene_plan) && result.scene_plan.length, 'scene_plan 至少应有一场');
  const requireDuration = input.target_duration_range !== undefined;
  const ids = new Set();
  const locations = new Map();
  const globalCharacters = new Map();
  const collectedDialogue = [];

  for (const [index, plan] of result.scene_plan.entries()) {
    const path = 'scene_plan[' + index + ']';
    const expectedKeys = ['id', 'location', 'characters', 'opening_state', 'events', 'locked_dialogue', 'closing_state'];
    if (requireDuration) expectedKeys.push('target_duration_range');
    fields(plan, expectedKeys, path, requireDuration ? [] : ['target_duration_range']);

    requireValue(hasText(plan.id), path + '.id 应为非空文本');
    requireValue(!ids.has(plan.id), path + ' 的场次 ID 重复：' + plan.id);
    ids.add(plan.id);

    checkLocation(plan.location, path, locMap);
    const cast = checkCharacters(plan.characters, path, charMap);

    const { id, name } = plan.location;
    if (locations.has(id)) {
      requireValue(locations.get(id) === name, path + ' 的地点 ID 对应多个名称');
    } else {
      locations.set(id, name);
    }

    for (const [charId, appearance] of cast.entries()) {
      if (globalCharacters.has(charId)) {
        requireValue(
          globalCharacters.get(charId) === appearance,
          `${path} 的人物 ${charId} 外观与前场不一致，全剧人物形象须固定统一`,
        );
      } else {
        globalCharacters.set(charId, appearance);
      }
    }

    requireValue(hasText(plan.opening_state) && hasText(plan.closing_state), path + ' 缺少场首或场尾状态');
    if (index > 0) {
      const prev = result.scene_plan[index - 1];
      if (prev.location.id === id) {
        requireValue(
          !CONTINUOUS_TIME_RE.test(plan.opening_state),
          `${path} 与前一场 ${prev.id} 地点相同且时间连续，严禁伪分场，请合并为同一场`,
        );
        requireValue(
          TIME_JUMP_RE.test(plan.opening_state),
          `${path} 与前一场 ${prev.id} 地点相同且 opening_state 未体现明确时间跳跃，请合并为同一场`,
        );
      }
    }

    requireValue(Array.isArray(plan.events) && plan.events.length && plan.events.every(hasText), path + ' 需要非空事件列表');
    checkLockedDialogueList(plan.locked_dialogue, path, cast);

    for (const item of plan.locked_dialogue) {
      collectedDialogue.push({ speaker: item.speaker.trim(), line: item.line.trim() });
      if (input.locked_dialogue === undefined) {
        requireValue(input.script_outline.includes(item.line), path + ' 的指定台词应逐字来自大纲：' + item.line);
      }
    }

    if (plan.target_duration_range !== undefined) {
      checkDurationRange(plan.target_duration_range, path + '.target_duration_range');
    }
  }

  // 若输入提供了 locked_dialogue，必须按原顺序 100% 分摊守恒。
  if (Array.isArray(input.locked_dialogue)) {
    requireValue(
      collectedDialogue.length === input.locked_dialogue.length,
      `全剧各场分配的 locked_dialogue 总数为 ${collectedDialogue.length}，与输入 locked_dialogue 总数 ${input.locked_dialogue.length} 不一致`,
    );
    for (let i = 0; i < input.locked_dialogue.length; i++) {
      const exp = input.locked_dialogue[i];
      const got = collectedDialogue[i];
      requireValue(
        got.speaker === exp.speaker.trim() && got.line === exp.line.trim(),
        `第 ${i + 1} 句 locked_dialogue 与输入不一致：预期 (${exp.speaker}: "${exp.line}")，实际 (${got.speaker}: "${got.line}")`,
      );
    }
  }
}

function checkProps(props, path, propRegistry = null) {
  requireValue(Array.isArray(props), path + '.props 应为数组');
  if (!props.length) return;
  const allStrings = props.every(hasText);
  if (allStrings) return;
  const allObjects = props.every(isPlainObject);
  requireValue(allObjects, path + ' 的道具应为非空字符串数组，或 {id, name, appearance} 对象数组');
  const seenIds = new Set();
  for (const prop of props) {
    fields(prop, ['id', 'name', 'appearance'], path + '.props[]');
    requireValue(hasText(prop.id) && hasText(prop.name) && typeof prop.appearance === 'string',
      path + ' 的道具需要非空 id、name 和字符串类型的 appearance');
    requireValue(!seenIds.has(prop.id), path + ' 中道具 ID 重复：' + prop.id);
    seenIds.add(prop.id);
    if (propRegistry?.has(prop.id)) {
      const prev = propRegistry.get(prop.id);
      requireValue(prev.name === prop.name && prev.appearance === prop.appearance,
        `${path} 的道具 ${prop.id} 名称或外观与前场不一致，请保持同一道具设定统一`);
    }
  }
}

function checkScene(scene, plan = null, propRegistry = null) {
  const path = plan?.id ?? scene?.id ?? '单场剧本';
  const requireDuration = Boolean(plan?.target_duration_range);
  const expectedKeys = ['id', 'location', 'script', 'spatial_context', 'characters', 'props', 'locked_dialogue'];
  if (requireDuration) expectedKeys.push('target_duration_range');
  fields(scene, expectedKeys, path, requireDuration ? [] : ['target_duration_range']);

  requireValue(hasText(scene.id), path + '.id 应为非空文本');
  checkLocation(scene.location, path);
  const cast = checkCharacters(scene.characters, path);
  requireValue(hasText(scene.script), path + ' 的正文为空');
  requireValue(typeof scene.spatial_context === 'string', path + ' 的空间说明应为字符串');
  checkProps(scene.props, path, propRegistry);
  checkLockedDialogueList(scene.locked_dialogue, path, cast);
  if (scene.target_duration_range !== undefined) {
    checkDurationRange(scene.target_duration_range, path + '.target_duration_range');
  }

  if (!plan) return;
  requireValue(scene.id === plan.id, '应沿用场次 ID ' + plan.id);
  requireValue(
    scene.location.id === plan.location.id && scene.location.name === plan.location.name,
    path + ' 应沿用规划地点 {id, name}',
  );
  requireValue(
    cast.size === plan.characters.length && plan.characters.every(c => cast.get(c.id) === c.appearance),
    path + ' 应沿用本场规划中的人物及外观',
  );
  requireValue(
    scene.locked_dialogue.length === plan.locked_dialogue.length &&
    plan.locked_dialogue.every((d, i) => scene.locked_dialogue[i].speaker === d.speaker && scene.locked_dialogue[i].line === d.line),
    path + ' 应原样沿用本场规划的 locked_dialogue',
  );
  if (plan.target_duration_range) {
    requireValue(
      scene.target_duration_range.min_sec === plan.target_duration_range.min_sec &&
      scene.target_duration_range.max_sec === plan.target_duration_range.max_sec,
      path + ' 应原样沿用本场规划的 target_duration_range',
    );
  }
  let offset = 0;
  for (const { line } of plan.locked_dialogue) {
    const position = scene.script.indexOf(line, offset);
    requireValue(position >= 0, path + ' 正文须按顺序逐字保留台词：' + line);
    offset = position + line.length;
  }
}

async function generateJson(model, stage, system, input, validate) {
  let feedback = null;
  let previous = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw;
    try {
      raw = await model.complete({ system, input: structuredClone(input), previous, feedback });
    } catch (error) {
      throw new Error(stage + ' 调用失败：' + error.message, { cause: error });
    }
    try {
      const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
      validate(value);
      return structuredClone(value);
    } catch (error) {
      feedback = error instanceof SyntaxError ? '请返回完整合法的 JSON 对象' : error.message;
      if (attempt === 2) throw new Error(stage + ' 输出未通过校验：' + feedback);
      previous = typeof raw === 'string' ? raw : JSON.stringify(raw);
    }
  }
}

export async function planScenes(input, model) {
  const registries = validateOutline(input);
  const planInput = { script_outline: input.script_outline };
  if (input.characters !== undefined) planInput.characters = input.characters;
  if (input.locations !== undefined) planInput.locations = input.locations;
  if (input.locked_dialogue !== undefined) planInput.locked_dialogue = input.locked_dialogue;
  if (input.target_duration_range !== undefined) planInput.target_duration_range = input.target_duration_range;
  const result = await generateJson(model, '全剧拆场', planPrompt, planInput,
    value => checkPlan(value, input, registries));
  return result.scene_plan;
}

export async function expandScene({ script_outline, current_plan, previous_plan = null,
  previous_scene = null, next_plan = null }, model, { propRegistry = null } = {}) {
  validateOutline({ script_outline });
  const context = { script_outline, current_plan, previous_plan, previous_scene, next_plan };
  return generateJson(model, '扩写 ' + current_plan.id, expandPrompt, context,
    scene => checkScene(scene, current_plan, propRegistry));
}

export async function createScript(input, model, { onPlan, onScene, savedPlan, loadScene } = {}) {
  validateOutline(input);
  const script_outline = input.script_outline;
  const plans = savedPlan ?? await planScenes(input, model);
  await onPlan?.(structuredClone(plans));
  const scenes = [];
  const propRegistry = new Map();
  for (const [index, current_plan] of plans.entries()) {
    const scene = await loadScene?.(index) ?? await expandScene({
      script_outline,
      current_plan,
      previous_plan: plans[index - 1] ?? null,
      previous_scene: scenes[index - 1] ?? null,
      next_plan: plans[index + 1] ?? null,
    }, model, { propRegistry });
    for (const prop of scene.props) {
      if (isPlainObject(prop) && !propRegistry.has(prop.id)) {
        propRegistry.set(prop.id, { name: prop.name, appearance: prop.appearance });
      }
    }
    scenes.push(scene);
    await onScene?.(structuredClone(scene), index);
  }
  return { script_outline, scenes };
}

export function buildActionInputs(script) {
  requireValue(isPlainObject(script) && hasText(script.script_outline), 'script_outline 应为非空文本');
  requireValue(Array.isArray(script.scenes) && script.scenes.length, 'scenes 至少应有一场');
  return script.scenes.map(scene => {
    checkScene(scene);
    const { id, location, script: body, spatial_context, characters, props, locked_dialogue, target_duration_range } = scene;
    const actionScene = {
      id,
      location: structuredClone(location),
      script: body,
      spatial_context: spatial_context || location.name,
      characters: structuredClone(characters),
      props: structuredClone(props),
      locked_dialogue: structuredClone(locked_dialogue),
    };
    if (target_duration_range !== undefined) {
      actionScene.target_duration_range = structuredClone(target_duration_range);
    }
    return {
      script_outline: script.script_outline,
      scene: actionScene,
    };
  });
}

/** @deprecated 过渡期兼容旧 art_asset_node_v1 测试；新架构美术输入由 outline_node_v1.art_input 直接提供。 */
export function buildArtAssetInput(script, { visual_style } = {}) {
  requireValue(isPlainObject(script) && hasText(script.script_outline), 'script_outline 应为非空文本');
  requireValue(Array.isArray(script.scenes) && script.scenes.length, 'scenes 至少应有一场');
  const style = visual_style ?? script.visual_style ?? null;
  return {
    script_outline: script.script_outline,
    ...(style ? { visual_style: structuredClone(style) } : {}),
    scenes: structuredClone(script.scenes),
  };
}
