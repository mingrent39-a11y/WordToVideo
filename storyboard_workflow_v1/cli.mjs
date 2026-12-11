import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as inputStream, stdout as outputStream } from 'node:process';
import {
  createOutlineSession,
  runDownstreamPipeline,
  stepOutlineTurn,
} from './pipeline.mjs';
import { createWorkflowModels } from './gateway.mjs';

const media = process.env.WORKFLOW_ENABLE_MEDIA === '1'
  ? {
      enable_art_assets: true,
      enable_camera_setup: true,
      enable_keyframe: true,
      ...(process.env.WORKFLOW_ATLAS_STYLE ? { scene_atlas_style: process.env.WORKFLOW_ATLAS_STYLE } : {}),
      ...(process.env.WORKFLOW_ATLAS_ALLOW_ANY_STYLE === '1' ? { scene_atlas_allow_any_style: true } : {}),
      ...(process.env.WORKFLOW_DISABLE_ATLAS === '1' ? { enable_scene_atlas: false } : {}),
    }
  : {};
const goal = media.enable_keyframe ? '美术、分镜、机位和首帧' : '分镜表';

function parseTerminalReply(raw, optionGroups) {
  const trimmed = raw.trim();
  const selected_options = [];
  const tokenRegex = /(?:^|\s)(\d+)\.(\d+)(?=\s|$|[，,])/g;
  let remaining = trimmed;

  for (const match of trimmed.matchAll(tokenRegex)) {
    const gIdx = Number(match[1]) - 1;
    const oIdx = Number(match[2]) - 1;
    const group = optionGroups[gIdx];
    const opt = group?.options?.[oIdx];
    if (group && opt) {
      selected_options.push({
        group_id: group.group_id,
        option_id: opt.option_id,
        label: opt.label,
        payload: opt.payload,
      });
    }
  }
  remaining = remaining.replace(tokenRegex, ' ').replace(/^[，,\s]+|[，,\s]+$/g, '').trim();

  if (selected_options.length === 0 && optionGroups.length === 1 && /^\d+$/.test(trimmed)) {
    const opt = optionGroups[0].options[Number(trimmed) - 1];
    if (opt) {
      selected_options.push({
        group_id: optionGroups[0].group_id,
        option_id: opt.option_id,
        label: opt.label,
        payload: opt.payload,
      });
      remaining = '';
    }
  }
  return { selected_options, user_text: remaining };
}

function logEvent(ev) {
  switch (ev.type) {
    case 'stage_start':
      console.log(`\n▶ [${ev.stage}] ${ev.label}`);
      break;
    case 'script_planned':
      console.log(`  ✓ 拆场完成：共 ${ev.total_scenes} 场 (${ev.scene_ids.join(', ')})`);
      break;
    case 'script_scene_done':
      console.log(`  ✓ 扩写完成：第 ${ev.scene_index}/${ev.total_scenes} 场 ${ev.scene_id} (${ev.location})`);
      break;
    case 'action_scene_done':
      console.log(`  ✓ 动作拆解：${ev.scene_id} → ${ev.action_count} 个动作单元`);
      break;
    case 'storyboard_scene_done':
      console.log(`  ✓ 分镜规划：${ev.scene_id} → ${ev.shot_count} 个镜头`);
      break;
    case 'storyboard_attempt':
      if (ev.status !== 'ready') console.error(`  ${ev.scene_id} 第 ${ev.attempt} 次：${ev.issues.join('；')}`);
      break;
    case 'stage_error':
      console.error('  ✗ ' + ev.error);
      break;
    case 'workflow_complete':
      console.log(`\n★ 完整分镜表已生成！共 ${ev.total_scenes} 场 / ${ev.total_shots} 镜 / 估算总时长 ${ev.estimated_total_duration_seconds} 秒。`);
      break;
    default:
      break;
  }
}

function printStoryboardSummary(sheet) {
  console.log('\n==================== 完整分镜表概览 ====================');
  for (const scene of sheet.scenes) {
    console.log(`\n【第 ${scene.scene_index} 场】${scene.scene_id} · ${scene.location.name}（${scene.shot_count} 镜 / ${scene.duration_seconds}s）`);
    for (const shot of scene.shots) {
      console.log(`  ${shot.shot_id} (${shot.duration_seconds}s) | ${shot.opening_camera.shot_size} | 运镜：${shot.camera_movement}`);
      for (const act of shot.action_sequence) {
        console.log(`     [${act.start_seconds}-${act.end_seconds}s] ${act.action}${act.props ? `（道具：${act.props}）` : ''}`);
      }
    }
  }
  console.log('\n========================================================\n');
}

async function runFromOutlineFile(filePath, runDirArg) {
  const models = createWorkflowModels();
  const data = JSON.parse(await readFile(filePath, 'utf8'));
  const runDir = resolve(runDirArg || join(process.cwd(), `workflow-run-${Date.now()}`));
  await mkdir(runDir, { recursive: true });
  console.log('运行目录：' + runDir);

  const outline = data.outline || data.draft_outline || (data.story_beats ? data : null);
  const input = {
    ...(outline ? { outline } : { script_outline: data.script_outline }),
    ...(data.script_input ? { script_input: data.script_input } : {}),
    ...(data.direction_spec ? { direction_spec: data.direction_spec } : {}),
    ...(data.art_input ? { art_input: data.art_input } : {}),
    ...(data.scene_layout_overrides !== undefined ? { scene_layout_overrides: data.scene_layout_overrides } : {}),
  };

  const result = await runDownstreamPipeline(input, models, {
    runDir,
    shotConstraints: { max_duration_seconds: 15 },
    media,
    onEvent: logEvent,
  });
  printStoryboardSummary(result.storyboard_sheet);
  if (!result.visual_all_ready) process.exitCode = 1;
  console.log('完整分镜表 JSON：' + join(runDir, '05_final_storyboard_sheet.json'));
  console.log('完整分镜表 Markdown：' + join(runDir, '05_final_storyboard_sheet.md'));
}

async function runFullInteractiveCli(inputPath, runDirArg) {
  const models = createWorkflowModels();
  const runDir = resolve(runDirArg || join(process.cwd(), `workflow-run-${Date.now()}`));
  await mkdir(runDir, { recursive: true });
  console.log('运行目录：' + runDir);

  const rl = createInterface({ input: inputStream, output: outputStream });
  try {
    let sourceText = '';
    let initialUserText = '';
    if (inputPath) {
      const data = JSON.parse(await readFile(inputPath, 'utf8'));
      sourceText = data.source_text || '';
      initialUserText = data.initial_user_text || '';
    }
    if (!sourceText.trim()) {
      sourceText = await rl.question('请粘贴约 60 词英语课文（回车提交）：\n> ');
    }

    let session = createOutlineSession({ source_text: sourceText });
    let nextTurnInput = { source_text: sourceText, user_text: initialUserText };

    while (true) {
      console.log(`\n正在进行第 ${session.turn_count + 1} 轮大纲对话...`);
      const res = await stepOutlineTurn(session, nextTurnInput, models);
      session = res.session;

      const d = res.draft_outline;
      console.log(`\n--- 实时大纲（第 ${res.turn_number} 轮 · ${res.stage}）---`);
      console.log(`片名：${d.meta.title_zh} | 画风：${d.direction.visual_style.label} | 镜头：${d.direction.camera_feel.label} | 时长：约 ${d.direction.duration_range.min_sec}~${d.direction.duration_range.max_sec} 秒`);
      console.log(`原文校验：${d.dialogue_summary.original_line_count} 句 100% 保留 + 新增 ${d.dialogue_summary.added_line_count} 句`);
      console.log('\n【导演引导】\n' + res.assistant_reply + '\n');

      for (const [gIdx, g] of res.option_groups.entries()) {
        console.log(`▸ ${g.title}`);
        for (const [oIdx, o] of g.options.entries()) {
          console.log(`   [${gIdx + 1}.${oIdx + 1}] ${o.label} — ${o.description}`);
        }
      }

      if (res.stage === 'confirmed') {
        console.log('\n大纲已确认，开始生成' + goal + '。');
        const pipelineRes = await runDownstreamPipeline({ outline: session.draft_outline }, models, {
          runDir,
          shotConstraints: { max_duration_seconds: 15 },
          media,
          onEvent: logEvent,
        });
        printStoryboardSummary(pipelineRes.storyboard_sheet);
        if (!pipelineRes.visual_all_ready) process.exitCode = 1;
        console.log('完整分镜表 JSON：' + join(runDir, '05_final_storyboard_sheet.json'));
        console.log('完整分镜表 Markdown：' + join(runDir, '05_final_storyboard_sheet.md'));
        break;
      }

      const answer = await rl.question('\n输入编号（如 1.1 2.2）或想法（输入 /quit 退出）> ');
      if (answer.trim() === '/quit') return;
      nextTurnInput = parseTerminalReply(answer, res.option_groups);
    }
  } finally {
    rl.close();
  }
}

try {
  const args = process.argv.slice(2);
  if (args[0] === '--from-outline') {
    if (!args[1]) throw new Error('用法：node cli.mjs --from-outline 大纲.json [运行目录]');
    await runFromOutlineFile(args[1], args[2]);
  } else {
    await runFullInteractiveCli(args[0], args[1]);
  }
} catch (error) {
  console.error('运行失败：' + error.message);
  process.exitCode = 1;
}
