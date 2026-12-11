/**
 * 场景图集生成 CLI。
 *
 * 复用 scene_layout_node_v1/build.mjs 的极简四宫格骨架，只把「画风」换成
 * styles.mjs 里对应风格的提示词，因此同一风格下各场景的几何与光向规则
 * 完全一致，产出天然适合做保底图集。
 *
 * 用法：
 *   node build.mjs --manifest classroom_min --style flat_vector
 *   node build.mjs --manifest ../scene_layout_node_v1/manifests/clean_park.json --style all
 *   node build.mjs --from-layout ../storyboard_workflow_v1/workflow-run-xxx/01_scene_layout/scene_layout.json --style watercolor_picture_book
 *   node build.mjs --manifest classroom_min --style flat_vector --dry-run
 *
 * 成功生成后自动登记进 index.json（--dry-run 不登记）。
 */
import { readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildScene, buildMinimalGridPrompt } from '../scene_layout_node_v1/build.mjs';
import { layoutsToManifests } from '../scene_layout_node_v1/from_layout.mjs';
import { ATLAS_STYLES, PLANNED_STYLES, getStyle } from './styles.mjs';
import { BASELINE_ANGLES, SCENE_TYPE_IDS, VIEW_DIRECTIONS } from './types.mjs';
import { ATLAS_DIR, registerEntry } from './node.mjs';

const MANIFESTS_DIR = fileURLToPath(new URL('../scene_layout_node_v1/manifests', import.meta.url));
const LIBRARY_OUT_DIR = fileURLToPath(new URL('../scene_layout_node_v1/out', import.meta.url));
const IMAGES_DIR = join(ATLAS_DIR, 'images');

function parseArgs(argv) {
  const args = { manifest: null, fromLayout: null, style: null, dryRun: false, allowNeedsInput: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--allow-needs-input') args.allowNeedsInput = true;
    else if (arg === '--manifest') args.manifest = argv[++i];
    else if (arg === '--from-layout') args.fromLayout = argv[++i];
    else if (arg === '--style') args.style = argv[++i];
    else if (!arg.startsWith('-')) args.manifest = arg;
    else throw new Error(`未知参数：${arg}`);
  }
  if (!args.manifest && !args.fromLayout) {
    throw new Error('需要 --manifest <名称或路径> 或 --from-layout <scene_layout.json>');
  }
  return args;
}

function resolveStyles(styleArg) {
  if (!styleArg || styleArg === 'all') return PLANNED_STYLES;
  const style = getStyle(styleArg);
  if (!style) throw new Error(`未知风格「${styleArg}」，可选：all、${Object.keys(ATLAS_STYLES).join('、')}`);
  return [styleArg];
}

function inferSceneType(manifest) {
  const declared = manifest?.derived_from?.scene_type;
  if (declared && SCENE_TYPE_IDS.includes(declared)) return declared;
  const id = String(manifest?.id || '');
  const hit = SCENE_TYPE_IDS.find(type => id === type || id.startsWith(`${type}_`) || id.includes(type));
  if (hit) return hit;
  throw new Error(`无法从 manifest「${manifest?.id}」推断 scene_type，请补 derived_from.scene_type`);
}

function variantOf(manifest, sceneType) {
  const id = String(manifest.id || sceneType);
  return id.startsWith(`${sceneType}_`) ? id.slice(sceneType.length + 1) : id;
}

async function loadManifests(args) {
  if (args.manifest) {
    if (args.manifest.endsWith('.json')) {
      const path = resolve(args.manifest);
      return [{ manifest: JSON.parse(await readFile(path, 'utf8')), path }];
    }
    const candidates = [
      join(MANIFESTS_DIR, `${args.manifest}.json`),
      join(LIBRARY_OUT_DIR, args.manifest, 'manifest.json'),
      join(LIBRARY_OUT_DIR, args.manifest, 'scene_manifest.json'),
    ];
    let lastError;
    for (const path of candidates) {
      try {
        return [{ manifest: JSON.parse(await readFile(path, 'utf8')), path }];
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`找不到 manifest「${args.manifest}」，已尝试：\n${candidates.join('\n')}\n${lastError?.message || ''}`);
  }
  const layout = JSON.parse(await readFile(resolve(args.fromLayout), 'utf8'));
  const manifests = layoutsToManifests(layout, { allowNeedsInput: args.allowNeedsInput });
  return manifests.map(manifest => ({ manifest, path: args.fromLayout }));
}

function entryFromResult({ manifest, sceneType, styleId, result }) {
  const atlasId = `${sceneType}@${styleId}/${variantOf(manifest, sceneType)}`;
  const rel = path => relative(ATLAS_DIR, path);
  return {
    atlas_id: atlasId,
    scene_type: sceneType,
    style: styleId,
    variant: variantOf(manifest, sceneType),
    label: `${manifest.name || manifest.readable_as || manifest.id}（${ATLAS_STYLES[styleId].label}）`,
    default: false,
    status: 'ready',
    source: rel(result.dir),
    grid: rel(join(result.dir, 'grid.png')),
    views: Object.fromEntries(VIEW_DIRECTIONS.map(dir => [dir, {
      image: rel(join(result.dir, `${dir}.png`)),
      angle: BASELINE_ANGLES[dir],
    }])),
    generated_at: new Date().toISOString().slice(0, 10),
  };
}

async function main() {
  if (process.env.WORKFLOW_IMAGE_API_KEY === undefined) {
    try {
      const { loadEnvFile } = await import('node:process');
      loadEnvFile(new URL('../.env', import.meta.url));
    } catch {}
  }
  const args = parseArgs(process.argv.slice(2));
  const styles = resolveStyles(args.style);
  const manifestInputs = await loadManifests(args);
  const config = {
    apiKey: process.env.WORKFLOW_IMAGE_API_KEY,
    apiUrl: process.env.WORKFLOW_IMAGE_API_URL,
    model: process.env.WORKFLOW_IMAGE_MODEL,
  };

  const results = [];
  for (const { manifest } of manifestInputs) {
    const sceneType = inferSceneType(manifest);
    for (const styleId of styles) {
      const style = ATLAS_STYLES[styleId];
      const outDir = join(IMAGES_DIR, styleId);
      if (args.dryRun) {
        const prompt = buildMinimalGridPrompt(manifest, { visualStyle: style.prompt });
        results.push({ atlas_id: `${sceneType}@${styleId}/${variantOf(manifest, sceneType)}`, dry_run: true, prompt });
        continue;
      }
      const built = await buildScene(manifest, { ...config, visualStyle: style.prompt }, { outDir, dryRun: false });
      const entry = entryFromResult({ manifest, sceneType, styleId, result: built });
      await registerEntry(entry);
      results.push(entry);
      console.log(`✔ ${entry.atlas_id} → ${entry.source}`);
    }
  }

  if (args.dryRun) {
    for (const result of results) {
      console.log(`--- ${result.atlas_id} ---\n${result.prompt}\n`);
    }
  }
  console.log(JSON.stringify(results, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}
