/**
 * 场景图集离线测试（零网络、零模型调用）。
 * 运行：node test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ATLAS_DIR,
  atlasName,
  loadAtlasIndex,
  mergeSceneBindings,
  registerEntry,
  resolveAtlasPath,
  resolveSceneAtlas,
  validateIndex,
} from './node.mjs';
import { VIEW_DIRECTIONS } from './types.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`✓ ${name}`);
}

const fakeLocations = [
  { location_id: 'classroom', name: '教室', type: 'classroom', type_confidence: 'template' },
  { location_id: 'office_a', name: '办公室', type: 'office', type_confidence: 'template' },
  { location_id: 'attic', name: '阁楼', type: 'kitchen', type_confidence: 'template' },
];

await test('索引结构合法且 ready 条目四视图文件都真实存在', async () => {
  const index = await loadAtlasIndex();
  assert.equal(index.schema_version, '1.0.0');
  const ready = index.entries.filter(entry => entry.status === 'ready');
  assert.ok(ready.length >= 7, '至少应登记 7 条已验收图集');
  for (const entry of ready) {
    for (const dir of VIEW_DIRECTIONS) {
      const abs = resolveAtlasPath(entry.views[dir].image);
      const { stat } = await import('node:fs/promises');
      const info = await stat(abs);
      assert.ok(info.size > 0, `${entry.atlas_id}/${dir} 文件为空`);
    }
  }
});

await test('validateIndex 拒绝未知场景类型与重复 atlas_id', () => {
  const base = { schema_version: '1.0.0', entries: [] };
  assert.throws(() => validateIndex({ ...base, entries: [{
    atlas_id: 'x', scene_type: 'basement', style: 'minimal_soft', variant: 'x', status: 'ready', views: {},
  }] }), /不在 12 套模板内/);
  assert.throws(() => validateIndex({ ...base, entries: [
    { atlas_id: 'a', scene_type: 'park', style: 'minimal_soft', variant: 'a', status: 'planned' },
    { atlas_id: 'a', scene_type: 'park', style: 'minimal_soft', variant: 'b', status: 'planned' },
  ] }), /重复/);
});

await test('auto 模式逐地点命中，未收录类型返回 partial', async () => {
  const resolution = await resolveSceneAtlas(fakeLocations);
  assert.equal(resolution.status, 'partial');
  assert.deepEqual(resolution.matched_location_ids, ['classroom', 'office_a']);
  assert.equal(resolution.unmatched.length, 1);
  assert.equal(resolution.unmatched[0].location_id, 'attic');
  assert.equal(resolution.unmatched[0].reason, 'no_ready_entry');
  // auto 顺序里 3d_animation 优先：教室命中 3d，办公室只有 minimal_soft 时回落。
  assert.deepEqual(resolution.styles_used.sort(), ['3d_animation', 'minimal_soft']);
});

await test('条目命名遵循「地点名+风格」', async () => {
  const index = await loadAtlasIndex();
  const library = index.entries.find(entry => entry.scene_type === 'library' && entry.style === '3d_animation');
  assert.equal(library.name, '图书馆+3d动漫风');
  assert.equal(library.label, '图书馆+3d动漫风');
  assert.equal(atlasName('library', '3d_animation'), '图书馆+3d动漫风');
});

await test('绑定结果与美术节点契约同构：四视图、id、邻接、绝对路径', async () => {
  const { bindings } = await resolveSceneAtlas(fakeLocations);
  const views = bindings.classroom;
  assert.equal(views.length, 4);
  assert.deepEqual(views.map(v => v.id), ['classroom-front', 'classroom-left', 'classroom-right', 'classroom-back']);
  assert.deepEqual(views[0].adjacent_view_ids, ['classroom-left', 'classroom-right']);
  assert.deepEqual(views[1].adjacent_view_ids, ['classroom-front', 'classroom-back']);
  for (const view of views) {
    assert.ok(view.image.startsWith('/'), `${view.id} 应为绝对路径`);
    assert.ok(view.angle.length > 0);
  }
});

await test('指定风格无图时不跨风格兜底；allowAnyStyle 才回落', async () => {
  const strict = await resolveSceneAtlas(fakeLocations, { style: 'flat_vector' });
  assert.equal(strict.matched_location_ids.length, 0);
  assert.equal(strict.unmatched[0].reason, 'no_ready_entry');

  const relaxed = await resolveSceneAtlas(fakeLocations, { style: 'flat_vector', allowAnyStyle: true });
  assert.equal(relaxed.status, 'partial');
  assert.deepEqual(relaxed.styles_used.sort(), ['3d_animation', 'minimal_soft']);
});

await test('指定变体优先，未指定时用 default 条目', async () => {
  const defaulted = await resolveSceneAtlas([fakeLocations[0]], { style: 'minimal_soft' });
  assert.equal(defaulted.matched[0].variant, 'derived');
  const explicit = await resolveSceneAtlas([fakeLocations[0]], { style: 'minimal_soft', variant: 'smoke' });
  assert.equal(explicit.matched[0].variant, 'smoke');
  const auto = await resolveSceneAtlas([fakeLocations[0]]);
  assert.equal(auto.matched[0].style, '3d_animation');
  assert.equal(auto.matched[0].variant, '教室+3d动漫风');
});

await test('文件缺失的条目不会被命中', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-'));
  try {
    await mkdir(join(dir, 'images'), { recursive: true });
    await writeFile(join(dir, 'index.json'), JSON.stringify({
      schema_version: '1.0.0',
      entries: [{
        atlas_id: 'park@flat_vector/x', scene_type: 'park', style: 'flat_vector', variant: 'x',
        status: 'ready', views: Object.fromEntries(VIEW_DIRECTIONS.map(d => [d, { image: `images/missing-${d}.png`, angle: d }])),
      }],
    }));
    const missing = await resolveSceneAtlas([{ location_id: 'park1', type: 'park' }], { atlasDir: dir });
    assert.equal(missing.status, 'none');
    assert.match(missing.unmatched[0].reason, /files_missing/);

    const unchecked = await resolveSceneAtlas([{ location_id: 'park1', type: 'park' }], { atlasDir: dir, checkFiles: false });
    assert.equal(unchecked.status, 'ready');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('registerEntry 覆盖同 atlas_id 并拒绝非法条目', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-'));
  try {
    await writeFile(join(dir, 'index.json'), JSON.stringify({ schema_version: '1.0.0', entries: [] }));
    const entry = {
      atlas_id: 'park@flat_vector/x', scene_type: 'park', style: 'flat_vector', variant: 'x',
      status: 'ready', views: Object.fromEntries(VIEW_DIRECTIONS.map(d => [d, { image: `images/${d}.png`, angle: d }])),
    };
    await registerEntry(entry, { atlasDir: dir });
    await registerEntry({ ...entry, label: 'updated' }, { atlasDir: dir });
    const saved = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
    assert.equal(saved.entries.length, 1);
    assert.equal(saved.entries[0].label, 'updated');
    await assert.rejects(registerEntry({ ...entry, scene_type: 'nope' }, { atlasDir: dir }), /不在 12 套模板内/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('mergeSceneBindings 图集优先、生成结果补位', () => {
  const atlas = { a: [{ id: 'a-front' }, { id: 'a-left' }, { id: 'a-right' }, { id: 'a-back' }] };
  const generated = {
    a: [{ id: 'a-front' }, { id: 'a-left' }, { id: 'a-right' }, { id: 'a-back' }],
    b: [{ id: 'b-front' }, { id: 'b-left' }, { id: 'b-right' }, { id: 'b-back' }],
  };
  const merged = mergeSceneBindings(atlas, generated);
  assert.equal(merged.a, atlas.a, '同地点应以图集为准');
  assert.equal(merged.b, generated.b, '未覆盖地点保留生成结果');
  assert.deepEqual(Object.keys(merged).sort(), ['a', 'b']);
});

console.log(`\n${passed} 项通过 · 图集目录 ${ATLAS_DIR}`);
