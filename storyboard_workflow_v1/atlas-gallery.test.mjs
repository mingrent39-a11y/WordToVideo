import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadAtlasIndex, resolveAtlasPath } from '../scene_atlas_v1/node.mjs';

test('场景图集共用索引、原图完整且服务重启后可读取', { timeout: 30000 }, async () => {
  const indexBefore = await readFile(new URL('../scene_atlas_v1/index.json', import.meta.url));
  const index = await loadAtlasIndex();
  const ready = index.entries.filter(entry => entry.status === 'ready');
  const imported = ready.filter(entry => entry.style === '3d_animation');
  assert.equal(imported.filter(entry => entry.default).length, 11);
  assert.equal(new Set(imported.map(entry => entry.atlas_id)).size, imported.length);
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const runDir = await mkdtemp(join(tmpdir(), 'atlas-gallery-'));
  const origin = `http://127.0.0.1:${port}`;
  let child;
  async function start() {
    child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
      env: { ...process.env, WORKFLOW_PORT: String(port), WORKFLOW_RUN_DIR: runDir },
      stdio: 'ignore',
    });
    let spawnError;
    child.on('error', error => { spawnError = error; });
    for (let attempt = 0; attempt < 120; attempt++) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null) throw new Error(`图集服务启动失败：${child.exitCode}`);
      try {
        const response = await fetch(origin + '/api/scene-atlases');
        if (response.ok) return await response.json();
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('图集服务启动超时');
  }
  async function stop() {
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    child = null;
  }
  try {
    const first = await start();
    assert.equal(first.entries.length, ready.length, '保留原有图集');
    for (const entry of first.entries) {
      const saved = ready.find(item => item.atlas_id === entry.atlas_id);
      assert.ok(saved);
      assert.equal(entry.scene_type, saved.scene_type);
      assert.equal(entry.views.length, 4);
      for (const view of entry.views) {
        const response = await fetch(origin + view.url);
        assert.equal(response.status, 200, `${entry.name}/${view.direction}`);
        assert.equal(response.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(resolveAtlasPath(saved.views[view.direction].image)));
      }
    }
    for (const path of ['/api/scene-atlas-image?atlas_id=missing&view=front',
      '/api/scene-atlas-image?atlas_id=' + encodeURIComponent(imported[0].atlas_id) + '&view=../../.env']) {
      assert.equal((await fetch(origin + path)).status, 404);
    }
    assert.equal((await fetch(origin + '/api/media?path=/etc/passwd')).status, 403);
    assert.match(await (await fetch(origin + '/')).text(), /href="\/art-library"/);
    assert.match(await (await fetch(origin + '/art-library')).text(), /场景图集/);
    assert.deepEqual(await readdir(runDir), [], '浏览图集不创建项目或运行数据');
    await stop();
    const restored = await start();
    assert.deepEqual(restored, first, '重启后从相同磁盘索引恢复全部图集');
    for (const entry of restored.entries.filter(entry => entry.style === '3d_animation')) {
      assert.match(entry.name, /\+3d动漫风$/);
      for (const view of entry.views) {
        const response = await fetch(origin + view.url);
        assert.equal(response.status, 200);
        await response.arrayBuffer();
      }
    }
    assert.deepEqual(await readFile(new URL('../scene_atlas_v1/index.json', import.meta.url)), indexBefore, '浏览及重启不改变索引');

    const sessionId = 'outline-abacdade';
    const sessionDir = join(runDir, sessionId);
    await mkdir(sessionDir);
    await writeFile(join(sessionDir, 'session.json'), JSON.stringify({
      session_id: sessionId, stage: 'confirmed', turn_count: 1, last_result: {},
      draft_outline: { locations: { items: [
        { id: 'first_classroom', name: '一班教室' },
        { id: 'second_classroom', name: '二班教室' },
      ] } },
    }));
    async function preview(scene_atlas_by_location) {
      const response = await fetch(origin + '/api/scene-preview', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session_id: sessionId, scene_atlas_by_location,
          scene_layout_overrides: { first_classroom: { seat_count: 4 }, second_classroom: { seat_count: 4 } },
        }),
      });
      const result = await response.json();
      assert.equal(response.status, 200, result.error);
      assert.equal(result.layout_stage.layout.status, 'ready', result.layout_stage.layout.errors.join('；'));
      return result.atlas_stage;
    }
    const warm = imported.find(entry => entry.scene_type === 'classroom' && !entry.default);
    const automatic = await preview({});
    const selected = await preview({ first_classroom: warm.atlas_id });
    assert.equal(selected.matched[0].atlas_id, warm.atlas_id);
    assert.deepEqual(selected.matched[1], automatic.matched[1]);
    assert.deepEqual(selected.bindings.first_classroom.map(view => view.image),
      ['front', 'left', 'right', 'back'].map(direction => resolveAtlasPath(warm.views[direction].image)));
    assert.deepEqual(await preview({}).then(result => result.matched), automatic.matched);
  } finally {
    await stop();
    await rm(runDir, { recursive: true, force: true });
  }
});
