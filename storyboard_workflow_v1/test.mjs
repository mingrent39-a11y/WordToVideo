import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildRequest as buildSeedanceRequest } from '../seedance生成节点/seedance-node-v1/core.mjs';
import {
  buildArtInput,
  buildDirectionSpec,
  buildScriptInput,
  createOutlineSession,
  renderStoryboardMarkdown,
  runDownstreamPipeline,
  runStoryboardStage,
  stepOutlineTurn,
} from './pipeline.mjs';
import { createChatJsonModel, createWorkflowModels, unwrapJsonFence } from './gateway.mjs';
import { attachVisualResults, cameraFramingRevision, keyframePlacementContext, restoreSavedKeyframes, runArtStage, runCameraStage, runCameraFallbackStage, runKeyframeStage } from './visual-stages.mjs';
import { probeImageDimensions } from '../art_asset_node_v1/crop_grid.mjs';
import { resolveSceneAtlas } from '../scene_atlas_v1/node.mjs';
import { checkSceneViews } from '../storyboard_node_v1/opening-camera.mjs';

const exampleOutlineInput = JSON.parse(
  await readFile(new URL('../outline_node_v1/input.example.json', import.meta.url), 'utf8'),
);

/** 并发栅栏：凑够 n 个调用同时在场再一起放行；超时兜底，串行实现会以「没凑够」的形式失败而不是挂住。 */
function concurrencyGate(n) {
  let entered = 0;
  let release;
  const reached = new Promise(resolve => { release = resolve; });
  return async () => {
    entered += 1;
    if (entered >= n) release();
    await Promise.race([reached, new Promise(resolve => setTimeout(resolve, 500))]);
  };
}

test('Seedance 视频节点的 Prompt 文本与实际请求一致', async () => {
  const [workbench, example] = await Promise.all([
    readFile(new URL('./ui/workbench.js', import.meta.url), 'utf8'),
    readFile(new URL('../seedance生成节点/seedance-node-v1/input.example.json', import.meta.url), 'utf8'),
  ]);
  const input = JSON.parse(example);
  input.shot_spec.shot.action_sequence[0].line = '  What’s he like?  ';
  input.shot_spec.shot.action_sequence[0].props = '  ';
  const preview = runInNewContext(workbench + '\nseedancePromptPreview(shotSpec);', { shotSpec: input.shot_spec });
  const request = buildSeedanceRequest(input, { model: 'test-model' }, {
    first_frame: 'first.png', last_frame: 'last.png',
  });
  assert.equal(preview, request.content[0].text);
});

test('保底机位复用原图、覆盖必需地标并按镜号交付给首帧', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'camera-fallback-test-'));
  try {
    const atlas = await resolveSceneAtlas([{ id: 'classroom', type: 'classroom' }], {
      style: '3d_animation', variant: '教室（暖阳版）+3d动漫风',
    });
    const art = { downstream_bindings: { scene_views_by_location: atlas.bindings } };
    const camera = { location_id: 'classroom', reference_view_id: 'classroom-front', yaw_deg: 0 };
    const shots = [
      { shot_id: 'S01-01', opening_camera: { ...camera, shot_size: '全景' } },
      { shot_id: 'S01-02', opening_camera: { ...camera, shot_size: '近景', required_anchors: ['podium'] } },
      { shot_id: 'S01-03', opening_camera: {
        ...camera, reference_view_id: 'classroom-back', yaw_deg: 160, shot_size: '中景', required_anchors: ['blackboard', 'door'],
      } },
    ];
    const result = await runCameraFallbackStage(shots, art, { runDir });
    assert.equal(result.all_ready, true, JSON.stringify(result.failed_shots));
    const [wide, crop, alternate] = result.results;
    assert.equal(wide.meta.method, 'original');
    assert.deepEqual(await readFile(wide.camera_base_image), await readFile(wide.meta.source_image));
    assert.equal(crop.meta.method, 'crop');
    const { width, height } = await probeImageDimensions(crop.camera_base_image);
    assert.equal(width / height, 16 / 9);
    assert.ok(width < crop.meta.source_size.width);
    assert.equal(alternate.meta.reference_view_id, 'classroom-right');
    assert.equal(alternate.meta.requested_view_id, 'classroom-back');
    const expected = new Map(result.results.map(({ shot_id, camera_base_image }) => [shot_id, camera_base_image]));
    const keyframes = await runKeyframeStage(shots, art, result, {
      async keyframeFn(input) {
        assert.equal(input.camera_base_image, expected.get(input.storyboard_shot.shot_id));
        return { status: 'succeeded' };
      },
    }, { runDir });
    assert.equal(keyframes.all_ready, true, JSON.stringify(keyframes.failed_shots));

    const plannedShot = {
      ...shots[0],
      scene_id: 'scene_test',
      first_frame: { frame_layout: '老师在正面讲台后。', characters: [{ id: 'teacher', state: '站在画面中间。' }], props: [] },
      shot_spec: { scene_layout: '正面，讲台居中。', shot: { action_sequence: [{ action: '老师挥手。' }] } },
    };
    const framing = {
      opening_camera: { shot_size: '全景', reference_view_id: 'classroom-right', required_anchors: ['entry_door'] },
      frame_layout: '老师站在画面左侧讲台后。',
      scene_layout: '左侧为讲台，中左为入口。',
      character_states: { teacher: '站在画面左侧。' },
    };
    const framingPlan = {
      storyboard_revision: cameraFramingRevision([plannedShot]),
      shots: { [plannedShot.shot_id]: framing },
    };
    const framed = await runCameraFallbackStage([plannedShot], art, { runDir, framingPlan });
    assert.equal(framed.results[0].meta.reference_view_id, 'classroom-right');
    assert.deepEqual(framed.results[0].framing, framing);
    const review = attachVisualResults({ shots: [plannedShot], scenes: [{ shots: [plannedShot] }] }, framed);
    assert.equal(review.shots[0].first_frame.characters[0].state, '站在画面左侧。');
    assert.deepEqual(review.scenes[0].shots[0].shot_spec.shot, plannedShot.shot_spec.shot);
    const replay = await runKeyframeStage([plannedShot], art, { results: [wide] }, {
      async keyframeFn(input, config) {
        assert.notEqual(input.camera_base_image, wide.camera_base_image);
        assert.equal(config.size, '1536x864');
        assert.equal(config.verifySize, undefined);
        assert.deepEqual(input.placement_context.characters, [
          { id: 'student', state: '坐着看老师。', anchor_id: 'window_desk', required: true },
        ]);
        return { status: 'succeeded', first_frame_image: input.camera_base_image };
      },
    }, { runDir, framingPlan, placement: {
      image_size: '1536x864',
      scenes: { scene_test: { seat_assignments: { student: 'window_desk' }, seated_states: { student: '坐着看老师。' } } },
    } });
    assert.equal(replay.all_ready, true, JSON.stringify(replay.failed_shots));
    const replayReview = attachVisualResults({ shots: [plannedShot], scenes: [] }, { results: [wide] }, replay);
    assert.equal(replayReview.shots[0].media.camera_setup.meta.reference_view_id, 'classroom-right');

    const seatedShot = (shot_id, id, state, props = []) => ({
      shot_id,
      opening_camera: { ...camera, shot_size: '中景', empty_composition: '一张课桌，窗光照在桌面。' },
      first_frame: { frame_layout: '学生坐在课桌后。', characters: [{ id, state }], props },
    });
    const seated = [
      {
        ...seatedShot('standing', 'teacher', '站在讲台后，头微微侧向学生座位方向。'),
        first_frame: { frame_layout: '老师站在讲台后方，画面右侧留出学生课桌的边角。',
          characters: [{ id: 'teacher', state: '站在讲台后，头微微侧向学生座位方向。' }] },
        opening_camera: { ...camera, shot_size: '中全景', empty_composition: '讲台和课桌都入画。' },
        transition_to_next: 'continuous',
      },
      seatedShot('desk-1', 'student_a', '坐在课桌后，朝讲台发言。'),
      seatedShot('desk-2', 'student_b', '坐在靠窗的课桌后。', [{ item: '足球', state: '在桌下脚边' }]),
    ];
    const focused = await runCameraFallbackStage(seated, art, { runDir });
    assert.equal(focused.all_ready, true, JSON.stringify(focused.failed_shots));
    const [teacher, nearDesk, deskWithFloor] = focused.results;
    assert.equal(teacher.meta.reference_view_id, 'classroom-front');
    assert.equal(teacher.meta.seat_framing, undefined);
    assert.equal(nearDesk.meta.reference_view_id, 'classroom-back');
    assert.equal(deskWithFloor.meta.reference_view_id, 'classroom-back');
    assert.equal(nearDesk.meta.seat_framing.seat_id, 'door_desk');
    assert.equal(deskWithFloor.meta.seat_framing.seat_id, 'window_desk');
    assert.deepEqual(nearDesk.meta.required_anchors, ['door_desk_upper']);
    assert.ok(nearDesk.meta.crop_box.width < deskWithFloor.meta.crop_box.width);
    assert.deepEqual(deskWithFloor.meta.required_anchors, ['window_desk_upper', 'window_desk_floor']);
    const edited = attachVisualResults({ shots: seated, scenes: [{ shots: seated }] }, focused);
    assert.equal(edited.shots[0].transition_to_next, 'cut');
    assert.equal(edited.scenes[0].shots[0].transition_to_next, 'cut');
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

const ORIGINAL_LINES = [
  { line_id: 'L1', speaker: 'leo', text_en: 'Look! A small puppy is sitting under the bench.', text_zh: '快看！长椅下有一只小狗。' },
  { line_id: 'L2', speaker: 'mia', text_en: 'Oh, it looks hungry and cold. Whose dog is it?', text_zh: '它看起来又饿又冷，是谁的狗？' },
  { line_id: 'L3', speaker: 'sam', text_en: 'It has a blue collar with a tag. It says Coco!', text_zh: '它有蓝色项圈和名牌，写着 Coco！' },
  { line_id: 'L4', speaker: 'ms_chen', text_en: "Good eyes, Sam! Let's call the number on the tag and give Coco some warm water.", text_zh: '好眼力！我们打电话并给它喝温水。' },
  { line_id: 'L5', speaker: 'leo', text_en: "Don't worry, Coco. Your owner will come soon!", text_zh: '别担心，主人很快会来！' },
];

const sourceText = exampleOutlineInput.source_text.replace(
  'Wait, it has a blue collar with a name tag. It says Coco!',
  ORIGINAL_LINES[2].text_en,
);

function makeConfirmedDraft() {
  return {
    meta: {
      title_zh: '长椅下的小狗 Coco',
      title_en: 'Coco Under the Bench',
      logline: '放学后师生四人在校园小公园发现迷路小狗 Coco，通过名牌联系主人并悉心照顾。',
      teaching_context: '课后互助与校园关怀',
      target_audience: '小学高年级英语学习者',
    },
    source_material: {
      raw_text: sourceText,
      word_count: 60,
      original_lines: ORIGINAL_LINES,
    },
    direction: {
      visual_style: { status: 'confirmed', label: '温暖3D动画', details: '柔和夕阳暖光、角色表情生动' },
      camera_feel: { status: 'confirmed', label: '清晰教学对话感', details: '平稳机位，多中近景看清表情口型' },
      duration_range: { status: 'confirmed', min_sec: 75, max_sec: 100, pacing_label: '标准教学情景节奏', note: '弹性区间' },
    },
    characters: {
      status: 'confirmed',
      items: [
        { id: 'leo', name: 'Leo', role: '热心男生', personality: '开朗', appearance: '10岁男生，明黄色连帽卫衣', visual_detail: '短黑发，明黄卫衣配牛仔裤与白球鞋' },
        { id: 'mia', name: 'Mia', role: '善良女生', personality: '温柔', appearance: '10岁女生，浅蓝针织开衫', visual_detail: '齐肩发，浅蓝针织开衫配百褶裙' },
        { id: 'sam', name: 'Sam', role: '机敏男生', personality: '细心', appearance: '10岁男生，戴圆框眼镜，绿条纹T恤', visual_detail: '圆框眼镜，绿白条纹T恤配卡其短裤' },
        { id: 'ms_chen', name: 'Ms. Chen', role: '英语老师', personality: '沉稳温和', appearance: '30岁女老师，米色风衣外套', visual_detail: '低盘发，米色风衣内搭白衬衫' },
      ],
    },
    locations: {
      status: 'confirmed',
      items: [
        {
          id: 'park_bench',
          name: '校园小公园长椅旁',
          is_primary: true,
          time_of_day: '放学后的金色傍晚',
          visual_detail: '林荫步道旁摆放棕色木质长椅，远处有草坪与路灯。',
        },
      ],
    },
    props: {
      status: 'confirmed',
      items: [
        {
          id: 'wood_bench',
          name: '木质长椅',
          appearance: '棕色木条长椅',
          visual_detail: '铁艺扶手配浅棕木条',
          placement: 'in_scene',
          location_id: 'park_bench',
          needs_reference_image: false,
        },
        {
          id: 'blue_collar',
          name: '蓝色项圈与名牌',
          appearance: '天蓝色尼龙项圈挂银色小名牌',
          visual_detail: '名牌刻有 Coco 字样',
          placement: 'held_by_character',
          location_id: 'park_bench',
          needs_reference_image: true,
        },
      ],
    },
    story_beats: {
      status: 'confirmed',
      adaptation_note: '原课文 5 句全部保留。',
      items: [
        {
          beat_id: 'B1',
          beat_type: '开场铺垫',
          visual_action: '四人放学路过公园，Leo 指向长椅下的小狗，Mia 关切询问，Sam 凑近发现蓝色项圈名牌。',
          mood: '好奇转关切',
          dialogues: [
            { speaker: 'leo', text_en: ORIGINAL_LINES[0].text_en, text_zh: ORIGINAL_LINES[0].text_zh, source_type: 'original', original_line_id: 'L1' },
            { speaker: 'mia', text_en: ORIGINAL_LINES[1].text_en, text_zh: ORIGINAL_LINES[1].text_zh, source_type: 'original', original_line_id: 'L2' },
            { speaker: 'sam', text_en: ORIGINAL_LINES[2].text_en, text_zh: ORIGINAL_LINES[2].text_zh, source_type: 'original', original_line_id: 'L3' },
          ],
        },
        {
          beat_id: 'B2',
          beat_type: '温暖收尾',
          visual_action: '陈老师表扬 Sam 并打电话、倒温水，Leo 轻抚喝水的小狗安慰它。',
          mood: '温暖治愈',
          dialogues: [
            { speaker: 'ms_chen', text_en: ORIGINAL_LINES[3].text_en, text_zh: ORIGINAL_LINES[3].text_zh, source_type: 'original', original_line_id: 'L4' },
            { speaker: 'leo', text_en: ORIGINAL_LINES[4].text_en, text_zh: ORIGINAL_LINES[4].text_zh, source_type: 'original', original_line_id: 'L5' },
          ],
        },
      ],
    },
    dialogue_summary: { original_line_count: 5, added_line_count: 0, all_original_preserved: true },
  };
}

function mockModel(...values) {
  const calls = [];
  return {
    calls,
    async complete(req) {
      calls.push(req);
      assert.ok(values.length > 0, `意外的额外模型调用${req.feedback ? `，上次校验反馈：${req.feedback}` : ''}`);
      const v = values.shift();
      return typeof v === 'string' ? v : JSON.stringify(v);
    },
  };
}

for (const [visuals, useAtlas, legacyFrames] of [[false, false], [true, false], [true, true], [false, false, true]]) {
test(visuals ? (useAtlas
  ? '工作流：定稿 → 剧本 → 动作 → 美术 → 场景图集兜底 → 分镜 → 机位 → 首帧'
  : '工作流：定稿 → 剧本 → 动作 → 美术 → 分镜 → 机位 → 首帧') :
  legacyFrames ? '工作流：使用现有机位底图并行生成首帧' : '工作流：定稿 → 剧本 → 动作 → 分镜表与 Markdown', async () => {
  const confirmedDraft = makeConfirmedDraft();
  const pendingDraft = structuredClone(confirmedDraft);
  pendingDraft.direction.visual_style.status = 'pending';
  pendingDraft.direction.visual_style.label = '待定';

  const outlineUpdaterModel = mockModel(
    {
      stage: 'collecting_direction',
      next_focus: ['visual_style'],
      changed_fields: ['meta', 'characters', 'story_beats'],
      change_summary: '初稿已生成',
      guardrail_notes: [],
      missing_items: ['visual_style'],
      draft_outline: pendingDraft,
    },
    {
      stage: 'confirmed',
      next_focus: [],
      changed_fields: ['direction.visual_style'],
      change_summary: '已确认画风并定稿',
      guardrail_notes: [],
      missing_items: [],
      draft_outline: confirmedDraft,
    },
  );
  const outlineGuideModel = mockModel(
    {
      assistant_reply: '右侧已生成初稿，请选画风。',
      option_groups: [
        {
          group_id: 'visual_style',
          title: '选择画风',
          selection_mode: 'single',
          allow_custom: true,
          options: [
            { option_id: 's1', label: '温暖3D动画', description: '暖光细腻', payload: '温暖3D动画' },
            { option_id: 's2', label: '手绘风', description: '清新水彩', payload: '手绘风' },
          ],
        },
      ],
      ui_hints: { highlight_sections: ['meta'], can_confirm_final: false, input_placeholder: '请选择' },
    },
    {
      assistant_reply: '大纲已定稿，即将生成完整分镜表！',
      option_groups: [],
      ui_hints: { highlight_sections: ['direction.visual_style'], can_confirm_final: false, input_placeholder: '已定稿' },
    },
  );

  const sceneChars = [
    { id: 'leo', appearance: '10岁男生，明黄色连帽卫衣' },
    { id: 'mia', appearance: '10岁女生，浅蓝针织开衫' },
    { id: 'sam', appearance: '10岁男生，戴圆框眼镜，绿条纹T恤' },
    { id: 'ms_chen', appearance: '30岁女老师，米色风衣外套' },
  ];
  const lockedDialogue = [
    { speaker: 'leo', line: ORIGINAL_LINES[0].text_en },
    { speaker: 'mia', line: ORIGINAL_LINES[1].text_en },
    { speaker: 'sam', line: ORIGINAL_LINES[2].text_en },
    { speaker: 'ms_chen', line: ORIGINAL_LINES[3].text_en },
    { speaker: 'leo', line: ORIGINAL_LINES[4].text_en },
  ];
  const scenePlan = [
    {
      id: 'scene_001',
      location: { id: 'park_bench', name: '校园小公园长椅旁' },
      characters: sceneChars,
      opening_state: '傍晚，四人沿公园小路走近木质长椅，小狗蜷缩在长椅下方。',
      events: ['Leo 指向长椅下的小狗并开口', 'Mia 俯身关切询问', 'Sam 查看蓝色项圈名牌', '陈老师提议打电话并倒温水', 'Leo 安慰小狗'],
      locked_dialogue: lockedDialogue,
      closing_state: '小狗喝着温水，四人围在长椅旁露出微笑。',
      target_duration_range: { min_sec: 75, max_sec: 100 },
    },
  ];
  const expandedScene = {
    id: 'scene_001',
    location: { id: 'park_bench', name: '校园小公园长椅旁' },
    characters: sceneChars,
    spatial_context: '木质长椅位于画面右侧树荫下，小路从左侧延伸而来。',
    props: ['木质长椅', '蓝色项圈与名牌', '保温水壶与纸杯', '手机'],
    locked_dialogue: lockedDialogue,
    target_duration_range: { min_sec: 75, max_sec: 100 },
    script:
      `傍晚，四人走到长椅旁。leo说：“${ORIGINAL_LINES[0].text_en}” `
      + `mia说：“${ORIGINAL_LINES[1].text_en}” `
      + `sam说：“${ORIGINAL_LINES[2].text_en}” `
      + `ms_chen说：“${ORIGINAL_LINES[3].text_en}” `
      + `leo说：“${ORIGINAL_LINES[4].text_en}”`,
  };
  const scriptModel = mockModel({ scene_plan: scenePlan }, expandedScene);

  const actions = [
    {
      start_seconds: 0,
      end_seconds: 4.5,
      action: 'leo 停下脚步指向木质长椅下方的小狗提醒大家',
      speaker: 'leo',
      line: ORIGINAL_LINES[0].text_en,
      props: '木质长椅',
      characters: [sceneChars[0], sceneChars[1]],
    },
    {
      start_seconds: 4.5,
      end_seconds: 9.5,
      action: 'mia 蹲下关切地看着小狗询问',
      speaker: 'mia',
      line: ORIGINAL_LINES[1].text_en,
      props: '木质长椅',
      characters: [sceneChars[1], sceneChars[2]],
    },
    {
      start_seconds: 9.5,
      end_seconds: 15,
      action: 'sam 凑近查看小狗脖子上的蓝色项圈名牌',
      speaker: 'sam',
      line: ORIGINAL_LINES[2].text_en,
      props: '蓝色项圈与名牌',
      characters: [sceneChars[1], sceneChars[2]],
    },
    {
      start_seconds: 15,
      end_seconds: 23,
      action: 'ms_chen 微笑着掏出手机并倒出温水递给小狗',
      speaker: 'ms_chen',
      line: ORIGINAL_LINES[3].text_en,
      props: '保温水壶与纸杯、手机',
      characters: [sceneChars[3], sceneChars[0]],
    },
    {
      start_seconds: 23,
      end_seconds: 27,
      action: 'leo 轻抚喝温水的小狗温柔安慰它',
      speaker: 'leo',
      line: ORIGINAL_LINES[4].text_en,
      props: '纸杯',
      characters: [sceneChars[3], sceneChars[0]],
    },
  ];

  const actionModel = mockModel({
    status: 'ready',
    scene_id: 'scene_001',
    issues: [],
    action_sequence: actions,
  });

  const stripChars = ({ characters: _c, ...rest }) => rest;

  const viewIds = ['front', 'left', 'right', 'back'].map(dir => `park_bench-${dir}`);
  const imageRequests = [];
  const storyboardModel = mockModel({
    status: 'ready',
    issues: [],
    shots: [
      {
        shot_id: 's1_sh01',
        source_action_indices: [0, 1, 2],
        grouping_reason: '发现小狗、关切询问与查看名牌在同一长椅旁连续发生，适合平稳推进镜头交代。',
        transition_to_next: 'cut',
        opening_camera: {
          location_id: 'park_bench',
          ...(visuals ? { reference_view_id: 'park_bench-front' } : {}),
          angle: '机位位于公园小路左侧，平视略低角度朝向长椅方向拍摄。',
          position: { x: -2, y: -5, z: 1.4 }, yaw_deg: 15, pitch_deg: 0, fov_deg: 45,
          shot_size: '中景',
          empty_composition: '画面左侧是小径，右侧中景是木质长椅。',
        },
        first_frame: {
          frame_layout: '木质长椅在画面右侧树影下，leo 与 mia 在左侧停步面向长椅。',
          characters: [
            { id: 'leo', state: '站在左侧前排，抬手指向长椅下方。' },
            { id: 'mia', state: '站在 leo 身旁，身体微微前倾看向长椅下。' },
          ],
          props: [{ item: '木质长椅', appearance: '棕色木条长椅', state: '位于画面右侧地面上。' }],
        },
        shot_spec: {
          camera_movement: '镜头平稳缓推至长椅下方中近景，跟拍 sam 凑近看蓝色名牌。',
          scene_layout: '校园小公园林荫小路旁摆放木质长椅，学生围拢在长椅一侧。',
          shot: {
            action_sequence: [
              stripChars(actions[0]),
              stripChars(actions[1]),
              stripChars(actions[2]),
            ],
            continuity_locks: ['人物外观与服装保持一致', '长椅与蓝色项圈位置连贯'],
            duration_seconds: 15,
            characters: [sceneChars[0], sceneChars[1], sceneChars[2]],
          },
        },
      },
      {
        shot_id: 's1_sh02',
        source_action_indices: [3, 4],
        grouping_reason: '切至陈老师主导救助和 leo 安慰的中近景收尾。',
        transition_to_next: 'scene_end',
        opening_camera: {
          location_id: 'park_bench',
          ...(visuals ? { reference_view_id: 'park_bench-front' } : {}),
          angle: '机位在长椅斜前方平视，略带夕阳暖色逆光。',
          position: { x: -1, y: -3, z: 1.4 }, yaw_deg: 20, pitch_deg: 0, fov_deg: 35,
          shot_size: '中近景',
          empty_composition: '长椅居中偏右，小径沿画面左侧延伸。',
        },
        first_frame: {
          frame_layout: '长椅旁暖阳洒落，ms_chen 拿着手机和保温水壶，leo 蹲在长椅前。',
          characters: [
            { id: 'ms_chen', state: '面带微笑看向学生，手中拿着手机与保温杯。' },
            { id: 'leo', state: '蹲在长椅前准备轻抚小狗。' },
          ],
          props: [{ item: '保温水壶与纸杯', appearance: '银色保温杯与白色纸杯', state: '拿在陈老师手中。' }],
        },
        shot_spec: {
          camera_movement: '固定中近景微缓拉远，定格温馨互动画面。',
          scene_layout: '傍晚金色阳光洒在长椅周围，师生围绕长椅前的小狗。',
          shot: {
            action_sequence: [
              { ...stripChars(actions[3]), start_seconds: 0, end_seconds: 8 },
              { ...stripChars(actions[4]), start_seconds: 8, end_seconds: 12 },
            ],
            continuity_locks: ['人物外貌与衣着前后一致', '纸杯和手机动作连续自然'],
            duration_seconds: 12,
            characters: [sceneChars[3], sceneChars[0]],
          },
        },
      },
    ],
  });

  const models = {
    outlineUpdaterModel,
    outlineGuideModel,
    scriptModel,
    actionModel,
    storyboardModel,
    artConfig: {
      plannerModel: {
        async complete({ input }) {
          assert.deepEqual(input.locations, [], '场景不交给美术文本模型规划');
          return {
            characters: input.characters.map(({ id, appearance }) => ({
              id, fixed_appearance: appearance, side_and_back_details: '侧后视图沿用同套服装',
            })),
            props: input.props.map(({ id, name, appearance }) => ({
              id, name, fixed_appearance: appearance,
              view_details: { front: '正面', side: '侧面', back: '背面' },
            })),
            locations: [],
          };
        },
      },
      async seedreamFn(plan, config, meta) {
        imageRequests.push({ plan, meta });
        return { status: 'succeeded', file_path: join(config.outputDir, meta.basename + '.png') };
      },
      async cropFn(_grid, dir, slots) {
        return { crops: slots.map(({ direction, slot }) => ({
          direction, slot, file_path: join(dir, direction + '.png'), width: 768, height: 512,
        })) };
      },
    },
    async cameraSetupFn(input) {
      const views = input.scene_views_by_location.park_bench;
      assert.deepEqual(checkSceneViews(views), []);
      assert.deepEqual(views.map(view => view.id), viewIds);
      assert.ok(views[0].image.endsWith(useAtlas
        ? '/scene_atlas_v1/images/公园+3d动漫风/01-正面.png'
        : '/park_bench/front.png'));
      if (useAtlas) {
        assert.ok(imageRequests.every(({ meta }) => meta.basename !== 'grid'), '图集命中时不应再生成场景四宫格');
      }
      assert.equal(input.storyboard_shot.opening_camera.reference_view_id, viewIds[0]);
      return { status: 'succeeded', camera_base_image: '/camera/'+input.storyboard_shot.shot_id+'.png' };
    },
    async keyframeFn(input) {
      const { shot_id, first_frame } = input.storyboard_shot;
      assert.equal(input.camera_base_image, '/camera/'+shot_id+'.png');
      assert.ok(first_frame.characters.every(({id}) => input.character_images[id]));
      assert.ok(input.prop_images.blue_collar.image);
      return { status: 'succeeded', first_frame_image: '/frames/'+shot_id+'.png' };
    },
  };

  let session = createOutlineSession({ source_text: sourceText });
  const t1 = await stepOutlineTurn(session, { source_text: sourceText }, models);
  assert.equal(t1.stage, 'collecting_direction');
  session = t1.session;

  const t2 = await stepOutlineTurn(
    session,
    { selected_options: [{ group_id: 'visual_style', option_id: 's1', label: '温暖3D动画', payload: '温暖3D动画' }], user_text: '确认定稿' },
    models,
  );
  assert.equal(t2.stage, 'confirmed');
  session = t2.session;

  const tempRunDir = await mkdtemp(join(tmpdir(), 'sb-wf-test-'));
  const events = [];
  if (legacyFrames) {
    const started = [];
    models.keyframeFn = async ({ camera_base_image, storyboard_shot: { shot_id } }) => {
      assert.equal(camera_base_image, '/camera/shared.png');
      started.push(shot_id);
      await Promise.resolve();
      assert.equal(started.length, 2);
      return { status: 'succeeded', first_frame_image: `/frames/${shot_id}.png` };
    };
  }
  try {
    const pipelineRes = await runDownstreamPipeline(
      { outline: session.draft_outline },
      models,
      {
        runDir: tempRunDir,
        shotConstraints: { min_duration_seconds: 4, max_duration_seconds: 15 },
        // useAtlas 用例验证图集优先：命中地点跳过场景生成，未命中仍走美术节点。
        media: visuals
          ? { enable_art_assets: true, enable_camera_setup: true, enable_keyframe: true, enable_scene_atlas: useAtlas }
          : legacyFrames ? { enable_keyframe: true, enable_scene_atlas: false, camera_base_image: '/camera/shared.png' } : {},
        onEvent: ev => events.push(ev.type),
      },
    );

    // 验证 direction_spec 已自动透传进 storyboard_inputs
    assert.deepEqual(
      pipelineRes.storyboard_inputs[0].direction_spec,
      buildDirectionSpec(session.draft_outline),
    );

    const sheet = pipelineRes.storyboard_sheet;
    assert.equal(sheet.meta.title_zh, '长椅下的小狗 Coco');
    assert.equal(sheet.meta.total_scenes, 1);
    assert.equal(sheet.meta.total_shots, 2);
    assert.equal(sheet.meta.estimated_total_duration_seconds, 27);
    assert.equal(sheet.shots[0].shot_id, 'S01-01');
    assert.equal(sheet.shots[1].shot_id, 'S01-02');
    assert.ok(events.includes('workflow_complete'));

    const md = renderStoryboardMarkdown(sheet);
    assert.match(md, /长椅下的小狗 Coco/);
    assert.match(md, /\| S01-01 \| 15s \|/);
    assert.match(md, /\| S01-02 \| 12s \|/);

    const savedJson = JSON.parse(await readFile(join(tempRunDir, '05_final_storyboard_sheet.json'), 'utf8'));
    assert.equal(savedJson.meta.total_shots, 2);
    assert.equal(pipelineRes.scene_layout.status, 'ready');
    assert.equal(pipelineRes.scene_manifests.park_bench.space.enclosure, 'open');
    const savedLayout = JSON.parse(await readFile(join(tempRunDir, '01_scene_layout', 'scene_layout.json'), 'utf8'));
    assert.deepEqual(savedLayout, pipelineRes.scene_layout);
    if (legacyFrames) {
      assert.deepEqual(savedJson.shots.map(shot => shot.media.keyframe.first_frame_image), [
        '/frames/S01-01.png', '/frames/S01-02.png',
      ]);
    }
    if (visuals) {
      const grids = imageRequests.filter(({ meta }) => meta.basename === 'grid');
      assert.equal(pipelineRes.visual_all_ready, true);
      assert.equal(pipelineRes.media_results.length, 2);
      assert.equal(savedJson.scenes[0].shots[1].media.keyframe.first_frame_image, '/frames/S01-02.png');
      const request = JSON.parse(await readFile(join(tempRunDir, '05_media/keyframe/S01-01_input.json'), 'utf8'));
      assert.equal(request.camera_base_image, '/camera/S01-01.png');
      assert.equal(request.storyboard_shot.shot_id, 'S01-01');
      const storyboardInput = storyboardModel.calls[0].input;
      assert.deepEqual(storyboardInput.scene_views_by_location.park_bench.map(view => view.id), viewIds);
      if (useAtlas) {
        assert.equal(grids.length, 0, '图集命中的地点不应生成四宫格');
        assert.equal(pipelineRes.art_result.locations.length, 0, '美术节点不应再返回场景资产');
        assert.ok(pipelineRes.art_result.downstream_bindings
          .scene_views_by_location.park_bench[0].image.endsWith('/scene_atlas_v1/images/公园+3d动漫风/01-正面.png'));
        assert.equal(pipelineRes.storyboard_sheet.scenes[0].shots[0].media.camera_setup.status, 'succeeded');
      } else {
        assert.equal(grids.length, 1);
        assert.match(grids[0].plan.prompt, /少物体高留白与自然质感铁律/);
        assert.match(grids[0].plan.prompt, /严格 1 件「长椅」/);
        assert.doesNotMatch(grids[0].plan.prompt, /蓝色项圈与名牌/);
        assert.equal(pipelineRes.art_result.locations[0].prompt_source, 'scene_layout_node_v1');
        assert.ok(storyboardInput.scene_views_by_location.park_bench.every(view => !('image' in view)));
      }
    }
  } finally {
    await rm(tempRunDir, { recursive: true, force: true });
  }
});

}

test('单节点美术：未知地点需要确认，非法覆盖阻断，指定模板后恢复', async () => {
  const outline = makeConfirmedDraft();
  outline.locations.items[0] = { id: 'park_bench', name: '阳光海滩', is_primary: true };
  const artInput = buildArtInput(outline);
  let artCalls = 0;
  const models = {
    async artAssetsFn({ scene_manifests }) {
      artCalls++;
      assert.equal(scene_manifests.park_bench.derived_from.type_confidence, 'override');
      assert.equal(scene_manifests.park_bench.space.enclosure, 'open');
      return { status: 'succeeded' };
    },
  };
  const blocked = await runArtStage(artInput, models, { outline });
  assert.equal(blocked.status, 'needs_input');
  assert.equal(blocked.all_ready, false);
  assert.match(blocked.issue, /overrides\.<loc>\.scene_type/);
  const invalid = await runArtStage(artInput, models, {
    outline, sceneLayoutOverrides: { park_bench: { scene_type: 'unknown' } },
  });
  assert.equal(invalid.status, 'invalid_input');
  assert.equal(artCalls, 0);

  const recovered = await runArtStage(artInput, models, {
    outline, sceneLayoutOverrides: { park_bench: { scene_type: 'park' } },
  });
  assert.equal(recovered.all_ready, true);
  assert.equal(artCalls, 1);
});

test('单节点美术：逐地点使用指定图集并交付对应的四视图', async () => {
  const outline = { locations: { items: [
    { id: 'classroom_a', name: '一班教室' },
    { id: 'classroom_b', name: '二班教室' },
  ] } };
  const artInput = { locations: outline.locations.items };
  const selectedId = 'classroom@3d_animation/教室（暖阳版）+3d动漫风';
  const options = {
    outline,
    sceneLayoutOverrides: { classroom_a: { seat_count: 4 }, classroom_b: { seat_count: 4 } },
    sceneAtlasByLocation: { classroom_a: selectedId },
  };
  let artCalls = 0;
  const models = {
    async artAssetsFn(_input, { skipLocationIds }) {
      artCalls++;
      assert.deepEqual(skipLocationIds, ['classroom_a', 'classroom_b']);
      return { status: 'succeeded' };
    },
  };
  const art = await runArtStage(artInput, models, options);
  assert.equal(art.all_ready, true, art.issue);
  assert.deepEqual(art.scene_atlas_stage.matched.map(entry => entry.atlas_id), [
    selectedId, 'classroom@3d_animation/教室+3d动漫风',
  ]);
  const views = art.downstream_bindings.scene_views_by_location;
  const [selected, automatic] = [views.classroom_a, views.classroom_b];
  assert.equal(selected.length, 4);
  assert.ok(selected.every((view, i) => view.image !== automatic[i].image));
  await assert.rejects(runArtStage(artInput, models, {
    ...options, sceneAtlasByLocation: { classroom_a: 'missing' },
  }), /指定图集不可用/);
  assert.equal(artCalls, 1);
});

test('直接传 script_input + direction_spec + scene_views_by_location 时不丢失任何结构化字段，且无参考图优雅跳过', async () => {
  const confirmedDraft = makeConfirmedDraft();
  const baseScriptInput = buildScriptInput(confirmedDraft);
  const singleDialogue = [{ speaker: 'leo', line: ORIGINAL_LINES[0].text_en }];
  const scriptInput = { ...baseScriptInput, locked_dialogue: singleDialogue };
  const directionSpec = buildDirectionSpec(confirmedDraft);
  const sceneChars = [{ id: 'leo', appearance: '10岁男生，明黄色连帽卫衣' }];

  const scriptModel = mockModel(
    {
      scene_plan: [{
        id: 'scene_001',
        location: { id: 'park_bench', name: '校园小公园长椅旁' },
        characters: sceneChars,
        opening_state: '开始',
        events: ['leo 说话'],
        locked_dialogue: singleDialogue,
        closing_state: '结束',
        target_duration_range: scriptInput.target_duration_range,
      }],
    },
    {
      id: 'scene_001',
      location: { id: 'park_bench', name: '校园小公园长椅旁' },
      characters: sceneChars,
      spatial_context: '树下长椅',
      props: ['长椅'],
      locked_dialogue: singleDialogue,
      target_duration_range: scriptInput.target_duration_range,
      script: `leo说：“${ORIGINAL_LINES[0].text_en}”`,
    },
  );
  const actionModel = mockModel({
    status: 'ready',
    scene_id: 'scene_001',
    issues: [],
    action_sequence: [{
      start_seconds: 0,
      end_seconds: 5,
      action: 'leo 指向长椅',
      speaker: 'leo',
      line: ORIGINAL_LINES[0].text_en,
      props: '长椅',
      characters: sceneChars,
    }],
  });
  const storyboardModel = mockModel({
    status: 'ready',
    issues: [],
    shots: [{
      shot_id: 's1_sh01',
      source_action_indices: [0],
      grouping_reason: '单动作完整镜头。',
      transition_to_next: 'scene_end',
      opening_camera: {
        location_id: 'park_bench', angle: '平视', shot_size: '中景', empty_composition: '居中构图',
        position: { x: 0, y: -4, z: 1.4 }, yaw_deg: 0, pitch_deg: 0, fov_deg: 45,
      },
      first_frame: { frame_layout: '长椅在右侧，leo 在左侧', characters: [{ id: 'leo', state: '抬手指向长椅' }], props: [] },
      shot_spec: {
        camera_movement: '固定镜头',
        scene_layout: '公园长椅旁',
        shot: {
          action_sequence: [{
            start_seconds: 0,
            end_seconds: 5,
            action: 'leo 指向长椅',
            speaker: 'leo',
            line: ORIGINAL_LINES[0].text_en,
            props: '长椅',
          }],
          continuity_locks: ['服装一致'],
          duration_seconds: 5,
          characters: sceneChars,
        },
      },
    }],
  });

  // 传扁平 script_input（含 characters / locations / locked_dialogue / target_duration_range）
  const res = await runDownstreamPipeline(
    { ...scriptInput, direction_spec: directionSpec },
    { scriptModel, actionModel, storyboardModel },
    { media: { enable_camera_setup: true, enable_keyframe: true } },
  );

  assert.equal(res.script_input.characters.length, 4);
  assert.equal(res.script_input.locations[0].id, 'park_bench');
  assert.equal(res.script_input.locked_dialogue.length, 1);
  assert.deepEqual(res.storyboard_inputs[0].direction_spec, directionSpec);
  assert.equal(res.storyboard_sheet.meta.total_shots, 1);
  assert.equal(res.storyboard_sheet.shots[0].media.camera_setup.status, 'skipped');
  assert.equal(res.storyboard_sheet.shots[0].media.keyframe.status, 'skipped');
});

test('unwrapJsonFence 正确清理 markdown JSON 代码块', () => {
  assert.equal(unwrapJsonFence('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(unwrapJsonFence('{"a":1}'), '{"a":1}');
});

test('机位部分失败时只重跑失败镜头，首帧按镜号匹配机位', async () => {
  const shots = ['S01-01', 'S01-02'].map(shot_id => ({ shot_id, opening_camera: {}, first_frame: {} }));
  const art = { visual_style: { label: '测试' }, downstream_bindings: {
    scene_views_by_location: {}, character_images: {}, prop_images: {},
  } };
  const calls = [];
  const models = {
    async cameraSetupFn({ storyboard_shot: { shot_id } }) {
      calls.push(shot_id);
      if (calls.length === 2) return { status: 'failed', issue: '暂时失败' };
      return { status: 'succeeded', camera_base_image: '/camera/'+shot_id+'.png' };
    },
    async keyframeFn({ camera_base_image, storyboard_shot: { shot_id } }) {
      assert.equal(camera_base_image, '/camera/'+shot_id+'.png');
      return { status: 'succeeded', first_frame_image: '/frames/'+shot_id+'.png' };
    },
  };
  const first = await runCameraStage(shots, art, models);
  assert.equal(first.all_ready, false);
  const partialFrames = await runKeyframeStage(shots, art, first, models);
  assert.deepEqual(partialFrames.failed_shots.map(shot => shot.status), ['blocked']);
  const retried = await runCameraStage(shots, art, models, { previous: first });
  assert.equal(retried.all_ready, true);
  assert.deepEqual(calls, ['S01-01','S01-02','S01-02']);
  const frames = await runKeyframeStage(shots, art, retried, models, { previous: partialFrames });
  assert.equal(frames.all_ready, true);
});

test('首帧批量并发，单镜失败仍保存其他镜头并按分镜顺序交付', async () => {
  const ids = Array.from({ length: 12 }, (_, index) => `shot-${index + 1}`);
  const shots = ids.map(shot_id => ({ shot_id }));
  const art = { downstream_bindings: {} };
  const camera = { results: ids.map(shot_id => ({
    shot_id, status: 'succeeded', camera_base_image: `/camera/${shot_id}.png`,
  })) };
  const saved = new Map();
  const done = [];
  let active = 0;
  let peak = 0;
  const result = await runKeyframeStage(shots, art, camera, {
    async keyframeFn({ camera_base_image, storyboard_shot: { shot_id } }) {
      assert.equal(camera_base_image, `/camera/${shot_id}.png`);
      peak = Math.max(peak, ++active);
      if (shot_id === ids[0]) await new Promise(resolve => setImmediate(resolve));
      else await Promise.resolve();
      active--;
      if (shot_id === ids[1]) throw new Error('生图失败');
      return { status: 'succeeded', first_frame_image: `/frames/${shot_id}.png` };
    },
  }, {
    checkpoint: { read: () => null, write: (key, frame) => saved.set(key, frame) },
    onEvent(event) { if (event.type === 'visual_shot_done') done.push(event.shot_id); },
  });
  assert.equal(peak, shots.length);
  assert.equal(done.at(-1), ids[0]);
  assert.deepEqual(result.results.map(frame => frame.shot_id), ids);
  assert.equal(result.all_ready, false);
  assert.deepEqual(result.failed_shots, [{ shot_id: ids[1], status: 'failed', issue: '生图失败' }]);
  assert.equal(saved.size, shots.length - 1);
  assert.equal(saved.get('shot-0').first_frame_image, `/frames/${ids[0]}.png`);
  assert.equal(saved.has('shot-1'), false);
});

test('连续镜同机位编辑前镜，换机位仍带前镜参考，切镜独立生成', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'first-frame-continuity-'));
  try {
    const image = join(dir, 'opening.png');
    await writeFile(image, 'mock image');
    const shots = ['opening', 'next', 'cut', 'other-angle'].map((shot_id, index) => ({
      shot_id, scene_id: 'room', ...(index === 3 && { camera_change: 'new_setup' }),
      transition_to_next: ['continuous', 'cut', 'continuous', 'scene_end'][index],
    }));
    const camera = { results: shots.map(({ shot_id }, i) => ({
      shot_id, status: 'succeeded',
      camera_base_image: i < 2 ? '/camera/same.png' : '/camera/' + shot_id + '.png',
      meta: { reference_view_id: i < 3 ? 'front' : 'back' },
    })) };
    const started = [];
    const result = await runKeyframeStage(shots, { downstream_bindings: {} }, camera, {
      async keyframeFn(input) {
        const { shot_id } = input.storyboard_shot;
        started.push(shot_id);
        if (shot_id === 'opening') await new Promise(resolve => setImmediate(resolve));
        if (shot_id === 'next') {
          assert.equal(input.edit_reference.mode, 'edit');
          assert.equal(input.edit_reference.image, image);
        } else if (shot_id === 'other-angle') {
          assert.equal(input.edit_reference.mode, 'reference');
          assert.equal(input.edit_reference.shot_id, 'cut');
          assert.equal(input.camera_base_image, '/camera/other-angle.png');
        } else {
          assert.equal(input.edit_reference, undefined);
        }
        return { status: 'succeeded', first_frame_image: image };
      },
    });
    assert.equal(result.all_ready, true, JSON.stringify(result.failed_shots));
    assert.ok(started.indexOf('opening') < started.indexOf('next'));
    assert.deepEqual(result.results[1].edit_reference, { mode: 'edit', shot_id: 'opening' });
    assert.deepEqual(result.results[3].edit_reference, { mode: 'reference', shot_id: 'cut' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('单镜首帧重跑只请求所选镜头，失败时仍保留之前的首帧', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keyframe-one-shot-'));
  try {
    const image = join(dir, 'previous.png');
    await writeFile(image, 'preview');
    const shots = ['A','B','C','D'].map(shot_id => ({ shot_id, scene_id: 'room' }));
    shots[0].transition_to_next = 'continuous';
    const camera = { results: shots.slice(0,2).map(({ shot_id }) => ({
      shot_id, status: 'succeeded', camera_base_image: image,
    })) };
    const saved = { shot_id: 'A', status: 'succeeded', first_frame_image: image };
    const failed = { shot_id: 'C', status: 'failed', issue: '已有错误' };
    const art = { downstream_bindings: {} };
    const calls = [];
    const events = [];
    const result = await runKeyframeStage(shots, art, camera, {
      async keyframeFn(input) {
        calls.push(input.storyboard_shot.shot_id);
        assert.equal(input.edit_reference.shot_id, 'A');
        return { status: 'succeeded', first_frame_image: '/frames/new-b.png' };
      },
    }, { runDir:dir, previous:{ results:[saved,failed] }, onlyShotId:'B', onEvent:event=>events.push(event.shot_id) });
    assert.deepEqual(calls, ['B']);
    assert.deepEqual(events, ['B','B']);
    assert.equal(result.shot_attempt.status, 'succeeded');
    assert.equal(result.results[0], saved);
    assert.equal(result.results[2], failed);
    assert.deepEqual(result.results.map(frame=>frame.shot_id), ['A','B','C']);
    assert.equal(result.all_ready, false);
    await assert.rejects(readFile(join(dir,'05_media','keyframe','A_result.json')), {code:'ENOENT'});
    const retry = await runKeyframeStage(shots, art, camera, {
      async keyframeFn() { throw new Error('模拟网关错误'); },
    }, { previous:result, onlyShotId:'B' });
    assert.equal(retry.shot_attempt.issue, '模拟网关错误');
    assert.equal(retry.results[1], result.results[1]);
    assert.equal(retry.results[1].first_frame_image, '/frames/new-b.png');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('多选首帧重跑只请求所选镜头，失败时回退到旧首帧', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keyframe-batch-'));
  try {
    const image = join(dir, 'previous.png');
    await writeFile(image, 'preview');
    const shots = ['A','B','C','D'].map(shot_id => ({ shot_id, scene_id: 'room' }));
    shots[0].transition_to_next = 'continuous';
    const camera = { results: shots.map(({ shot_id }) => ({
      shot_id, status: 'succeeded', camera_base_image: image,
    })) };
    const art = { downstream_bindings: {} };
    const saved = { shot_id: 'A', status: 'succeeded', first_frame_image: image };
    const failed = { shot_id: 'C', status: 'failed', issue: '上一轮错误' };
    const skipped = { shot_id: 'D', status: 'failed', issue: '上一轮错误' };
    const calls = [];
    const result = await runKeyframeStage(shots, art, camera, {
      async keyframeFn(input) {
        const id = input.storyboard_shot.shot_id;
        calls.push(id);
        if (id === 'B') assert.equal(input.edit_reference.shot_id, 'A');
        return { status: 'succeeded', first_frame_image: '/frames/' + id + '.png' };
      },
    }, { previous: { results: [saved, failed, skipped] }, onlyShotIds: new Set(['B','C']) });
    assert.deepEqual(calls.sort(), ['B','C']);
    assert.deepEqual(result.shot_attempts.map(attempt => [attempt.shot_id, attempt.status]),
      [['B','succeeded'], ['C','succeeded']]);
    assert.equal(result.results[0], saved);
    assert.equal(result.results[1].first_frame_image, '/frames/B.png');
    assert.equal(result.results[2].first_frame_image, '/frames/C.png');
    assert.equal(result.results[3], skipped);
    assert.equal(result.all_ready, false);

    const retry = await runKeyframeStage(shots, art, camera, {
      async keyframeFn() { throw new Error('模拟网关错误'); },
    }, { previous: result, onlyShotIds: new Set(['C']) });
    assert.equal(retry.shot_attempts.length, 1);
    assert.equal(retry.shot_attempts[0].status, 'failed');
    assert.equal(retry.shot_attempts[0].issue, '模拟网关错误');
    assert.equal(retry.results[2].first_frame_image, '/frames/C.png');

    await assert.rejects(runKeyframeStage(shots, art, camera, {
      async keyframeFn() { throw new Error('不应被调用'); },
    }, { previous: result, onlyShotIds: new Set(['missing']) }), /找不到指定镜头：missing/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('批量重跑沿 continuous 边使用本轮前镜，修图仍以本镜原图为底图', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keyframe-batch-continuity-'));
  try {
    const first = join(dir, 'a.png');
    const oldB = join(dir, 'old-b.png');
    const newB = join(dir, 'new-b.png');
    const oldC = join(dir, 'old-c.png');
    await Promise.all([first, oldB, newB, oldC].map(path => writeFile(path, 'preview')));
    const shots = ['A', 'B', 'C'].map(shot_id => ({ shot_id, scene_id: 'room', transition_to_next: 'cut' }));
    const camera = { results: shots.map(({ shot_id }) => ({
      shot_id, status: 'succeeded', camera_base_image: first,
    })) };
    const art = { downstream_bindings: {} };
    const saved = { results: shots.map(({ shot_id }, index) => ({
      shot_id, status: 'succeeded', first_frame_image: [first, oldB, oldC][index],
    })) };
    const calls = [];
    const result = await runKeyframeStage(shots, art, camera, {
      async keyframeFn(input) {
        const id = input.storyboard_shot.shot_id;
        calls.push(id);
        if (id === 'B') {
          assert.equal(input.edit_reference.image, first);
          assert.equal(input.edit_reference.continuous, true);
          return { status: 'succeeded', first_frame_image: newB };
        }
        assert.deepEqual(input.continuity_reference, { shot_id: 'B', image: newB });
        assert.equal(input.edit_reference.image, oldC);
        assert.equal(input.edit_reference.mode, 'repair');
        return { status: 'succeeded', first_frame_image: oldC };
      },
    }, {
      previous: saved, onlyShotIds: new Set(['B', 'C']),
      videoModes: { A: 'continuous', B: 'continuous' },
      repairRevisions: { C: 'v1' },
      placement: { shot_repairs: { C: { edit_existing: true } } },
    });
    assert.equal(result.all_ready, true, JSON.stringify(result.shot_attempts));
    assert.deepEqual(calls, ['B', 'C']);
    assert.equal(result.results[0], saved.results[0]);
    assert.equal(result.results[2].continuity_reference_shot_id, 'B');

    const blocked = await runKeyframeStage(shots, art, camera, {
      async keyframeFn() { assert.fail('缺少前镜时不请求生图'); },
    }, { onlyShotId: 'B', videoModes: { A: 'continuous' } });
    assert.equal(blocked.shot_attempt.status, 'blocked');
    assert.match(blocked.shot_attempt.issue, /需要 A 的可用首帧/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('多选首帧重跑遵守并发上限，超出部分排队后仍全部落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keyframe-parallel-cap-'));
  try {
    const image = join(dir, 'previous.png');
    await writeFile(image, 'preview');
    const ids = ['S1', 'S2', 'S3', 'S4', 'S5'];
    const shots = ids.map(shot_id => ({ shot_id, scene_id: 'room' }));
    const camera = { results: ids.map(shot_id => ({
      shot_id, status: 'succeeded', camera_base_image: image,
    })) };
    const art = { downstream_bindings: {} };
    const gate = concurrencyGate(2);
    let active = 0;
    let peak = 0;
    const result = await runKeyframeStage(shots, art, camera, {
      async keyframeFn(input) {
        peak = Math.max(peak, ++active);
        await gate();
        active--;
        return { status: 'succeeded', first_frame_image: '/frames/' + input.storyboard_shot.shot_id + '.png' };
      },
    }, {
      runDir: dir,
      previous: { results: ids.map(shot_id => ({ shot_id, status: 'failed', issue: '上一轮错误' })) },
      onlyShotIds: new Set(ids),
      concurrency: 2,
    });
    assert.equal(peak, 2);
    assert.equal(result.shot_attempts.length, ids.length);
    assert.ok(result.shot_attempts.every(attempt => attempt.status === 'succeeded'));
    assert.deepEqual(result.results.map(frame => frame.shot_id), ids);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('GPT Image 2 补跑保持 16:9，旧 3:2 首帧仍可作为参考图', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keyframe-wide-repair-'));
  try {
    const oldFrame = join(dir, 'old-frame.png');
    await writeFile(oldFrame, 'mock image');
    const shots = ['saved', 'repair', 'next'].map(shot_id => ({ shot_id, scene_id: 'room' }));
    const camera = { results: shots.map(({ shot_id }) => ({
      shot_id, status: 'succeeded', camera_base_image: '/camera/room.png',
    })) };
    const previous = { results: shots.slice(0, 2).map(({ shot_id }) => ({
      shot_id, status: 'succeeded', image_size: '1536x1024', first_frame_image: oldFrame,
    })) };
    const result = await runKeyframeStage(shots, { downstream_bindings: {} }, camera, {
      keyframeConfig: { model: 'mt-gpt-image-2' },
      async keyframeFn(input, config) {
        assert.equal(config.size, '1536x864');
        assert.equal(input.edit_reference.image, oldFrame);
        assert.equal(input.edit_reference.mode, input.storyboard_shot.shot_id === 'repair' ? 'repair' : 'reference');
        return { status: 'succeeded' };
      },
    }, {
      previous, rerun: new Set(['repair', 'next']), repairRevisions: { repair: 'v1', next: 'v1' },
      placement: {
        image_size: '1536x1024',
        existing_frame_size: '1536x1024',
        shot_repairs: { repair: { edit_existing: true }, next: { reference_shot_id: 'saved' } },
      },
    });
    assert.equal(result.all_ready, true, JSON.stringify(result.failed_shots));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('图书馆切镜后延续在场角色和借阅卡，等待入场的人保留画外', async () => {
  const scene = {
    scene_id: 'library',
    script: '读者坐在长椅上，借阅卡放在旁边的桌上。管理员走到长椅边。访客稍后才进门。',
    characters: [{ id: 'reader' }, { id: 'librarian' }, { id: 'visitor' }],
    props: [{ id: 'card', name: '借阅卡', appearance: '橙色纸卡' }],
  };
  const shots = ['wide', 'desk'].map((shot_id, index) => ({
    shot_id, scene_id: scene.scene_id, transition_to_next: index ? 'scene_end' : 'cut',
    first_frame: { frame_layout: '', characters: [{ id: index ? 'librarian' : 'reader', state: '保持原位' }], props: [] },
    action_sequence: [{ action: '管理员开口。', props: '' }],
  }));
  const camera = { results: shots.map(({shot_id}) => ({
    shot_id, status: 'succeeded', camera_base_image: '/library/' + shot_id + '.png',
  })) };
  const state = shots.map(({ shot_id }, index) => ({
    shot_id,
    characters: [
      { id: 'reader', scope: index ? 'if_visible' : 'required', state: '仍坐在原有长椅上' },
      { id: 'librarian', scope: index ? 'required' : 'offscreen', state: '在书架旁' },
      { id: 'visitor', scope: 'offscreen', state: '尚未进门' },
    ],
    props: [{ item: '借阅卡', scope: 'if_visible', state: '平放在长椅旁边的桌上' }],
  }));
  let calls = 0;
  const result = await runKeyframeStage(shots, { downstream_bindings: {} }, camera, {
    keyframeSceneModel: {
      async complete({ input, feedback }) {
        calls++;
        assert.equal(input.shots[1].actions[0].props, '');
        if (calls === 1) return { shots: [{ ...state[0], props: [] }, state[1]] };
        assert.match(feedback.join(' '), /借阅卡/);
        return { shots: state };
      },
    },
    async keyframeFn(input, config) {
      assert.equal(config.reviewImage, undefined);
      assert.ok(input.placement_context.characters.every(actor => actor.id !== 'visitor'));
      assert.equal(input.placement_context.props[0].appearance, '橙色纸卡');
      if (input.storyboard_shot.shot_id === 'desk') {
        assert.deepEqual(input.placement_context.characters.find(actor => actor.id === 'reader'),
          { id: 'reader', state: '仍坐在原有长椅上', required: false });
      }
      return { status: 'succeeded' };
    },
  }, { scenes: [scene] });
  assert.equal(calls, 2);
  assert.equal(result.all_ready, true, JSON.stringify(result.failed_shots));
});

test('候车室画内座位恢复在场乘客，画外或尚未到场的乘客不入画', () => {
  const shot = { scene_id: 'station', shot_id: 'wait', first_frame: { characters: [] } };
  const camera = { meta: { crop_box: { x: 0, y: 0, width: 680, height: 500 }, source_size: { width: 1000, height: 500 } } };
  const profile = {
    anchors: { left: [0.1, 0.4, 0.2, 0.6], middle: [0.4, 0.4, 0.5, 0.6], right: [0.8, 0.4, 0.9, 0.6] },
    seats: { left: { label: '左椅' }, middle: { label: '中椅' }, right: { label: '右椅' } },
  };
  const frameState = { props: [], characters: [
    { id: 'traveler', scope: 'offscreen', state: '仍坐在原位', anchor_id: 'left' },
    { id: 'visitor', scope: 'absent', state: '尚未到场', anchor_id: 'middle' },
    { id: 'cropped', scope: 'offscreen', state: '仍坐在原位', anchor_id: 'right' },
  ] };
  const { characters } = keyframePlacementContext(shot, camera, profile, {}, frameState);
  assert.deepEqual(characters, [{ id: 'traveler', state: '仍坐在原位', anchor_id: 'left', required: true }]);
  const pending = keyframePlacementContext(shot, camera, profile, {}, frameState, { required_character_ids: ['cropped'] });
  assert.ok(pending.characters.some(person => person.id === 'cropped' && person.required));
});

test('保底裁图遗漏必入画地标时，首帧同视角放宽后复核', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'keyframe-reframe-'));
  try {
    const atlas = await resolveSceneAtlas([{ id: 'classroom', type: 'classroom' }], {
      style: '3d_animation', variant: '教室（暖阳版）+3d动漫风',
    });
    const art = { downstream_bindings: { scene_views_by_location: atlas.bindings } };
    const shots = [{
      shot_id: 'door-and-seat', scene_id: 'location_1',
      opening_camera: { location_id: 'classroom', reference_view_id: 'classroom-right', yaw_deg: 90,
        shot_size: '近景', required_anchors: ['entry_door'] },
      first_frame: { frame_layout: '入口与右侧座位需同时入画。', characters: [{ id: 'actor', state: '坐在座位上' }], props: [] },
    }];
    const camera = await runCameraFallbackStage(shots, art, { runDir });
    assert.equal(camera.results[0].meta.method, 'crop');
    const scenes = [{ scene_id: 'location_1', script: '角色留在原来的座位。', characters: [{ id: 'actor' }], props: [] }];
    let count = 0;
    const result = await runKeyframeStage(shots, art, camera, {
      keyframeSceneModel: { complete: async () => ({
        shots: [{ shot_id: shots[0].shot_id, props: [], characters: [
          { id: 'actor', scope: 'required', state: '坐在座位上', anchor_id: 'window_desk' },
        ] }],
      }) },
      async keyframeFn({ placement_context }) {
        count++;
        const anchor = placement_context.anchors.find(item => item.id === 'window_desk');
        if (count === 1) {
          assert.equal(anchor.visible, false);
          return { status: 'needs_reframe', issue: '座位被裁掉',
            placement_plan: { missing: [{ character_id: 'actor', reason_code: 'out_of_frame', anchor_id: anchor.id }] } };
        }
        assert.equal(anchor.visible, true);
        return { status: 'succeeded' };
      },
    }, { runDir, scenes });
    assert.equal(result.all_ready, true, JSON.stringify(result.failed_shots));
    assert.equal(count, 2);
    assert.equal(result.results[0].camera_override.meta.reference_view_id, camera.results[0].meta.reference_view_id);
    assert.equal(result.results[0].reframe_reason, '座位被裁掉');
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('旧版已保存的待复核图片恢复为首帧，未保存的镜头保留失败信息', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keyframe-restore-'));
  try {
    const path = join(directory, 'first-frame.png');
    await writeFile(path, 'saved image');
    const shots = [{ shot_id: 'saved' }, { shot_id: 'missing' }];
    const sheet = { shots, scenes: [{ shots }] };
    const stage = { all_ready: false, results: [
      { shot_id: 'saved', status: 'needs_review', stage: 'image_review', candidate_image: path, issue: '旧复核结果' },
      { shot_id: 'missing', status: 'failed', stage: 'verify_size', issue: '未保存' },
    ] };
    const restored = await restoreSavedKeyframes(stage, sheet);
    assert.equal(restored.results[0].status, 'succeeded');
    assert.equal(restored.results[0].first_frame_image, path);
    assert.equal(restored.storyboard_sheet.scenes[0].shots[0].media.keyframe.first_frame_image, path);
    assert.deepEqual(restored.failed_shots.map(shot => shot.shot_id), ['missing']);
    assert.equal(restored.all_ready, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('机位中断后从检查点复用已写入的图片', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-checkpoint-'));
  const shots = ['S01-01', 'S01-02'].map(shot_id => ({ shot_id, opening_camera: {} }));
  const art = { downstream_bindings: { scene_views_by_location: {} } };
  const checkpoint = {
    async read(key) {
      try { return JSON.parse(await readFile(join(dir, key + '.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    write: (key, result) => writeFile(join(dir, key + '.json'), JSON.stringify(result)),
  };
  const generated = [];
  const models = {
    async cameraSetupFn({ storyboard_shot: { shot_id } }) {
      const image = join(dir, shot_id + '.png');
      generated.push(shot_id);
      await writeFile(image, 'image data');
      return { status: 'succeeded', camera_base_image: image };
    },
  };
  try {
    await assert.rejects(runCameraStage(shots, art, models, {
      checkpoint,
      onEvent(event) { if (event.type === 'visual_shot_done') throw new Error('中断'); },
    }), /中断/);
    const resumed = await runCameraStage(shots, art, models, { checkpoint });
    assert.equal(resumed.all_ready, true);
    assert.deepEqual(generated, ['S01-01', 'S01-02']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('网关连接报错保留底层错误码，不泄露鉴权信息', async () => {
  const api = createChatJsonModel({
    key: 'fixture-token',
    endpoint: new URL('https://workflow-fixture.test/v1/chat/completions'),
    model: 'fixture-text',
    fetchImpl: async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('fixture-token'), { code: 'ECONNREFUSED' }) });
    },
  });
  await assert.rejects(api.complete({ system: '测试', input: {} }), error => {
    assert.match(error.message, /workflow-fixture.test.*ECONNREFUSED.*连接被拒绝/);
    assert.doesNotMatch(error.message, /fixture-token/);
    return true;
  });
});

test('分镜配置独立等待时间，超时错误显示秒数而非 DOM 错误码 23', async () => {
  const models = createWorkflowModels({ WORKFLOW_API_KEY: 'fixture-token', WORKFLOW_MODEL: 'fixture-text' });
  assert.equal(models.storyboardModel.timeoutMs, 360_000);
  assert.equal(models.scriptModel.timeoutMs, 180_000);
  assert.equal(models.storyboardModel.stream, true);
  assert.equal(models.scriptModel.stream, false);
  const fable = createWorkflowModels({ WORKFLOW_API_KEY: 'fixture-token', WORKFLOW_MODEL: 'claude-fable-5-2' });
  assert.equal(fable.storyboardModel.maxTokens, 24_576);
  assert.equal(fable.storyboardModel.reasoningEffort, 'low');
  assert.equal(fable.actionModel.maxTokens, undefined);
  assert.equal(createWorkflowModels({ WORKFLOW_API_KEY: 'fixture-token', WORKFLOW_MODEL: 'claude-fable-5-2' },
    { storyboard_model: 'other-model' }).storyboardModel.maxTokens, undefined);
  assert.equal(createWorkflowModels({
    WORKFLOW_API_KEY: 'fixture-token', WORKFLOW_MODEL: 'fixture-text', STORYBOARD_TIMEOUT_MS: '480000',
  }).storyboardModel.timeoutMs, 480_000);

  const gateway = createChatJsonModel({
    key: 'fixture-token', model: 'fixture-text',
    endpoint: new URL('https://workflow-fixture.test/v1/chat/completions'),
    timeoutMs: 360_000,
    fetchImpl: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
  });
  await assert.rejects(gateway.complete({ system: '测试', input: {} }), /返回超时（360 秒，阶段：响应头）/);
});

test('分镜增量拼接 SSE，跨网络块保留中文和结束原因', async () => {
  const expected = JSON.stringify({ scene: '教室' });
  const delta = content => JSON.stringify({ choices: [{ index: 0, delta: { content } }] });
  const sse = [
    ': heartbeat', '',
    'data: '+delta(expected.slice(0, -2)), '',
    'data: '+delta(expected.slice(-2)), '',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}', '',
    'data: {"choices":[],"usage":{"completion_tokens":42}}', '',
    'data: [DONE]', '', '',
  ].join('\r\n');
  const bytes = new TextEncoder().encode(sse);
  const progress = [];
  const api = createChatJsonModel({
    key: 'fixture-token', model: 'fixture-text', stream: true,
    endpoint: new URL('https://workflow-fixture.test/v1/chat/completions'),
    fetchImpl: async (_url, req) => {
      assert.equal(JSON.parse(req.body).stream, true);
      assert.match(req.headers.accept, /text\/event-stream/);
      const body = new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
        controller.close();
      } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const actual = await api.complete({ system: '测试', input: {}, includeResponseMetadata: true,
    onProgress: event => progress.push(event.phase),
  });
  assert.deepEqual(actual, { content: expected, responseMetadata: { finishReason: 'stop', completionTokens: 42 } });
  assert.deepEqual(progress, ['headers', 'content']);
});

test('分镜网关用完输出 token 仍无正文时解释模型停止原因', async () => {
  const body = [
    'data: {"choices":[{"delta":{"reasoning_content":"[redacted]"}}]}', '',
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}', '',
    'data: {"choices":[],"usage":{"completion_tokens":8192}}', '',
    'data: [DONE]', '', '',
  ].join('\n');
  const api = createChatJsonModel({
    key: 'fixture-token', model: 'fixture-text', stream: true, maxTokens: 8192, reasoningEffort: 'low',
    endpoint: new URL('https://workflow-fixture.test/v1/chat/completions'),
    fetchImpl: async (_url, req) => {
      const sent = JSON.parse(req.body);
      assert.equal(sent.max_tokens, 8192);
      assert.equal(sent.reasoning_effort, 'low');
      assert.equal(sent.stream_options.include_usage, true);
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await assert.rejects(api.complete({ system: '测试', input: {} }), /未生成正文（finish_reason=length，已用 8192 个输出 token）/);
});

test('分镜检查失败保留失败状态，不报告阶段完成；重跑只复用成功检查点', async () => {
  const source = JSON.parse(await readFile(new URL('../storyboard_node_v1/input.example.json', import.meta.url), 'utf8'));
  const sample = JSON.parse(await readFile(new URL('../storyboard_node_v1/output.example.json', import.meta.url), 'utf8'));
  const scene = {
    id: source.scene_id, location: source.location, script: source.scene_script,
    spatial_context: source.spatial_context,
  };
  const params = {
    script: { script_outline: source.script_outline, scenes: [scene] },
    actionInputs: [{ script_outline: source.script_outline, scene }],
    actionResults: [{ status: 'ready', issues: [], scene_id: scene.id, action_sequence: source.action_sequence }],
  };
  const snapshot = structuredClone(params);
  const ready = { status: 'ready', issues: [], ...sample };
  const invalid = structuredClone(ready);
  delete invalid.shots[0].opening_camera.position;
  const events = [];
  const saved = new Map();
  const options = {
    maxAttempts: 1, onEvent: event => events.push(event),
    checkpoint: { read: async key => saved.get(key), write: async (key, value) => saved.set(key, value) },
  };
  const failed = await runStoryboardStage(params, mockModel(invalid), options);
  assert.equal(failed.all_ready, false);
  assert.equal(failed.storyboard_sheet, null);
  assert.equal(saved.size, 0, '不缓存未通过的分镜');
  assert.equal(events.some(event => event.type === 'stage_done'), false);
  assert.ok(events.some(event => event.type === 'storyboard_attempt' && event.status === 'invalid_output'));
  assert.equal(events.at(-1).type, 'stage_error');
  assert.equal(events.at(-1).all_ready, false);
  assert.match(events.at(-1).error, /opening_camera\.position/);

  events.length = 0;
  const recovered = await runStoryboardStage(params, mockModel(ready), options);
  assert.equal(recovered.all_ready, true);
  assert.ok(recovered.storyboard_sheet.shots.length);
  assert.equal(events.at(-1).type, 'stage_done');
  assert.equal(events.at(-1).all_ready, true);
  assert.equal(saved.size, 1);
  const cached = await runStoryboardStage(params, { complete: async () => { throw new Error('成功场次不应再次调用模型'); } }, options);
  assert.equal(cached.all_ready, true);
  saved.get('scene-001').shots[0].source_action_indices = [];
  const repairedCheckpoint = await runStoryboardStage(params, mockModel(ready), options);
  assert.equal(repairedCheckpoint.all_ready, true);
  assert.ok(saved.get('scene-001').shots[0].source_action_indices.length);
  await assert.rejects(runStoryboardStage({ ...params, actionResults: [] }, mockModel(ready), options), /场次数量/);
  await assert.rejects(runStoryboardStage({
    ...params, actionResults: [{ ...params.actionResults[0], scene_id: 'another_scene' }],
  }, mockModel(ready), options), /场次顺序/);
  assert.deepEqual(params, snapshot, '检查与重跑保留原始上游产出');
});

test('分镜流式响应提前关闭时提示失败，仍兼容返回普通 JSON 的网关', async () => {
  const options = {
    key: 'fixture-token', model: 'fixture-text', stream: true,
    endpoint: new URL('https://workflow-fixture.test/v1/chat/completions'),
  };
  const streamApi = createChatJsonModel({ ...options, fetchImpl: async () => new Response(
    'data: {"choices":[{"delta":{"content":"{}"}}]}\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  ) });
  await assert.rejects(streamApi.complete({ system: '测试', input: {} }), /流式响应提前中断/);
  const jsonApi = createChatJsonModel({ ...options, fetchImpl: async () => Response.json({
    choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
  }) });
  assert.equal(await jsonApi.complete({ system: '测试', input: {} }), '{}');
});
