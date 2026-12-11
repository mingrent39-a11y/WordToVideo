import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('duration API saves and reloads per-shot selections; single and batch previews use them', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'seedance-duration-api-'));
  const sid = 'outline-d012abcd';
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
      cwd: root,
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
    const shots = ['A', 'B'].map(shot_id => ({ shot_id, duration_seconds: example.shot_spec.shot.duration_seconds,
      transition_to_next: 'cut', shot_spec: structuredClone(example.shot_spec),
      media: { keyframe: { first_frame: { file_path: join(runDir, shot_id + '.png') } } } }));
    const sheet = { shots, scenes: [] };
    for (const shot of shots) await writeFile(shot.media.keyframe.first_frame.file_path, 'path-fixture');
    await writeFile(join(runDir, 'session.json'), JSON.stringify({ session_id: sid, turn_count: 1,
      stage: 'confirmed', last_result: { script_input: {} } }));
    await writeFile(join(runDir, 'workspace_state.json'), JSON.stringify({ turn_count: 1,
      storyboard_stage: { all_ready: true, storyboard_sheet: sheet },
      keyframe_stage: { results: shots.map(shot => ({ shot_id: shot.shot_id, status: 'succeeded', first_frame: shot.media.keyframe.first_frame })) } }));
    await start();
    await post('/duration', { shot_id: 'A', duration_seconds: 4 });
    await post('/duration', { shot_id: 'B', duration_seconds: 15 });
    await post('/prompt', { shot_id: 'A', prompt: '保留我的原文' });
    await post('/mode', { shot_id: 'A', mode: 'continuous' });
    const single = await post('', { dry_run: true, shot_ids: ['A'] });
    assert.equal(single.shots[0].duration_source, 'override');
    assert.deepEqual(single.shots[0].request_parameters, { duration: 4, seconds: '4', metadata: { duration: 4 } });
    assert.equal(single.shots[0].mode, 'continuous');
    const batch = await post('', { dry_run: true, shot_ids: ['A', 'B'] });
    assert.deepEqual(batch.shots.map(s => s.request_parameters.duration), [4, 15]);
    for (const value of [0, 3, 16, 4.5, '4', false]) await post('/duration', { shot_id: 'A', duration_seconds: value }, 400);
    await post('/duration', { shot_id: 'A' }, 400);
    await post('/duration', { shot_id: 'missing', duration_seconds: 4 }, 400);
    await stop();
    await start();
    const response = await fetch(origin + '/api/node/seedance/prompts?session_id=' + sid);
    const settings = await response.json();
    assert.deepEqual(settings.durations, { A: 4, B: 15 });
    assert.deepEqual(settings.duration_limits, { min: 4, max: 15 });
    assert.equal(settings.prompts.A, '保留我的原文');
    assert.equal(settings.modes.A, 'continuous');
    const restored = await post('', { dry_run: true, shot_ids: ['A'] });
    assert.equal(restored.shots[0].request_parameters.seconds, '4');
    await post('/duration', { shot_id: 'A', duration_seconds: null });
    const reset = await post('', { dry_run: true, shot_ids: ['A'] });
    assert.equal(reset.shots[0].duration_source, 'storyboard');
    assert.equal(reset.shots[0].request_parameters.duration, example.shot_spec.shot.duration_seconds);
    assert.deepEqual(JSON.parse(await readFile(join(runDir, '07_video_durations.json'), 'utf8')).durations, { B: 15 });
    assert.equal((await fetch(origin + '/api/node/seedance/prompts?session_id=' + sid)).status, 200);
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
});
