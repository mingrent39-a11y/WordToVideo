import { readFile } from 'node:fs/promises';

const basePrompt = await readFile(new URL('./prompt.txt', import.meta.url), 'utf8');
const skillText = await readFile(new URL('./skills/build-action-units/SKILL.md', import.meta.url), 'utf8');
const skillInstructions = skillText.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
const prompt = `${basePrompt}\n\n${skillInstructions}`;
const nonempty = x => typeof x === 'string' && x.trim().length > 0;
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const finiteNum = x => typeof x === 'number' && Number.isFinite(x);

function minimumDialogueSeconds(line) {
  const chineseCharacters = line.match(/\p{Unified_Ideograph}|〇/gu)?.length ?? 0;
  const englishWords = line.match(/\p{Script=Latin}+(?:['’‐‑-]\p{Script=Latin}+)*/gu)?.length ?? 0;
  return chineseCharacters / 4 + englishWords / 2;
}

export function validateInput(input) {
  const issues = [];
  if (!obj(input)) return ['输入必须是对象'];
  if (!nonempty(input.script_outline)) issues.push('script_outline 必须是非空文本');
  if (!obj(input.scene)) return [...issues, 'scene 必须是对象'];
  if (!nonempty(input.scene.id)) issues.push('scene.id 必须是非空文本');
  if (!nonempty(input.scene.script)) issues.push('scene.script 必须是非空文本');
  if (typeof input.scene.spatial_context !== 'string') issues.push('scene.spatial_context 必须是字符串，未知时填写空字符串');

  if (input.scene.location !== undefined) {
    if (!obj(input.scene.location) || !nonempty(input.scene.location.id) || !nonempty(input.scene.location.name)) {
      issues.push('scene.location 必须是包含非空 id 和 name 的对象');
    }
  }

  if (input.scene.target_duration_range !== undefined) {
    const r = input.scene.target_duration_range;
    if (!obj(r) || !finiteNum(r.min_sec) || !finiteNum(r.max_sec) || r.min_sec <= 0 || r.max_sec < r.min_sec) {
      issues.push('scene.target_duration_range 必须包含有效的正数 min_sec 和 max_sec');
    }
  }

  if (!Array.isArray(input.scene.props)) {
    issues.push('scene.props 必须是数组，没有道具时使用空数组');
  } else {
    for (const [i, p] of input.scene.props.entries()) {
      const validStr = nonempty(p);
      const validObj = obj(p) && (nonempty(p.name) || nonempty(p.item)) &&
        (p.id === undefined || nonempty(p.id)) &&
        (p.appearance === undefined || typeof p.appearance === 'string');
      if (!validStr && !validObj) {
        issues.push(`scene.props[${i}] 必须是非空文本或包含 name/item 的道具对象`);
      }
    }
  }

  if (!Array.isArray(input.scene.characters)) return [...issues, 'scene.characters 必须是角色数组，没有角色时使用空数组'];
  const ids = new Set();
  for (const [i, character] of input.scene.characters.entries()) {
    if (!obj(character) || !nonempty(character.id) || typeof character.appearance !== 'string') {
      issues.push(`characters[${i}] 需要非空 id 和字符串 appearance（未知时可为空）`);
      continue;
    }
    if (ids.has(character.id)) issues.push(`角色 ID 重复：${character.id}`);
    ids.add(character.id);
  }

  if (input.scene.locked_dialogue !== undefined) {
    if (!Array.isArray(input.scene.locked_dialogue)) {
      issues.push('scene.locked_dialogue 必须是 {speaker, line} 对象数组');
    } else {
      for (const [i, d] of input.scene.locked_dialogue.entries()) {
        if (!obj(d) || !nonempty(d.speaker) || !nonempty(d.line)) {
          issues.push(`scene.locked_dialogue[${i}] 必须包含非空 speaker 和 line`);
        } else if (ids.size && !ids.has(d.speaker.trim())) {
          issues.push(`scene.locked_dialogue[${i}].speaker (${d.speaker}) 不在 scene.characters 中`);
        }
      }
    }
  }

  return issues;
}

export function validateOutput(input, result) {
  if (!obj(result) || !Array.isArray(result.issues) || result.issues.some(x => !nonempty(x)) || !Array.isArray(result.action_sequence)) {
    return ['缺少有效的 status、issues 或 action_sequence'];
  }
  if (result.scene_id !== input.scene.id) return ['scene_id 必须与输入的 scene.id 一致'];
  if (result.status === 'needs_input') {
    return result.issues.length && !result.action_sequence.length ? [] : ['needs_input 必须包含具体问题且动作列表为空'];
  }
  if (result.status !== 'ready' || result.issues.length || !result.action_sequence.length) {
    return ['ready 要求 issues 为空且动作列表非空'];
  }

  const errors = [];
  const appearances = new Map(input.scene.characters.map(c => [c.id, c.appearance]));
  const allowed = ['start_seconds', 'end_seconds', 'action', 'speaker', 'line', 'props', 'characters'];
  let prevEnd = 0;

  for (const [i, a] of result.action_sequence.entries()) {
    if (!obj(a)) { errors.push(`动作 ${i} 必须是对象`); continue; }
    if (Object.keys(a).length !== 7 || allowed.some(k => !Object.hasOwn(a, k))) {
      errors.push(`动作 ${i} 必须且只能包含七个约定字段：${allowed.join(', ')}`);
    }

    if (!finiteNum(a.start_seconds) || !finiteNum(a.end_seconds) || a.start_seconds < 0 || a.end_seconds <= a.start_seconds) {
      errors.push(`动作 ${i} 时间无效`);
    } else {
      if (i === 0 && a.start_seconds !== 0) {
        errors.push(`动作 0 必须从 0 秒开始，当前为 ${a.start_seconds}`);
      }
      if (i > 0 && a.start_seconds < prevEnd) {
        errors.push(`动作 ${i} 与上一条动作时间重叠（${a.start_seconds} < ${prevEnd}）；动作必须严格串行不重叠`);
      }
      if (typeof a.line === 'string' && a.line.trim()) {
        const minimumSeconds = minimumDialogueSeconds(a.line);
        if (a.end_seconds < a.start_seconds + minimumSeconds) {
          errors.push(`动作 ${i} 台词需至少 ${minimumSeconds} 秒（中文每秒 4 字，英文每秒 2 词）。请让同步动作共用该时段，并顺延受影响的后续动作。`);
        }
      }
      prevEnd = a.end_seconds;
    }

    if (!nonempty(a.action)) errors.push(`动作 ${i} 的 action 不能为空`);
    if (typeof a.speaker !== 'string') errors.push(`动作 ${i} 的 speaker 必须是字符串`);
    if (typeof a.line !== 'string') errors.push(`动作 ${i} 的 line 必须是字符串`);
    if (typeof a.props !== 'string') errors.push(`动作 ${i} 的 props 必须是字符串`);

    if (typeof a.speaker === 'string' && typeof a.line === 'string') {
      const hasSpeaker = a.speaker.trim().length > 0;
      const hasLine = a.line.trim().length > 0;
      if (hasSpeaker && !hasLine) {
        errors.push(`动作 ${i} 填写了 speaker 但 line 为空`);
      } else if (!hasSpeaker && hasLine) {
        errors.push(`动作 ${i} 填写了 line 但 speaker 为空`);
      } else if (hasSpeaker && !appearances.has(a.speaker.trim())) {
        errors.push(`动作 ${i} 的 speaker (${a.speaker}) 不在 scene.characters 中`);
      }
    }

    if (!Array.isArray(a.characters)) {
      errors.push(`动作 ${i} 的 characters 必须是数组（空镜可填 []）`);
    } else {
      const seen = new Set();
      for (const character of a.characters) {
        if (!obj(character) || Object.keys(character).length !== 2 || !nonempty(character.id) || typeof character.appearance !== 'string' || !appearances.has(character.id)) {
          errors.push(`动作 ${i} 的角色必须包含已提供的 id 和 appearance`);
          continue;
        }
        if (seen.has(character.id)) errors.push(`动作 ${i} 中角色 ID 重复：${character.id}`);
        seen.add(character.id);
        if (character.appearance !== appearances.get(character.id)) {
          errors.push(`动作 ${i} 中角色 ${character.id} 的 appearance 必须与输入一致`);
        }
      }
    }
  }

  // 若输入提供了 locked_dialogue，校验每条锁定台词按原顺序无遗漏落地。
  if (Array.isArray(input.scene.locked_dialogue) && input.scene.locked_dialogue.length) {
    const spoken = result.action_sequence
      .filter(a => typeof a?.line === 'string' && a.line.trim().length > 0)
      .map(a => ({ speaker: (a.speaker ?? '').trim(), line: a.line.trim() }));
    let cursor = 0;
    for (const [k, expected] of input.scene.locked_dialogue.entries()) {
      const expSpeaker = expected.speaker.trim();
      const expLine = expected.line.trim();
      let found = -1;
      for (let j = cursor; j < spoken.length; j++) {
        if (spoken[j].speaker === expSpeaker && spoken[j].line === expLine) {
          found = j;
          break;
        }
      }
      if (found === -1) {
        errors.push(`locked_dialogue[${k}] (${expSpeaker}: "${expLine}") 未按原顺序完整出现在输出台词中`);
      } else {
        cursor = found + 1;
      }
    }
  }

  return errors;
}

// 模型接口由外部注入；返回值需为 JSON 字符串或对象。
export async function createActionSequence(input, model, options = {}) {
  const issues = validateInput(input);
  if (issues.length) return { status: 'invalid_input', issues, action_sequence: [], attempts: [] };
  if (!model || typeof model.complete !== 'function') return { status: 'failed', issues: ['缺少模型调用器'], action_sequence: [], attempts: [] };
  const max = options.maxAttempts ?? 2;
  if (!Number.isInteger(max) || max < 1 || max > 3) return { status: 'invalid_input', issues: ['maxAttempts 必须为 1 至 3 的整数'], action_sequence: [], attempts: [] };
  const snapshot = structuredClone(input);
  const attempts = [];
  let feedback = null;
  for (let i = 1; i <= max; i++) {
    let raw, value, errors;
    try {
      raw = await model.complete({ system: prompt, input: structuredClone(snapshot), feedback: feedback && [...feedback] });
    } catch (e) {
      attempts.push({ attempt: i, status: 'failed', issues: ['模型调用失败'] });
      return { status: 'failed', scene_id: snapshot.scene.id, issues: [`模型调用失败：${e.message}`], action_sequence: [], attempts };
    }
    try {
      value = typeof raw === 'string' ? JSON.parse(raw) : raw;
      errors = validateOutput(snapshot, value);
    } catch {
      errors = ['模型返回的内容不是有效 JSON'];
    }
    if (!errors.length) {
      attempts.push({ attempt: i, status: value.status, issues: [...value.issues] });
      return { status: value.status, scene_id: snapshot.scene.id, issues: value.issues, action_sequence: value.action_sequence, attempts };
    }
    attempts.push({ attempt: i, status: 'invalid_output', issues: errors });
    if (i === max) return { status: 'invalid_output', scene_id: snapshot.scene.id, issues: errors, action_sequence: [], attempts };
    feedback = errors;
  }
}
