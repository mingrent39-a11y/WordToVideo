import { readFile, writeFile } from 'node:fs/promises';
import { createActionSequence } from './node.mjs';

function stripJsonFence(text) {
  const trimmed = String(text ?? '').trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

const [inputPath, outputPath] = process.argv.slice(2);
const { ACTION_API_URL: url, ACTION_MODEL: modelName, ACTION_API_KEY: key } = process.env;
if (!inputPath || !outputPath || !url || !modelName || !key) {
  console.error('用法：先设置 ACTION_API_URL、ACTION_MODEL、ACTION_API_KEY，再执行 node cli.mjs 输入.json 输出.json');
  process.exit(1);
}
try {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:') throw new Error('API 地址必须使用 HTTPS');
  const input = JSON.parse(await readFile(inputPath, 'utf8'));
  const startedAt = Date.now();
  const model = {
    async complete({ system, input, feedback }) {
      const messages = [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }];
      if (feedback) {
        messages.push({
          role: 'user',
          content: '上次输出没有通过检查，请严格修复全部错误后重新生成完整单个 JSON（禁止重叠时间、确保 7 字段与锁定台词一致）：' + JSON.stringify(feedback)
        });
      }
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: modelName, messages }),
        signal: AbortSignal.timeout(180000)
      });
      if (!response.ok) {
        let detail = '';
        const body = await response.text();
        try {
          const parsed = JSON.parse(body);
          const message = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
          if (typeof message === 'string') detail = message.split(key).join('[已隐藏 API Key]').slice(0, 1000);
        } catch {
          if (!body.trimStart().startsWith('<')) detail = body.split(key).join('[已隐藏 API Key]').slice(0, 1000);
        }
        throw new Error(`服务返回 HTTP ${response.status}${detail ? `：${detail}` : '（没有可显示的错误详情）'}`);
      }
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error('模型响应中没有文本内容');
      return stripJsonFence(content);
    }
  };
  const result = await createActionSequence(input, model, { maxAttempts: 3 });
  await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`状态：${result.status}（尝试 ${result.attempts?.length ?? 0} 次，耗时 ${elapsedSec}s）；结果已保存：${outputPath}`);
  if (result.status === 'ready') {
    const count = result.action_sequence.length;
    const totalSec = result.action_sequence.at(-1)?.end_seconds ?? 0;
    const lines = result.action_sequence.filter(a => a.line.trim().length > 0).length;
    console.log(`动作汇总：共 ${count} 条串行动作，总时长 ${totalSec}s，含台词 ${lines} 句`);
  }
  if (result.issues.length) for (const issue of result.issues) console.log(`问题：${issue}`);
  if (result.status !== 'ready') process.exitCode = 1;
} catch (e) {
  console.error(`运行失败：${e.message}`);
  process.exitCode = 1;
}
