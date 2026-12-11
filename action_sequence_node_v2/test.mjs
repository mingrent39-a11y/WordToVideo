import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createActionSequence, validateInput, validateOutput } from './node.mjs';

const input = JSON.parse(await readFile(new URL('./input.example.json', import.meta.url), 'utf8'));
const ready = JSON.parse(await readFile(new URL('./output.example.json', import.meta.url), 'utf8'));

assert.deepEqual(validateInput(input), []);
assert.deepEqual(validateOutput(input, ready), []);

// 1. System prompt 精简与核心章节检查
let systemSeen = '';
const result = await createActionSequence(input, {
  complete: async ({ system }) => { systemSeen = system; return JSON.stringify(ready); }
});
assert.equal(result.status, 'ready');
assert.equal(result.scene_id, input.scene.id);
assert.ok(systemSeen.includes('【二、输出格式：每条动作固定 7 字段】'));
assert.ok(systemSeen.includes('严格单轨串行，禁止并发重叠'));
assert.ok(systemSeen.includes('## 2. 多人同时行为的“单轨无重叠”写法'));
assert.ok(!systemSeen.includes('description: 动作单元拆解实操手册'));
assert.ok(systemSeen.length < 7000, `System prompt 预期精简至 7KB 内，当前 ${systemSeen.length}`);

// 2. 空 props 允许，旧字符串数组 scene.props 兼容
const noProps = structuredClone(ready);
noProps.action_sequence[1].props = '';
assert.deepEqual(validateOutput(input, noProps), []);

const stringPropsInput = structuredClone(input);
stringPropsInput.scene.props = ['一根接力棒', '一个黄色跨栏'];
assert.deepEqual(validateInput(stringPropsInput), []);

// 3. 非法输入直接拒绝不调模型
let calls = 0;
assert.equal((await createActionSequence({ ...input, scene: { ...input.scene, script: '' } }, { complete: async () => { calls++; } })).status, 'invalid_input');
assert.equal(calls, 0);

const badLockedSpeaker = structuredClone(input);
badLockedSpeaker.scene.locked_dialogue[0].speaker = 'unknown_person';
assert.ok(validateInput(badLockedSpeaker).length > 0);

// 4. 空外观兼容
const unknown = structuredClone(input);
unknown.scene.characters[0].appearance = '';
assert.deepEqual(validateInput(unknown), []);
const unknownOut = structuredClone(ready);
for (const item of unknownOut.action_sequence) {
  for (const c of item.characters) if (c.id === 'boy_brown') c.appearance = '';
}
assert.deepEqual(validateOutput(unknown, unknownOut), []);

// 5. 严格单轨串行：拒绝重叠时间、拒绝首条不从 0 开始
const overlap = structuredClone(ready);
overlap.action_sequence[1].start_seconds = 2;
const overlapErrs = validateOutput(input, overlap);
assert.ok(overlapErrs.some(e => e.includes('重叠')));

const notFromZero = structuredClone(ready);
notFromZero.action_sequence[0].start_seconds = 0.5;
assert.ok(validateOutput(input, notFromZero).some(e => e.includes('0 秒')));

// 6. speaker / line 成对校验 & 画外音空镜支持 & locked_dialogue 顺序保真校验
const voiceoverInput = {
  script_outline: '教室阳光照在墙角足球上，画外传来老师问候。',
  scene: {
    id: 'scene_vo',
    location: { id: 'classroom', name: '教室' },
    script: '阳光照在墙角足球上，Miss White 画外音说："Good morning, class!"',
    characters: [{ id: 'miss_white', appearance: '棕色卷发女老师' }],
    props: ['黑白足球'],
    spatial_context: '墙角放着黑白足球。',
    locked_dialogue: [{ speaker: 'miss_white', line: 'Good morning, class!' }]
  }
};
const voiceoverOut = {
  status: 'ready',
  scene_id: 'scene_vo',
  issues: [],
  action_sequence: [
    {
      start_seconds: 0,
      end_seconds: 1.5,
      action: '上午阳光透过窗户斜洒在墙角的黑白足球上，光斑微微晃动。',
      speaker: 'miss_white',
      line: 'Good morning, class!',
      props: '黑白足球静置在墙角地板上。',
      characters: []
    }
  ]
};
assert.deepEqual(validateOutput(voiceoverInput, voiceoverOut), []);

// 台词和手势共用一条时段，按字词数校验，无固定的短句时长下限。
for (const [line, seconds] of [
  ['Hooray!', 0.5],
  ['“大家，早上好！”', 1.25],
  ["He's tall and strong.", 2],
  ['请看 well-known 单词。', 1.5],
  ['大家读 “It’s a book.”', 2.25],
]) {
  const timedInput = structuredClone(voiceoverInput);
  timedInput.scene.locked_dialogue[0].line = line;
  const timedOut = structuredClone(voiceoverOut);
  const [unit] = timedOut.action_sequence;
  unit.action = '老师抬手示意，学生同步点头。';
  unit.characters = timedInput.scene.characters;
  unit.line = line;
  unit.end_seconds = seconds;
  assert.deepEqual(validateOutput(timedInput, timedOut), [], line);
  unit.end_seconds -= 0.125;
  assert.ok(validateOutput(timedInput, timedOut).some(e => e.includes(`台词需至少 ${seconds} 秒`)), line);
}

// speaker 与 line 缺一被拦截
const missingLine = structuredClone(ready);
missingLine.action_sequence[0].line = '';
assert.ok(validateOutput(input, missingLine).some(e => e.includes('line 为空')));

const missingSpeaker = structuredClone(ready);
missingSpeaker.action_sequence[0].speaker = '';
assert.ok(validateOutput(input, missingSpeaker).some(e => e.includes('speaker 为空')));

// locked_dialogue 被删改或乱序被拦截
const alteredDialogue = structuredClone(ready);
alteredDialogue.action_sequence[0].line = 'Are you ready?';
assert.ok(validateOutput(input, alteredDialogue).some(e => e.includes('locked_dialogue')));

const swappedDialogue = structuredClone(ready);
swappedDialogue.action_sequence[0].speaker = 'boy_black';
swappedDialogue.action_sequence[0].line = 'Got it!';
swappedDialogue.action_sequence[2].speaker = 'boy_brown';
swappedDialogue.action_sequence[2].line = 'Ready?';
assert.ok(validateOutput(input, swappedDialogue).some(e => e.includes('locked_dialogue')));

// 7. 其他结构变异拦截
for (const mutate of [
  v => v.scene_id = 'other',
  v => v.action_sequence[0].end_seconds = -1,
  v => v.action_sequence[0].characters[0].id = 'unknown',
  v => v.action_sequence[0].characters[0].appearance = 'changed',
  v => v.action_sequence[0].camera = 'follow',
  v => delete v.action_sequence[0].speaker
]) {
  const bad = structuredClone(ready);
  mutate(bad);
  assert.ok(validateOutput(input, bad).length > 0);
}

// 8. needs_input / 重试修复 / 非法 JSON 处理
const request = { status: 'needs_input', scene_id: input.scene.id, issues: ['交接对象不明确'], action_sequence: [] };
assert.equal((await createActionSequence(input, { complete: async () => request })).status, 'needs_input');

let n = 0, feedbackSeen = false;
const repaired = await createActionSequence(input, {
  complete: async ({ feedback }) => {
    n++;
    if (n === 1) return '{}';
    feedbackSeen = Array.isArray(feedback);
    return ready;
  }
});
assert.equal(repaired.status, 'ready');
assert.equal(n, 2);
assert.ok(feedbackSeen);
const shortVoiceover = structuredClone(voiceoverOut);
shortVoiceover.action_sequence[0].end_seconds = 1;
const retimed = await createActionSequence(voiceoverInput, {
  complete: async ({ feedback }) => {
    if (!feedback) return shortVoiceover;
    assert.ok(feedback.some(e => e.includes('台词需至少 1.5 秒')));
    return voiceoverOut;
  }
});
assert.equal(retimed.status, 'ready');
assert.equal(retimed.attempts.length, 2);
assert.equal((await createActionSequence(input, { complete: async () => '{invalid' })).status, 'invalid_output');

console.log('ALL PASSED: action_sequence_node_v2 新版 System Prompt、7字段契约、严格串行无重叠、空镜画外音、locked_dialogue 保真校验全部通过！');
