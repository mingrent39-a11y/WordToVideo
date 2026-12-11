import '../shared/project-env.mjs';

const DEFAULT_API_URL = 'https://newapi.yuaiweiwu.com/v1/chat/completions';
const DEFAULT_TEXT_TIMEOUT_MS = 180_000;
const DEFAULT_STORYBOARD_TIMEOUT_MS = 360_000;
const FABLE_STORYBOARD_MAX_TOKENS = 24_576;

function storyboardTimeout(value) {
  const timeout = Number(value);
  return Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647
    ? timeout : DEFAULT_STORYBOARD_TIMEOUT_MS;
}

function gatewayConnectionError(endpoint, error, timeoutMs, signal, phase = '响应头', elapsedMs = timeoutMs) {
  const hostname = new URL(endpoint).hostname;
  if (error.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError') {
    return new Error(`等待模型网关 ${hostname} 返回超时（${timeoutMs / 1000} 秒，阶段：${phase}）`, { cause: error });
  }
  const code = error.cause?.code || error.cause?.errors?.[0]?.code || error.code || error.name;
  const detail = {
    ENOTFOUND: 'DNS 解析失败',
    EAI_AGAIN: 'DNS 暂时不可用',
    ECONNREFUSED: '连接被拒绝，请检查网络或代理',
    ECONNRESET: '连接被重置',
    UND_ERR_CONNECT_TIMEOUT: '连接超时',
    UND_ERR_HEADERS_TIMEOUT: `等待响应头 ${Math.round(elapsedMs / 1000)} 秒，网关仍未返回 HTTP 状态`,
    UND_ERR_BODY_TIMEOUT: '读取响应超时',
  }[code];
  return new Error(`连接模型网关 ${hostname} 失败（${code}${detail ? '：' + detail : ''}）`, { cause: error });
}

async function readChatStream(response, key, onContent) {
  if (!response.body) throw new Error('模型网关返回了空的流式响应');
  const stream = response.body.pipeThrough(new TextDecoderStream());
  let buffer = '';
  let dataLines = [];
  let content = '';
  let finishReason = null;
  let completionTokens = null;

  async function readEvent() {
    if (!dataLines.length) return false;
    const data = dataLines.join('\n');
    dataLines = [];
    if (data.trim() === '[DONE]') return true;
    let event;
    try { event = JSON.parse(data); }
    catch { throw new Error('模型网关返回了无效的流式事件'); }
    if (event?.error) {
      const message = event.error.message;
      throw new Error(typeof message === 'string'
        ? '网关流式响应报错：' + message.replaceAll(key, '[已隐藏]').slice(0, 500)
        : '网关流式响应报错');
    }
    const choice = event?.choices?.find(item => item.index === 0) || event?.choices?.[0];
    if (Number.isInteger(event?.usage?.completion_tokens)) completionTokens = event.usage.completion_tokens;
    const delta = choice?.delta?.content;
    if (typeof delta === 'string' && delta.length) {
      if (!content) await onContent?.();
      content += delta;
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    return false;
  }

  function readLine(line) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) return readEvent();
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    return false;
  }

  for await (const chunk of stream) {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (await readLine(line)) return { content, finishReason, completionTokens };
    }
  }
  if ((buffer && await readLine(buffer)) || await readEvent() || finishReason) {
    return { content, finishReason, completionTokens };
  }
  throw new Error('模型网关流式响应提前中断，未收到结束标记');
}

export function unwrapJsonFence(content) {
  if (typeof content !== 'string') return content;
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  const inlineFenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (inlineFenced) {
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      return inlineFenced[1].trim();
    }
  }
  return trimmed;
}

function formatFeedback(feedback) {
  if (!feedback) return '';
  if (Array.isArray(feedback)) {
    return feedback.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
  }
  return String(feedback);
}

/**
 * 创建统一兼容所有文本节点的模型调用器：
 * - 兼容 outline_node_v1 / script_node_v1（feedback 为 string）
 * - 兼容 action_sequence_node_v2 / storyboard_node_v1（feedback 为 string[]）
 * - 自动剥离 Markdown JSON 代码块，减少下游 JSON.parse 误报
 */
export function createChatJsonModel({
  key, model, endpoint, temperature, maxTokens, reasoningEffort,
  timeoutMs = DEFAULT_TEXT_TIMEOUT_MS, stream = false, fetchImpl = fetch,
}) {
  return {
    model,
    timeoutMs,
    stream,
    maxTokens,
    reasoningEffort,
    async complete({ system, input, previous, feedback, includeResponseMetadata = false, onProgress }) {
      const messages = [
        { role: 'system', content: system },
        { role: 'user', content: typeof input === 'string' ? input : JSON.stringify(input) },
      ];
      const feedbackText = formatFeedback(feedback);
      if (feedbackText) {
        if (previous) messages.push({ role: 'assistant', content: previous });
        messages.push({
          role: 'user',
          content: '上次输出未通过程序校验，请严格修正以下问题并重新返回完整合法的纯 JSON 对象（不要加多余解释或代码块标记）：\n' + feedbackText,
        });
      }

      const body = { model, messages };
      if (typeof temperature === 'number') body.temperature = temperature;
      if (maxTokens) body.max_tokens = maxTokens;
      if (reasoningEffort) body.reasoning_effort = reasoningEffort;
      if (stream) {
        body.stream = true;
        body.stream_options = { include_usage: true };
      }

      const startedAt = Date.now();
      const signal = AbortSignal.timeout(timeoutMs);
      const progress = (phase) => onProgress?.({ phase, elapsed_ms: Date.now() - startedAt });
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + key,
            ...(stream && { accept: 'text/event-stream, application/json' }),
          },
          body: JSON.stringify(body),
        });
      } catch (error) {
        throw gatewayConnectionError(endpoint, error, timeoutMs, signal, '响应头', Date.now() - startedAt);
      }

      let content;
      let finishReason;
      let completionTokens;
      let data;
      if (response.ok && stream && response.headers.get('content-type')?.includes('text/event-stream')) {
        await progress('headers');
        let gotContent = false;
        try {
          ({ content, finishReason, completionTokens } = await readChatStream(response, key, () => {
            gotContent = true;
            return progress('content');
          }));
        } catch (error) {
          if (signal.aborted || error.cause?.code) {
            throw gatewayConnectionError(endpoint, error, timeoutMs, signal, gotContent ? '流式响应读取' : '首段模型内容');
          }
          throw error;
        }
      } else {
        try {
          data = await response.json();
        } catch (error) {
          if (error.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError' || error.cause?.code) {
            throw gatewayConnectionError(endpoint, error, timeoutMs, signal, '响应正文');
          }
          if (response.ok) throw new Error('模型网关响应不是合法 JSON', { cause: error });
        }
        const choice = data?.choices?.[0];
        content = choice?.message?.content;
        finishReason = choice?.finish_reason;
        completionTokens = data?.usage?.completion_tokens;
      }

      if (!response.ok) {
        const detail = data?.error?.message;
        throw new Error(
          '网关 HTTP ' + response.status
            + (typeof detail === 'string'
              ? '：' + detail.replaceAll(key, '[已隐藏]').slice(0, 500)
              : ''),
        );
      }

      if (typeof content !== 'string' || (stream && !content.trim())) {
        const usage = Number.isInteger(completionTokens) ? `，已用 ${completionTokens} 个输出 token` : '';
        if (finishReason === 'length' || finishReason === 'max_tokens') {
          throw new Error(`模型达到输出 token 上限，未生成正文（finish_reason=${finishReason}${usage}）`);
        }
        const reason = ['stop', 'content_filter', 'tool_calls', 'end_turn'].includes(finishReason)
          ? `（finish_reason=${finishReason}）` : '';
        throw new Error('网关响应缺少文本内容' + reason);
      }
      if (includeResponseMetadata) return { content, responseMetadata: {
        finishReason, ...(Number.isInteger(completionTokens) && { completionTokens }),
      } };
      return unwrapJsonFence(content);
    },
  };
}

function resolveHttpsUrl(rawUrl, label) {
  const endpoint = new URL(rawUrl || DEFAULT_API_URL);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error(`${label} 须使用不含凭据的 HTTPS 地址`);
  }
  return endpoint;
}

function pickNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function workflowModelSettings(env, ov) {
  const sharedKey = pickNonEmpty(
    ov.api_key,
    env.WORKFLOW_API_KEY,
    env.OUTLINE_API_KEY,
    env.SCRIPT_API_KEY,
    env.ACTION_API_KEY,
    env.STORYBOARD_API_KEY,
  );
  const sharedModel = pickNonEmpty(
    ov.model,
    env.WORKFLOW_MODEL,
    env.OUTLINE_MODEL,
    env.SCRIPT_MODEL,
    env.ACTION_MODEL,
    env.STORYBOARD_MODEL,
  );
  const sharedUrl = pickNonEmpty(
    ov.api_url,
    env.WORKFLOW_API_URL,
    env.OUTLINE_API_URL,
    env.SCRIPT_API_URL,
    DEFAULT_API_URL,
  );
  return { sharedKey, sharedModel, sharedUrl };
}

function imageSettings(env, ov, prefix) {
  const apiUrl = pickNonEmpty(ov.image_api_url, env.WORKFLOW_IMAGE_API_URL, env[prefix + '_API_URL']);
  return {
    apiUrl: apiUrl ? resolveHttpsUrl(apiUrl, prefix + '_API_URL') : undefined,
    apiKey: pickNonEmpty(ov.image_api_key, env[prefix + '_API_KEY'], env.WORKFLOW_IMAGE_API_KEY, env.ARK_API_KEY),
    model: pickNonEmpty(ov.image_model, env[prefix + '_MODEL'], env.WORKFLOW_IMAGE_MODEL, env.SEEDREAM_MODEL) || undefined,
    size: env[prefix + '_SIZE'] || undefined,
  };
}

export function createKeyframeConfig(env = process.env, ov = {}) {
  const { sharedKey, sharedModel, sharedUrl } = workflowModelSettings(env, ov);
  return {
    ...imageSettings(env, ov, 'KEYFRAME'),
    textApiKey: pickNonEmpty(env.KEYFRAME_TEXT_API_KEY, sharedKey),
    textApiUrl: pickNonEmpty(env.KEYFRAME_TEXT_API_URL, sharedUrl),
    textModel: pickNonEmpty(env.KEYFRAME_TEXT_MODEL, ov.storyboard_model, env.STORYBOARD_MODEL, sharedModel),
    visionModel: pickNonEmpty(env.KEYFRAME_VISION_MODEL) || undefined,
    visionApiUrl: pickNonEmpty(env.KEYFRAME_VISION_API_URL) || undefined,
    visionApiKey: pickNonEmpty(env.KEYFRAME_VISION_API_KEY) || undefined,
  };
}

/**
 * 从环境变量与可选运行时覆盖项构建全链路模型集合：
 * - 只需配置 WORKFLOW_API_KEY + WORKFLOW_MODEL（也兼容 OUTLINE_* / SCRIPT_*）即可驱动整条文本链路
 * - 支持前端通过 overrides 为当前测试会话传入网关 Key / URL / 各节点模型 ID（不落盘）
 */
export function createWorkflowModels(env = process.env, overrides = {}) {
  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  const { sharedKey, sharedModel, sharedUrl } = workflowModelSettings(env, ov);
  const pick = (keyName, modelName, urlName, overrideModel, fallbackModel, temperature, options) => {
    const key = pickNonEmpty(ov.api_key, env[keyName], sharedKey);
    const model = pickNonEmpty(overrideModel, env[modelName], fallbackModel, sharedModel);
    const endpoint = resolveHttpsUrl(
      pickNonEmpty(ov.api_url, env[urlName], sharedUrl),
      urlName || 'WORKFLOW_API_URL',
    );
    if (!key || !model) {
      throw new Error('请设置 API Key 和模型 ID（可通过环境变量 WORKFLOW_API_KEY / WORKFLOW_MODEL，或在页面右上角「模型配置」填写）');
    }
    return createChatJsonModel({ key, model, endpoint, temperature, ...options });
  };

  const storyboardTextModel = pickNonEmpty(ov.storyboard_model, env.STORYBOARD_MODEL, sharedModel);
  const artConfig = {
    ...imageSettings(env, ov, 'ART_ASSET'),
    textApiKey: pickNonEmpty(env.ART_ASSET_TEXT_API_KEY, sharedKey),
    textApiUrl: pickNonEmpty(env.ART_ASSET_TEXT_API_URL, sharedUrl),
    textModel: pickNonEmpty(env.ART_ASSET_TEXT_MODEL, ov.script_model, env.SCRIPT_MODEL, sharedModel),
    textMaxTokens: Number(env.ART_ASSET_TEXT_MAX_TOKENS) || undefined,
    characterSize: env.ART_ASSET_CHARACTER_SIZE || undefined,
    propSize: env.ART_ASSET_PROP_SIZE || undefined,
    locationSize: env.ART_ASSET_GRID_SIZE || undefined,
    imageConcurrency: Number(env.ART_ASSET_IMAGE_CONCURRENCY) || undefined,
  };
  const cameraConfig = imageSettings(env, ov, 'CAMERA_SETUP');
  const keyframeConfig = createKeyframeConfig(env, ov);
  const outlineDefault = pickNonEmpty(ov.outline_model, env.OUTLINE_MODEL, sharedModel);
  const storyboardMaxTokens = Number(env.STORYBOARD_MAX_TOKENS);
  const storyboardReasoningEffort = env.STORYBOARD_REASONING_EFFORT;
  // The gateway's default Fable budget can be exhausted on reasoning before any storyboard JSON is emitted.
  const fableStoryboard = storyboardTextModel === 'claude-fable-5-2';
  const storyboardModel = pick(
    'STORYBOARD_API_KEY', 'STORYBOARD_MODEL', 'STORYBOARD_API_URL', ov.storyboard_model, sharedModel, 0.25,
    {
      timeoutMs: storyboardTimeout(env.STORYBOARD_TIMEOUT_MS), stream: true,
      maxTokens: Number.isSafeInteger(storyboardMaxTokens) && storyboardMaxTokens > 0
        ? storyboardMaxTokens : fableStoryboard ? FABLE_STORYBOARD_MAX_TOKENS : undefined,
      reasoningEffort: ['low', 'medium', 'high'].includes(storyboardReasoningEffort)
        ? storyboardReasoningEffort : fableStoryboard ? 'low' : undefined,
    },
  );
  return {
    outlineUpdaterModel: pick('OUTLINE_API_KEY', 'OUTLINE_UPDATER_MODEL', 'OUTLINE_API_URL', ov.outline_updater_model, outlineDefault, 0.25),
    outlineGuideModel: pick('OUTLINE_API_KEY', 'OUTLINE_GUIDE_MODEL', 'OUTLINE_API_URL', ov.outline_guide_model, outlineDefault, 0.65),
    scriptModel: pick('SCRIPT_API_KEY', 'SCRIPT_MODEL', 'SCRIPT_API_URL', ov.script_model, sharedModel, 0.4),
    actionModel: pick('ACTION_API_KEY', 'ACTION_MODEL', 'ACTION_API_URL', ov.action_model, sharedModel, 0.2),
    storyboardModel,
    keyframeSceneModel: storyboardModel,
    artConfig,
    cameraConfig,
    keyframeConfig,
    imageConfig: {
      cameraApiKey: env.CAMERA_SETUP_API_KEY || env.KEYFRAME_API_KEY || '',
      keyframeApiKey: env.KEYFRAME_API_KEY || env.CAMERA_SETUP_API_KEY || '',
      imageApiUrl: env.KEYFRAME_API_URL || env.CAMERA_SETUP_API_URL || undefined,
      imageModel: env.KEYFRAME_MODEL || env.CAMERA_SETUP_MODEL || env.SEEDREAM_MODEL || undefined,
      textApiKey: env.KEYFRAME_TEXT_API_KEY || sharedKey || '',
      textApiUrl: env.KEYFRAME_TEXT_API_URL || sharedUrl,
      textModel: env.KEYFRAME_TEXT_MODEL || env.STORYBOARD_MODEL || sharedModel || '',
      visionModel: keyframeConfig.visionModel,
      visionApiUrl: keyframeConfig.visionApiUrl,
      visionApiKey: keyframeConfig.visionApiKey,
    },
  };
}

export function inspectWorkflowConfig(env = process.env, overrides = {}) {
  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  const apiUrl = pickNonEmpty(
    ov.api_url,
    env.WORKFLOW_API_URL,
    env.OUTLINE_API_URL,
    env.SCRIPT_API_URL,
    DEFAULT_API_URL,
  );
  const sharedModel = pickNonEmpty(
    ov.model,
    env.WORKFLOW_MODEL,
    env.OUTLINE_MODEL,
    env.SCRIPT_MODEL,
    env.ACTION_MODEL,
    env.STORYBOARD_MODEL,
  );
  const hasEnvKey = Boolean(pickNonEmpty(
    env.WORKFLOW_API_KEY,
    env.OUTLINE_API_KEY,
    env.SCRIPT_API_KEY,
    env.ACTION_API_KEY,
    env.STORYBOARD_API_KEY,
  ));
  let configured = false;
  let models = null;
  let error = null;
  try {
    const m = createWorkflowModels(env, ov);
    configured = true;
    models = {
      outline_updater: m.outlineUpdaterModel.model,
      outline_guide: m.outlineGuideModel.model,
      script: m.scriptModel.model,
      action: m.actionModel.model,
      storyboard: m.storyboardModel.model,
      storyboard_timeout_seconds: m.storyboardModel.timeoutMs / 1000,
      storyboard_stream: m.storyboardModel.stream,
      storyboard_max_tokens: m.storyboardModel.maxTokens,
      storyboard_reasoning_effort: m.storyboardModel.reasoningEffort,
      art: m.artConfig.model || 'doubao-seedream-5-0-lite-260128',
      camera: m.cameraConfig.model || 'doubao-seedream-5-0-lite-260128',
      keyframe: m.keyframeConfig.model || 'doubao-seedream-5-0-lite-260128',
      image_configured: [m.artConfig, m.cameraConfig, m.keyframeConfig].every(config => Boolean(config.apiKey)),
    };
  } catch (err) {
    error = err.message;
  }
  return {
    configured,
    has_env_key: hasEnvKey,
    api_url: apiUrl,
    default_model: sharedModel,
    models,
    error,
  };
}
