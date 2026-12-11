import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  buildArtInput,
  buildDirectionSpec,
  buildFinalBundle,
  buildScriptInput,
  buildScriptNodeInput,
  countEnglishWords,
  createSession,
  parseModelJson,
  runTurn,
} from './node.mjs';

const example = JSON.parse(
  await readFile(new URL('./input.example.json', import.meta.url), 'utf8'),
);

const ORIGINAL_LINES = [
  {
    line_id: 'L1',
    speaker: 'leo',
    text_en: 'Look! A small puppy is sitting under the bench.',
    text_zh: '快看！长椅下面坐着一只小狗。',
  },
  {
    line_id: 'L2',
    speaker: 'mia',
    text_en: 'Oh, it looks hungry and cold. Whose dog is it?',
    text_zh: '哎呀，它看起来又饿又冷。这是谁的狗呀？',
  },
  {
    line_id: 'L3',
    speaker: 'sam',
    text_en: 'Wait, it has a blue collar with a name tag. It says Coco!',
    text_zh: '等等，它戴着一个带名牌的蓝色项圈，上面写着 Coco！',
  },
  {
    line_id: 'L4',
    speaker: 'ms_chen',
    text_en: "Good eyes, Sam! Let's call the number on the tag and give Coco some warm water.",
    text_zh: '好眼力，Sam！我们打名牌上的电话，再给 Coco 喝点温水吧。',
  },
  {
    line_id: 'L5',
    speaker: 'leo',
    text_en: "Don't worry, Coco. Your owner will come soon!",
    text_zh: '别担心，Coco，你的主人很快就会来的！',
  },
];

function makeDraft({
  visualStyle = { status: 'pending', label: '待定', details: '等待用户选择画面风格' },
  cameraFeel = { status: 'pending', label: '待定', details: '等待用户选择镜头感' },
  durationRange = {
    status: 'pending',
    min_sec: 75,
    max_sec: 100,
    pacing_label: '标准教学情景节奏',
    note: '区间为弹性参考，最终时长由下游分镜表演与朗读节奏自然决定',
  },
  contentStatus = 'proposed',
  includeAllOriginal = true,
} = {}) {
  const beat4Dialogues = [
    {
      speaker: 'leo',
      text_en: ORIGINAL_LINES[4].text_en,
      text_zh: ORIGINAL_LINES[4].text_zh,
      source_type: 'original',
      original_line_id: 'L5',
    },
    {
      speaker: 'mia',
      text_en: 'Drink slowly, little Coco.',
      text_zh: '慢慢喝呀，小 Coco。',
      source_type: 'added',
      original_line_id: null,
    },
  ];
  if (!includeAllOriginal) {
    beat4Dialogues.shift();
  }

  return {
    meta: {
      title_zh: '长椅下的小狗 Coco',
      title_en: 'Coco Under the Bench',
      logline: '放学后，三名学生与陈老师在校园小公园发现迷路小狗 Coco，齐心帮它联系主人并照顾它。',
      teaching_context: '校园课后偶遇与互助关怀（观察描述、询问归属与安慰表达）',
      target_audience: '小学高年级英语学习者',
    },
    source_material: {
      raw_text: example.source_text,
      word_count: 60,
      original_lines: structuredClone(ORIGINAL_LINES),
    },
    direction: {
      visual_style: visualStyle,
      camera_feel: cameraFeel,
      duration_range: durationRange,
    },
    characters: {
      status: contentStatus,
      items: [
        {
          id: 'leo',
          name: 'Leo',
          role: '热心细心的男生',
          personality: '开朗、富有同情心',
          appearance: '10岁左右男生，短黑发，明黄色连帽卫衣',
          visual_detail: '牛仔裤，背蓝色双肩书包，运动鞋',
        },
        {
          id: 'mia',
          name: 'Mia',
          role: '温柔善良的女生',
          personality: '细心体贴、容易共情',
          appearance: '10岁左右女生，双马尾扎红色发圈，浅蓝针织开衫',
          visual_detail: '白色百褶裙，白色运动鞋',
        },
        {
          id: 'sam',
          name: 'Sam',
          role: '善于观察的男生',
          personality: '机敏、专注细节',
          appearance: '10岁左右男生，圆框眼镜，绿色条纹T恤',
          visual_detail: '卡其短裤，深色运动鞋',
        },
        {
          id: 'ms_chen',
          name: 'Ms. Chen',
          role: '随行的英语老师',
          personality: '温和沉稳、善于鼓励学生',
          appearance: '30岁左右女老师，低马尾，米色风衣外套',
          visual_detail: '手提米色帆布包，浅色平底鞋',
        },
      ],
    },
    locations: {
      status: contentStatus,
      items: [
        {
          id: 'school_park_bench',
          name: '校园小公园林荫长椅旁',
          is_primary: true,
          time_of_day: '放学后的金色傍晚',
          visual_detail: '落叶铺地的林荫小径，木质长椅旁有低矮灌木，暖黄夕阳斜照',
        },
      ],
    },
    props: {
      status: contentStatus,
      items: [
        {
          id: 'wooden_bench',
          name: '木质长椅',
          appearance: '深色木质双人长椅',
          visual_detail: '扶手略有磨损，椅面落着几片黄叶',
          placement: 'in_scene',
          location_id: 'school_park_bench',
          needs_reference_image: false,
        },
        {
          id: 'blue_collar',
          name: '蓝色项圈与金属名牌',
          appearance: '蓝色尼龙项圈配圆形金属名牌',
          visual_detail: '名牌刻有 Coco 字样与电话号码',
          placement: 'in_scene',
          location_id: 'school_park_bench',
          needs_reference_image: true,
        },
        {
          id: 'thermos',
          name: '保温水壶与纸杯',
          appearance: '银色保温杯与白色纸杯',
          visual_detail: '杯口冒着淡淡热气',
          placement: 'held_by_character',
          location_id: 'school_park_bench',
          needs_reference_image: false,
        },
        {
          id: 'phone',
          name: '手机',
          appearance: '黑色直板智能手机',
          visual_detail: '屏幕亮着拨号界面',
          placement: 'held_by_character',
          location_id: 'school_park_bench',
          needs_reference_image: false,
        },
      ],
    },
    story_beats: {
      status: contentStatus,
      adaptation_note: '原课文 5 句对白 100% 保留，新增 2 句贴合小学难度的自然衔接英文以撑起 1~2 分钟语境。',
      items: [
        {
          beat_id: 'B1',
          beat_type: '开场铺垫',
          visual_action: '放学铃声渐远，Leo、Mia、Sam 和陈老师一边说笑一边走过落叶纷飞的校园小公园。Leo 忽然停下脚步，指向木质长椅下方瑟瑟发抖的小白狗。',
          mood: '轻松转为好奇',
          dialogues: [
            {
              speaker: 'ms_chen',
              text_en: 'What a nice afternoon after class!',
              text_zh: '放学后的午后真舒服呀！',
              source_type: 'added',
              original_line_id: null,
            },
            {
              speaker: 'leo',
              text_en: ORIGINAL_LINES[0].text_en,
              text_zh: ORIGINAL_LINES[0].text_zh,
              source_type: 'original',
              original_line_id: 'L1',
            },
          ],
        },
        {
          beat_id: 'B2',
          beat_type: '语境展开',
          visual_action: '四人轻轻围过去蹲下。Mia 皱起眉头看着轻轻发抖的小狗，Sam 凑近观察小狗脖子上的蓝色项圈，眼睛一亮指着名牌。',
          mood: '关切与发现惊喜',
          dialogues: [
            {
              speaker: 'mia',
              text_en: ORIGINAL_LINES[1].text_en,
              text_zh: ORIGINAL_LINES[1].text_zh,
              source_type: 'original',
              original_line_id: 'L2',
            },
            {
              speaker: 'sam',
              text_en: ORIGINAL_LINES[2].text_en,
              text_zh: ORIGINAL_LINES[2].text_zh,
              source_type: 'original',
              original_line_id: 'L3',
            },
          ],
        },
        {
          beat_id: 'B3',
          beat_type: '小波折/互动高潮',
          visual_action: '陈老师笑着竖起大拇指表扬 Sam，随即掏出手机准备拨打名牌上的号码，同时从帆布包里拿出保温杯倒出温水递给孩子们。',
          mood: '温暖积极',
          dialogues: [
            {
              speaker: 'ms_chen',
              text_en: ORIGINAL_LINES[3].text_en,
              text_zh: ORIGINAL_LINES[3].text_zh,
              source_type: 'original',
              original_line_id: 'L4',
            },
          ],
        },
        {
          beat_id: 'B4',
          beat_type: '趣味/温暖收尾',
          visual_action: '小狗 Coco 摇着尾巴小口喝水，Leo 轻抚它的头温柔安慰，远处传来焦急又欣喜的呼唤声，大家微笑抬头望去。',
          mood: '治愈温馨',
          dialogues: beat4Dialogues,
        },
      ],
    },
    dialogue_summary: {
      original_line_count: 5,
      added_line_count: 2,
      all_original_preserved: includeAllOriginal,
    },
  };
}

function makeMockModel(...responses) {
  const calls = [];
  return {
    calls,
    async complete(request) {
      calls.push(request);
      assert.ok(responses.length > 0, '意外的额外模型调用');
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'string' ? next : JSON.stringify(next);
    },
  };
}

test('方案 B 完整多轮流程：首轮拟初稿 → 合并定调 → 审阅 → 定稿并无缝导出 script_node_v1 输入', async () => {
  const updaterModel = makeMockModel(
    // Turn 1: 首轮自动出初稿 + 合并询问画风和时长范围
    {
      stage: 'collecting_direction',
      next_focus: ['visual_style', 'duration_range'],
      changed_fields: ['meta', 'source_material', 'characters', 'setting', 'story_beats'],
      change_summary: '已拆解英语课文 5 句原台词并生成 4 人设与 4 拍初稿。',
      guardrail_notes: [],
      missing_items: ['visual_style', 'duration_range', 'camera_feel'],
      draft_outline: makeDraft(),
    },
    // Turn 2: 选完画风与时长范围 → 进入镜头感 + 初稿审阅
    {
      stage: 'refining_outline',
      next_focus: ['camera_feel', 'review_draft'],
      changed_fields: ['direction.visual_style', 'direction.duration_range'],
      change_summary: '已确认温暖3D动画风与约 75~100 秒弹性时长区间。',
      guardrail_notes: [],
      missing_items: ['camera_feel', 'characters', 'story_beats'],
      draft_outline: makeDraft({
        visualStyle: { status: 'confirmed', label: '温暖3D动画', details: '皮克斯质感柔和暖光，人物表情生动。' },
        durationRange: {
          status: 'confirmed',
          min_sec: 75,
          max_sec: 100,
          pacing_label: '标准教学情景节奏',
          note: '弹性参考区间',
        },
      }),
    },
    // Turn 3: 选完镜头感并表示初稿满意 → ready_to_confirm
    {
      stage: 'ready_to_confirm',
      next_focus: ['final_confirmation'],
      changed_fields: ['direction.camera_feel', 'characters', 'locations', 'props', 'story_beats'],
      change_summary: '已确认清晰教学对话感镜头，人物与剧情初稿确认满意。',
      guardrail_notes: [],
      missing_items: [],
      draft_outline: makeDraft({
        visualStyle: { status: 'confirmed', label: '温暖3D动画', details: '皮克斯质感柔和暖光，人物表情生动。' },
        cameraFeel: { status: 'confirmed', label: '清晰教学对话感', details: '平稳机位，多中近景突出表情与口型。' },
        durationRange: {
          status: 'confirmed',
          min_sec: 75,
          max_sec: 100,
          pacing_label: '标准教学情景节奏',
          note: '弹性参考区间',
        },
        contentStatus: 'confirmed',
      }),
    },
    // Turn 4: 用户点击确认定稿 → confirmed
    {
      stage: 'confirmed',
      next_focus: [],
      changed_fields: ['stage'],
      change_summary: '用户已确认最终剧本大纲。',
      guardrail_notes: [],
      missing_items: [],
      draft_outline: makeDraft({
        visualStyle: { status: 'confirmed', label: '温暖3D动画', details: '皮克斯质感柔和暖光，人物表情生动。' },
        cameraFeel: { status: 'confirmed', label: '清晰教学对话感', details: '平稳机位，多中近景突出表情与口型。' },
        durationRange: {
          status: 'confirmed',
          min_sec: 75,
          max_sec: 100,
          pacing_label: '标准教学情景节奏',
          note: '弹性参考区间',
        },
        contentStatus: 'confirmed',
      }),
    },
  );

  const guideModel = makeMockModel(
    // Turn 1 Guide
    {
      assistant_reply: '我已读懂这篇公园救助小狗 Coco 的英语课文，右侧已生成第一版完整初稿。我们先一起定下画面风格和大致时长范围吧！',
      option_groups: [
        {
          group_id: 'visual_style',
          title: '1. 选择画面风格',
          selection_mode: 'single',
          required: true,
          allow_custom: true,
          custom_placeholder: '可自定义画风',
          options: [
            { option_id: 's1', label: '温暖3D动画', description: '傍晚校园暖光与毛茸茸小狗细节很出彩', payload: '温暖3D动画' },
            { option_id: 's2', label: '清新日系手绘', description: '水彩质感轻柔舒缓', payload: '清新日系手绘' },
          ],
        },
        {
          group_id: 'duration_range',
          title: '2. 选择大致时长范围',
          selection_mode: 'single',
          required: true,
          allow_custom: true,
          custom_placeholder: '可输入大致区间',
          options: [
            { option_id: 'd1', label: '约 60~80 秒（紧凑明快）', description: '紧扣课文，少量开场铺垫', payload: '约 60~80 秒' },
            { option_id: 'd2', label: '约 75~100 秒（标准教学情景）', description: '完整起承转合，新增 2~4 句自然英文', payload: '约 75~100 秒' },
          ],
        },
      ],
      ui_hints: {
        highlight_sections: ['characters', 'story_beats'],
        can_confirm_final: false,
        input_placeholder: '可同时点选两组按钮后发送',
      },
    },
    // Turn 2 Guide
    {
      assistant_reply: '画风和约 75~100 秒节奏已同步到右侧！接下来选一下镜头感，并看看右侧暂拟的 4 个角色和 2 句新增英文是否需要调整。',
      option_groups: [
        {
          group_id: 'camera_feel',
          title: '1. 选择镜头感',
          selection_mode: 'single',
          required: true,
          allow_custom: true,
          custom_placeholder: '自定义镜头感',
          options: [
            { option_id: 'c1', label: '清晰教学对话感', description: '平稳中近景，清楚展现表情与口型', payload: '清晰教学对话感' },
            { option_id: 'c2', label: '活泼灵动动画感', description: '轻快跟拍与趣味特写', payload: '活泼灵动动画感' },
          ],
        },
        {
          group_id: 'review_draft',
          title: '2. 初稿人设与剧情审阅',
          selection_mode: 'single',
          required: true,
          allow_custom: true,
          custom_placeholder: '或直接写明修改意见',
          options: [
            { option_id: 'r1', label: '人设和剧情都很满意，不用改', description: '直接进入终稿确认', payload: '人设和剧情不用改' },
            { option_id: 'r2', label: '想微调人物或新增英文台词', description: '告诉我你想改哪一处', payload: '想微调人物或台词' },
          ],
        },
      ],
      ui_hints: {
        highlight_sections: ['direction.visual_style', 'direction.duration_range'],
        can_confirm_final: false,
        input_placeholder: '点选或打字补充...',
      },
    },
    // Turn 3 Guide
    {
      assistant_reply: '所有设定已就绪：温暖3D动画、清晰教学对话感、约 75~100 秒弹性区间，5 句原课文全部保留并新增 2 句衔接英文。确认无误即可定稿！',
      option_groups: [
        {
          group_id: 'final_confirmation',
          title: '最终确认',
          selection_mode: 'single',
          required: true,
          allow_custom: true,
          custom_placeholder: '或直接输入最后微调意见',
          options: [
            { option_id: 'confirm_final', label: '确认定稿，生成最终剧本大纲', description: '锁定大纲并导出给 script_node_v1', payload: '确认定稿' },
            { option_id: 'edit_more', label: '再微调一下', description: '继续修改任意部分', payload: '再微调一下' },
          ],
        },
      ],
      ui_hints: {
        highlight_sections: ['direction.camera_feel'],
        can_confirm_final: true,
        input_placeholder: '确认定稿或输入修改意见...',
      },
    },
    // Turn 4 Guide (confirmed)
    {
      assistant_reply: '剧本大纲已定稿并锁定，可直接进入下游 script_node_v1 拆场与扩写！',
      option_groups: [],
      ui_hints: {
        highlight_sections: ['meta'],
        can_confirm_final: false,
        input_placeholder: '大纲已定稿',
      },
    },
  );

  let session = createSession({ source_text: example.source_text });

  // Turn 1
  const t1 = await runTurn(session, { source_text: example.source_text }, { updaterModel, guideModel });
  assert.equal(t1.stage, 'collecting_direction');
  assert.equal(t1.option_groups.length, 2);
  assert.equal(t1.draft_outline.dialogue_summary.original_line_count, 5);
  assert.equal(t1.draft_outline.dialogue_summary.added_line_count, 2);
  assert.equal(t1.draft_outline.dialogue_summary.all_original_preserved, true);
  assert.equal(t1.draft_outline.source_material.word_count, countEnglishWords(example.source_text));
  assert.equal(t1.script_node_input, null);
  assert.equal(t1.script_input, null);
  assert.equal(t1.art_input, null);
  assert.equal(t1.direction_spec, null);
  assert.match(updaterModel.calls[0].system, /大纲状态引擎/);
  assert.match(guideModel.calls[0].system, /互动编剧导演搭档/);
  session = t1.session;

  // Turn 2
  const t2 = await runTurn(
    session,
    {
      selected_options: [
        { group_id: 'visual_style', option_id: 's1', label: '温暖3D动画', payload: '温暖3D动画' },
        { group_id: 'duration_range', option_id: 'd2', label: '约 75~100 秒', payload: '约 75~100 秒' },
      ],
    },
    { updaterModel, guideModel },
  );
  assert.equal(t2.stage, 'refining_outline');
  assert.deepEqual(t2.next_focus, ['camera_feel', 'review_draft']);
  session = t2.session;

  // Turn 3
  const t3 = await runTurn(
    session,
    {
      selected_options: [
        { group_id: 'camera_feel', option_id: 'c1', label: '清晰教学对话感', payload: '清晰教学对话感' },
        { group_id: 'review_draft', option_id: 'r1', label: '不用改', payload: '人设和剧情不用改' },
      ],
    },
    { updaterModel, guideModel },
  );
  assert.equal(t3.stage, 'ready_to_confirm');
  assert.equal(t3.ui_hints.can_confirm_final, true);
  session = t3.session;

  // Turn 4
  const t4 = await runTurn(
    session,
    { selected_options: [{ group_id: 'final_confirmation', option_id: 'confirm_final', label: '确认定稿', payload: '确认定稿' }] },
    { updaterModel, guideModel },
  );
  assert.equal(t4.stage, 'confirmed');
  assert.deepEqual(t4.option_groups, []);
  assert.ok(t4.script_input?.script_outline);
  assert.ok(t4.art_input?.characters?.length);
  assert.ok(t4.direction_spec?.camera_feel?.label);

  // 验证 script_input：纯叙事散文 + ID 结构化，不含画风/镜头感标签
  const scriptInput = buildScriptInput(t4.session);
  for (const line of ORIGINAL_LINES) {
    assert.ok(
      scriptInput.script_outline.includes(line.text_en),
      '导出的 script_outline 必须逐字包含原课文：' + line.text_en,
    );
  }
  assert.ok(scriptInput.script_outline.includes('What a nice afternoon after class!'));
  assert.equal(scriptInput.script_outline.includes('约 75~100 秒'), false);
  assert.equal(scriptInput.script_outline.includes('温暖3D动画'), false);
  assert.equal(scriptInput.script_outline.includes('清晰教学对话感'), false);
  assert.deepEqual(scriptInput.target_duration_range, { min_sec: 75, max_sec: 100 });
  assert.ok(scriptInput.characters.every(c => c.id && c.appearance && !c.name));
  assert.ok(scriptInput.locations.some(l => l.is_primary));
  assert.ok(scriptInput.locked_dialogue.every(d => typeof d.speaker === 'string' && d.line));
  assert.equal(scriptInput.locked_dialogue[0].speaker, 'ms_chen');

  const art = buildArtInput(t4.session);
  assert.equal(art.visual_style.label, '温暖3D动画');
  assert.ok(art.props.every(p => p.location_id === 'school_park_bench'));

  const direction = buildDirectionSpec(t4.session);
  assert.equal(direction.camera_feel.label, '清晰教学对话感');

  // 兼容旧命名
  assert.deepEqual(buildScriptNodeInput(t4.session), scriptInput);

  const bundle = buildFinalBundle(t4.session);
  assert.equal(bundle.turn_count, 4);
  assert.equal(bundle.stage, 'confirmed');
  assert.ok(bundle.script_input && bundle.art_input && bundle.direction_spec);
});

test('护栏测试 1：Step 1 漏掉原课文句子时自动带反馈重试并修正', async () => {
  const updaterModel = makeMockModel(
    // 第一次返回漏掉了 L5
    {
      stage: 'collecting_direction',
      next_focus: ['visual_style', 'duration_range'],
      changed_fields: ['story_beats'],
      change_summary: '初稿',
      guardrail_notes: [],
      missing_items: ['visual_style'],
      draft_outline: makeDraft({ includeAllOriginal: false }),
    },
    // 第二次修正补回 L5
    {
      stage: 'collecting_direction',
      next_focus: ['visual_style', 'duration_range'],
      changed_fields: ['story_beats'],
      change_summary: '已补全所有原课文台词。',
      guardrail_notes: [],
      missing_items: ['visual_style', 'duration_range'],
      draft_outline: makeDraft({ includeAllOriginal: true }),
    },
  );
  const guideModel = makeMockModel({
    assistant_reply: '初稿已完成，原文 5 句全部保留。',
    option_groups: [
      {
        group_id: 'visual_style',
        title: '画面风格',
        selection_mode: 'single',
        allow_custom: true,
        options: [
          { option_id: 'a', label: '温暖3D动画', description: '暖色立体', payload: '温暖3D动画' },
          { option_id: 'b', label: '手绘绘本', description: '绘本柔和', payload: '手绘绘本' },
        ],
      },
    ],
    ui_hints: { highlight_sections: ['story_beats'], can_confirm_final: false, input_placeholder: '请选择' },
  });

  const res = await runTurn(
    createSession(),
    { source_text: example.source_text },
    { updaterModel, guideModel },
  );
  assert.equal(updaterModel.calls.length, 2);
  assert.match(updaterModel.calls[1].feedback, /遗漏了原课文必留句.*L5/);
  assert.equal(res.draft_outline.dialogue_summary.all_original_preserved, true);
});

test('护栏测试 2：用户要求精确固定秒数（如刚好 90 秒）时强制规整为弹性区间并通知 Step 2', async () => {
  const updaterModel = makeMockModel({
    stage: 'refining_outline',
    next_focus: ['camera_feel'],
    changed_fields: ['direction.duration_range', 'direction.visual_style'],
    change_summary: '记录画风和时长。',
    guardrail_notes: [],
    missing_items: ['camera_feel'],
    draft_outline: makeDraft({
      visualStyle: { status: 'confirmed', label: '温暖3D动画', details: '暖色3D' },
      // 模拟模型错误输出了单点 90~90 秒
      durationRange: {
        status: 'confirmed',
        min_sec: 90,
        max_sec: 90,
        pacing_label: '固定节奏',
        note: '',
      },
    }),
  });
  const guideModel = makeMockModel({
    assistant_reply: '已把时长设为 80~100 秒的弹性范围，最终时长会随朗读和镜头节奏自然调整。',
    option_groups: [
      {
        group_id: 'camera_feel',
        title: '选择镜头感',
        selection_mode: 'single',
        allow_custom: true,
        options: [
          { option_id: 'c1', label: '清晰教学对话感', description: '机位稳定', payload: '清晰教学对话感' },
          { option_id: 'c2', label: '灵动动画感', description: '节奏轻快', payload: '灵动动画感' },
        ],
      },
    ],
    ui_hints: { highlight_sections: ['direction.duration_range'], can_confirm_final: false, input_placeholder: '请选择镜头感' },
  });

  const session = createSession({ source_text: example.source_text });
  session.turn_count = 1;
  session.draft_outline = makeDraft();

  const res = await runTurn(
    session,
    { user_text: '我要温暖3D动画，时长必须刚好90秒' },
    { updaterModel, guideModel },
  );

  const dur = res.draft_outline.direction.duration_range;
  assert.ok(dur.max_sec - dur.min_sec >= 15, '区间跨度必须至少 15 秒');
  assert.equal(dur.min_sec, 80);
  assert.equal(dur.max_sec, 100);
  assert.ok(res.guardrail_notes.some(n => /弹性范围|不能定死/.test(n)));
  assert.ok(guideModel.calls[0].input.guardrail_notes.length > 0, '护栏提示必须传递给 Step 2');
});

test('护栏测试 3：导演项未齐时禁止误定稿（定稿门禁）', async () => {
  const updaterModel = makeMockModel({
    stage: 'confirmed', // 模拟模型误判已定稿，但 camera_feel 仍是 pending
    next_focus: [],
    changed_fields: ['direction.visual_style'],
    change_summary: '尝试定稿',
    guardrail_notes: [],
    missing_items: [],
    draft_outline: makeDraft({
      visualStyle: { status: 'confirmed', label: '温暖3D动画', details: '暖光' },
      durationRange: { status: 'confirmed', min_sec: 75, max_sec: 100, pacing_label: '标准', note: '弹性' },
      cameraFeel: { status: 'pending', label: '待定', details: '待定' },
    }),
  });
  const guideModel = makeMockModel({
    assistant_reply: '还差镜头感没有确定，我们先选一下镜头感再定稿。',
    option_groups: [
      {
        group_id: 'camera_feel',
        title: '选择镜头感',
        selection_mode: 'single',
        allow_custom: true,
        options: [
          { option_id: 'c1', label: '清晰教学对话感', description: '平稳清晰', payload: '清晰教学对话感' },
          { option_id: 'c2', label: '温暖电影感', description: '光影细腻', payload: '温暖电影感' },
        ],
      },
    ],
    ui_hints: { highlight_sections: ['direction.camera_feel'], can_confirm_final: false, input_placeholder: '请选择' },
  });

  const session = createSession({ source_text: example.source_text });
  session.turn_count = 1;
  session.draft_outline = makeDraft();

  const res = await runTurn(session, { user_text: '直接定稿吧' }, { updaterModel, guideModel });
  assert.equal(res.stage, 'refining_outline');
  assert.deepEqual(res.next_focus, ['camera_feel']);
  assert.equal(res.script_node_input, null);
  assert.ok(res.guardrail_notes.some(n => /camera_feel/.test(n)));
});

test('parseModelJson 支持解析带 markdown 代码块包裹的 JSON', () => {
  const parsed = parseModelJson('```json\n{"ok": true, "n": 2}\n```');
  assert.deepEqual(parsed, { ok: true, n: 2 });
});

test('buildScriptInput 自动过滤 narrator 动作引导句，避免拼成“旁白说”噪声', () => {
  const draft = makeDraft({
    visualStyle: { status: 'confirmed', label: '手绘2D', details: '柔和线稿' },
    cameraFeel: { status: 'confirmed', label: '教学对话', details: '中近景正反打' },
    durationRange: { status: 'confirmed', min_sec: 80, max_sec: 110, pacing_label: '标准', note: '弹性' },
    contentStatus: 'confirmed',
  });
  draft.story_beats.items[0].dialogues.unshift({
    speaker: 'narrator',
    text_en: 'Leo raises his hand and asks,',
    text_zh: 'Leo 举起手问道：',
    source_type: 'original',
    original_line_id: 'L0',
  });
  const si = buildScriptInput(draft);
  assert.equal(si.script_outline.includes('旁白说'), false);
  assert.equal(si.script_outline.includes('Leo raises his hand and asks,'), false);
  assert.equal(si.locked_dialogue.some(d => d.speaker === 'narrator'), false);
  assert.ok(si.script_outline.includes(ORIGINAL_LINES[0].text_en));
});

