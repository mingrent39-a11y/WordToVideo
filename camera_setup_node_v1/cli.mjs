import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createCameraSetup, previewCameraSetup } from './node.mjs';

const [command, inputFile, outputDir] = process.argv.slice(2);
try {
  if (!['preview', 'run'].includes(command) || !inputFile) {
    throw new Error('用法：node camera_setup_node_v1/cli.mjs preview|run INPUT.json [OUTPUT_DIR]');
  }
  const path = resolve(inputFile);
  const input = JSON.parse(await readFile(path, 'utf8'));
  const config = {
    model: process.env.CAMERA_SETUP_MODEL,
    size: process.env.CAMERA_SETUP_SIZE,
    apiUrl: process.env.CAMERA_SETUP_API_URL,
    apiKey: process.env.CAMERA_SETUP_API_KEY || process.env.ARK_API_KEY,
    inputDir: dirname(path),
    outputDir
  };
  const result = command === 'preview' ? previewCameraSetup(input, config) : await createCameraSetup(input, config);
  console.log(JSON.stringify(result, null, 2));
  if (command === 'run' && result.status !== 'succeeded') process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
