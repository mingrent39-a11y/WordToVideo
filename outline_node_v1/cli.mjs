import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as inputStream, stdout as outputStream } from 'node:process';
import { buildFinalBundle, createSession, runTurn } from './node.mjs';
import { createGatewayModels } from './gateway.mjs';

async function saveJson(filePath, value) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(tmpPath, filePath);
}

function statusBadge(status) {
  if (status === 'confirmed') return '[已确认]';
  if (status === 'proposed') return '[AI暂拟]';
  return '[待定]';
}

function printDraftSummary(result) {
  const d = result.draft_outline;
  const dir = d.direction;
  console.log('\n================ 实时剧本大纲草稿（第 ' + result.turn_number + ' 轮）================');
  console.log(`片名：${d.meta.title_zh} (${d.meta.title_en})`);
  console.log(`梗概：${d.meta.logline}`);
  console.log(`画面风格 ${statusBadge(dir.visual_style.status)}：${dir.visual_style.label || '待定'}`);
  console.log(`镜头感   ${statusBadge(dir.camera_feel.status)}：${dir.camera_feel.label || '待定'}`);
  console.log(`时长范围 ${statusBadge(dir.duration_range.status)}：约 ${dir.duration_range.min_sec}~${dir.duration_range.max_sec} 秒（${dir.duration_range.pacing_label}）`);
  console.log(`角色 (${d.characters.items.length}人) ${statusBadge(d.characters.status)}：` + d.characters.items.map(c => `${c.name}(${c.id})`).join('、'));
  const primary = (d.locations?.items || []).find(l => l.is_primary) || d.locations?.items?.[0];
  if (primary) {
    console.log(`主场景 ${statusBadge(d.locations.status)}：${primary.name}（${primary.time_of_day}）`);
  }
  console.log(`道具 (${d.props?.items?.length || 0}件) ${statusBadge(d.props?.status)}：` + (d.props?.items || []).map(p => p.name).join('、'));
  console.log(`台词校验：原文 ${d.dialogue_summary.original_line_count} 句（${d.dialogue_summary.all_original_preserved ? '100% 保留' : '存在异常'}）+ 新增衔接 ${d.dialogue_summary.added_line_count} 句`);
  if (result.changed_fields.length) {
    console.log('本轮更新：' + result.change_summary);
  }
  if (result.guardrail_notes.length) {
    console.log('规则提示：' + result.guardrail_notes.join('；'));
  }
  console.log('==================================================================\n');
}

function printGuide(result) {
  console.log('【导演引导】\n' + result.assistant_reply + '\n');
  if (!result.option_groups.length) return;
  for (const [gIdx, group] of result.option_groups.entries()) {
    console.log(`▸ ${group.title} (${group.selection_mode === 'multiple' ? '可多选' : '单选'})`);
    for (const [oIdx, opt] of group.options.entries()) {
      const code = `${gIdx + 1}.${oIdx + 1}`;
      console.log(`   [${code}] ${opt.label} — ${opt.description}`);
    }
  }
  console.log('\n输入方式：直接输入编号（如 "1.1 2.2"）、直接输入中文意见，或编号+补充说明；输入 "/draft" 查看完整 JSON，"/quit" 退出。\n');
}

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

  // 如果只有 1 组选项且用户只输入了纯数字（例如 "1"）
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

async function runSingleTurnMode(reqPath, resPath) {
  const payload = JSON.parse(await readFile(reqPath, 'utf8'));
  const models = createGatewayModels();
  const session = payload.session || createSession({ source_text: payload.turn_input?.source_text || '' });
  const result = await runTurn(session, payload.turn_input, models);
  if (resPath) {
    await saveJson(resolve(resPath), result);
    console.log('已保存单轮结果到：' + resolve(resPath));
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}

async function runInteractiveMode(inputPath, runDirArg) {
  const models = createGatewayModels();
  const root = resolve(runDirArg || join(process.cwd(), `run-${Date.now()}`));
  await mkdir(root, { recursive: true });
  await mkdir(join(root, 'turns'), { recursive: true });
  console.log('本次运行目录：' + root);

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
      sourceText = await rl.question('请粘贴英语课文（单行输入，回车提交）：\n> ');
    }

    let session = createSession({ source_text: sourceText });
    let nextTurnInput = { source_text: sourceText, user_text: initialUserText };

    while (true) {
      console.log(`\n正在执行第 ${session.turn_count + 1} 轮（Step 1 状态更新 → 护栏校验 → Step 2 导演引导）...`);
      const result = await runTurn(session, nextTurnInput, models);
      session = result.session;

      const turnFile = join(root, 'turns', String(result.turn_number).padStart(3, '0') + '.json');
      await saveJson(turnFile, result);
      await saveJson(join(root, 'session.json'), session);

      printDraftSummary(result);
      printGuide(result);

      if (result.stage === 'confirmed') {
        const bundle = buildFinalBundle(session);
        await saveJson(join(root, 'outline.json'), bundle);
        await saveJson(join(root, 'script_input.json'), bundle.script_input);
        await saveJson(join(root, 'art_input.json'), bundle.art_input);
        await saveJson(join(root, 'direction_spec.json'), bundle.direction_spec);
        console.log('大纲已定稿！已保存：');
        console.log('  - 结构化大纲：' + join(root, 'outline.json'));
        console.log('  - script_input：' + join(root, 'script_input.json'));
        console.log('  - art_input：' + join(root, 'art_input.json'));
        console.log('  - direction_spec：' + join(root, 'direction_spec.json'));
        break;
      }

      while (true) {
        const answer = await rl.question('你的选择 / 想法 > ');
        if (answer.trim() === '/quit') {
          console.log('已退出会话，当前进度保存在：' + join(root, 'session.json'));
          return;
        }
        if (answer.trim() === '/draft') {
          console.log(JSON.stringify(result.draft_outline, null, 2));
          continue;
        }
        const parsed = parseTerminalReply(answer, result.option_groups);
        if (!parsed.selected_options.length && !parsed.user_text) {
          console.log('请输入选项编号或文字说明。');
          continue;
        }
        nextTurnInput = parsed;
        break;
      }
    }
  } finally {
    rl.close();
  }
}

try {
  const args = process.argv.slice(2);
  if (args[0] === '--turn') {
    if (!args[1]) throw new Error('用法：node cli.mjs --turn 请求.json [输出.json]');
    await runSingleTurnMode(args[1], args[2]);
  } else {
    await runInteractiveMode(args[0], args[1]);
  }
} catch (error) {
  console.error('运行失败：' + error.message);
  process.exitCode = 1;
}
