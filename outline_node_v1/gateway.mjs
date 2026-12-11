const DEFAULT_API_URL = 'https://newapi.yuaiweiwu.com/v1/chat/completions';

function createSingleGateway({ key, model, endpoint, temperature }) {
  return {
    model,
    async complete({ system, input, previous, feedback }) {
      const messages = [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify(input) },
      ];
      if (feedback) {
        if (previous) messages.push({ role: 'assistant', content: previous });
        messages.push({
          role: 'user',
          content: '请根据校验反馈重新输出完整合法的纯 JSON 对象。反馈：' + feedback,
        });
      }
      const body = { model, messages };
      if (typeof temperature === 'number') body.temperature = temperature;

      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(120000),
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + key,
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => null);
        const detail = data?.error?.message;
        throw new Error(
          '网关 HTTP ' + response.status
            + (typeof detail === 'string'
              ? '：' + detail.replaceAll(key, '[已隐藏]').slice(0, 500)
              : ''),
        );
      }
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error('网关响应缺少文本内容');
      return content;
    },
  };
}

/**
 * 构建方案 B 双步模型网关：
 * - 优先读取 OUTLINE_API_KEY / OUTLINE_MODEL / OUTLINE_API_URL
 * - 兼容复用 SCRIPT_API_KEY / SCRIPT_MODEL / SCRIPT_API_URL
 * - 可选通过 OUTLINE_UPDATER_MODEL 与 OUTLINE_GUIDE_MODEL 为两步分别指定模型
 */
export function createGatewayModels(env = process.env) {
  const key = env.OUTLINE_API_KEY || env.SCRIPT_API_KEY;
  const defaultModel = env.OUTLINE_MODEL || env.SCRIPT_MODEL;
  const updaterModelName = env.OUTLINE_UPDATER_MODEL || defaultModel;
  const guideModelName = env.OUTLINE_GUIDE_MODEL || defaultModel;

  if (!key || !updaterModelName || !guideModelName) {
    throw new Error(
      '请设置 OUTLINE_API_KEY 和 OUTLINE_MODEL（也兼容 SCRIPT_API_KEY 和 SCRIPT_MODEL）',
    );
  }

  const endpoint = new URL(env.OUTLINE_API_URL || env.SCRIPT_API_URL || DEFAULT_API_URL);
  if (endpoint.protocol !== 'https:') {
    throw new Error('模型 API 地址须使用 HTTPS');
  }

  return {
    updaterModel: createSingleGateway({
      key,
      model: updaterModelName,
      endpoint,
      temperature: 0.25,
    }),
    guideModel: createSingleGateway({
      key,
      model: guideModelName,
      endpoint,
      temperature: 0.65,
    }),
  };
}
