/**
 * 外部场景图集批量导入。
 *
 * 目录约定：源目录下每个子文件夹是一个地点，包含四张视角图；
 * 文件名可以是「01-正面 / 02-反面 / 03-左侧面 / 04-右侧面」，
 * 也可以在配置的 scenes.<地点> 里显式指定四个角色的文件名。
 *
 * 导入后统一命名为「地点名+风格」，例如 图书馆+3d动漫风：
 *   scene_atlas_v1/images/图书馆+3d动漫风/01-正面.png …
 * 并登记进 index.json。
 *
 * 用法：
 *   node import.mjs --config imports/3d动漫风.json --source /path/to/VideoStudio-40-Independent-Views
 *   node import.mjs --config imports/3d动漫风.json --source ... --dry-run
 */
import { copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ATLAS_DIR, atlasName, registerEntry } from './node.mjs';
import { BASELINE_ANGLES, VIEW_DIRECTIONS, isSceneType } from './types.mjs';
import { getStyle } from './styles.mjs';

const VIEW_ROLE_LABEL = { front: '01-正面', back: '02-反面', left: '03-左侧面', right: '04-右侧面' };
const DEFAULT_PATTERNS = {
  front: /(^|[^右])正面|01[-_]?正面|front/i,
  back: /反面|02[-_]?反面|back/i,
  left: /左侧面|03[-_]?左侧|left/i,
  right: /右侧面|04[-_]?右侧|right/i,
};

function parseArgs(argv) {
  const args = { config: null, source: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') args.config = argv[++i];
    else if (argv[i] === '--source') args.source = argv[++i];
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else throw new Error(`未知参数：${argv[i]}`);
  }
  if (!args.config || !args.source) throw new Error('需要 --config <json> 和 --source <目录>');
  return args;
}

async function listImages(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter(entry => entry.isFile() && /\.(png|jpe?g|webp)$/i.test(entry.name))
    .map(entry => entry.name);
}

function pickViewFiles(files, folderName, overrides) {
  if (overrides) {
    const picked = {};
    for (const role of VIEW_DIRECTIONS) {
      const file = overrides[role];
      if (!file) throw new Error(`「${folderName}」缺少 ${role} 视角配置`);
      if (!files.includes(file)) throw new Error(`「${folderName}」配置的 ${role} 文件不存在：${file}`);
      picked[role] = file;
    }
    return picked;
  }
  const picked = {};
  for (const role of VIEW_DIRECTIONS) {
    const hits = files.filter(file => DEFAULT_PATTERNS[role].test(file));
    if (hits.length !== 1) {
      throw new Error(`「${folderName}」无法唯一识别 ${role} 视角（命中：${hits.join('、') || '无'}），请在配置 scenes 中显式指定`);
    }
    picked[role] = hits[0];
  }
  if (new Set(Object.values(picked)).size !== 4) {
    throw new Error(`「${folderName}」四个视角指向了重复文件`);
  }
  return picked;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const configPath = resolve(args.config);
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const style = getStyle(config.style);
  if (!style) throw new Error(`未知风格：${config.style}`);
  const styleName = config.style_name || style.short || style.label;
  const sourceRoot = resolve(args.source);
  const sourceInfo = await stat(sourceRoot);
  if (!sourceInfo.isDirectory()) throw new Error(`源路径不是目录：${sourceRoot}`);

  const folders = (await readdir(sourceRoot, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort();

  const results = [];
  for (const folder of folders) {
    const match = folder.match(/^(\d+)\s*[-_]\s*(.+)$/);
    const locationName = (match ? match[2] : folder).trim();
    const sceneType = config.locations?.[locationName];
    if (!sceneType) {
      throw new Error(`地点「${locationName}」未在配置 locations 中映射 scene_type`);
    }
    if (!isSceneType(sceneType)) throw new Error(`地点「${locationName}」映射的 scene_type 无效：${sceneType}`);

    const sourceDir = join(sourceRoot, folder);
    const files = await listImages(sourceDir);
    const picked = pickViewFiles(files, locationName, config.scenes?.[locationName]);

    const groupName = `${locationName}+${styleName}`;
    const targetDir = join(ATLAS_DIR, 'images', groupName);
    const views = {};
    for (const role of VIEW_DIRECTIONS) {
      const original = picked[role];
      const ext = extname(original).toLowerCase() || '.png';
      const targetName = `${VIEW_ROLE_LABEL[role]}${ext}`;
      if (!args.dryRun) {
        await mkdir(targetDir, { recursive: true });
        await copyFile(join(sourceDir, original), join(targetDir, targetName));
      }
      views[role] = {
        image: `images/${groupName}/${targetName}`,
        angle: BASELINE_ANGLES[role],
      };
    }

    const entry = {
      atlas_id: `${sceneType}@${config.style}/${groupName}`,
      scene_type: sceneType,
      style: config.style,
      variant: groupName,
      name: groupName,
      label: groupName,
      default: true,
      status: 'ready',
      source: `import:${basename(sourceRoot)}/${folder}`,
      views,
      generated_at: new Date().toISOString().slice(0, 10),
    };
    if (config.style_name) entry.style_name = config.style_name;
    if (!args.dryRun) await registerEntry(entry);
    results.push(entry);
    console.log(`${args.dryRun ? '· 预演' : '✔ 导入'} ${atlasName(sceneType, config.style)} → ${targetDir}`);
  }

  if (args.dryRun) console.log(JSON.stringify(results, null, 2));
  else console.log(`\n完成：${results.length} 组「地点+风格」场景已登记索引`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}
