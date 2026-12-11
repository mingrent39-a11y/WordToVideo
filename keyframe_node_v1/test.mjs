import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { Agent } from 'undici';
import { createKeyframe, previewKeyframe, compileKeyframePrompt } from './node.mjs';
import { prepareKeyframe } from './prompt.mjs';

const input = JSON.parse(await readFile(new URL('./input.example.json', import.meta.url), 'utf8'));
const rules = JSON.parse(await readFile(new URL('./system_prompt.json', import.meta.url), 'utf8'));

// 直连契约字段（可不依赖 storyboard_shot）
const flat = {
  camera_base_image: 'https://assets.example.test/scene.png',
  visual_style: input.visual_style,
  character_images: {
    boy_brown: {
      id: 'boy_brown',
      appearance: '棕色短发男孩，深绿色运动衫',
      images: ['https://assets.example.test/front.png', 'https://assets.example.test/side.png'],
    },
  },
  shot_id: 'relay-01',
  first_frame: structuredClone(input.first_frame),
};

assert.throws(() => prepareKeyframe({ ...flat, camera_base_image: undefined, scene_image: 'x.png' }), /camera_base_image/);
assert.throws(() => prepareKeyframe({
  ...flat,
  first_frame: { ...flat.first_frame, scene_layout: flat.first_frame.frame_layout },
}), /frame_layout/);

const preview = previewKeyframe(flat);
const expectedKeys = ['purpose', 'reference_roles', 'content', 'characters', 'props'];
const frame = flat.first_frame;
const actorPlacement = {
  character_id: 'boy_brown', anchor_id: null,
  pose: '上身前倾', position: '画面左侧跑道上', occlusion: '',
};
const written = { placements: [actorPlacement], missing: [] };
const reply = value => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAGUlEQVR4nGNkYPjPQApgIUn1qIZRDUNKAwBsIAE94xryDgAAAABJRU5ErkJggg==';
const outputDir = await mkdtemp(join(tmpdir(), 'keyframe-v2-'));
try {
  let calls = [];
  let placementDispatcher;
  const config = {
    outputDir,
    textApiUrl: 'https://writer.example.test/v1/chat/completions',
    apiUrl: 'https://image.example.test/v1/images/generations',
    textModel: 'offline-writer',
    textApiKey: 'writer-test',
    apiKey: 'image-test',
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push(url);
      if (url.includes('writer.example.test')) {
        assert.ok(options.dispatcher instanceof Agent);
        placementDispatcher = options.dispatcher;
        assert.equal(options.headers.Authorization, 'Bearer writer-test');
        const expectedMessages = structuredClone(preview.writer_messages);
        expectedMessages[1].content[0].image_url.url = flat.camera_base_image;
        assert.deepEqual(body.messages, expectedMessages);
        assert.equal(body.messages[0].role, 'system');
        for (const instruction of [rules.role, rules.image_rules, ...rules.writing_rules]) {
          assert.ok(body.messages[0].content.includes(instruction));
        }
        const ctx = JSON.parse(body.messages[1].content[1].text);
        assert.equal(ctx.frame_layout, frame.frame_layout);
        assert.equal(ctx.characters[0].required, true);
        assert.equal(calls.length, 1);
        return reply(written);
      }
      assert.equal(options.dispatcher, placementDispatcher);
      assert.equal(options.headers.Authorization, 'Bearer image-test');
      const fields = JSON.parse(body.prompt);
      assert.deepEqual(Object.keys(fields), expectedKeys);
      assert.equal(fields.purpose, '视频静帧画面');
      assert.match(fields.reference_roles[0].use, /画风锁定/);
      assert.doesNotMatch(fields.reference_roles[0].use, /camera_base_image|visual_style|frame_layout/);
      assert.deepEqual(fields.reference_roles.map(r => r.image_number), [1, 2, 3]);
      assert.deepEqual(fields.reference_roles.map(r => r.subject), ['已架好机位的无人空场地底图', 'boy_brown', 'boy_brown']);
      assert.deepEqual(fields.characters, [{ name: 'boy_brown', pose: actorPlacement.pose, position: actorPlacement.position }]);
      assert.doesNotMatch(fields.content, /跨栏在同一道/);
      assert.deepEqual(fields.props, frame.props);
      assert.deepEqual(body.image, [flat.camera_base_image, ...flat.character_images.boy_brown.images]);
      assert.equal(calls.length, 2);
      return Response.json({ data: [{ b64_json: png }] });
    },
  };

  // GPT Image 2 请求 16:9
  const openaiPreview = previewKeyframe(flat, { model: 'gpt-image-2' });
  assert.equal(openaiPreview.request.size, '1536x864');

  const timeout = mock.method(AbortSignal, 'timeout');
  let result;
  try {
    result = await createKeyframe(flat, config);
    assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[600_000], [600_000]]);
  } finally {
    timeout.mock.restore();
  }
  assert.equal(result.status, 'succeeded', result.issue);
  assert.equal(calls.length, 2);
  assert.equal(result.first_frame_image, result.first_frame.file_path);
  assert.equal((await readFile(result.first_frame_image)).toString('base64'), png);
  assert.match(result.prompt_fields.content, /1 人.*boy_brown/);
  assert.deepEqual(result.placement_plan, { status: 'ready', ...written });

  // 支持 markdown 代码块包裹，以及校验失败后自动带反馈重试修复
  let retryStep = 0;
  const retried = await compileKeyframePrompt(flat, {
    ...config,
    fetchImpl: async () => {
      retryStep++;
      if (retryStep === 1) return reply({ ...written, placements: [] });
      return Response.json({
        choices: [{ message: { content: '```json\n' + JSON.stringify(written) + '\n```' } }],
      });
    },
  });
  assert.equal(retryStep, 2);
  assert.equal(retried.characters[0].name, 'boy_brown');

  for (const invalid of [
    { ...written, placements: [] },
    { placements: null, missing: [] },
    { ...written, placements: [{ ...actorPlacement, character_id: 'unknown' }] },
    { ...written, placements: [{ ...actorPlacement, anchor_id: 'nonexistent' }] },
  ]) {
    calls = [];
    const bad = await createKeyframe(flat, {
      ...config,
      maxTextAttempts: 1,
      fetchImpl: async url => {
        calls.push(url);
        return reply(invalid);
      },
    });
    assert.equal(bad.stage, 'placement');
    assert.deepEqual(calls, [config.textApiUrl]);
  }

  const offscreen = {
    ...flat,
    placement_context: {
      characters: [{ id: 'boy_brown', anchor_id: 'bench' }],
      anchors: [{ id: 'bench', label: '长椅', visible: false }],
    },
  };
  calls = [];
  const cropped = await createKeyframe(offscreen, {
    ...config,
    fetchImpl: async url => { calls.push(url); throw new Error('不应请求网关'); },
  });
  assert.equal(cropped.status, 'needs_reframe');
  assert.deepEqual(cropped.placement_plan.missing, [{
    character_id: 'boy_brown', reason: '长椅在当前裁图外', anchor_id: 'bench', reason_code: 'out_of_frame',
  }]);
  assert.deepEqual(calls, []);

  const noRoom = await createKeyframe(flat, {
    ...config,
    fetchImpl: async url => {
      calls.push(url);
      return reply({ placements: [], missing: [{ character_id: 'boy_brown', reason: '跑道被裁掉' }] });
    },
  });
  assert.equal(noRoom.status, 'needs_reframe');
  assert.deepEqual(calls, [config.textApiUrl]);

  calls = [];
  const wrongSize = await createKeyframe(flat, {
    ...config,
    size: '1536x864',
    verifySize: true,
    fetchImpl: async (url, options) => {
      calls.push(url);
      if (url === config.textApiUrl) {
        if (calls.length === 1) throw new DOMException('request timeout', 'TimeoutError');
        return reply(written);
      }
      assert.equal(JSON.parse(options.body).size, '1536x864');
      return Response.json({ data: [{ b64_json: png }] });
    },
  });
  assert.equal(wrongSize.status, 'succeeded');
  assert.equal(wrongSize.image_size, '16x16');
  assert.equal((await readFile(wrongSize.first_frame_image)).toString('base64'), png);
  assert.deepEqual(calls, [config.textApiUrl, config.textApiUrl, config.apiUrl]);

  let visionCalls = 0;
  const reference = 'https://assets.example.test/previous.png';
  const continuation = await createKeyframe({
    ...flat,
    edit_reference: {
      mode: 'edit', image: reference, continuous: true,
      characters: [{ name: 'boy_brown' }, { name: 'other' }], props: [{ item: '你好贴纸' }],
    },
    placement_on_timeout: written,
  }, {
    ...config,
    fetchImpl: async (url, options) => {
      const request = JSON.parse(options.body);
      if (url === config.textApiUrl) {
        visionCalls++;
        assert.equal(request.messages[1].content[0].image_url.url, flat.camera_base_image);
        throw new DOMException('request timeout', 'TimeoutError');
      }
      assert.equal(request.image[0], reference);
      assert.equal(request.image[1], flat.camera_base_image);
      const fields = JSON.parse(request.prompt);
      assert.match(fields.content, /移除已经出画的主体：other。/);
      assert.match(fields.reference_roles[0].use, /小字贴必须沿用其有无/);
      return Response.json({ data: [{ b64_json: png }] });
    },
  });
  assert.equal(visionCalls, 2);
  assert.equal(continuation.status, 'succeeded', continuation.issue);
  assert.equal(continuation.placement_plan.source, 'reviewed_timeout_fallback');

  const anchored = await compileKeyframePrompt({
    ...flat,
    placement_context: {
      characters: [{ id: 'boy_brown', anchor_id: 'bench' }],
      anchors: [{ id: 'bench', label: '长椅', visible: true, center: [0.3, 0.6] }],
    },
  }, {
    ...config,
    fetchImpl: async () => { throw new DOMException('request timeout', 'TimeoutError'); },
  });
  assert.match(anchored.characters[0].position, /距画面左侧约 30%/);

  const editInstructions = '加入一个 z_extra，并把两位乘客换成相同外貌';
  const priorShot = 'https://assets.example.test/previous-shot.png';
  const repairedIdentity = await createKeyframe({
    ...flat,
    edit_reference: { mode: 'repair', image: reference, instructions: editInstructions },
    continuity_reference: { shot_id: 'previous-shot', image: priorShot },
    character_images: { ...flat.character_images, traveler: 'https://assets.example.test/traveler.png' },
    placement_context: {
      characters: [{ id: 'traveler', state: '坐在右边原位', anchor_id: 'right_chair', required: true }],
      anchors: [{ id: 'right_chair', label: '右侧座椅', center: [0.71, 0.68], visible: true, exclusive: true }],
    },
  }, {
    ...config,
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      if (url === config.textApiUrl) {
        const context = JSON.parse(body.messages[1].content[1].text);
        assert.equal(context.edit_instructions, editInstructions);
        return reply({ missing: [], placements: [...written.placements, {
          character_id: 'traveler', anchor_id: 'right_chair', pose: '坐着', position: '原有座位', occlusion: '',
        }] });
      }
      assert.equal(body.image[4], 'https://assets.example.test/traveler.png');
      assert.equal(body.image.at(-1), priorShot);
      const fields = JSON.parse(body.prompt);
      assert.match(fields.content, /traveler 对应 图5/);
      assert.match(fields.reference_roles.at(-1).use, /连续场景的状态基准/);
      assert.doesNotMatch(fields.content, /z_extra|相同外貌/);
      assert.match(fields.characters.find(person => person.name === 'traveler').position, /71%/);
      return Response.json({ data: [{ b64_json: png }] });
    },
  });
  assert.equal(repairedIdentity.status, 'succeeded', repairedIdentity.issue);

  let reviewCalls = 0;
  const checked = await createKeyframe({
    ...flat,
    placement_context: { props: [
      { item: '借阅卡', appearance: '橙色纸卡', state: '平放在长椅旁的桌上' },
      { item: '帆布袋', appearance: '浅色帆布袋', state: '挂在画幅外的门边' },
    ] },
  }, {
    ...config, reviewImage: true,
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      if (url === config.apiUrl) {
        const props = JSON.parse(body.prompt).props;
        assert.ok(props.some(prop => prop.item === '借阅卡'));
        assert.ok(!props.some(prop => prop.item === '帆布袋'));
        return Response.json({ data: [{ b64_json: png }] });
      }
      reviewCalls++;
      assert.equal(reviewCalls, 1);
      return reply({ ...written, prop_visibility: [
        { item: '借阅卡', visible: true }, { item: '帆布袋', visible: false },
      ] });
    },
  });
  assert.equal(checked.status, 'succeeded');
  assert.equal(reviewCalls, 1);
  assert.equal((await readFile(checked.first_frame_image)).toString('base64'), png);

  const empty = {
    camera_base_image: flat.camera_base_image,
    visual_style: flat.visual_style,
    character_images: {},
    first_frame: { frame_layout: '', characters: [], props: [] },
  };
  const emptyWritten = { placements: [], missing: [] };
  const emptyFields = await compileKeyframePrompt(empty, {
    ...config,
    fetchImpl: async () => reply(emptyWritten),
  });
  assert.equal(emptyFields.reference_roles.length, 1);
  assert.deepEqual(emptyFields.characters, []);
  assert.deepEqual(emptyFields.props, []);

  // storyboard_shot 包装仍可用
  const wrapped = await compileKeyframePrompt({
    camera_base_image: flat.camera_base_image,
    visual_style: flat.visual_style,
    character_images: { boy_brown: flat.character_images.boy_brown.images },
    storyboard_shot: input.storyboard_shot,
  }, {
    ...config,
    fetchImpl: async () => reply(written),
  });
  assert.equal(wrapped.characters[0].name, 'boy_brown');
} finally {
  await rm(outputDir, { recursive: true, force: true });
}

console.log('通过：底图发给视觉模型、摆位校验、五字段生图、空镜与包装输入。');
