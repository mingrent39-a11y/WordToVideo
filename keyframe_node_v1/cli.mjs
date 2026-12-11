import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { compileKeyframePrompt, createKeyframe, previewKeyframe } from './node.mjs';

const [command, inputFile, outputDir] = process.argv.slice(2);
try {
  if (!['preview', 'compile', 'run'].includes(command) || !inputFile) {
    throw new Error('用法：node keyframe_node_v1/cli.mjs preview|compile|run INPUT.json [OUTPUT_DIR]');
  }
  const path = resolve(inputFile);
  const input = JSON.parse(await readFile(path, 'utf8'));
  const config = {
    model: process.env.KEYFRAME_MODEL,
    size: process.env.KEYFRAME_SIZE,
    apiUrl: process.env.KEYFRAME_API_URL,
    apiKey: process.env.KEYFRAME_API_KEY || process.env.ARK_API_KEY,
    textModel: process.env.KEYFRAME_TEXT_MODEL || process.env.STORYBOARD_MODEL,
    textApiUrl: process.env.KEYFRAME_TEXT_API_URL || process.env.STORYBOARD_API_URL,
    textApiKey: process.env.KEYFRAME_TEXT_API_KEY || (!process.env.KEYFRAME_TEXT_API_URL && process.env.STORYBOARD_API_URL ? process.env.STORYBOARD_API_KEY : undefined),
    visionModel: process.env.KEYFRAME_VISION_MODEL,
    visionApiUrl: process.env.KEYFRAME_VISION_API_URL,
    visionApiKey: process.env.KEYFRAME_VISION_API_KEY,
    inputDir: dirname(path),
    outputDir
  };
  const commands = { preview: previewKeyframe, compile: compileKeyframePrompt, run: createKeyframe };
  const result = await commands[command](input, config);
  console.log(JSON.stringify(result, null, 2));
  if (command === 'run' && result.status !== 'succeeded') process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
