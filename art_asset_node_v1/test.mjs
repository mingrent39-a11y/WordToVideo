import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { previewCameraSetup } from '../camera_setup_node_v1/node.mjs';
import { previewKeyframe } from '../keyframe_node_v1/node.mjs';
import { buildArtAssetInput } from '../script_node_v1/node.mjs';
import { checkSceneViews } from '../storyboard_node_v1/opening-camera.mjs';
import { probeImageDimensions } from './crop_grid.mjs';
import {
  collectArtInput,
  collectAssets,
  collectScriptAssets,
  createArtAssets,
  planArtAssets,
  previewArtAssets,
} from './node.mjs';

const exec = promisify(execFile);

const exampleInput = JSON.parse(
  await readFile(new URL('./input.example.json', import.meta.url), 'utf8'),
);

const sampleAssetPlan = {
  characters: [
    {
      id: '诺亚',
      fixed_appearance: '8岁亚裔男孩，蓬松棕色短发，圆脸大眼睛，自然微笑；身穿浅蓝白细条纹短袖T恤、深蓝色背带短裤、白色短袜与白色帆布鞋。',
      side_and_back_details: '侧面见微翘前额刘海与背带金属扣；背面见后脑勺蓬松短发、深蓝背带在后背交叉固定，以及白色帆布鞋后跟。',
    },
    {
      id: 'Amy',
      fixed_appearance: '8岁女孩，齐肩黑色直发，左侧刘海别一枚红色小发卡，温和微笑；身穿米白针织开衫内搭白衬衫、浅灰格纹百褶裙、白色中筒袜与棕色圆头小皮鞋。',
      side_and_back_details: '右侧无发卡仅左侧有红色发卡；背面见齐肩黑直发顺垂至肩头、米白针织开衫平整后背、灰格纹百褶裙均匀褶皱与棕色小皮鞋后跟。',
    },
  ],
  props: [
    {
      id: 'cat_drawing',
      name: '猫画',
      fixed_appearance: '一张标准A4尺寸的白色素描画纸，纸面略带手绘纸纹理，边缘平整。',
      view_details: {
        front: '正面中央用彩色蜡笔画着一只圆脸、长胡须、大眼睛的可爱橘色小猫，线条童趣自然。',
        side: '90度侧面仅见极薄的白色画纸侧边轮廓，纸面平直无折痕。',
        back: '背面为完全干净的纯白素描纸背面纹理，无任何画作图案或透印。',
      },
    },
    {
      id: 'tape',
      name: '胶带',
      fixed_appearance: '一卷标准文具透明胶带，卷径约5厘米、宽约1.8厘米，半透明淡黄色胶带缠绕在米色纸质圆形卷芯上。',
      view_details: {
        front: '正面可见完整圆环形胶带外圈与中空米色纸芯，外圈有柔和塑料反光。',
        side: '90度侧面展示胶带约1.8厘米的宽度、多层半透明缠绕质感与整齐切口边缘。',
        back: '背面同样为对称圆环形淡黄半透明胶带与米色纸芯，保持一致的光泽与厚度。',
      },
    },
  ],
  locations: [
    {
      id: 'classroom',
      name: '教室',
      spatial_blueprint: {
        overall_description: '明亮温馨的现代小学教室，无人空场，木质课桌椅按两列整齐排列，浅木色与柔和米白主调。',
        floor_and_ceiling: '浅色实木拼接地板；白色平顶天花板配两排关闭状态的矩形吸顶灯，层高约3.2米。',
        lighting: '上午温暖柔和的自然日光仅从西墙一整排大玻璃窗斜射入室内，在浅木地板上形成清晰斜向亮斑，室内灯关闭。',
        fixed_states: '空白无任何张贴物的软木展示板；黑板擦拭干净无字迹；课桌桌面完全清空无书本文具。',
        camera_lens: '24mm广角平视镜头',
        walls: {
          front: '主视面：中央挂大型墨绿色黑板，黑板下方是粉笔槽与原木讲台，上方挂着简洁圆形挂钟。',
          back: '相对面：米白色后墙，下方并排摆放两排齐腰高的原木书架与木质学生储物柜，墙面简洁留白。',
          left: '左侧面：一整排带浅木窗框的大面积落地玻璃窗，窗外隐约可见明亮绿树，窗台干净。',
          right: '右侧面：前段靠北为带上部玻璃窗的浅木色走廊门，中后段靠南墙面挂着一大块空白软木作品展示板。',
        },
        views: [
          {
            direction: 'front',
            angle: '机位在教室后部中央，平视，面向前方黑板与讲台拍摄（正视角）',
            camera_position: '相机位于后墙储物柜前方中央，人眼平视高度，正对前方黑板墙。',
            view_geometry: '前景两列课桌椅朝向北墙黑板（镜头看到椅背）；左墙西窗；正前方黑板讲台挂钟；右墙由近到远为空白软木板、更远处走廊木门。',
            visible_left: '左侧大面积木框玻璃窗沿左边缘向前延伸',
            visible_center: '整齐排列的木质课桌椅通向原木讲台与墨绿色黑板',
            visible_right: '右侧由近到远为空白软木展示板与走廊木门',
            lighting_in_view: '上午自然光从画面左侧玻璃窗斜射进来，物体右侧有柔和长影',
          },
          {
            direction: 'left',
            angle: '机位在教室右侧偏中，平视，面向左侧一整排玻璃窗拍摄（左视角）',
            camera_position: '相机在右侧走廊门附近向教室内平视，正对左侧大玻璃窗墙面。',
            view_geometry: '前景课桌椅统一朝向画面右侧（北墙黑板方向）；左缘衔接南墙书架；中央一整排木框落地窗；右缘衔接黑板左角与讲台。',
            visible_left: '后墙边角的原木书架与储物柜边缘',
            visible_center: '一整排明亮的木框大玻璃窗及窗前整齐的木质课桌椅侧面',
            visible_right: '前方墙角衔接原木讲台一端与墨绿色黑板左边缘',
            lighting_in_view: '逆光视角，温暖明亮的上午日光正对镜头从大玻璃窗透入，地面有柔和光斑',
          },
          {
            direction: 'right',
            angle: '机位在教室左侧靠窗，平视，面向右侧走廊门与作品展示墙拍摄（右视角）',
            camera_position: '相机背靠左侧玻璃窗，平视正对右侧墙面的走廊木门与软木作品展示板。',
            view_geometry: '前景课桌椅统一朝向画面左侧（北墙黑板方向）；左缘衔接黑板右角；东墙由左到右为走廊木门、空白软木展示板；右缘衔接南墙储物柜。',
            visible_left: '前方墙角衔接黑板右边缘与讲台一侧，紧邻带玻璃的走廊木门',
            visible_center: '右侧墙面中央的空白软木作品展示板与留白墙面',
            visible_right: '后墙边角衔接原木储物柜与书架一端',
            lighting_in_view: '顺光视角，来自背后窗户的温暖上午日光均匀照亮走廊门与软木展示板',
          },
          {
            direction: 'back',
            angle: '机位在教室前方讲台前，平视，反向回望后墙书架与储物柜拍摄（反视角）',
            camera_position: '相机背靠讲台与黑板，人眼平视高度，朝教室后方书架墙反向拍摄。',
            view_geometry: '前景课桌椅仍朝向北墙黑板（即正对镜头，清晰露出课桌前挡板与椅面正面，绝非椅背）；左墙东墙由前景近处到远处依次为最左缘走廊木门、更深处空白软木板；正前方后墙书架储物柜；右墙西侧大落地窗。',
            visible_left: '原东墙由近到远为紧贴左缘的走廊木门与更深处的空白软木板',
            visible_center: '正对镜头的课桌椅正面与后墙整齐的原木书架和储物柜',
            visible_right: '原左侧大面积玻璃窗此时位于画面右侧，沿右边缘向后延伸',
            lighting_in_view: '上午自然光从画面右侧玻璃窗斜射进来，物体左侧有柔和阴影',
          },
        ],
      },
    },
  ],
};

function mockPlanner(...replies) {
  const calls = [];
  return {
    calls,
    async complete(req) {
      calls.push(req);
      assert.ok(replies.length, '意外的额外规划模型调用');
      const next = replies.shift();
      return typeof next === 'string' ? next : JSON.stringify(next);
    },
  };
}

test('art_input 收集：签发 ID、placement 与 visual_style', () => {
  const collected = collectArtInput(exampleInput);
  assert.equal(collected.source, 'art_input');
  assert.equal(collected.visual_style.label, '温暖绘本水彩电影感');
  assert.equal(collected.characters.length, 2);
  assert.equal(collected.locations[0].id, 'classroom');
  assert.equal(collected.props.length, 2);
  assert.ok(collected.props.every(p => p.placement === 'held_by_character'));
  assert.equal(collectAssets(exampleInput).source, 'art_input');
});

test('确定性收集：跨场去重人物/道具/场景、校验固定形象并提取 visual_style', () => {
  // 旧 script.scenes 路径：去掉 art_input 后回退
  const scriptOnly = structuredClone(exampleInput);
  delete scriptOnly.art_input;
  const collected = collectScriptAssets(scriptOnly);
  assert.equal(collected.visual_style.label, '温暖绘本水彩电影感');
  assert.equal(collected.characters.length, 2);
  assert.deepEqual(collected.characters[0].scene_ids, ['scene_001', 'scene_002']);
  assert.equal(collected.props.length, 2);
  assert.deepEqual(collected.props.map(p => ({ id: p.id, scenes: p.scene_ids })), [
    { id: 'cat_drawing', scenes: ['scene_001', 'scene_002'] },
    { id: 'tape', scenes: ['scene_002'] },
  ]);
  assert.equal(collected.locations.length, 1);
  assert.deepEqual(collected.locations[0].scene_ids, ['scene_001', 'scene_002']);

  const noStyleField = structuredClone(scriptOnly);
  delete noStyleField.visual_style;
  assert.equal(collectScriptAssets(noStyleField).visual_style.label, '温暖绘本水彩电影感');

  const mutatedChar = structuredClone(scriptOnly);
  mutatedChar.scenes[1].characters[0].appearance = '换了红色羽绒服';
  assert.throws(() => collectScriptAssets(mutatedChar), /外观与前场不一致.*固定唯一/);

  const legacyProps = structuredClone(scriptOnly);
  legacyProps.scenes[0].props = ['一张猫画'];
  legacyProps.scenes[1].props = ['一张猫画', '胶带'];
  const legacyCollected = collectScriptAssets(legacyProps);
  assert.equal(legacyCollected.props.length, 2);
  assert.deepEqual(legacyCollected.props[0].scene_ids, ['scene_001', 'scene_002']);
});

test('LLM 规划校验：遗漏机位自动反馈重试，规范化输出 100% 通过下游 checkSceneViews', async () => {
  const brokenPlan = structuredClone(sampleAssetPlan);
  brokenPlan.locations[0].spatial_blueprint.views.pop();
  const planner = mockPlanner(brokenPlan, '```json\n' + JSON.stringify(sampleAssetPlan) + '\n```');

  const plan = await planArtAssets(exampleInput, planner);
  assert.equal(planner.calls.length, 2);
  assert.match(planner.calls[1].feedback, /恰好包含 4 个机位/);

  const views = plan.locations[0].spatial_blueprint.views;
  assert.deepEqual(views.map(v => v.id), [
    'classroom-front',
    'classroom-left',
    'classroom-right',
    'classroom-back',
  ]);
  assert.deepEqual(views[0].adjacent_view_ids, ['classroom-left', 'classroom-right']);
  assert.deepEqual(views[3].adjacent_view_ids, ['classroom-left', 'classroom-right']);
  assert.deepEqual(checkSceneViews(views), []);
});

test('规划网关返回 length 时自动拆分，回填后的计划涵盖所有原始 ID', async () => {
  const calls = [];
  const events = [];
  const plan = await planArtAssets(exampleInput, {
    textApiKey: 'test-only',
    textModel: 'test-model',
    async fetchImpl(_url, options) {
      const body = JSON.parse(options.body);
      const input = JSON.parse(body.messages[1].content);
      calls.push({ input, messages: body.messages });
      if (calls.length === 1) {
        return Response.json({ choices: [{ finish_reason: 'length', message: { content: '{"characters": [{"id": "诺亚' } }] });
      }
      const reply = Object.fromEntries(['characters', 'props', 'locations'].map(field => [
        field, sampleAssetPlan[field].filter(asset => input[field].some(target => target.id === asset.id)),
      ]));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] });
    },
    onProgress: event => events.push(event),
  });

  assert.equal(calls.length, 3);
  assert.ok(calls.slice(1).every(call => call.messages.length === 2));
  assert.match(events.find(event => event.type === 'art_plan_retry').issue, /finish_reason=length/);
  assert.deepEqual(plan.characters.map(asset => asset.id), ['诺亚', 'Amy']);
  assert.deepEqual(plan.props.map(asset => asset.id), ['cat_drawing', 'tape']);
  assert.deepEqual(checkSceneViews(plan.locations[0].spatial_blueprint.views), []);
});

test('较大的计划分批生成，场景批次保留环境道具，而且单场截断会改用精简提示', async () => {
  const input = structuredClone(exampleInput);
  input.art_input.characters.push(
    { ...input.art_input.characters[0], id: 'char-3' },
    { ...input.art_input.characters[1], id: 'char-4' },
  );
  input.art_input.props.push({
    ...input.art_input.props[0], id: 'wall_art', name: '墙上的画', placement: 'in_scene', needs_reference_image: false,
  });
  const answer = structuredClone(sampleAssetPlan);
  answer.characters.push({ ...answer.characters[0], id: 'char-3' }, { ...answer.characters[1], id: 'char-4' });
  answer.props.push({ ...answer.props[0], id: 'wall_art', name: '墙上的画' });
  const calls = [];
  let sceneAttempts = 0;
  const plan = await planArtAssets(input, {
    textApiKey: 'test-only',
    textModel: 'test-model',
    async fetchImpl(_url, options) {
      const body = JSON.parse(options.body);
      const payload = JSON.parse(body.messages[1].content);
      calls.push(payload);
      if (payload.locations.length) {
        assert.deepEqual(payload.scene_context_props.map(prop => prop.id), ['wall_art']);
        assert.deepEqual(payload.props, []);
        if (++sceneAttempts === 1) {
          return Response.json({ choices: [{ finish_reason: 'length', message: {} }] });
        }
        assert.match(body.messages[0].content, /最精简的单行 JSON/);
      }
      const reply = Object.fromEntries(['characters', 'props', 'locations'].map(field => [
        field, answer[field].filter(asset => payload[field].some(target => target.id === asset.id)),
      ]));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] });
    },
  });

  assert.equal(calls.length, 5);
  assert.equal(sceneAttempts, 2);
  assert.deepEqual(plan.characters.map(asset => asset.id), ['诺亚', 'Amy', 'char-3', 'char-4']);
  assert.equal(plan.props.find(prop => prop.id === 'wall_art').placement, 'in_scene');
  assert.equal(plan.locations.length, 1);
});

test('离线预览：采用 F_v2_diagonal 对角四宫格（5 次 API 调用 → 8 张资产图），并适配不同模型默认尺寸', () => {
  const stagePlanPreview = previewArtAssets(exampleInput);
  assert.equal(stagePlanPreview.stage, 'plan');
  assert.equal(stagePlanPreview.summary.planned_api_calls, 5);
  assert.equal(stagePlanPreview.summary.planned_output_images, 8);

  // 默认 Seedream 模型：三视图 2560x1440，四宫格 3840x2160
  const seedreamPreview = previewArtAssets({ ...exampleInput, asset_plan: sampleAssetPlan });
  assert.equal(seedreamPreview.stage, 'generate');
  assert.equal(seedreamPreview.characters[0].request.size, '2560x1440');
  assert.equal(seedreamPreview.locations[0].generation_strategy, 'diagonal_2x2_grid_crop');
  assert.equal(seedreamPreview.locations[0].grid_request.size, '3840x2160');
  assert.deepEqual(
    seedreamPreview.locations[0].slot_layout.map(s => `${s.slot}:${s.direction}`),
    ['top_left:front', 'top_right:left', 'bottom_left:right', 'bottom_right:back'],
  );
  assert.match(seedreamPreview.locations[0].grid_request.prompt, /对角错开排布/);
  assert.match(seedreamPreview.locations[0].grid_request.prompt, /窄纯白分隔条/);
  assert.match(seedreamPreview.locations[0].grid_request.prompt, /固定表面状态/);

  // OpenAI 兼容模型（gpt-image-2）：默认 1536x864 且不带火山方舟私有字段
  const gptPreview = previewArtAssets(
    { ...exampleInput, asset_plan: sampleAssetPlan },
    { model: 'gpt-image-2' },
  );
  assert.equal(gptPreview.locations[0].grid_request.size, '1536x864');
  assert.equal(Object.hasOwn(gptPreview.locations[0].grid_request, 'watermark'), false);
  assert.equal(Object.hasOwn(gptPreview.locations[0].grid_request, 'sequential_image_generation'), false);
});

test('端到端运行（真走 shared/seedream.mjs + ffmpeg 2×2 安全裁切）：5 次调用产出 8 张图并直连下游', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'art-asset-grid-e2e-'));
  try {
    const samplePngPath = join(workDir, '_sample.png');
    await exec('ffmpeg', [
      '-nostdin', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=teal:s=400x226:d=1',
      '-frames:v', '1',
      samplePngPath,
    ]);
    const sampleB64 = (await readFile(samplePngPath)).toString('base64');

    const transparent = join(workDir, '_turnaround.png');
    await exec('ffmpeg', [
      '-nostdin', '-v', 'error', '-y', '-f', 'lavfi',
      '-i', 'color=c=black@0.0:s=400x226:d=1,format=rgba,drawbox=x=150:y=70:w=100:h=86:color=red:t=fill:replace=1',
      '-frames:v', '1', transparent,
    ]);
    const transparentB64 = (await readFile(transparent)).toString('base64');
    const requests = [];
    let active = 0;
    let peak = 0;
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, body });
      active++;
      peak = Math.max(peak, active);
      await setTimeout(30);
      active--;
      return new Response(
        JSON.stringify({ data: [{ b64_json: body.prompt.includes('纯白不透明底') ? transparentB64 : sampleB64 }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const artInput = buildArtAssetInput(exampleInput);
    const planner = mockPlanner(sampleAssetPlan);
    const result = await createArtAssets(artInput, {
      apiKey: 'test-key',
      model: 'gpt-image-2',
      apiUrl: 'https://newapi.yuaiweiwu.com/v1/images/generations',
      outputDir: workDir,
      fetchImpl,
      plannerModel: planner,
    });

    assert.equal(result.status, 'succeeded');
    assert.equal(result.summary.total_api_calls, 5); // 2 人物 + 2 道具 + 1 场景四宫格
    assert.equal(result.summary.total_planned_images, 8);
    assert.equal(result.summary.succeeded_images, 8);
    assert.equal(requests.length, 5);
    assert.equal(peak, 3);
    assert.ok(requests.slice(0, 3).some(request => request.body.prompt.includes('对角错开排布')));
    assert.equal(requests.filter(request => request.body.prompt.includes('纯白不透明底')).length, 4);
    for (const asset of [...result.characters, ...result.props]) {
      const png = await readFile(asset.image);
      assert.equal(png[25], 2, 'RGB PNG 没有 alpha 通道');
      const { stdout } = await exec('ffmpeg', [
        '-nostdin', '-v', 'error', '-i', asset.image, '-vf', 'crop=1:1:0:0,format=rgb24',
        '-f', 'rawvideo', 'pipe:1',
      ], { encoding: 'buffer' });
      assert.deepEqual([...stdout], [255, 255, 255]);
    }
    assert.ok(requests.every(r => !Object.hasOwn(r.body, 'image') && r.body.size === '1536x864'));

    // 验证四宫格母图与 4 张裁切图均已落盘且尺寸正确（400x226 → 每格 200x113 → 1.6% 内缩后 194x111）
    const loc = result.locations[0];
    assert.ok(loc.grid_image);
    assert.equal(loc.scene_views.length, 4);
    for (const view of loc.scene_views) {
      const dims = await probeImageDimensions(view.image);
      assert.equal(dims.width, 194);
      assert.equal(dims.height, 111);
    }

    // 验证所有清单与资产文件真实存在
    const charBindings = result.downstream_bindings.character_images;
    const propBindings = result.downstream_bindings.prop_images;
    assert.ok(Object.values(charBindings).every(v => v.id && Array.isArray(v.images) && v.images[0]));
    assert.ok(Object.values(propBindings).every(v => v.id && v.name && v.image));
    for (const filePath of [
      ...Object.values(charBindings).map(v => v.images[0]),
      ...Object.values(propBindings).map(v => v.image),
      loc.grid_image,
      ...result.downstream_bindings.scene_views_by_location.classroom.map(v => v.image),
      join(workDir, 'asset_plan.json'),
      join(workDir, 'art_assets.json'),
    ]) {
      const info = await stat(filePath);
      assert.ok(info.isFile() && info.size > 0, `文件应存在：${filePath}`);
    }

    // 验证下游无缝直连：1) camera_setup_node_v1
    const sceneViews = result.downstream_bindings.scene_views_by_location.classroom;
    assert.deepEqual(checkSceneViews(sceneViews), []);
    const cameraPreview = previewCameraSetup({
      visual_style: result.visual_style,
      scene_views_by_location: { classroom: sceneViews },
      storyboard_shot: {
        shot_id: 'S01-01',
        opening_camera: {
          location_id: 'classroom',
          reference_view_id: 'classroom-front',
          support_view_id: 'classroom-right',
          support_view_detail: '右侧走廊门与展示板连接位置',
          angle: '平视面向前方黑板，略带右侧走廊门',
          shot_size: '全景',
          composition: '黑板在画面中左，右侧留出门口站位',
        },
      },
    });
    assert.equal(cameraPreview.image_bindings.length, 2);
    assert.equal(cameraPreview.meta.location_id, 'classroom');

    // 验证下游无缝直连：2) keyframe_node_v1
    const keyframePreview = previewKeyframe({
      camera_base_image: sceneViews[0].image,
      visual_style: result.visual_style,
      character_images: result.downstream_bindings.character_images,
      prop_images: result.downstream_bindings.prop_images,
      storyboard_shot: {
        shot_id: 'S01-01',
        first_frame: {
          frame_layout: '诺亚站在教室右侧门内。',
          characters: [{ id: '诺亚', state: '手藏背后，朝门外张望。' }],
          props: [{ item: '猫画', appearance: '画着橘猫的白纸', state: '藏在诺亚背后。' }],
        },
        shot_spec: {
          camera_movement: '固定镜头',
          scene_layout: '教室门边',
          shot: {
            action_sequence: [{
              start_seconds: 0, end_seconds: 3, action: '诺亚喊 Amy',
              speaker: '', line: '', props: '猫画',
            }],
            continuity_locks: ['形象固定'],
            duration_seconds: 3,
            characters: [{ id: '诺亚', appearance: sampleAssetPlan.characters[0].fixed_appearance }],
          },
        },
      },
    });
    assert.ok(keyframePreview.image_bindings.length >= 2);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('容错：场景四宫格生成失败时，4 个机位优雅跳过且保留已成功的人物与道具资产', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'art-asset-grid-partial-'));
  try {
    let callCount = 0;
    const seedreamFn = async (plan, cfg, meta) => {
      callCount++;
      if (meta.basename === 'grid') {
        return { status: 'failed', stage: 'submit', issue: '模拟四宫格生图失败' };
      }
      return { status: 'succeeded', file_path: join(cfg.outputDir, `${meta.basename}.png`) };
    };

    const result = await createArtAssets(
      { ...exampleInput, asset_plan: sampleAssetPlan },
      { outputDir: workDir, seedreamFn },
    );
    assert.equal(result.status, 'partial');
    assert.equal(callCount, 5);
    assert.equal(result.locations[0].status, 'failed');
    assert.deepEqual(
      result.locations[0].scene_views.map(v => v.status),
      ['skipped', 'skipped', 'skipped', 'skipped'],
    );
    assert.equal(Object.keys(result.downstream_bindings.character_images).length, 2);
    assert.equal(Object.keys(result.downstream_bindings.prop_images).length, 2);
    assert.deepEqual(result.downstream_bindings.scene_views_by_location, {});
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

for (const interrupted of [false, true]) {
test(interrupted ? '美术中断时即使整批清单尚未生成，也能从检查点复用参考图' :
  '美术重试复用完成的规划和参考图，只重新提交缺失场景', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'art-resume-test-'));
  const attempted = [];
  let failScene = true;
  const checkpoints = new Map();
  try {
    const plannerModel = mockPlanner(sampleAssetPlan);
    const config = {
      outputDir,
      resumePartial: true,
      ...(interrupted && { checkpoint: {
        read: key => checkpoints.get(key),
        write: (key, data) => checkpoints.set(key, structuredClone(data)),
      } }),
      plannerModel,
      async seedreamFn(_plan, settings, meta) {
        attempted.push(meta.basename);
        if (meta.basename === 'grid' && failScene) {
          return { status: 'unknown', stage: 'submit', issue: 'HTTP 504' };
        }
        const file_path = join(settings.outputDir, meta.basename + '.png');
        await writeFile(file_path, 'mock image');
        return { status: 'succeeded', file_path };
      },
      async cropFn(_source, dir, slots) {
        const crops = await Promise.all(slots.map(async ({ direction, slot }) => {
          const file_path = join(dir, direction + '.png');
          await writeFile(file_path, 'mock crop');
          return { direction, slot, file_path, width: 100, height: 100 };
        }));
        return { crops, source_size: { width: 200, height: 200 } };
      },
    };
    const first = await createArtAssets(exampleInput, config);
    assert.equal(first.status, 'partial');
    assert.equal(first.summary.total_api_calls, 5);
    if (interrupted) await rm(join(outputDir, 'art_assets.json'));
    attempted.length = 0;
    failScene = false;
    const retry = await createArtAssets(exampleInput, config);
    assert.equal(retry.status, 'succeeded');
    assert.equal(plannerModel.calls.length, 1);
    assert.deepEqual(attempted, ['grid']);
    assert.equal(retry.summary.total_api_calls, 1);
    assert.equal(retry.summary.reused_images, 4);
    assert.equal(retry.summary.succeeded_images, 8);
    assert.deepEqual(retry.downstream_bindings.prop_images, first.downstream_bindings.prop_images);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});
}
