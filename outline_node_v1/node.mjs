import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const [stateUpdaterPrompt, directorGuidePrompt] = await Promise.all([
  readFile(new URL('./prompts/state_updater.txt', import.meta.url), 'utf8'),
  readFile(new URL('./prompts/director_guide.txt', import.meta.url), 'utf8'),
]);

const VALID_STAGES = new Set([
  'collecting_direction',
  'refining_outline',
  'ready_to_confirm',
  'confirmed',
]);
const DIRECTION_STATUSES = new Set(['pending', 'proposed', 'confirmed']);
const CONTENT_STATUSES = new Set(['proposed', 'confirmed']);
const SELECTION_MODES = new Set(['single', 'multiple']);
const PROP_PLACEMENTS = new Set(['in_scene', 'held_by_character']);

function requireValue(condition, issue) {
  if (!condition) throw new Error(issue);
}

const hasText = value => typeof value === 'string' && value.trim().length > 0;
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function normalizeEnglish(text) {
  return String(text ?? '')
    .replaceAll(/[“”]/g, '"')
    .replaceAll(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function countEnglishWords(text) {
  const matches = String(text ?? '').match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g);
  return matches ? matches.length : 0;
}

export function parseModelJson(raw) {
  if (isPlainObject(raw)) return structuredClone(raw);
  requireValue(typeof raw === 'string', '模型返回应为 JSON 字符串或对象');
  const trimmed = raw.trim();
  try {
    const parsed = JSON.parse(trimmed);
    requireValue(isPlainObject(parsed), 'JSON 根节点应为对象');
    return parsed;
  } catch (firstError) {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced) {
      const parsed = JSON.parse(fenced[1].trim());
      requireValue(isPlainObject(parsed), 'JSON 根节点应为对象');
      return parsed;
    }
    throw firstError;
  }
}

export function createSession({ source_text = '', session_id } = {}) {
  return {
    session_id: session_id || 'outline-' + randomUUID().slice(0, 8),
    turn_count: 0,
    stage: 'init',
    source_text: typeof source_text === 'string' ? source_text.trim() : '',
    draft_outline: null,
    history: [],
    last_result: null,
  };
}

function normalizeModels(models) {
  if (models && typeof models.complete === 'function') {
    return { updaterModel: models, guideModel: models };
  }
  requireValue(
    models && typeof models.updaterModel?.complete === 'function'
      && typeof models.guideModel?.complete === 'function',
    'models 应提供 complete 方法，或分别提供 updaterModel 和 guideModel',
  );
  return { updaterModel: models.updaterModel, guideModel: models.guideModel };
}

function normalizeTurnInput(session, turnInput) {
  requireValue(isPlainObject(turnInput), 'turnInput 应为对象');
  const incomingSource = hasText(turnInput.source_text) ? turnInput.source_text.trim() : '';
  const userText = typeof turnInput.user_text === 'string' ? turnInput.user_text.trim() : '';
  const selectedOptions = Array.isArray(turnInput.selected_options) ? turnInput.selected_options : [];
  const manualPatch = isPlainObject(turnInput.manual_outline_patch) ? turnInput.manual_outline_patch : null;

  let sourceText = session.source_text;
  let effectiveUserText = userText;
  if (!sourceText) {
    if (incomingSource) {
      sourceText = incomingSource;
    } else if (userText) {
      sourceText = userText;
      effectiveUserText = '';
    }
  }
  requireValue(hasText(sourceText), '首轮必须提供非空英语课文 source_text');

  if (session.turn_count > 0) {
    requireValue(
      hasText(effectiveUserText) || selectedOptions.length > 0 || manualPatch !== null,
      '后续轮次至少需要提供 user_text、selected_options 或 manual_outline_patch 之一',
    );
  }

  for (const [idx, opt] of selectedOptions.entries()) {
    requireValue(isPlainObject(opt), `selected_options[${idx}] 应为对象`);
    requireValue(hasText(opt.label) || hasText(opt.payload) || hasText(opt.option_id),
      `selected_options[${idx}] 缺少有效选项内容`);
  }

  return {
    source_text: sourceText,
    user_turn: {
      selected_options: structuredClone(selectedOptions),
      user_text: effectiveUserText,
      manual_outline_patch: manualPatch ? structuredClone(manualPatch) : null,
    },
  };
}

function checkOriginalLinesPreservation(draft, sourceText, characterIds) {
  const normalizedSource = normalizeEnglish(sourceText);
  const originalLines = draft.source_material.original_lines;
  requireValue(Array.isArray(originalLines) && originalLines.length > 0,
    'source_material.original_lines 至少应包含 1 句原课文');

  const lineMap = new Map();
  for (const [idx, line] of originalLines.entries()) {
    const path = `source_material.original_lines[${idx}]`;
    requireValue(isPlainObject(line), path + ' 应为对象');
    requireValue(hasText(line.line_id), path + '.line_id 应为非空文本');
    requireValue(!lineMap.has(line.line_id), path + '.line_id 重复：' + line.line_id);
    requireValue(hasText(line.speaker), path + '.speaker 应为非空文本');
    if (characterIds) {
      requireValue(
        line.speaker === 'narrator' || characterIds.has(line.speaker),
        `${path}.speaker (${line.speaker}) 必须是已签发的 character.id 或 narrator`,
      );
    }
    requireValue(hasText(line.text_en), path + '.text_en 应为非空英文句子');
    requireValue(typeof line.text_zh === 'string', path + '.text_zh 应为字符串');
    const normEn = normalizeEnglish(line.text_en);
    requireValue(
      normalizedSource.includes(normEn),
      `${path}.text_en 未在原英语课文中逐字出现："${line.text_en}"`,
    );
    lineMap.set(line.line_id, line);
  }

  const seenLineIds = new Set();
  for (const [bIdx, beat] of draft.story_beats.items.entries()) {
    const bPath = `story_beats.items[${bIdx}]`;
    requireValue(Array.isArray(beat.dialogues), bPath + '.dialogues 应为数组');
    for (const [dIdx, dlg] of beat.dialogues.entries()) {
      const dPath = `${bPath}.dialogues[${dIdx}]`;
      requireValue(isPlainObject(dlg), dPath + ' 应为对象');
      requireValue(hasText(dlg.speaker), dPath + '.speaker 应为非空文本');
      if (characterIds) {
        requireValue(
          dlg.speaker === 'narrator' || characterIds.has(dlg.speaker),
          `${dPath}.speaker (${dlg.speaker}) 必须是已签发的 character.id 或 narrator`,
        );
      }
      requireValue(hasText(dlg.text_en), dPath + '.text_en 应为非空英文台词');
      requireValue(typeof dlg.text_zh === 'string', dPath + '.text_zh 应为字符串');
      requireValue(dlg.source_type === 'original' || dlg.source_type === 'added',
        dPath + '.source_type 只能为 original 或 added');

      if (dlg.source_type === 'original') {
        requireValue(hasText(dlg.original_line_id) && lineMap.has(dlg.original_line_id),
          `${dPath}.original_line_id 无效：${dlg.original_line_id}`);
        const expectedLine = lineMap.get(dlg.original_line_id);
        requireValue(
          normalizeEnglish(dlg.text_en) === normalizeEnglish(expectedLine.text_en),
          `${dPath} 原课文台词被篡改，应逐字保留 ${dlg.original_line_id}："${expectedLine.text_en}"`,
        );
        seenLineIds.add(dlg.original_line_id);
      } else {
        requireValue(dlg.original_line_id === null || dlg.original_line_id === undefined,
          dPath + ' 新增台词的 original_line_id 应为 null');
      }
    }
  }

  const missingIds = [...lineMap.keys()].filter(id => !seenLineIds.has(id));
  requireValue(
    missingIds.length === 0,
    'story_beats 遗漏了原课文必留句：'
      + missingIds.map(id => `${id}("${lineMap.get(id).text_en}")`).join('、'),
  );
}

function checkUpdaterOutput(result, sourceText, previousOutline) {
  requireValue(isPlainObject(result), 'Step 1 输出应为对象');
  requireValue(VALID_STAGES.has(result.stage), 'stage 无效：' + result.stage);
  requireValue(Array.isArray(result.next_focus) && result.next_focus.every(hasText),
    'next_focus 应为字符串数组');
  requireValue(Array.isArray(result.changed_fields) && result.changed_fields.every(hasText),
    'changed_fields 应为字符串数组');
  requireValue(hasText(result.change_summary), 'change_summary 应为非空中文摘要');
  requireValue(Array.isArray(result.guardrail_notes) && result.guardrail_notes.every(hasText),
    'guardrail_notes 应为字符串数组');
  requireValue(Array.isArray(result.missing_items) && result.missing_items.every(hasText),
    'missing_items 应为字符串数组');

  const draft = result.draft_outline;
  requireValue(isPlainObject(draft), 'draft_outline 应为对象');

  requireValue(isPlainObject(draft.meta), 'draft_outline.meta 应为对象');
  requireValue(hasText(draft.meta.title_zh) && hasText(draft.meta.logline),
    'draft_outline.meta 缺少 title_zh 或 logline');
  requireValue(typeof draft.meta.title_en === 'string'
    && typeof draft.meta.teaching_context === 'string'
    && typeof draft.meta.target_audience === 'string',
  'draft_outline.meta 字段不完整');

  requireValue(isPlainObject(draft.source_material), 'draft_outline.source_material 应为对象');

  const dir = draft.direction;
  requireValue(isPlainObject(dir), 'draft_outline.direction 应为对象');
  for (const key of ['visual_style', 'camera_feel']) {
    requireValue(isPlainObject(dir[key]), `direction.${key} 应为对象`);
    requireValue(DIRECTION_STATUSES.has(dir[key].status), `direction.${key}.status 无效`);
    requireValue(typeof dir[key].label === 'string' && typeof dir[key].details === 'string',
      `direction.${key} 应包含 label 和 details`);
    if (dir[key].status === 'confirmed') {
      requireValue(hasText(dir[key].label) && dir[key].label !== '待定',
        `direction.${key} 已确认但缺少有效 label`);
    }
  }

  const dur = dir.duration_range;
  requireValue(isPlainObject(dur), 'direction.duration_range 应为对象');
  requireValue(DIRECTION_STATUSES.has(dur.status), 'direction.duration_range.status 无效');
  requireValue(Number.isFinite(dur.min_sec) && Number.isFinite(dur.max_sec)
    && dur.min_sec > 0 && dur.max_sec > 0,
  'direction.duration_range 的 min_sec 和 max_sec 必须为正数');
  requireValue(typeof dur.pacing_label === 'string' && typeof dur.note === 'string',
    'direction.duration_range 应包含 pacing_label 和 note');

  if (previousOutline?.direction) {
    for (const key of ['visual_style', 'camera_feel', 'duration_range']) {
      if (previousOutline.direction[key]?.status === 'confirmed') {
        requireValue(dir[key].status !== 'pending',
          `已确认的 direction.${key} 不得退回 pending 状态`);
      }
    }
  }

  // characters
  requireValue(isPlainObject(draft.characters), 'draft_outline.characters 应为对象');
  requireValue(CONTENT_STATUSES.has(draft.characters.status), 'characters.status 应为 proposed 或 confirmed');
  requireValue(Array.isArray(draft.characters.items) && draft.characters.items.length > 0,
    'characters.items 至少应有 1 个角色');
  const charIds = new Set();
  for (const [idx, ch] of draft.characters.items.entries()) {
    const p = `characters.items[${idx}]`;
    requireValue(isPlainObject(ch), p + ' 应为对象');
    requireValue(hasText(ch.id) && !charIds.has(ch.id), p + '.id 缺失或重复');
    requireValue(!/^char_\d+$/i.test(ch.id), p + '.id 应使用语义化稳定 ID（如 leo / miss_white），禁止使用 char_1 这类无意义编号');
    charIds.add(ch.id);
    requireValue(
      hasText(ch.name) && hasText(ch.role) && hasText(ch.personality)
      && hasText(ch.appearance) && hasText(ch.visual_detail),
      p + ' 缺少 name、role、personality、appearance 或 visual_detail',
    );
  }

  // locations
  requireValue(isPlainObject(draft.locations), 'draft_outline.locations 应为对象');
  requireValue(CONTENT_STATUSES.has(draft.locations.status), 'locations.status 应为 proposed 或 confirmed');
  requireValue(Array.isArray(draft.locations.items) && draft.locations.items.length > 0,
    'locations.items 至少应有 1 个地点');
  const locIds = new Set();
  let primaryCount = 0;
  for (const [idx, loc] of draft.locations.items.entries()) {
    const p = `locations.items[${idx}]`;
    requireValue(isPlainObject(loc), p + ' 应为对象');
    requireValue(hasText(loc.id) && !locIds.has(loc.id), p + '.id 缺失或重复');
    locIds.add(loc.id);
    requireValue(hasText(loc.name) && hasText(loc.time_of_day) && hasText(loc.visual_detail),
      p + ' 缺少 name、time_of_day 或 visual_detail');
    requireValue(typeof loc.is_primary === 'boolean', p + '.is_primary 应为布尔值');
    if (loc.is_primary) primaryCount += 1;
  }
  requireValue(primaryCount === 1, 'locations.items 中恰好应有 1 个 is_primary=true 的主场景');

  // props
  requireValue(isPlainObject(draft.props), 'draft_outline.props 应为对象');
  requireValue(CONTENT_STATUSES.has(draft.props.status), 'props.status 应为 proposed 或 confirmed');
  requireValue(Array.isArray(draft.props.items), 'props.items 应为数组');
  const propIds = new Set();
  for (const [idx, prop] of draft.props.items.entries()) {
    const p = `props.items[${idx}]`;
    requireValue(isPlainObject(prop), p + ' 应为对象');
    requireValue(hasText(prop.id) && !propIds.has(prop.id), p + '.id 缺失或重复');
    propIds.add(prop.id);
    requireValue(hasText(prop.name) && hasText(prop.appearance) && hasText(prop.visual_detail),
      p + ' 缺少 name、appearance 或 visual_detail');
    requireValue(PROP_PLACEMENTS.has(prop.placement),
      p + '.placement 必须是 in_scene 或 held_by_character');
    requireValue(hasText(prop.location_id) && locIds.has(prop.location_id),
      p + `.location_id (${prop.location_id}) 必须引用 locations.items 中的有效 ID`);
    requireValue(typeof prop.needs_reference_image === 'boolean',
      p + '.needs_reference_image 应为布尔值');
  }

  // story_beats
  requireValue(isPlainObject(draft.story_beats), 'draft_outline.story_beats 应为对象');
  requireValue(CONTENT_STATUSES.has(draft.story_beats.status), 'story_beats.status 应为 proposed 或 confirmed');
  requireValue(typeof draft.story_beats.adaptation_note === 'string', 'story_beats.adaptation_note 应为字符串');
  requireValue(Array.isArray(draft.story_beats.items) && draft.story_beats.items.length > 0,
    'story_beats.items 至少应有 1 个剧情节拍');
  const beatIds = new Set();
  for (const [idx, beat] of draft.story_beats.items.entries()) {
    const p = `story_beats.items[${idx}]`;
    requireValue(isPlainObject(beat), p + ' 应为对象');
    requireValue(hasText(beat.beat_id) && !beatIds.has(beat.beat_id), p + '.beat_id 缺失或重复');
    beatIds.add(beat.beat_id);
    requireValue(hasText(beat.beat_type) && hasText(beat.visual_action) && hasText(beat.mood),
      p + ' 缺少 beat_type、visual_action 或 mood');
    requireValue(!Object.hasOwn(beat, 'camera_hint'),
      p + ' 不应包含已废弃的 camera_hint 字段');
  }

  checkOriginalLinesPreservation(draft, sourceText, charIds);
}

const EXACT_DURATION_PATTERNS = [
  /(?:必须|刚好|正好|精确|固定|定死|就是|只要|卡在|控制在)\s*(?:\d+\s*分\s*\d*\s*秒?|\d+\s*秒)/,
  /^\s*\d+\s*秒\s*$/,
  /1\s*分\s*\d+\s*秒/,
];

function userAskedExactDuration(userText) {
  if (!hasText(userText)) return false;
  if (/\d+\s*[-~～到至]\s*\d+\s*秒/.test(userText)) return false;
  return EXACT_DURATION_PATTERNS.some(re => re.test(userText));
}

function applyGuardrails(updaterResult, sourceText, session, userTurn) {
  const result = structuredClone(updaterResult);
  const draft = result.draft_outline;
  const notes = result.guardrail_notes;

  draft.source_material.raw_text = sourceText;
  draft.source_material.word_count = countEnglishWords(sourceText);

  let addedCount = 0;
  const originalSeen = new Set();
  for (const beat of draft.story_beats.items) {
    for (const dlg of beat.dialogues) {
      if (dlg.source_type === 'original') {
        originalSeen.add(dlg.original_line_id);
      } else {
        dlg.original_line_id = null;
        addedCount += 1;
      }
    }
  }
  const originalTotal = draft.source_material.original_lines.length;
  draft.dialogue_summary = {
    original_line_count: originalTotal,
    added_line_count: addedCount,
    all_original_preserved: originalSeen.size === originalTotal,
  };

  const dur = draft.direction.duration_range;
  let minSec = Math.round(dur.min_sec);
  let maxSec = Math.round(dur.max_sec);
  if (minSec > maxSec) [minSec, maxSec] = [maxSec, minSec];

  let durationAdjusted = false;
  if (maxSec - minSec < 15) {
    const mid = Math.round((minSec + maxSec) / 2);
    const clampedMid = Math.min(130, Math.max(55, mid));
    minSec = Math.max(45, clampedMid - 10);
    maxSec = minSec + 20;
    durationAdjusted = true;
  }
  dur.min_sec = minSec;
  dur.max_sec = maxSec;
  if (!hasText(dur.note)) {
    dur.note = '区间为弹性参考，最终时长由下游分镜表演与朗读节奏自然决定';
  }

  const hasDurationNote = notes.some(n => /时长|秒|区间|范围/.test(n));
  if (durationAdjusted && !hasDurationNote) {
    notes.push(`时长不能定死为精确秒数，系统已自动规整为约 ${minSec}~${maxSec} 秒的弹性范围，最终时长由下游分镜和朗读节奏自然决定。`);
  } else if (dur.status !== 'pending' && userAskedExactDuration(userTurn.user_text) && !hasDurationNote) {
    notes.push(`已记录你对时长的偏好并设为约 ${minSec}~${maxSec} 秒的弹性区间，最终成片时长会随镜头节奏和英文朗读自然微调。`);
  }

  const pendingDirections = ['visual_style', 'camera_feel', 'duration_range']
    .filter(k => draft.direction[k].status !== 'confirmed');

  if (result.stage === 'confirmed') {
    if (pendingDirections.length > 0 || !draft.dialogue_summary.all_original_preserved) {
      result.stage = pendingDirections.some(k => k === 'visual_style' || k === 'duration_range')
        ? 'collecting_direction'
        : 'refining_outline';
      result.next_focus = pendingDirections.slice(0, 2);
      notes.push('尚有未确认的导演设定（' + pendingDirections.join('、') + '），暂不能直接定稿，请先完成确认。');
    } else if (session.turn_count === 0) {
      result.stage = 'ready_to_confirm';
      result.next_focus = ['final_confirmation'];
      notes.push('首轮已生成完整初稿，请先核对右侧大纲内容后再确认定稿。');
    } else {
      draft.characters.status = 'confirmed';
      draft.locations.status = 'confirmed';
      draft.props.status = 'confirmed';
      draft.story_beats.status = 'confirmed';
      result.next_focus = [];
    }
  } else if (result.stage === 'ready_to_confirm' && pendingDirections.length > 0) {
    result.stage = pendingDirections.some(k => k === 'visual_style' || k === 'duration_range')
      ? 'collecting_direction'
      : 'refining_outline';
    result.next_focus = pendingDirections.slice(0, 2);
  }

  const missingSet = new Set(pendingDirections);
  if (result.stage !== 'confirmed') {
    if (draft.characters.status !== 'confirmed') missingSet.add('characters');
    if (draft.locations.status !== 'confirmed') missingSet.add('locations');
    if (draft.props.status !== 'confirmed') missingSet.add('props');
    if (draft.story_beats.status !== 'confirmed') missingSet.add('story_beats');
  }
  result.missing_items = [...missingSet];

  return result;
}

function checkGuideOutput(guide, stage) {
  requireValue(isPlainObject(guide), 'Step 2 输出应为对象');
  requireValue(hasText(guide.assistant_reply), 'assistant_reply 应为非空中文文本');
  requireValue(Array.isArray(guide.option_groups), 'option_groups 应为数组');

  if (stage === 'confirmed') {
    requireValue(guide.option_groups.length === 0, 'confirmed 阶段 option_groups 必须为空数组');
  } else {
    requireValue(guide.option_groups.length >= 1 && guide.option_groups.length <= 3,
      '未定稿阶段 option_groups 应包含 1~3 组快捷选项');
    const groupIds = new Set();
    for (const [gIdx, group] of guide.option_groups.entries()) {
      const gPath = `option_groups[${gIdx}]`;
      requireValue(isPlainObject(group), gPath + ' 应为对象');
      requireValue(hasText(group.group_id) && !groupIds.has(group.group_id), gPath + '.group_id 缺失或重复');
      groupIds.add(group.group_id);
      requireValue(hasText(group.title), gPath + '.title 应为非空文本');
      requireValue(SELECTION_MODES.has(group.selection_mode), gPath + '.selection_mode 应为 single 或 multiple');
      requireValue(typeof group.allow_custom === 'boolean', gPath + '.allow_custom 应为布尔值');
      requireValue(Array.isArray(group.options) && group.options.length >= 2,
        gPath + '.options 至少应包含 2 个选项');
      const optIds = new Set();
      for (const [oIdx, opt] of group.options.entries()) {
        const oPath = `${gPath}.options[${oIdx}]`;
        requireValue(isPlainObject(opt), oPath + ' 应为对象');
        requireValue(hasText(opt.option_id) && !optIds.has(opt.option_id), oPath + '.option_id 缺失或重复');
        optIds.add(opt.option_id);
        requireValue(hasText(opt.label) && hasText(opt.description) && hasText(opt.payload),
          oPath + ' 缺少 label、description 或 payload');
        if (group.group_id === 'duration_range') {
          requireValue(!/(?:刚好|精确|固定|必须)\s*\d+\s*秒/.test(opt.label),
            oPath + ' 时长选项不能使用精确固定秒数，应使用区间范围');
        }
      }
    }
  }

  requireValue(isPlainObject(guide.ui_hints), 'ui_hints 应为对象');
  requireValue(Array.isArray(guide.ui_hints.highlight_sections)
    && guide.ui_hints.highlight_sections.every(hasText),
  'ui_hints.highlight_sections 应为字符串数组');
  requireValue(typeof guide.ui_hints.can_confirm_final === 'boolean',
    'ui_hints.can_confirm_final 应为布尔值');
  requireValue(typeof guide.ui_hints.input_placeholder === 'string',
    'ui_hints.input_placeholder 应为字符串');
}

async function generateJson(model, stageLabel, system, input, validate) {
  let feedback = null;
  let previous = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw;
    try {
      raw = await model.complete({ system, input: structuredClone(input), previous, feedback });
    } catch (error) {
      throw new Error(stageLabel + ' 调用失败：' + error.message, { cause: error });
    }
    try {
      const parsed = parseModelJson(raw);
      validate(parsed);
      return structuredClone(parsed);
    } catch (error) {
      feedback = error instanceof SyntaxError ? '请返回完整合法的纯 JSON 对象' : error.message;
      if (attempt === 2) throw new Error(stageLabel + ' 输出未通过校验：' + feedback);
      previous = typeof raw === 'string' ? raw : JSON.stringify(raw);
    }
  }
}

function getDraft(outlineOrSession) {
  const draft = outlineOrSession?.draft_outline ?? outlineOrSession;
  requireValue(isPlainObject(draft) && isPlainObject(draft.meta) && isPlainObject(draft.story_beats),
    '缺少有效的 draft_outline');
  requireValue(isPlainObject(draft.characters) && isPlainObject(draft.locations) && isPlainObject(draft.props),
    'draft_outline 缺少 characters / locations / props');
  return draft;
}

function collectLockedDialogue(draft) {
  const lines = [];
  for (const beat of draft.story_beats.items) {
    for (const dlg of beat.dialogues || []) {
      if (dlg.speaker === 'narrator') continue;
      lines.push({ speaker: dlg.speaker, line: dlg.text_en });
    }
  }
  return lines;
}

/**
 * 产出下游 script_node_v1 标准输入（纯叙事散文 + 结构化 ID）。
 * 严禁混入画风、镜头感、编号节拍标签或内部 source_type 标签。
 */
export function buildScriptInput(outlineOrSession) {
  const draft = getDraft(outlineOrSession);
  const { meta, direction, characters, locations, story_beats } = draft;
  const nameById = new Map(characters.items.map(c => [c.id, c.name]));

  const paragraphs = [];
  paragraphs.push(`${meta.logline}`);

  const primary = locations.items.find(l => l.is_primary) || locations.items[0];
  paragraphs.push(
    `${primary.time_of_day}，故事发生在${primary.name}。`
    + (locations.items.length > 1
      ? `相关地点还包括：${locations.items.filter(l => !l.is_primary).map(l => l.name).join('、')}。`
      : ''),
  );

  for (const beat of story_beats.items) {
    const parts = [beat.visual_action];
    for (const dlg of beat.dialogues || []) {
      if (dlg.speaker === 'narrator') continue;
      const who = nameById.get(dlg.speaker) || dlg.speaker;
      parts.push(`${who}说：“${dlg.text_en}”`);
    }
    paragraphs.push(parts.join(''));
  }

  return {
    script_outline: paragraphs.join('\n\n'),
    characters: characters.items.map(c => ({
      id: c.id,
      appearance: c.appearance,
    })),
    locations: locations.items.map(l => ({
      id: l.id,
      name: l.name,
      is_primary: Boolean(l.is_primary),
    })),
    locked_dialogue: collectLockedDialogue(draft),
    target_duration_range: {
      min_sec: direction.duration_range.min_sec,
      max_sec: direction.duration_range.max_sec,
    },
  };
}

/** @deprecated 兼容旧命名；请优先使用 buildScriptInput。 */
export function buildScriptNodeInput(outlineOrSession) {
  return buildScriptInput(outlineOrSession);
}

export function buildArtInput(outlineOrSession) {
  const draft = getDraft(outlineOrSession);
  return {
    visual_style: {
      label: draft.direction.visual_style.label,
      details: draft.direction.visual_style.details,
    },
    characters: draft.characters.items.map(c => ({
      id: c.id,
      name: c.name,
      appearance: c.appearance,
      visual_detail: c.visual_detail,
    })),
    locations: draft.locations.items.map(l => ({
      id: l.id,
      name: l.name,
      is_primary: Boolean(l.is_primary),
      time_of_day: l.time_of_day,
      visual_detail: l.visual_detail,
    })),
    props: draft.props.items.map(p => ({
      id: p.id,
      name: p.name,
      appearance: p.appearance,
      visual_detail: p.visual_detail,
      placement: p.placement,
      location_id: p.location_id,
      needs_reference_image: Boolean(p.needs_reference_image),
    })),
  };
}

export function buildDirectionSpec(outlineOrSession) {
  const draft = getDraft(outlineOrSession);
  return {
    camera_feel: {
      label: draft.direction.camera_feel.label,
      details: draft.direction.camera_feel.details,
    },
    target_duration_range: {
      min_sec: draft.direction.duration_range.min_sec,
      max_sec: draft.direction.duration_range.max_sec,
    },
  };
}

export function buildDownstreamPackages(outlineOrSession) {
  return {
    script_input: buildScriptInput(outlineOrSession),
    art_input: buildArtInput(outlineOrSession),
    direction_spec: buildDirectionSpec(outlineOrSession),
  };
}

export async function runTurn(sessionInput, turnInput, models, hooks = {}) {
  const session = sessionInput ? structuredClone(sessionInput) : createSession();
  const { updaterModel, guideModel } = normalizeModels(models);
  const { source_text, user_turn } = normalizeTurnInput(session, turnInput);
  const isFirstTurn = session.turn_count === 0;
  const turnNumber = session.turn_count + 1;

  const updaterPayload = {
    is_first_turn: isFirstTurn,
    turn_number: turnNumber,
    source_text,
    current_outline: session.draft_outline,
    conversation_history: session.history.slice(-8),
    user_turn,
  };

  const guardedState = hooks.savedState ?? applyGuardrails(await generateJson(
    updaterModel,
    '大纲状态更新（Step 1）',
    stateUpdaterPrompt,
    updaterPayload,
    value => checkUpdaterOutput(value, source_text, session.draft_outline),
  ), source_text, session, user_turn);
  await hooks.onStateUpdated?.(structuredClone(guardedState));

  const guidePayload = {
    is_first_turn: isFirstTurn,
    turn_number: turnNumber,
    stage: guardedState.stage,
    next_focus: guardedState.next_focus,
    changed_fields: guardedState.changed_fields,
    change_summary: guardedState.change_summary,
    guardrail_notes: guardedState.guardrail_notes,
    missing_items: guardedState.missing_items,
    draft_outline: guardedState.draft_outline,
  };

  const guideResult = await generateJson(
    guideModel,
    '编剧导演引导（Step 2）',
    directorGuidePrompt,
    guidePayload,
    value => checkGuideOutput(value, guardedState.stage),
  );

  guideResult.ui_hints.can_confirm_final = guardedState.stage === 'ready_to_confirm';

  const nextHistory = [
    ...session.history,
    {
      turn: turnNumber,
      role: 'user',
      source_text: isFirstTurn ? source_text : undefined,
      selected_options: user_turn.selected_options,
      user_text: user_turn.user_text,
    },
    {
      turn: turnNumber,
      role: 'assistant',
      stage: guardedState.stage,
      change_summary: guardedState.change_summary,
      assistant_reply: guideResult.assistant_reply,
      option_groups: guideResult.option_groups.map(g => ({
        group_id: g.group_id,
        title: g.title,
        labels: g.options.map(o => o.label),
      })),
    },
  ];

  const packages = guardedState.stage === 'confirmed'
    ? buildDownstreamPackages(guardedState.draft_outline)
    : { script_input: null, art_input: null, direction_spec: null };

  const turnResult = {
    turn_number: turnNumber,
    stage: guardedState.stage,
    next_focus: guardedState.next_focus,
    changed_fields: guardedState.changed_fields,
    change_summary: guardedState.change_summary,
    guardrail_notes: guardedState.guardrail_notes,
    missing_items: guardedState.missing_items,
    draft_outline: guardedState.draft_outline,
    assistant_reply: guideResult.assistant_reply,
    option_groups: guideResult.option_groups,
    ui_hints: guideResult.ui_hints,
    script_input: packages.script_input,
    art_input: packages.art_input,
    direction_spec: packages.direction_spec,
    // 兼容旧调用方字段名
    script_node_input: packages.script_input,
  };

  const nextSession = {
    ...session,
    turn_count: turnNumber,
    stage: guardedState.stage,
    source_text,
    draft_outline: structuredClone(guardedState.draft_outline),
    history: nextHistory,
    last_result: structuredClone(turnResult),
  };

  await hooks.onTurnCompleted?.(structuredClone({ session: nextSession, ...turnResult }));

  return {
    session: nextSession,
    ...turnResult,
  };
}

export function buildFinalBundle(session) {
  requireValue(isPlainObject(session) && isPlainObject(session.draft_outline),
    'session 缺少有效的大纲内容');
  const packages = buildDownstreamPackages(session.draft_outline);
  return {
    session_id: session.session_id,
    stage: session.stage,
    turn_count: session.turn_count,
    outline: structuredClone(session.draft_outline),
    ...packages,
    // 兼容旧调用方字段名
    script_node_input: packages.script_input,
  };
}

export const PROMPTS = {
  state_updater: stateUpdaterPrompt,
  director_guide: directorGuidePrompt,
};
