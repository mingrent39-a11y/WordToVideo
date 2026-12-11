import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildActionInputs, createScript } from './node.mjs';
import { validateInput as validateActionInput } from '../action_sequence_node_v2/node.mjs';

const example = async name => JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'));
const input = await example('./input.example.json');
const expected = await example('./output.example.json');
const plans = expected.scenes.map(({ id, location, characters, locked_dialogue, target_duration_range }, index) => ({
  id,
  location,
  characters,
  opening_state: index === 0 ? '上午，Noah 在教室门内藏着画纸，Amy 在门外。' : '第二天，Noah 带着昨天的猫画与 Amy 站在展示墙边。',
  events: index === 0 ? ['Noah 给出提示，门外的 Amy 猜出画的是猫，Noah 翻画确认并拿在手里。'] : ['两人合作将昨天的猫画用胶带贴上教室墙壁。'],
  locked_dialogue,
  closing_state: index === 0 ? '猫画翻开确认后仍在 Noah 手中。' : '猫画稳稳贴在展示墙上。',
  target_duration_range,
}));

function replies(...values) {
  const calls = [];
  return {
    calls,
    async complete(request) {
      calls.push(request);
      assert.ok(values.length, '意外的额外模型调用');
      const value = values.shift();
      if (value instanceof Error) throw value;
      return typeof value === 'string' ? value : JSON.stringify(value);
    },
  };
}

test('标准 script_input 两场戏规划与扩写，并直连 Action v2 输入校验通过', async () => {
  const model = replies({ scene_plan: plans }, ...expected.scenes);
  const result = await createScript(input, model);
  assert.deepEqual(result, expected);
  const [planCall, first, second] = model.calls;
  assert.deepEqual(planCall.input, input);
  assert.match(planCall.system, /分场剧本规划编剧/);
  assert.match(first.system, /分场剧本扩写编剧/);
  assert.equal(first.system, second.system);
  assert.equal(first.input.previous_scene, null);
  assert.deepEqual(first.input.next_plan, plans[1]);
  assert.deepEqual(second.input.previous_scene, expected.scenes[0]);
  assert.deepEqual(second.input.previous_plan, plans[0]);
  assert.equal(second.input.next_plan, null);

  const downstream = buildActionInputs(result);
  assert.equal(downstream.length, 2);
  for (const actionInput of downstream) {
    assert.deepEqual(validateActionInput(actionInput), []);
  }
  assert.deepEqual(downstream[0].scene.location, { id: 'classroom', name: '小学教室' });
  assert.deepEqual(downstream[0].scene.locked_dialogue, input.locked_dialogue);
  assert.deepEqual(downstream[0].scene.target_duration_range, { min_sec: 22, max_sec: 34 });
  assert.equal(downstream[0].scene.props[0].id, 'cat_drawing');
});

test('漏分或篡改输入 locked_dialogue 时拦截拆场并重试修复', async () => {
  const missingLine = structuredClone(plans);
  missingLine[0].locked_dialogue = [missingLine[0].locked_dialogue[0]];
  const model = replies({ scene_plan: missingLine }, { scene_plan: plans }, ...expected.scenes);
  await createScript(input, model);
  assert.match(model.calls[1].feedback, /locked_dialogue 总数/);
  assert.equal(model.calls.length, 4);
});

test('擅自改写角色外观或塞入群演（如 classmates）时拦截拆场', async () => {
  const withExtras = structuredClone(plans);
  withExtras[0].characters.push({ id: 'classmates', appearance: '同学们' });
  const model = replies({ scene_plan: withExtras }, { scene_plan: plans }, ...expected.scenes);
  await createScript(input, model);
  assert.match(model.calls[1].feedback, /不在输入的 characters 列表中/);
});

test('擅自篡改地点 ID 时拦截拆场', async () => {
  const wrongLoc = structuredClone(plans);
  wrongLoc[0].location = { id: 'hallway', name: '走廊' };
  const model = replies({ scene_plan: wrongLoc }, { scene_plan: plans }, ...expected.scenes);
  await createScript(input, model);
  assert.match(model.calls[1].feedback, /location\.id/);
});

test('扩写遗漏锁定台词时仅重试当前场，后场接到修正后的正文', async () => {
  const bad = { ...expected.scenes[0], script: '两人猜谜。' };
  const model = replies({ scene_plan: plans }, bad, expected.scenes[0], expected.scenes[1]);
  const result = await createScript(input, model);
  assert.deepEqual(result, expected);
  assert.match(model.calls[2].feedback, /台词/);
  assert.deepEqual(JSON.parse(model.calls[2].previous), bad);
  assert.deepEqual(model.calls[3].input.previous_scene, expected.scenes[0]);
});

test('相邻两场同地点且时间连续（伪分场）时触发校验反馈并重试合并', async () => {
  const badPlans = structuredClone(plans);
  badPlans[1].opening_state = '紧接上一场，两人在教室墙边贴画。';
  const model = replies({ scene_plan: badPlans }, { scene_plan: plans }, ...expected.scenes);
  const result = await createScript(input, model);
  assert.deepEqual(result, expected);
  assert.match(model.calls[1].feedback, /地点相同且时间连续.*合并为同一场/);
  assert.equal(model.calls.length, 4);
});

test('同一道具跨场外观不一致时拦截扩写并重试', async () => {
  const badPropScene = structuredClone(expected.scenes[1]);
  badPropScene.props[0].appearance = '变成蓝色大狗画';
  const model = replies({ scene_plan: plans }, expected.scenes[0], badPropScene, expected.scenes[1]);
  const result = await createScript(input, model);
  assert.deepEqual(result, expected);
  assert.match(model.calls[3].feedback, /道具 cat_drawing 名称或外观与前场不一致/);
});

test('向后兼容轻量模式（仅传 script_outline）与无人空镜场', async () => {
  const opening = '黄昏，操场空无一人。';
  const plan = {
    id: 'scene_001',
    location: { id: 'track', name: '操场' },
    characters: [],
    opening_state: opening,
    events: ['天色渐暗。'],
    locked_dialogue: [],
    closing_state: '夜色笼罩跑道。',
  };
  const scene = {
    id: plan.id,
    location: plan.location,
    script: opening + '光线渐暗。',
    spatial_context: '',
    characters: [],
    props: [],
    locked_dialogue: [],
  };
  const result = await createScript({ script_outline: scene.script }, replies({ scene_plan: [plan] }, scene));
  const actionInputs = buildActionInputs(result);
  assert.equal(actionInputs[0].scene.spatial_context, '操场');
  assert.deepEqual(validateActionInput(actionInputs[0]), []);
});

test('持续输入无效或网关失败时停止，已完成的场次可独立取得', async () => {
  const model = replies({ scene_plan: plans }, expected.scenes[0], 'broken', '{}');
  const saved = [];
  await assert.rejects(createScript(input, model, { onScene: scene => saved.push(scene) }), /scene_002 输出未通过校验/);
  assert.deepEqual(saved, [expected.scenes[0]]);
  const failed = replies(new Error('HTTP 403'));
  await assert.rejects(createScript(input, failed), /全剧拆场 调用失败.*403/);
  assert.equal(failed.calls.length, 1);
  const empty = replies();
  await assert.rejects(createScript({ script_outline: ' ' }, empty), /非空文本/);
  assert.equal(empty.calls.length, 0);
});
