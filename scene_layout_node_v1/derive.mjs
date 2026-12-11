/**
 * 从大纲节点输出推导"极简场景清单（manifest）"
 *
 * 已统一委托给：scene_layout_node_v1 (Schema 2.0) → from_layout.mjs。
 * 不再维护第二套手写场景规则，确保全流水线空间事实唯一。
 */
import { readFile } from 'node:fs/promises';
import { deriveSceneLayout, SCHEMA_VERSION } from './node.mjs';
import { layoutToManifest } from './from_layout.mjs';

export function deriveMinimalManifest(outline, { id = null, sceneId = null, overrides = null } = {}) {
  const layoutResult = deriveSceneLayout({
    schema_version: SCHEMA_VERSION,
    outline,
    ...(sceneId ? { location_ids: [sceneId] } : {}),
    ...(overrides ? { overrides } : {}),
  });
  if (layoutResult.status !== 'ready') {
    throw new Error(`推导场景契约失败（${layoutResult.status}）：${(layoutResult.errors || []).join('；')}`);
  }
  const loc = layoutResult.locations[0];
  if (!loc) throw new Error('大纲里没有可用的 locations');
  return layoutToManifest(loc, {
    id: id || `${loc.location_id}_${loc.type}`,
    source: layoutResult.source,
    style: layoutResult.style,
  });
}

if (process.argv[1]?.endsWith('derive.mjs')) {
  const file = process.argv[2];
  if (!file || file === '-h' || file === '--help') {
    console.log('用法：node derive.mjs <outline.json> [location_id]');
    process.exit(0);
  }
  const outline = JSON.parse(await readFile(file, 'utf8'));
  const manifest = deriveMinimalManifest(outline, { sceneId: process.argv[3] || null });
  console.log(JSON.stringify(manifest, null, 2));
}
