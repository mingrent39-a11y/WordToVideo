import { readFile, writeFile } from 'node:fs/promises';
import { createStoryboard } from './node.mjs';

// 使用兼容 Chat Completions 的服务；地址和模型由用户配置。
const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  console.error('用法：node cli.mjs 输入.json 输出.json');
  process.exit(1);
}
const { STORYBOARD_API_URL: url, STORYBOARD_MODEL: modelName, STORYBOARD_API_KEY: apiKey } = process.env;
if (!url || !modelName || !apiKey) {
  console.error('请设置 STORYBOARD_API_URL、STORYBOARD_MODEL 和 STORYBOARD_API_KEY 环境变量');
  process.exit(1);
}
try {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:') throw new Error('模型 API 地址必须使用 HTTPS');
  const input = JSON.parse(await readFile(inputPath, 'utf8'));
  const startedAt = Date.now();
  const model = {
    async complete({ system, input, previous, feedback }) {
      const messages = [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }];
      if (feedback) {
        if (previous) messages.push({ role: 'assistant', content: previous });
        messages.push({
          role: 'user',
          content: '请修复以下问题并重新输出完整 JSON，动作只输出起止时间：' + JSON.stringify(feedback)
        });
      }
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: modelName, messages }),
        signal: AbortSignal.timeout(180000)
      });
      if (!response.ok) throw new Error(`模型服务返回 HTTP ${response.status}`);
      const data = await response.json();
      const choice = data?.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== 'string') throw new Error('模型响应中没有文本内容');
      return { content, responseMetadata: { finishReason: choice.finish_reason } };
    }
  };
  const result = await createStoryboard(input, model, { maxAttempts: 3 });
  await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`状态：${result.status}（尝试 ${result.attempts?.length ?? 0} 次，耗时 ${elapsedSec}s）；结果已保存：${outputPath}`);
  if (result.status === 'ready') {
    const totalDur = result.shots.reduce((sum, s) => sum + (s.shot_spec?.shot?.duration_seconds ?? 0), 0);
    const trans = result.shots.reduce((acc, s) => {
      acc[s.transition_to_next] = (acc[s.transition_to_next] ?? 0) + 1;
      return acc;
    }, {});
    console.log(`分镜汇总：共 ${result.shots.length} 镜，规划总时长 ${totalDur}s，衔接分布 ${JSON.stringify(trans)}`);
  } else {
    console.log('未通过问题：', JSON.stringify(result.issues, null, 2));
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`运行失败：${error.message}`);
  process.exitCode = 1;
}
