import { readFile } from 'node:fs/promises';
import { check } from './check.mjs';
import { validateSource } from './input.mjs';
export { buildStoryboardInput } from './input.mjs';

const basePrompt = await readFile(new URL('./prompt.txt', import.meta.url), 'utf8');
const skillText = await readFile(new URL('./skills/plan-shots-and-camera/SKILL.md', import.meta.url), 'utf8');
const skillInstructions = skillText.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
const prompt = `${basePrompt}\n\n${skillInstructions}`;
const isText = x => typeof x === 'string' && x.trim().length > 0;
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);

function stripViewImages(views) {
  return views.map(({ id, angle, adjacent_view_ids }) =>
    adjacent_view_ids === undefined ? { id, angle } : { id, angle, adjacent_view_ids });
}

function parseModelJson(response) {
  const text = response.trim();
  try {
    return JSON.parse(text);
  } catch (error) {
    // 模型有时给 JSON 加围栏或尾逗号。保留字符串内容和镜头数据。
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw error;
    const candidate = text.slice(start, end + 1);
    if (candidate !== text) {
      try { return JSON.parse(candidate); }
      catch { /* 继续检查尾逗号。 */ }
    }
    const repaired = candidate.replace(/"(?:[^"\\]|\\[\s\S])*"|,(?=\s*[\]}])/g,
      token => token === ',' ? '' : token);
    if (repaired !== candidate) {
      try { return JSON.parse(repaired); }
      catch { /* 仍然无法解析时保留原错误位置。 */ }
    }
    throw error;
  }
}

function restoreSourceFields(snapshot, value) {
  const appearances = new Map(snapshot.action_sequence.flatMap(action =>
    action.characters.map(({ id, appearance }) => [id, appearance])));
  for (const shot of value.shots) {
    const spec = shot?.shot_spec?.shot;
    if (Array.isArray(spec?.characters)) {
      spec.characters = spec.characters.map(character => {
        if (!isObject(character) || Object.hasOwn(character, 'appearance') || !appearances.has(character.id)) return character;
        return { ...character, appearance: appearances.get(character.id) };
      });
    }
    const sequence = spec?.action_sequence;
    if (!Array.isArray(sequence) || !Array.isArray(shot.source_action_indices)) continue;
    for (const [offset, timing] of sequence.entries()) {
      const index = shot.source_action_indices[offset];
      if (!isObject(timing)
          || !Object.hasOwn(timing, 'start_seconds') || !Object.hasOwn(timing, 'end_seconds')
          || !Number.isInteger(index) || index < 0 || index >= snapshot.action_sequence.length) continue;
      const { action, speaker, line, props } = snapshot.action_sequence[index];
      sequence[offset] = { action, speaker, line, props, ...timing };
    }
  }
}

function inspectOutput(snapshot, value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.issues) || value.issues.some(x => !isText(x)) || !Array.isArray(value.shots)) {
    return { status: 'invalid_output', issues: ['模型输出缺少有效的 status、issues 或 shots'], shots: [] };
  }
  if (value.status === 'needs_input') {
    if (!value.issues.length || value.shots.length) {
      return { status: 'invalid_output', issues: ['needs_input 必须包含具体问题，且 shots 必须为空'], shots: [] };
    }
    return { status: 'needs_input', issues: value.issues, shots: [] };
  }
  if (value.status !== 'ready' || value.issues.length) {
    return { status: 'invalid_output', issues: ['ready 必须没有待处理问题；状态只支持 ready 或 needs_input'], shots: [] };
  }
  value = structuredClone(value);
  restoreSourceFields(snapshot, value);
  const errors = check(snapshot, value, { requireOpeningCamera: true, requireFirstFrame: true });
  if (errors.length) return { status: 'invalid_output', issues: errors, shots: [] };
  return { status: 'ready', issues: [], shots: value.shots };
}

// 返修时提供上次可解析的分镜和对应的校验问题。
export async function createStoryboard(input, model, options = {}) {
  const sourceErrors = validateSource(input);
  if (sourceErrors.length) return { status: 'invalid_input', issues: sourceErrors, shots: [], attempts: [] };
  if (!model || typeof model.complete !== 'function') return { status: 'failed', issues: ['缺少模型调用器'], shots: [], attempts: [] };
  const maxAttempts = options.maxAttempts ?? 2;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) {
    return { status: 'invalid_input', issues: ['maxAttempts 必须是 1 到 3 的整数'], shots: [], attempts: [] };
  }
  const snapshot = structuredClone(input);
  if (snapshot.scene_views) {
    snapshot.scene_views = stripViewImages(snapshot.scene_views);
  }
  if (snapshot.scene_views_by_location) {
    for (const [locId, views] of Object.entries(snapshot.scene_views_by_location)) {
      snapshot.scene_views_by_location[locId] = stripViewImages(views);
    }
  }

  const attempts = [];
  let feedback = null;
  let previous;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response;
    try {
      response = await model.complete({
        system: prompt, input: structuredClone(snapshot), feedback: feedback && [...feedback],
        ...(previous && { previous }),
        includeResponseMetadata: true,
        onProgress: options.onProgress && (event => options.onProgress({ attempt, ...event })),
      });
    } catch (error) {
      const issues = [`模型调用失败：${error?.message || String(error)}`];
      const summary = { attempt, status: 'failed', issues };
      attempts.push(summary);
      await options.onAttempt?.(summary);
      return { status: 'failed', issues, shots: [], attempts };
    }
    const content = response?.responseMetadata && typeof response.content === 'string' ? response.content : response;
    const finishReason = response?.responseMetadata?.finishReason;
    const diagnostics = typeof content === 'string' ? { response_chars: content.length } : {};
    if (['stop', 'length', 'max_tokens', 'content_filter', 'tool_calls', 'end_turn'].includes(finishReason)) {
      diagnostics.finish_reason = finishReason;
    }
    if (Number.isInteger(response?.responseMetadata?.completionTokens)) {
      diagnostics.completion_tokens = response.responseMetadata.completionTokens;
    }
    let result;
    let value = content;
    try {
      if (typeof content === 'string') value = parseModelJson(content);
    } catch (error) {
      const position = error.message.match(/\bat position (\d+)/);
      if (position) diagnostics.parse_position = Number(position[1]);
      let issue = '模型返回的内容不是有效 JSON';
      if (finishReason === 'length' || finishReason === 'max_tokens') issue += '（网关报告达到输出长度上限）';
      else if (/Unexpected end|Unterminated/.test(error.message)) issue += '（JSON 未完整结束）';
      else if (position) issue += `（字符位置 ${position[1]}）`;
      result = { status: 'invalid_output', issues: [issue], shots: [] };
    }
    if (!result) {
      try { result = inspectOutput(snapshot, value); }
      catch { result = { status: 'invalid_output', issues: ['模型输出结构异常，无法完成检查'], shots: [] }; }
    }
    const summary = { attempt, status: result.status, issues: [...new Set(result.issues)], ...diagnostics };
    attempts.push(summary);
    await options.onAttempt?.(summary);
    if (result.status !== 'invalid_output' || attempt === maxAttempts) return { ...result, attempts };
    const parsedStoryboard = value?.status === 'ready' && Array.isArray(value.shots) && value.shots.length > 0;
    previous = parsedStoryboard ? JSON.stringify(value) : undefined;
    feedback = summary.issues[0]?.startsWith('模型返回的内容不是有效 JSON')
      ? [...summary.issues, '动作只输出起止时间。简短填写机位、构图和运镜，确保所有镜头完整并闭合 JSON。']
      : summary.issues;
  }
}
