import { readFile, writeFile } from 'node:fs/promises';
import { buildStoryboardInput } from './input.mjs';
import { validateOutput } from '../action_sequence_node_v2/node.mjs';

const [originalPath, resultPath, outputPath] = process.argv.slice(2);
if (!originalPath || !resultPath || !outputPath || process.argv.length !== 5) {
  console.error('用法：node storyboard_node_v1/prepare-test-input.mjs 原始剧本.json 动作结果.json 分镜输入.json');
  process.exit(1);
}
try {
  const original = JSON.parse(await readFile(originalPath, 'utf8'));
  const result = JSON.parse(await readFile(resultPath, 'utf8'));
  const issues = validateOutput(original, result);
  if (result.status !== 'ready' || issues.length) throw new Error(`动作结果未通过上游检查：${issues.join('；') || result.status}`);
  // 分镜测试沿用视频配置的时长上限。
  const config = JSON.parse(await readFile(new URL('../seedance生成节点/seedance-node-v1/config.example.json', import.meta.url), 'utf8'));
  const constraints = { max_duration_seconds: config.max_duration_seconds };
  const input = buildStoryboardInput(original, result, constraints);
  await writeFile(outputPath, JSON.stringify(input, null, 2) + '\n', {flag:'wx'});
  console.log(`已保存：${outputPath}；场戏：${input.scene_id}；动作：${input.action_sequence.length} 条；单镜时长上限：${constraints.max_duration_seconds} 秒。`);
} catch (error) {
  console.error(`准备失败：${error.message}`);
  process.exitCode = 1;
}
