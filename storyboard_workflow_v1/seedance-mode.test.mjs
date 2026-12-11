import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { filterPlan, planSequence } from '../seedance生成节点/seedance-node-v1/core.mjs';
import { loadStoryboardSequence, runSequenceParallel, VIDEO_MODES_FILE } from '../seedance生成节点/seedance-node-v1/sequence.mjs';
import { reviewContinuousFrames } from '../keyframe_node_v1/node.mjs';
import { createKeyframeConfig } from './gateway.mjs';

test('连续镜头审核实际首尾图，贴纸出现时拦截对应镜头，切镜无需看图', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'seedance-continuity-'));
  try {
    const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
    const ids = ['A', 'B', 'C', 'D', 'E'];
    const files = ids.map(id => join(dir, id + '.png'));
    const images = ids.map(id => Buffer.concat([pngSignature, Buffer.from(id)]));
    await Promise.all(files.map((file, index) => writeFile(file, images[index])));
    const shotSpec = { action: '镜头拉远，学生经过黑板' };
    const plan = filterPlan(planSequence(ids.map((shot_id, index) => ({
      shot_id, transition_to_next: index === 0 ? 'continuous' : 'cut',
      ...(index === 1 || index === 2 ? { mode_override: 'continuous' } : {}),
      shot_spec: shotSpec, first_frame: files[index],
    }))), ['A', 'B', 'C', 'E']);
    const conflict = { object: '“你好”贴纸', location: '黑板左侧', first: '没有贴纸', last: '出现一张贴纸' };
    const requests = [];
    const config = createKeyframeConfig({
      KEYFRAME_VISION_MODEL: 'vision-test',
      KEYFRAME_VISION_API_KEY: 'offline-test',
      KEYFRAME_VISION_API_URL: 'https://vision.example.test/v1/chat/completions',
    });
    config.fetchImpl = async (_endpoint, options) => {
      const { messages, model } = JSON.parse(options.body);
      assert.equal(model, 'vision-test');
      const [context, first, last] = messages[1].content;
      assert.deepEqual(JSON.parse(context.text).shot_spec, shotSpec);
      const firstIndex = images.findIndex(bytes => first.image_url.url.endsWith(bytes.toString('base64')));
      assert.ok(firstIndex >= 0);
      assert.equal(last.image_url.url, 'data:image/png;base64,' + images[firstIndex + 1].toString('base64'));
      requests.push(ids[firstIndex]);
      const content = firstIndex === 2 ? '判定失败' : JSON.stringify({ conflicts: firstIndex === 0 ? [conflict] : [] });
      return Response.json({ choices: [{ message: { content } }] });
    };
    const submitted = [];
    const result = await runSequenceParallel({
      plan, reviewFrames: entry => reviewContinuousFrames(entry, config),
      makeNode: entry => ({ node: {
        async submit() { submitted.push(entry.shot_id); return { status: 'submitted', task_id: entry.shot_id }; },
        async resume() { return { status: 'succeeded' }; },
      } }),
    });
    assert.deepEqual(requests.sort(), ['A', 'B', 'C']);
    assert.deepEqual(submitted.sort(), ['B', 'E']);
    assert.deepEqual(result.shots.map(shot => [shot.shot_id, shot.status]), [
      ['A', 'blocked'], ['B', 'succeeded'], ['C', 'blocked'], ['E', 'succeeded'],
    ]);
    assert.equal(result.shots[0].error.code, 'FRAME_CONTINUITY_CONFLICT');
    assert.match(result.shots[0].error.message, /A → B.*黑板左侧.*你好/);
    assert.deepEqual(result.shots[0].error.details, { next_shot_id: 'B', conflicts: [conflict] });
    assert.equal(result.shots[2].error.code, 'FRAME_CONTINUITY_REVIEW_FAILED');
    assert.equal(result.shots[2].task_id, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('视频模式按镜保存、重启恢复，并用于单镜、批量和 CLI 编排', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'seedance-modes-'));
  const sid = 'outline-1234abcd';
  const runDir = join(root, sid);
  await mkdir(runDir);
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  let child;
  async function start() {
    child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
      env: { ...process.env, WORKFLOW_PORT: String(port), WORKFLOW_RUN_DIR: root, SEEDANCE_API_KEY: 'offline-test' },
      stdio: 'ignore',
    });
    let spawnError;
    child.on('error', error => { spawnError = error; });
    for (let attempt = 0; attempt < 120; attempt++) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null) throw new Error(`服务启动失败：${child.exitCode}`);
      try { if ((await fetch(origin + '/api/health')).ok) return; } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('服务启动超时');
  }
  async function stop() {
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    child = null;
  }
  async function post(path, body, status = 200) {
    const response = await fetch(origin + '/api/node/seedance' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sid, ...body }),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  try {
    const example = JSON.parse(await readFile(new URL('../seedance生成节点/seedance-node-v1/input.example.json', import.meta.url), 'utf8'));
    const shots = ['A', 'B', 'C'].map((shot_id, index) => ({
      shot_id, transition_to_next: ['cut', 'continuous', 'scene_end'][index],
      shot_spec: structuredClone(example.shot_spec),
      media: { keyframe: { first_frame: { file_path: join(runDir, shot_id + '.png') } } },
    }));
    const sheet = { shots, scenes: [] };
    for (const shot of shots) await writeFile(shot.media.keyframe.first_frame.file_path, 'frame-fixture');
    await writeFile(join(runDir, 'session.json'), JSON.stringify({
      session_id: sid, turn_count: 1, stage: 'confirmed', last_result: { script_input: {} },
    }));
    const snapshot = {
      turn_count: 1, storyboard_stage: { all_ready: true, storyboard_sheet: sheet },
      keyframe_stage: { results: shots.map(shot => ({ shot_id: shot.shot_id, status: 'succeeded', first_frame: shot.media.keyframe.first_frame })) },
    };
    await writeFile(join(runDir, 'workspace_state.json'), JSON.stringify(snapshot));
    await writeFile(join(runDir, '05_final_storyboard_sheet.json'), JSON.stringify(sheet));
    await start();
    const original = await post('', { dry_run: true, shot_ids: ['A', 'B'] });
    assert.deepEqual(original.shots.map(shot => shot.mode), ['cut', 'continuous']);
    await post('/mode', { shot_id: 'A', mode: 'continuous' });
    await post('/mode', { shot_id: 'B', mode: 'cut' });
    await post('/prompt', { shot_id: 'A', prompt: '保留自定义 Prompt' });
    const single = await post('', { dry_run: true, shot_ids: ['A'] });
    assert.equal(single.shots[0].mode, 'continuous');
    assert.equal(single.shots[0].last_frame, shots[1].media.keyframe.first_frame.file_path);
    assert.equal(single.shots[0].prompt_source, 'override');
    const batch = await post('', { dry_run: true, shot_ids: ['A', 'B'] });
    assert.deepEqual(batch.shots.map(shot => shot.mode), ['continuous', 'cut']);
    assert.equal(batch.shots[1].last_frame, null);
    await post('/mode', { shot_id: 'A', mode: 'invalid' }, 400);
    await post('/mode', { shot_id: 'missing', mode: 'cut' }, 400);
    await post('/mode', { shot_id: 'A' }, 400);
    await stop();
    await start();
    const settings = await (await fetch(origin + '/api/node/seedance/prompts?session_id=' + sid)).json();
    assert.deepEqual(settings.modes, { A: 'continuous', B: 'cut' });
    assert.equal(settings.prompts.A, '保留自定义 Prompt');
    const cli = await loadStoryboardSequence(runDir);
    assert.deepEqual(cli.plan.shots.map(shot => shot.mode), ['continuous', 'cut', 'cut']);
    assert.equal(cli.plan.shots[0].last_frame, shots[1].media.keyframe.first_frame.file_path);
    assert.deepEqual(JSON.parse(await readFile(join(runDir, '05_final_storyboard_sheet.json'), 'utf8')), sheet);
    await post('/mode', { shot_id: 'C', mode: 'continuous' });
    const missingTail = await post('', { dry_run: true, shot_ids: ['C'] }, 400);
    assert.match(missingTail.error, /没有下一镜/);
    await post('', { dry_run: true, shot_ids: ['A'] }); // 无关镜头不受缺尾帧设置影响。
    await post('/mode', { shot_id: 'C', mode: null });
    await post('/mode', { shot_id: 'A', mode: null });
    const reset = await post('', { dry_run: true, shot_ids: ['A'] });
    assert.equal(reset.shots[0].mode, 'cut');
    assert.deepEqual(JSON.parse(await readFile(join(runDir, VIDEO_MODES_FILE), 'utf8')).modes, { B: 'cut' });
    await stop();
    snapshot.keyframe_stage.results.splice(1, 1);
    shots[1].media = null;
    await writeFile(join(runDir, 'workspace_state.json'), JSON.stringify(snapshot));
    await start();
    await post('/mode', { shot_id: 'A', mode: 'continuous' });
    assert.match((await post('', { dry_run: true, shot_ids: ['A'] }, 400)).error, /下一镜缺少首帧/);
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
});
