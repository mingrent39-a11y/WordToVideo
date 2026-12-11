import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createStoryboard, buildStoryboardInput } from './node.mjs';
import { createActionSequence } from '../action_sequence_node_v2/node.mjs';

const input = JSON.parse(await readFile(new URL('./input.example.json', import.meta.url), 'utf8'));
const sample = JSON.parse(await readFile(new URL('./output.example.json', import.meta.url), 'utf8'));
const response = { status: 'ready', issues: [], ...sample };
const model = x => ({ complete: async () => x });

// 1. System prompt 组装检查（包含精简后的导演工艺手册，剥离 frontmatter，瘦身无冗余）
let capturedSystem = '';
await createStoryboard(input, { complete: async ({ system }) => { capturedSystem = system; return response; } });
assert.ok(capturedSystem.includes('【三、衔接方式 transition_to_next 硬判据】'));
assert.ok(capturedSystem.includes('## 1. 合镜、切镜与长单镜节奏（一致性优先）'));
assert.ok(capturedSystem.includes('## 3. 运镜设计与衔接'));
assert.ok(!capturedSystem.includes('description: 导演分镜工艺手册'));
assert.ok(capturedSystem.includes('camera_change 描述上一镜→本镜，transition_to_next 描述本镜→下一镜'));
assert.ok(!capturedSystem.includes('标 continuous 的镜头严禁使用 "new_setup"'));
assert.ok(capturedSystem.length < 8500, `System prompt 预期控制在 8.5KB 内，当前 ${capturedSystem.length}`);

// 2. 基础输入校验与非法输入不调模型
let calls = 0;
const badInput = structuredClone(input); badInput.action_sequence = [];
assert.equal((await createStoryboard(badInput, { complete: async () => { calls++; } })).status, 'invalid_input');
assert.equal(calls, 0);
assert.equal((await createStoryboard(input, model(JSON.stringify(response)))).status, 'ready');

// The model can return timing alone. Rebuild the exact downstream text from the source.
const timingOnly = structuredClone(response);
for (const { shot_spec: { shot } } of timingOnly.shots) {
  shot.action_sequence = shot.action_sequence.map(({ start_seconds, end_seconds }) => ({
    start_seconds, end_seconds,
  }));
  shot.characters = shot.characters.map(({ id }) => ({ id }));
}
const truncated = '{"status":"ready","issues":[],"shots":[';
const restored = await createStoryboard(input, {
  async complete({ feedback, previous, includeResponseMetadata }) {
    assert.equal(includeResponseMetadata, true);
    if (!feedback) return { content: truncated, responseMetadata: { finishReason: 'length' } };
    assert.ok(feedback.some(item => item.includes('达到输出长度上限')));
    assert.equal(previous, undefined);
    return {
      content: '分镜规划如下：\n```json\n' + JSON.stringify(timingOnly) + '\n```',
      responseMetadata: { finishReason: 'stop' },
    };
  },
});
assert.equal(restored.status, 'ready');
assert.deepEqual(restored.shots, response.shots);
assert.equal(restored.attempts[0].finish_reason, 'length');
assert.equal(restored.attempts[0].response_chars, truncated.length);
assert.equal(restored.attempts[1].finish_reason, 'stop');

const trailingComma = structuredClone(timingOnly);
trailingComma.shots[0].first_frame.frame_layout += ' 字卡原文为「,}」和「,]」。';
const wrapped = '```json\n' + JSON.stringify(trailingComma).replace(/\]}$/, ',],}') + '\n```';
const parsed = await createStoryboard(input, model(wrapped), { maxAttempts: 1 });
assert.equal(parsed.status, 'ready');
assert.equal(parsed.shots[0].first_frame.frame_layout, trailingComma.shots[0].first_frame.frame_layout);

// 3. 输入 speaker/line 必须成对出现
const badDialogue = structuredClone(input);
badDialogue.action_sequence[0].line = '';
assert.equal((await createStoryboard(badDialogue, { complete: async () => { throw Error('不应调用'); } })).status, 'invalid_input');

// 4. opening_camera 必填且 location_id 对齐
const noCamera = structuredClone(response);
delete noCamera.shots[0].opening_camera;
const cameraCheck = await createStoryboard(input, model(noCamera), { maxAttempts: 1 });
assert.equal(cameraCheck.status, 'invalid_output');
assert.ok(cameraCheck.issues.some(issue => issue.includes('opening_camera')));

const wrongLoc = structuredClone(response);
wrongLoc.shots[0].opening_camera.location_id = 'other_location';
const locCheck = await createStoryboard(input, model(wrongLoc), { maxAttempts: 1 });
assert.equal(locCheck.status, 'invalid_output');
assert.ok(locCheck.issues.some(issue => issue.includes('location_id')));

// 5. scene_views_by_location：剥离 image 传给 LLM，并按 location_id 校验主/辅参考图
const gallery = [
  { id: 'track-stands', angle: '从看台侧斜拍跑道', image: 'stand.png', adjacent_view_ids: ['track-start', 'track-finish'] },
  { id: 'track-start', angle: '从起跑处向前平视', image: 'start.png' },
  { id: 'track-finish', angle: '从终点向起跑处拍', image: 'finish.png' },
  { id: 'track-infield', angle: '从内场朝看台拍', image: 'field.png' }
];
const galleryInput = { ...input, scene_views_by_location: { school_track: gallery } };
const chosen = structuredClone(response);
Object.assign(chosen.shots[0].opening_camera, {
  reference_view_id: 'track-stands',
  support_view_id: 'track-start',
  support_view_detail: '起跑端跑道标线'
});
let receivedViewsByLoc;
const withGallery = await createStoryboard(galleryInput, {
  complete: async ({ input: sent }) => {
    receivedViewsByLoc = sent.scene_views_by_location;
    return chosen;
  }
}, { maxAttempts: 1 });
assert.equal(withGallery.status, 'ready');
assert.deepEqual(receivedViewsByLoc.school_track, gallery.map(({ image, ...view }) => view));

const absentPrimary = await createStoryboard(galleryInput, model(response), { maxAttempts: 1 });
assert.equal(absentPrimary.status, 'invalid_output');
assert.ok(absentPrimary.issues.some(issue => issue.includes('reference_view_id')));

chosen.shots[0].opening_camera.support_view_id = 'track-infield';
const wrongNeighbor = await createStoryboard(galleryInput, model(chosen), { maxAttempts: 1 });
assert.equal(wrongNeighbor.status, 'invalid_output');
assert.ok(wrongNeighbor.issues.some(issue => issue.includes('adjacent_view_ids')));

// 6. 新契约核心校验：frame_layout / 禁用旧字段 / shot_id / transition_to_next / 禁止 music
const legacyFrame = structuredClone(response);
legacyFrame.shots[0].first_frame.scene_layout = legacyFrame.shots[0].first_frame.frame_layout;
delete legacyFrame.shots[0].first_frame.frame_layout;
const legacyFrameRes = await createStoryboard(input, model(legacyFrame), { maxAttempts: 1 });
assert.equal(legacyFrameRes.status, 'invalid_output');
assert.ok(legacyFrameRes.issues.some(x => x.includes('frame_layout')));

const withLastFrame = structuredClone(response);
withLastFrame.shots[0].last_frame = {};
assert.equal((await createStoryboard(input, model(withLastFrame), { maxAttempts: 1 })).status, 'invalid_output');

const withMusic = structuredClone(response);
withMusic.shots[0].shot_spec.music = false;
assert.equal((await createStoryboard(input, model(withMusic), { maxAttempts: 1 })).status, 'invalid_output');

const badTransition = structuredClone(response);
badTransition.shots[0].transition_to_next = 'continuous';
const badTransRes = await createStoryboard(input, model(badTransition), { maxAttempts: 1 });
assert.equal(badTransRes.status, 'invalid_output');
assert.ok(badTransRes.issues.some(x => x.includes('scene_end')));

const missingShotId = structuredClone(response);
delete missingShotId.shots[0].shot_id;
assert.equal((await createStoryboard(input, model(missingShotId), { maxAttempts: 1 })).status, 'invalid_output');

// 7. 空镜 characters: [] + 画外音 speaker 不在入画角色表中
const emptyWithVoiceoverInput = {
  script_outline: '教室阳光照在角落足球上，画外传来老师介绍声。',
  scene_script: '镜头特写教室角落的足球，Miss White 画外音介绍。',
  location: { id: 'classroom', name: '教室' },
  action_sequence: [
    {
      start_seconds: 0,
      end_seconds: 3,
      action: '教室角落里的足球在阳光下微微反光',
      speaker: 'miss_white',
      line: 'Look at the football.',
      props: '足球静置在角落',
      characters: []
    }
  ]
};
const emptyWithVoiceoverOutput = {
  status: 'ready',
  issues: [],
  shots: [
    {
      shot_id: 's1_sh01',
      source_action_indices: [0],
      grouping_reason: '纯道具空镜配合老师画外音引入主题。',
      transition_to_next: 'scene_end',
      opening_camera: {
        location_id: 'classroom',
        position: { x: 6.5, y: 2.2, z: 1.0 },
        yaw_deg: 90,
        pitch_deg: 0,
        fov_deg: 18,
        angle: '低角度平视教室墙角地面',
        shot_size: '特写',
        composition: '教室角落空地居中，阳光斜洒在地板上'
      },
      first_frame: {
        frame_layout: '一只黑白足球静置在画面中央偏右的墙角地面上',
        characters: [],
        props: [{ item: '足球', appearance: '黑白足球', state: '静置在墙角地板上' }]
      },
      shot_spec: {
        scene_layout: '教室墙角地面，阳光斜洒，一只黑白足球静置在画面中央偏右',
        camera_movement: '固定机位，稳定特写拍摄',
        shot: {
          duration_seconds: 3,
          characters: [],
          action_sequence: [
            { start_seconds: 0, end_seconds: 3, action: '教室角落里的足球在阳光下微微反光', speaker: 'miss_white', line: 'Look at the football.', props: '足球静置在角落' }
          ],
          continuity_locks: ['足球保持静止位置与外观不变', '全程一镜到底，无切镜']
        }
      }
    }
  ]
};
assert.equal((await createStoryboard(emptyWithVoiceoverInput, model(emptyWithVoiceoverOutput), { maxAttempts: 1 })).status, 'ready');

// 8. needs_input / JSON 错误 / 篡改 action 或 line / 并发与时间顺序 / 重试修复
assert.equal((await createStoryboard(input, model({ status: 'needs_input', issues: ['缺少场景布局'], shots: [] }))).status, 'needs_input');
assert.equal((await createStoryboard(input, model('not json'))).status, 'invalid_output');

const changed = structuredClone(response);
changed.shots[0].shot_spec.shot.action_sequence[0].action = '变更后的动作';
assert.equal((await createStoryboard(input, model(changed), { maxAttempts: 1 })).status, 'invalid_output');

const changedLine = structuredClone(response);
changedLine.shots[0].shot_spec.shot.action_sequence[0].line = 'Run!';
assert.equal((await createStoryboard(input, model(changedLine), { maxAttempts: 1 })).status, 'invalid_output');

const missing = structuredClone(response);
missing.shots[0].source_action_indices.pop();
missing.shots[0].shot_spec.shot.action_sequence.pop();
assert.equal((await createStoryboard(input, model(missing), { maxAttempts: 1 })).status, 'invalid_output');

const overlappingInput = structuredClone(input); overlappingInput.action_sequence[1].start_seconds = 1;
const overlapInputRes = await createStoryboard(overlappingInput, { complete: async () => { throw Error('不应调用'); } });
assert.equal(overlapInputRes.status, 'invalid_input');
assert.ok(overlapInputRes.issues.some(x => x.includes('重叠')));

const overlappingOutput = structuredClone(response);
overlappingOutput.shots[0].shot_spec.shot.action_sequence[1].start_seconds = 1.5;
assert.equal((await createStoryboard(input, model(overlappingOutput), { maxAttempts: 1 })).status, 'invalid_output');

const reversed = structuredClone(response);
reversed.shots[0].shot_spec.shot.action_sequence[0].start_seconds = 3;
reversed.shots[0].shot_spec.shot.action_sequence[0].end_seconds = 4;
assert.equal((await createStoryboard(input, model(reversed), { maxAttempts: 1 })).status, 'invalid_output');

assert.equal((await createStoryboard(input, { complete: async () => { throw Error('模拟故障'); } })).status, 'failed');

let retryCount = 0, feedbackSeen;
const repaired = await createStoryboard(input, {
  complete: async ({ feedback, previous }) => {
    retryCount++;
    if (retryCount === 1) return JSON.stringify(changed);
    assert.deepEqual(JSON.parse(previous), changed);
    feedbackSeen = feedback;
    return JSON.stringify(response);
  }
});
assert.equal(repaired.status, 'ready');
assert.equal(retryCount, 2);
assert.equal(repaired.attempts[0].status, 'invalid_output');
assert.ok(feedbackSeen.some(x => x.includes('不一致')));

let stopped = 0;
const limit = await createStoryboard(input, { complete: async () => { stopped++; return 'bad'; } }, { maxAttempts: 3 });
assert.equal(limit.status, 'invalid_output');
assert.equal(stopped, 3);

let needCalls = 0;
await createStoryboard(input, { complete: async () => { needCalls++; return { status: 'needs_input', issues: ['补充布局'], shots: [] }; } });
assert.equal(needCalls, 1);
assert.equal((await createStoryboard(input, model(response), { maxAttempts: 4 })).status, 'invalid_input');

// 9. 对象人物接口校验
for (const characters of [['boy_brown'], [null], [{ id: 'boy_brown' }], [{ id: 'boy_brown', appearance: 7 }], [{ id: 'boy_brown', appearance: '棕发男孩', extra: true }]]) {
  const bad = structuredClone(input);
  bad.action_sequence[0].characters = characters;
  assert.equal((await createStoryboard(bad, { complete: async () => { throw Error('不应调用'); } })).status, 'invalid_input');
}
const conflicting = structuredClone(input);
conflicting.action_sequence[1].characters[0].appearance = '另一套衣服';
assert.equal((await createStoryboard(conflicting, model(response))).status, 'invalid_input');
const duplicate = structuredClone(input);
duplicate.action_sequence[0].characters.push({ ...duplicate.action_sequence[0].characters[0] });
assert.equal((await createStoryboard(duplicate, model(response))).status, 'invalid_input');

for (const change of [
  out => out.shots[0].shot_spec.shot.characters[0].appearance = '凭空添加的服装',
  out => out.shots[0].shot_spec.shot.characters[0].id = 'unknown',
  out => out.shots[0].shot_spec.shot.characters.push({ id: 'extra', appearance: '额外人物' })
]) {
  const bad = structuredClone(response); change(bad);
  assert.equal((await createStoryboard(input, model(bad), { maxAttempts: 1 })).status, 'invalid_output');
}
const unknownAppearance = structuredClone(input);
for (const a of unknownAppearance.action_sequence) a.characters[0].appearance = '';
assert.equal((await createStoryboard(unknownAppearance, model({ status: 'needs_input', issues: ['请补充 boy_brown 外观'], shots: [] }))).status, 'needs_input');
assert.equal((await createStoryboard(unknownAppearance, model(response), { maxAttempts: 1 })).status, 'invalid_output');

// 10. 使用真实上游接口与示例，经组装函数直连分镜（Action v2 已升级为 7 字段无重叠）
const actionInput = JSON.parse(await readFile(new URL('../action_sequence_node_v2/input.example.json', import.meta.url), 'utf8'));
const actionSample = JSON.parse(await readFile(new URL('../action_sequence_node_v2/output.example.json', import.meta.url), 'utf8'));
const actionResult = await createActionSequence(actionInput, model(actionSample));
assert.equal(actionResult.status, 'ready');
const joined = buildStoryboardInput(actionInput, actionResult);
assert.equal(joined.script_outline, actionInput.script_outline);
assert.equal(joined.scene_script, actionInput.scene.script);
assert.equal(joined.spatial_context, actionInput.scene.spatial_context);
assert.equal(joined.scene_id, actionResult.scene_id);
assert.deepEqual(joined.location, actionInput.scene.location);
assert.equal(joined.action_sequence[0].speaker, 'boy_brown');
assert.equal(joined.action_sequence[0].line, 'Ready?');

const before = structuredClone(actionResult);
const openingCamera = {
  location_id: 'school_track',
  position: { x: 4.0, y: 1.2, z: 1.5 },
  yaw_deg: 90,
  pitch_deg: 0,
  fov_deg: 62,
  angle: '机位在跑道侧面，平视交接区域',
  shot_size: '全景',
  composition: '交接区域位于画面中央，画面两侧留出跑动空间'
};
const firstFrame = {
  frame_layout: '棕发男孩在画左助跑，跨栏居中，黑发男孩在画右等待',
  characters: [
    { id: 'boy_brown', state: '在画左跑道手持接力棒起跑' },
    { id: 'boy_black', state: '在画右跑道半侧身回头等待接棒' }
  ],
  props: [{ item: '接力棒', appearance: '', state: '由棕发男孩握在右手' }]
};
const spec = {
  scene_layout: joined.spatial_context,
  camera_movement: '固定机位，连续拍摄，无切镜',
  shot: {
    duration_seconds: 8,
    characters: actionInput.scene.characters,
    action_sequence: joined.action_sequence.map(({ characters, ...a }, idx) =>
      idx === joined.action_sequence.length - 1 ? { ...a, end_seconds: 8 } : a
    ),
    continuity_locks: ['人物身份和衣着保持一致', '接力棒按动作完成交接', '连续拍摄，无切镜']
  }
};
const integrated = await createStoryboard(joined, {
  complete: async ({ input: seen }) => {
    assert.deepEqual(seen, joined);
    return {
      status: 'ready',
      issues: [],
      shots: [{
        shot_id: 's1_sh01',
        source_action_indices: [0, 1, 2],
        grouping_reason: '两人接力动作在同一场景连续发生，镜头覆盖跨栏和交接。',
        transition_to_next: 'scene_end',
        opening_camera: openingCamera,
        first_frame: firstFrame,
        shot_spec: spec
      }]
    };
  }
});
assert.equal(integrated.status, 'ready');
assert.deepEqual(actionResult, before);
joined.action_sequence[0].characters[0].appearance = '仅修改副本';
assert.deepEqual(actionResult, before);

assert.throws(() => buildStoryboardInput(actionInput, { ...actionResult, scene_id: 'other' }), /scene_id/);
assert.throws(() => buildStoryboardInput(actionInput, { ...actionResult, status: 'needs_input' }), /ready/);
assert.throws(() => buildStoryboardInput({ ...actionInput, script_outline: '' }, actionResult), /script_outline/);
assert.throws(() => buildStoryboardInput({ ...actionInput, scene: { ...actionInput.scene, script: '' } }, actionResult), /scene_script/);

const constrained = buildStoryboardInput(actionInput, actionResult, { min_duration_seconds: 4, max_duration_seconds: 5 });
assert.deepEqual(constrained.shot_constraints, { min_duration_seconds: 4, max_duration_seconds: 5 });
const constraintResult = await createStoryboard(constrained, model({
  status: 'ready',
  issues: [],
  shots: [{
    shot_id: 's1_sh01',
    source_action_indices: [0, 1, 2],
    grouping_reason: '合并动作',
    transition_to_next: 'scene_end',
    opening_camera: openingCamera,
    first_frame: firstFrame,
    shot_spec: spec
  }]
}), { maxAttempts: 1 });
assert.equal(constraintResult.status, 'invalid_output');
assert.ok(constraintResult.issues.some(x => x.includes('最大时长')));

const invalidBounds = { ...input, shot_constraints: { min_duration_seconds: 8, max_duration_seconds: 4 } };
assert.equal((await createStoryboard(invalidBounds, model(response))).status, 'invalid_input');

const badReason = structuredClone(response); delete badReason.shots[0].grouping_reason;
assert.equal((await createStoryboard(input, model(badReason), { maxAttempts: 1 })).status, 'invalid_output');

const fractional = structuredClone(response);
fractional.shots[0].shot_spec.shot.duration_seconds = 6.5;
fractional.shots[0].shot_spec.shot.action_sequence[2].end_seconds = 6.5;
assert.equal((await createStoryboard(input, model(fractional), { maxAttempts: 1 })).status, 'ready');

// 11. 多镜头拆分 + continuous / cut 衔接与镜头内时间归零
const split = structuredClone(response);
const first = split.shots[0];
const second = structuredClone(first);
first.shot_id = 's1_sh01';
first.source_action_indices = [0, 1];
first.shot_spec.shot.action_sequence = first.shot_spec.shot.action_sequence.slice(0, 2);
first.shot_spec.shot.duration_seconds = 4;
first.grouping_reason = '跑近呐喊和跨越围绕同一跨栏动作连续发生。';
first.transition_to_next = 'continuous';

second.shot_id = 's1_sh02';
second.source_action_indices = [2];
second.shot_spec.shot.action_sequence = [{ ...second.shot_spec.shot.action_sequence[2], start_seconds: 0, end_seconds: 2 }];
second.shot_spec.shot.duration_seconds = 2;
second.grouping_reason = '接续跨栏后的跑动，平滑承接上一镜运镜终点。';
second.transition_to_next = 'scene_end';
split.shots.push(second);
const cappedInput = { ...input, shot_constraints: { max_duration_seconds: 15 } };
assert.equal((await createStoryboard(cappedInput, model(split), { maxAttempts: 1 })).status, 'ready');
for (const [duration, expectedStatus] of [[3.5, 'ready'], [15, 'ready'], [15.5, 'invalid_output']]) {
  const candidate = structuredClone(split);
  candidate.shots[1].shot_spec.shot.duration_seconds = duration;
  candidate.shots[1].shot_spec.shot.action_sequence[0].end_seconds = duration;
  const timed = await createStoryboard(cappedInput, model(candidate), { maxAttempts: 1 });
  assert.equal(timed.status, expectedStatus);
  if (duration > 15) assert.ok(timed.issues.some(issue => issue.includes('最大时长 15 秒')));
}

// 非最后镜不能标 scene_end
const badMiddleTransition = structuredClone(split);
badMiddleTransition.shots[0].transition_to_next = 'scene_end';
assert.equal((await createStoryboard(input, model(badMiddleTransition), { maxAttempts: 1 })).status, 'invalid_output');

// continuous 跨参考视角被防呆拦截，改为 cut 则通过
const crossViewSplit = structuredClone(split);
crossViewSplit.shots[0].opening_camera.reference_view_id = 'track-stands';
crossViewSplit.shots[1].opening_camera.reference_view_id = 'track-infield';
const crossViewRes = await createStoryboard(galleryInput, model(crossViewSplit), { maxAttempts: 1 });
assert.equal(crossViewRes.status, 'invalid_output');
assert.ok(crossViewRes.issues.some(x => x.includes('reference_view_id') && x.includes('cut')));
crossViewSplit.shots[0].transition_to_next = 'cut';
assert.equal((await createStoryboard(galleryInput, model(crossViewSplit), { maxAttempts: 1 })).status, 'ready');

// shot_id 重复被拦截
const dupShotId = structuredClone(split);
dupShotId.shots[1].shot_id = 's1_sh01';
assert.equal((await createStoryboard(input, model(dupShotId), { maxAttempts: 1 })).status, 'invalid_output');

const repeated = structuredClone(split); repeated.shots[1].source_action_indices = [1];
assert.equal((await createStoryboard(input, model(repeated), { maxAttempts: 1 })).status, 'invalid_output');

// 12. 机位字段和衔接校验
const missingNumeric = structuredClone(response);
delete missingNumeric.shots[0].opening_camera.position;
const missingNumericRes = await createStoryboard(input, model(missingNumeric), { maxAttempts: 1 });
assert.equal(missingNumericRes.status, 'invalid_output');
assert.ok(missingNumericRes.issues.some(x => x.includes('position')), missingNumericRes.issues.join('；'));

const badFov = structuredClone(response);
badFov.shots[0].opening_camera.fov_deg = 18;
assert.equal((await createStoryboard(input, model(badFov), { maxAttempts: 1 })).status, 'invalid_output');

const unknownChange = structuredClone(response);
unknownChange.shots[0].camera_change = 'drone_orbit';
assert.equal((await createStoryboard(input, model(unknownChange), { maxAttempts: 1 })).status, 'invalid_output');

const farContinuous = structuredClone(split);
farContinuous.shots[1].opening_camera.position = { x: 6.5, y: 1.2, z: 2.9 };
const farRes = await createStoryboard(input, model(farContinuous), { maxAttempts: 1 });
assert.equal(farRes.status, 'ready', farRes.issues.join('；'));
assert.equal(farRes.shots[1].opening_camera.position.z, 2.9);

const offscreen = structuredClone(response);
offscreen.shots[0].shot_spec.shot.characters = [];
offscreen.shots[0].first_frame.characters = [];
offscreen.shots[0].first_frame.frame_layout = '跨栏落在画面中央，跑动从画外开始。';
assert.equal((await createStoryboard(input, model(offscreen), { maxAttempts: 1 })).status, 'ready');

const newSetupContinuous = structuredClone(split);
newSetupContinuous.shots[1].camera_change = 'new_setup';
const nsRes = await createStoryboard(input, model(newSetupContinuous), { maxAttempts: 1 });
assert.equal(nsRes.status, 'invalid_output');
assert.ok(nsRes.issues.some(x => x.includes('镜头 1 到镜头 2') && x.includes('下一镜 camera_change')), nsRes.issues.join('；'));

// 切到新机位后连续续演合法：第 2 镜的 new_setup 描述 1→2，continuous 描述 2→3。
const cutThenContinuous = structuredClone(response);
cutThenContinuous.shots = input.action_sequence.map((action, index) => {
  const shot = structuredClone(response.shots[0]);
  shot.shot_id = `s1_sh0${index + 1}`;
  shot.source_action_indices = [index];
  shot.shot_spec.shot.duration_seconds = 2;
  const { characters, ...sourceAction } = action;
  shot.shot_spec.shot.action_sequence = [{ ...sourceAction, start_seconds: 0, end_seconds: 2 }];
  shot.transition_to_next = ['cut', 'continuous', 'scene_end'][index];
  shot.camera_change = ['establish', 'new_setup', 'same_frame_action_only'][index];
  if (index > 0) shot.opening_camera.position.x = 6;
  return shot;
});
const cutThenContinuousRes = await createStoryboard(input, model(cutThenContinuous), { maxAttempts: 1 });
assert.equal(cutThenContinuousRes.status, 'ready', cutThenContinuousRes.issues.join('；'));
assert.equal(cutThenContinuousRes.shots[1].camera_change, 'new_setup');
assert.equal(cutThenContinuousRes.shots[1].transition_to_next, 'continuous');

const contradictoryNext = structuredClone(cutThenContinuous);
contradictoryNext.shots[2].camera_change = 'new_setup';
const contradictoryRes = await createStoryboard(input, model(contradictoryNext), { maxAttempts: 1 });
assert.equal(contradictoryRes.status, 'invalid_output');
assert.ok(contradictoryRes.issues.some(issue => issue.includes('镜头 2 到镜头 3') && issue.includes('下一镜 camera_change')));

const realCut = structuredClone(contradictoryNext);
realCut.shots[1].transition_to_next = 'cut';
realCut.shots[2].opening_camera.position.x = 8;
assert.equal((await createStoryboard(input, model(realCut), { maxAttempts: 1 })).status, 'ready');

let continuityAttempts = 0;
const continuityRetry = await createStoryboard(input, { complete: async ({ feedback }) => {
  continuityAttempts++;
  if (continuityAttempts === 1) return contradictoryNext;
  assert.ok(feedback.some(issue => issue.includes('镜头 2 到镜头 3') && issue.includes('下一镜')));
  return cutThenContinuous;
} });
assert.equal(continuityRetry.status, 'ready');
assert.equal(continuityAttempts, 2);

console.log('ALL PASSED: storyboard_node_v1 新版 System Prompt、严格串行无重叠、7字段透传、transition_to_next、frame_layout、空镜+画外音、scene_views_by_location、数值机位硬校验与 camera_change 一致性全部通过！');
