import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildActionInputs, createScript, validateOutline } from './node.mjs';

function stripJsonFence(text) {
  const trimmed = String(text ?? '').trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

const [inputPath, runDirectory] = process.argv.slice(2);

async function saveJson(path, value) {
  await writeFile(path + '.tmp', JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(path + '.tmp', path);
}

function gateway() {
  const key = process.env.SCRIPT_API_KEY;
  const model = process.env.SCRIPT_MODEL;
  if (!key || !model) throw new Error('请设置 SCRIPT_API_KEY 和 SCRIPT_MODEL');
  const endpoint = new URL(process.env.SCRIPT_API_URL || 'https://newapi.yuaiweiwu.com/v1/chat/completions');
  if (endpoint.protocol !== 'https:') throw new Error('模型 API 地址须使用 HTTPS');
  return {
    async complete({ system, input, previous, feedback }) {
      const messages = [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }];
      if (feedback) {
        if (previous) messages.push({ role: 'assistant', content: previous });
        messages.push({ role: 'user', content: '请根据校验反馈修复全部问题后重新输出完整单个 JSON 对象（不要 markdown）。反馈：' + feedback });
      }
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180000),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify({ model, messages }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        const detail = data?.error?.message;
        throw new Error('网关 HTTP ' + response.status + (typeof detail === 'string'
          ? '：' + detail.replaceAll(key, '[已隐藏]').slice(0, 500) : ''));
      }
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error('网关响应缺少文本内容');
      return stripJsonFence(content);
    },
  };
}

try {
  if (!inputPath || !runDirectory) throw new Error('用法：node cli.mjs 输入.json 新的运行目录');
  const input = JSON.parse(await readFile(inputPath, 'utf8'));
  validateOutline(input);
  const model = gateway();
  const root = resolve(runDirectory);
  const startedAt = Date.now();
  await mkdir(root);
  console.log('本次运行目录：' + root);
  await mkdir(join(root, 'scenes'));
  const filename = index => String(index + 1).padStart(3, '0') + '.json';
  const script = await createScript(input, model, {
    async onPlan(plans) {
      await saveJson(join(root, 'scene_plan.json'), { scene_plan: plans });
      console.log('拆场完成，共 ' + plans.length + ' 场：' + plans.map(p => `${p.id}@${p.location.id}(${p.locked_dialogue.length}句台词)`).join(' → '));
    },
    async onScene(scene, index) {
      await saveJson(join(root, 'scenes', filename(index)), scene);
      console.log(`扩写完成：${scene.id}（${scene.script.length} 字，${scene.props.length} 道具）`);
    },
  });
  const inputs = buildActionInputs(script);
  await mkdir(join(root, 'action_inputs'));
  for (const [index, actionInput] of inputs.entries()) {
    await saveJson(join(root, 'action_inputs', filename(index)), actionInput);
  }
  await saveJson(join(root, 'script.json'), script);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`已保存整剧 script.json 和 ${inputs.length} 份 Action v2 输入（耗时 ${elapsedSec}s）。`);
} catch (error) {
  console.error('运行失败：' + error.message);
  process.exitCode = 1;
}
