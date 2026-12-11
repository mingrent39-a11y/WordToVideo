import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createArtAssets, planArtAssets, previewArtAssets } from './node.mjs';

const [command, inputFile, outputDir] = process.argv.slice(2);

try {
  if (!['preview', 'plan', 'run'].includes(command) || !inputFile) {
    throw new Error('用法：node art_asset_node_v1/cli.mjs preview|plan|run INPUT.json [OUTPUT_DIR]');
  }
  const path = resolve(inputFile);
  const input = JSON.parse(await readFile(path, 'utf8'));
  const config = {
    model: process.env.ART_ASSET_MODEL,
    size: process.env.ART_ASSET_SIZE,
    locationSize: process.env.ART_ASSET_GRID_SIZE,
    imageConcurrency: Number(process.env.ART_ASSET_IMAGE_CONCURRENCY) || undefined,
    gridTrimRatio: process.env.ART_ASSET_GRID_TRIM !== undefined ? Number(process.env.ART_ASSET_GRID_TRIM) : undefined,
    apiUrl: process.env.ART_ASSET_API_URL,
    apiKey: process.env.ART_ASSET_API_KEY || process.env.ARK_API_KEY,
    textModel: process.env.ART_ASSET_TEXT_MODEL || process.env.SCRIPT_MODEL,
    textApiUrl: process.env.ART_ASSET_TEXT_API_URL || process.env.SCRIPT_API_URL,
    textApiKey: process.env.ART_ASSET_TEXT_API_KEY || process.env.SCRIPT_API_KEY,
    textMaxTokens: process.env.ART_ASSET_TEXT_MAX_TOKENS !== undefined
      ? Number(process.env.ART_ASSET_TEXT_MAX_TOKENS)
      : undefined,
    visualStyle: process.env.ART_ASSET_VISUAL_STYLE,
    inputDir: dirname(path),
    outputDir,
  };

  if (command === 'preview') {
    const result = previewArtAssets(input, config);
    console.log(JSON.stringify(result, null, 2));
  } else if (command === 'plan') {
    const plan = await planArtAssets(input, config);
    if (outputDir) {
      const dir = resolve(outputDir);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'asset_plan.json'), JSON.stringify(plan, null, 2) + '\n', 'utf8');
    }
    console.log(JSON.stringify(plan, null, 2));
  } else {
    const result = await createArtAssets(input, config);
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'succeeded') process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
