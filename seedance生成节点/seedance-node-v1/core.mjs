/**
 * Step 1: input contract (v2). Step 2: structural validation.
 * Pure code: no files, network, model calls, or input mutation.
 */
export class NodeError extends Error {
  constructor(code, message, stage, details = null, status = "failed") {
    super(message);
    this.name = "NodeError";
    Object.assign(this, { code, stage, details, status });
  }
}
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const textValue = v => typeof v === "string" && v.trim().length > 0;
const number = v => typeof v === "number" && Number.isFinite(v);

/** 地址守卫：默认只允许 HTTPS；allowHttp 只给"内网 dev 主机没有 TLS"这种显式例外。
 *  放在 core 里是为了能被离线测试直接调用——这行判断错了就是把密钥明文发出去。 */
export function requestUrl(value, allowHttp = false) {
  const url = new URL(value);
  const allowed = allowHttp ? ["https:", "http:"] : ["https:"];
  if (!allowed.includes(url.protocol) || url.username || url.password) {
    throw new Error(allowHttp ? "地址必须是 HTTP(S)，且凭据不能放在 URL 中" : "必须使用 HTTPS 地址，凭据不能放在 URL 中");
  }
  return url.href;
}

export function validateInput(input) {
  const errors = [];
  const add = (field, code, message) => errors.push({ field, code, message });
  function shape(value, path, requiredKeys, optionalKeys = []) {
    if (!object(value)) {
      add(path, "INVALID_TYPE", "必须是对象");
      return false;
    }
    const allowed = [...requiredKeys, ...optionalKeys];
    for (const key of requiredKeys) {
      if (!Object.hasOwn(value, key)) add(path + "." + key, "MISSING_FIELD", "缺少必填字段");
    }
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) add(path + "." + key, "UNKNOWN_FIELD", "未约定的字段");
    }
    return true;
  }
  function string(value, path, allowEmpty = false) {
    if (typeof value !== "string" || (!allowEmpty && !value.trim())) {
      add(path, "INVALID_STRING", allowEmpty ? "必须是字符串" : "必须是非空字符串");
    }
  }
  function array(value, path, { allowEmpty = false } = {}) {
    if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
      add(path, "INVALID_ARRAY", allowEmpty ? "必须是数组" : "必须是非空数组");
      return false;
    }
    return true;
  }

  if (!shape(input, "$", ["shot_spec", "reference_frames"], ["prompt", "duration_seconds"])) return { valid: false, errors };
  if (Object.hasOwn(input, "duration_seconds") && (!Number.isSafeInteger(input.duration_seconds) || input.duration_seconds <= 0)) {
    add("$.duration_seconds", "INVALID_DURATION", "生成时长必须是正整数秒");
  }
  // prompt 是可选的整段覆盖：用户在工作台改过的提示词原样发送，不再由 shot_spec 拼 JSON。
  if (Object.hasOwn(input, "prompt")) string(input.prompt, "$.prompt");
  const spec = input.shot_spec;
  if (shape(spec, "shot_spec", ["scene_layout", "camera_movement", "shot"])) {
    string(spec.scene_layout, "shot_spec.scene_layout");
    string(spec.camera_movement, "shot_spec.camera_movement");
    const shot = spec.shot;
    if (shape(shot, "shot_spec.shot", ["duration_seconds", "characters", "action_sequence", "continuity_locks"])) {
      const duration = shot.duration_seconds;
      const validDuration = number(duration) && duration > 0;
      if (!validDuration) add("shot_spec.shot.duration_seconds", "INVALID_DURATION", "必须是大于 0 的有限数字");
      if (array(shot.continuity_locks, "shot_spec.shot.continuity_locks")) {
        shot.continuity_locks.forEach((v, i) => string(v, "shot_spec.shot.continuity_locks[" + i + "]"));
      }
      if (array(shot.characters, "shot_spec.shot.characters", { allowEmpty: true })) {
        const ids = new Set();
        shot.characters.forEach((c, i) => {
          const path = "shot_spec.shot.characters[" + i + "]";
          if (!shape(c, path, ["id", "appearance"])) return;
          string(c.id, path + ".id");
          string(c.appearance, path + ".appearance");
          if (textValue(c.id)) {
            if (ids.has(c.id.trim())) add(path + ".id", "DUPLICATE_ID", "角色 ID 重复");
            ids.add(c.id.trim());
          }
        });
      }
      if (array(shot.action_sequence, "shot_spec.shot.action_sequence")) {
        let prevEnd = 0;
        let maxEnd = -Infinity;
        let timingValid = true;
        shot.action_sequence.forEach((a, i) => {
          const path = "shot_spec.shot.action_sequence[" + i + "]";
          if (!shape(a, path, ["start_seconds", "end_seconds", "action", "speaker", "line", "props"])) {
            timingValid = false;
            return;
          }
          string(a.action, path + ".action");
          string(a.speaker, path + ".speaker", true);
          string(a.line, path + ".line", true);
          string(a.props, path + ".props", true);

          if (typeof a.speaker === "string" && typeof a.line === "string") {
            const hasSpeaker = a.speaker.trim().length > 0;
            const hasLine = a.line.trim().length > 0;
            if (hasSpeaker && !hasLine) {
              add(path + ".line", "MISSING_DIALOGUE_LINE", "填写了 speaker 时，line 不能为空");
            } else if (!hasSpeaker && hasLine) {
              add(path + ".speaker", "MISSING_DIALOGUE_SPEAKER", "填写了 line 时，speaker 不能为空");
            }
          }

          for (const key of ["start_seconds", "end_seconds"]) {
            if (!number(a[key])) {
              add(path + "." + key, "INVALID_TIME", "时间必须是有限数字");
              timingValid = false;
            }
          }
          if (number(a.start_seconds)) {
            if (a.start_seconds < 0) {
              add(path + ".start_seconds", "NEGATIVE_TIME", "开始时间不能小于 0");
              timingValid = false;
            }
            if (i > 0 && a.start_seconds < prevEnd) {
              add(path + ".start_seconds", "OVERLAPPING_TIME", "动作必须严格串行且不可重叠（start_seconds 不能小于上一条的 end_seconds）");
              timingValid = false;
            }
          }
          if (number(a.start_seconds) && number(a.end_seconds) && a.start_seconds >= a.end_seconds) {
            add(path + ".end_seconds", "INVALID_TIME_ORDER", "结束时间必须大于开始时间");
            timingValid = false;
          }
          if (number(a.end_seconds)) {
            if (validDuration && a.end_seconds > duration) {
              add(path + ".end_seconds", "TIME_OUT_OF_RANGE", "动作结束时间超过镜头总时长");
              timingValid = false;
            }
            if (a.end_seconds > maxEnd) maxEnd = a.end_seconds;
            prevEnd = a.end_seconds;
          }
        });

        if (timingValid && validDuration) {
          if (shot.action_sequence[0].start_seconds !== 0) {
            add("shot_spec.shot.action_sequence[0].start_seconds", "TIMELINE_START_NOT_ZERO", "首条动作必须从 0 秒开始");
          }
          if (maxEnd !== duration) {
            add("shot_spec.shot.action_sequence", "TIMELINE_END_MISMATCH", "所有动作的最大结束时间必须等于 duration_seconds");
          }
        }
      }
    }
  }

  if (shape(input.reference_frames, "reference_frames", ["first_frame"], ["last_frame"])) {
    string(input.reference_frames.first_frame, "reference_frames.first_frame");
    if (Object.hasOwn(input.reference_frames, "last_frame") && input.reference_frames.last_frame !== null) {
      string(input.reference_frames.last_frame, "reference_frames.last_frame");
    }
  }
  return { valid: errors.length === 0, errors };
}

/** Step 3: preserve declared fields, enforce music:false internally, omit empty optional prompt fields.
 * 这是火山方舟官方协议的形状（content + duration）。中转网关走 buildNewApiRequest。
 */
export function buildArkRequest(input, config, preparedFrames) {
  const report = validateInput(input);
  if (!report.valid) throw new NodeError("INVALID_INPUT", "输入校验失败", "validate", report.errors);
  if (!textValue(config?.model)) throw new NodeError("INVALID_CONFIG", "必须配置实际模型 ID", "build");
  // 执行时长只有一个来源：用户选择优先，否则跟随分镜；网关所有兼容字段从这里派生。
  const duration = input.duration_seconds ?? input.shot_spec.shot.duration_seconds;
  if (!Number.isInteger(duration)) throw new NodeError("UNSUPPORTED_DURATION", "此 API 适配器的总时长必须是整数秒；不会自动取整", "build");
  for (const [key, op] of [["min_duration_seconds", (v) => duration < v], ["max_duration_seconds", (v) => duration > v]]) {
    if (config[key] !== undefined && (!number(config[key]) || op(config[key]))) {
      throw new NodeError("UNSUPPORTED_DURATION", "总时长不符合配置的模型能力限制", "build", { field: key });
    }
  }

  const s = input.shot_spec;
  const scaleTime = value => duration === s.shot.duration_seconds ? value
    : Number((value / s.shot.duration_seconds * duration).toFixed(6));
  const overridePrompt = textValue(input.prompt) ? input.prompt : null;
  const canonical = {
    scene_layout: s.scene_layout,
    camera_movement: s.camera_movement,
    music: false,
    shot: {
      duration_seconds: duration,
      characters: s.shot.characters.map(c => ({ id: c.id, appearance: c.appearance })),
      action_sequence: s.shot.action_sequence.map(a => {
        const entry = {
          start_seconds: scaleTime(a.start_seconds),
          end_seconds: scaleTime(a.end_seconds),
          action: a.action,
        };
        if (a.speaker.trim()) entry.speaker = a.speaker.trim();
        if (a.line.trim()) entry.line = a.line.trim();
        if (a.props.trim()) entry.props = a.props.trim();
        return entry;
      }),
      continuity_locks: [...s.shot.continuity_locks],
    },
  };

  const hasLastFrame = input.reference_frames.last_frame !== undefined && input.reference_frames.last_frame !== null;
  const requiredRoles = hasLastFrame ? ["first_frame", "last_frame"] : ["first_frame"];
  for (const role of requiredRoles) {
    if (!textValue(preparedFrames?.[role])) throw new NodeError("INVALID_FRAME", "缺少已准备好的参考帧", "build", { role });
  }

  const content = [
    // 用户改过的 prompt 原样发送；没有覆盖时才把 shot_spec 序列化成提示词。
    { type: "text", text: overridePrompt ?? JSON.stringify(canonical, null, 2) },
    { type: "image_url", image_url: { url: preparedFrames.first_frame }, role: "first_frame" },
  ];
  if (hasLastFrame) {
    content.push({ type: "image_url", image_url: { url: preparedFrames.last_frame }, role: "last_frame" });
  }

  const payload = {
    model: config.model,
    content,
    duration,
  };
  // Execution options are independent of internal music:false constraint.
  for (const key of ["ratio", "resolution", "generate_audio", "watermark", "seed"]) {
    if (config[key] !== undefined) payload[key] = config[key];
  }
  for (const key of ["generate_audio", "watermark"]) {
    if (payload[key] !== undefined && typeof payload[key] !== "boolean") {
      throw new NodeError("INVALID_CONFIG", key + " 必须是布尔值", "build");
    }
  }
  for (const key of ["ratio", "resolution"]) {
    if (payload[key] !== undefined && !textValue(payload[key])) {
      throw new NodeError("INVALID_CONFIG", key + " 必须是非空字符串", "build");
    }
  }
  if (payload.seed !== undefined && !Number.isSafeInteger(payload.seed)) {
    throw new NodeError("INVALID_CONFIG", "seed 必须是安全整数", "build");
  }
  assertRequestSize(payload, config);
  return payload;
}

function utf8Bytes(text) {
  let byteLength = 0;
  for (const character of text) {
    const code = character.codePointAt(0);
    byteLength += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return byteLength;
}

function assertRequestSize(payload, config) {
  const limit = config?.max_request_bytes ?? 64000000;
  if (!number(limit) || limit <= 0 || utf8Bytes(JSON.stringify(payload)) > limit) {
    throw new NodeError("REQUEST_TOO_LARGE", "组装后的请求超过配置大小限制，请减小参考帧", "build");
  }
}

/** 协议选择器：不写 protocol 时保持原样走火山方舟；newapi_video 走中转网关。 */
export function buildRequest(input, config, preparedFrames) {
  return config?.protocol === "newapi_video"
    ? buildNewApiRequest(input, config, preparedFrames)
    : buildArkRequest(input, config, preparedFrames);
}

/**
 * Step 3b: 中转网关（NewAPI 风格）的请求体。
 * 先按方舟形状完整校验一遍，再翻译成网关认的形状，避免两套规则漂移：
 * - 方舟要 content[] + duration；网关还要求 prompt 必填、seconds 是字符串（数字会被拒）。
 * - 图片角色按方舟官方文档原样保留（见 buildNewApiRequest 里的角色说明）。
 * - metadata 是网关的兼容块，与顶层字段重复一遍，便于它按不同分支读取。
 */
export function buildNewApiRequest(input, config, preparedFrames) {
  const ark = buildArkRequest(input, config, preparedFrames);
  const text = ark.content.find(item => item.type === "text")?.text;
  if (!textValue(text)) throw new NodeError("INVALID_REQUEST", "文本提示词缺失", "build");
  // 方舟官方文档（创建视频生成任务接口）明确：三种场景互斥——
  //   图生视频-首帧：1 张图，role=first_frame；
  //   图生视频-首尾帧：2 张图，role 必填，first_frame + last_frame，"严格保障首尾帧与图片一致"；
  //   参考图生视频：每张图 role=reference_image。
  // 把首尾帧图统一改成 reference_image，等于把请求降级成"参考图"模式，模型只当参考不钉帧。
  // 所以默认原样保留方舟角色（"ark"）；只有显式配置 image_role（例如网关只认某个名字）才统一替换。
  const role = textValue(config?.image_role) ? config.image_role.trim() : "ark";
  const media = ark.content
    .filter(item => item.type === "image_url")
    .map(item => ({ type: "image_url", image_url: item.image_url, role: role === "ark" ? item.role : role }));
  const ratio = ark.ratio ?? "16:9";
  const watermark = ark.watermark ?? false;
  // camera_fixed: "auto" 表示不传，交给模型；显式 true/false 才发字段。
  const cameraFixed = config?.camera_fixed;
  if (![undefined, "auto", true, false].includes(cameraFixed)) {
    throw new NodeError("INVALID_CONFIG", "camera_fixed 只能是 auto、true 或 false", "build");
  }
  const payload = {
    model: ark.model,
    prompt: text,
    content: [{ type: "text", text }, ...media],
    ratio,
    watermark,
    duration: ark.duration,
    seconds: String(ark.duration),
    metadata: { content: media, duration: ark.duration, ratio, watermark },
  };
  if (typeof cameraFixed === "boolean") payload.camera_fixed = cameraFixed;
  if (ark.resolution !== undefined) payload.resolution = ark.resolution;
  // 这网关上未验证，但拒绝是免费的（400 不会建任务），所以不静默丢弃。
  for (const key of ["generate_audio", "seed"]) {
    if (ark[key] !== undefined) payload[key] = ark[key];
  }
  assertRequestSize(payload, config);
  return payload;
}

/**
 * Step 3c: 多镜序列编排（纯函数，不读文件、不改输入）。
 * 产品口径：相邻两镜 continuous → 本镜首帧作首帧、下一镜首帧作尾帧（首尾帧模式）；
 * cut（或场景结束、没有下一镜）→ 只用本镜首帧（首帧模式）。
 * 两处边界不猜：
 * - 自动模式下，下一镜首帧不存在时降级为首帧模式，原因写进 reason；
 * - mode_override 指定 continuous / cut 时优先使用；手动 continuous 缺尾帧则 blocked；
 * - 本镜自己缺首帧时标 blocked（这镜生成不了），其余镜头照常继续。
 * 输出 entry.reference_frames 可直接交给 buildRequest，entry.input 可直接交给 SeedanceNode.run。
 */
export function planSequence(shots) {
  if (!Array.isArray(shots) || shots.length === 0) {
    throw new NodeError("INVALID_SEQUENCE", "序列至少需要一个镜头", "plan");
  }
  const seen = new Set();
  const entries = shots.map((shot, index) => {
    if (!object(shot) || !textValue(shot.shot_id)) {
      throw new NodeError("INVALID_SEQUENCE", "第 " + (index + 1) + " 个镜头缺少 shot_id", "plan");
    }
    const shotId = shot.shot_id.trim();
    if (seen.has(shotId)) throw new NodeError("INVALID_SEQUENCE", "镜头 ID 重复：" + shotId, "plan");
    seen.add(shotId);

    const next = shots[index + 1];
    const modeOverride = shot.mode_override ?? null;
    if (modeOverride !== null && modeOverride !== "continuous" && modeOverride !== "cut") {
      throw new NodeError("INVALID_MODE", "视频模式只能是 continuous 或 cut：" + shotId, "plan");
    }
    const transition = modeOverride ?? (textValue(shot.transition_to_next) ? shot.transition_to_next.trim() : "");
    const firstFrame = textValue(shot.first_frame) ? shot.first_frame.trim() : null;
    const prompt = textValue(shot.prompt) ? shot.prompt : null;
    const entry = {
      shot_id: shotId,
      index,
      transition_to_next: transition || null,
      mode_source: modeOverride ? "override" : "storyboard",
      shot_spec: shot.shot_spec,
      first_frame: firstFrame,
      prompt,
      prompt_source: prompt ? "override" : "generated",
      duration_seconds: shot.duration_override ?? shot.shot_spec?.shot?.duration_seconds ?? shot.duration_seconds ?? null,
      duration_source: shot.duration_override == null ? "storyboard" : "override",
    };
    if (!firstFrame) {
      return {
        ...entry, mode: "blocked", reason: "first_frame_missing", blocked: true,
        last_frame: null, last_frame_from_shot_id: null,
        reference_frames: null, input: null,
      };
    }
    // 用户明确选择 continuous 时，缺少尾帧就阻止提交，不能悄悄改用 cut。
    if (modeOverride === "continuous" && (!next || !textValue(next.first_frame))) {
      return {
        ...entry, mode: "blocked", reason: next ? "next_first_frame_missing" : "no_next_shot", blocked: true,
        last_frame: null, last_frame_from_shot_id: null,
        reference_frames: null, input: null,
      };
    }
    let mode = "cut";
    let reason;
    let lastFrame = null;
    let lastFrameFrom = null;
    if (!next) {
      reason = transition === "scene_end" ? "scene_end" : "no_next_shot";
    } else if (transition !== "continuous") {
      reason = transition ? "transition_" + transition : "transition_unset";
    } else if (!textValue(next.first_frame)) {
      reason = "next_first_frame_missing";
    } else {
      mode = "continuous";
      reason = "next_shot_continuous";
      lastFrame = next.first_frame.trim();
      lastFrameFrom = textValue(next.shot_id) ? next.shot_id.trim() : null;
    }
    const reference_frames = lastFrame
      ? { first_frame: firstFrame, last_frame: lastFrame }
      : { first_frame: firstFrame };
    return {
      ...entry, mode, reason, blocked: false,
      last_frame: lastFrame, last_frame_from_shot_id: lastFrameFrom,
      reference_frames,
      input: shot.shot_spec === undefined ? null
        : { shot_spec: shot.shot_spec, reference_frames, ...(prompt ? { prompt } : {}),
          ...(shot.duration_override != null ? { duration_seconds: shot.duration_override } : {}) },
    };
  });
  const summary = sequenceSummary(entries);
  return { shots: entries, summary };
}

function sequenceSummary(entries) {
  return {
    total: entries.length,
    continuous: entries.filter(entry => entry.mode === "continuous").length,
    cut: entries.filter(entry => entry.mode === "cut").length,
    blocked: entries.filter(entry => entry.blocked).length,
  };
}

/** 只挑要生成的镜头，不重新编排：先按整条序列算好连续关系，再筛镜号。
 *  反过来做（先筛再编排）会把"下一镜"筛掉，continuous 镜头被悄悄降级成首帧模式。
 *  返回里 unknown 列出不存在的镜号，由调用方决定报错。 */
export function filterPlan(plan, shotIds) {
  const wanted = new Set(shotIds);
  const known = new Set(plan.shots.map(entry => entry.shot_id));
  const unknown = shotIds.filter(id => !known.has(id));
  const shots = plan.shots.filter(entry => wanted.has(entry.shot_id));
  return { shots, summary: sequenceSummary(shots), unknown };
}

/** Step 4: one submit only. Transport is injected for offline tests. */
export class ArkClient {
  constructor(config, transport) {
    this.config = config;
    this.transport = transport;
  }
  async request(method, taskId, payload, timeoutMs) {
    const cfg = this.config;
    if (!textValue(cfg.api_key) || !textValue(cfg.tasks_url)) {
      throw new NodeError("INVALID_CONFIG", "必须提供任务接口完整地址及 API 密钥", method === "POST" ? "submit" : "poll");
    }
    const url = cfg.tasks_url.replace(/\/+$/, "") + (taskId ? "/" + encodeURIComponent(taskId) : "");
    return this.transport(url, {
      method,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.api_key },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      timeout_ms: timeoutMs
    });
  }
  async submit(payload) {
    let response;
    try {
      response = await this.request("POST", null, payload, this.config.request_timeout_ms ?? 30000);
    } catch (e) {
      if (e instanceof NodeError) throw e;
      throw new NodeError("SUBMISSION_UNKNOWN", "提交时连接中断，无法确认是否受理；请核对平台任务记录，禁止直接重发", "submit", null, "unknown");
    }
    if (response.status < 200 || response.status >= 300) {
      const ambiguous = response.status >= 500 || response.status === 408 || response.status < 100;
      throw new NodeError(ambiguous ? "SUBMISSION_UNKNOWN" : "SUBMIT_REJECTED",
        ambiguous ? "提交返回异常，受理结果不确定；请核对平台任务记录" : "接口拒绝了生成请求",
        "submit", this.errorDetails(response), ambiguous ? "unknown" : "failed");
    }
    if (!textValue(response.body?.id)) {
      throw new NodeError("SUBMISSION_UNKNOWN", "提交响应未包含有效任务 ID；请核对网关协议和任务记录", "submit", null, "unknown");
    }
    return response.body.id;
  }
  errorDetails(response) {
    return providerErrorDetails(this.config, response);
  }
  async query(taskId, timeoutMs) {
    let response;
    try {
      response = await this.request("GET", taskId, undefined, timeoutMs);
    } catch (e) {
      if (e instanceof NodeError) throw e;
      throw new NodeError("QUERY_UNAVAILABLE", "暂时无法查询任务，可使用同一任务 ID 续查", "poll", null, "pending");
    }
    if (response.status < 200 || response.status >= 300) {
      throw new NodeError("QUERY_UNAVAILABLE", "任务查询失败；不会重新提交生成", "poll", this.errorDetails(response), "pending");
    }
    const body = response.body;
    if (!object(body) || (body.id !== undefined && body.id !== taskId)) {
      throw new NodeError("INVALID_RESPONSE", "查询响应与任务不匹配", "poll", null, "pending");
    }
    return body;
  }
}

/** 两条协议共用的错误摘要；密钥永远不进入结果。 */
export function providerErrorDetails(config, response) {
  const body = object(response?.body) ? response.body : {};
  const nested = object(body.error) ? body.error : {};
  const apiKey = textValue(config?.api_key) ? config.api_key : null;
  const clean = value => {
    if (typeof value !== "string") return null;
    const text = apiKey ? value.split(apiKey).join("[REDACTED]") : value;
    return text.slice(0, 1500);
  };
  return {
    http_status: number(response?.status) ? response.status : null,
    provider_code: clean(nested.code) ?? clean(body.code),
    provider_message: clean(nested.message) ?? clean(body.message),
  };
}

const GATEWAY_DONE = new Set(["completed", "success", "succeeded", "done", "finished"]);
const GATEWAY_FAIL = new Set(["failed", "error", "cancelled", "canceled", "rejected", "failure"]);
const GATEWAY_RUNNING = new Set(["queued", "running", "in_progress", "processing", "pending", "waiting", "created", "submitted", "starting", "preparing"]);
const gatewayData = body => (object(body?.data) ? body.data : {});

/** 把网关的状态词归一成节点认的三种；不认识的词原样返回，交给节点报 UNKNOWN_TASK_STATUS。 */
function gatewayStatus(raw) {
  if (!textValue(raw)) return "";
  const value = raw.trim().toLowerCase();
  if (GATEWAY_DONE.has(value)) return "succeeded";
  if (GATEWAY_FAIL.has(value)) return "failed";
  if (GATEWAY_RUNNING.has(value)) return "running";
  return value;
}

function gatewayTaskId(body) {
  const data = gatewayData(body);
  for (const value of [body?.task_id, body?.id, data.task_id, data.id]) {
    if (textValue(value)) return String(value).trim();
  }
  return "";
}

function gatewayRawStatus(body) {
  const data = gatewayData(body);
  for (const value of [body?.status, data.status]) if (textValue(value)) return value;
  return "";
}

function gatewayVideoUrl(body) {
  const data = gatewayData(body);
  for (const value of [body?.url, body?.video_url, data.url, data.video_url]) {
    if (textValue(value)) return value.trim();
  }
  return "";
}

function gatewayBase64(body) {
  const data = gatewayData(body);
  const raw = [body?.b64_json, data.b64_json].find(value => typeof value === "string" && value.trim());
  if (!raw) return "";
  const text = raw.trim();
  return /^data:/i.test(text) ? text.slice(text.indexOf(",") + 1) : text;
}

function gatewayProgress(body) {
  const raw = body?.progress ?? gatewayData(body).progress ?? body?.error?.progress;
  if (raw === undefined || raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value <= 1 ? Math.round(value * 100) : Math.min(100, Math.round(value));
}

/**
 * Step 4b: 中转网关（NewAPI 风格）客户端。
 * 与方舟的差别都来自实测，不是猜的：
 * - 任务未完成时状态接口返回 HTTP 400 + error.message 里的 "current status: ..."，属于正常等待。
 * - 任务完成后状态接口直接回视频字节流（content-type: video/*），没有 video_url。
 * - 任务 ID 可能在 task_id 或 id 里，也可能在 data 下。
 * 因此 query 返回统一形状 { id, status, content: { video_url | video_bytes | video_base64 } }。
 */
export class NewApiVideoClient {
  constructor(config, transport) {
    this.config = config;
    this.transport = transport;
  }
  headers() {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer " + this.config.api_key };
    if (object(this.config.headers)) {
      for (const [name, value] of Object.entries(this.config.headers)) {
        if (textValue(value) && !["authorization", "content-type"].includes(name.toLowerCase())) {
          headers[name] = value;
        }
      }
    }
    return headers;
  }
  createUrl() {
    if (!textValue(this.config.api_key) || !textValue(this.config.tasks_url)) {
      throw new NodeError("INVALID_CONFIG", "必须提供任务接口完整地址及 API 密钥", "submit");
    }
    return this.config.tasks_url.trim();
  }
  statusUrl(taskId) {
    const template = textValue(this.config.status_url) ? this.config.status_url.trim() : "";
    if (!template) {
      throw new NodeError("INVALID_CONFIG", "newapi_video 协议必须配置 status_url（任务状态查询地址）", "poll");
    }
    return template.includes("{task_id}")
      ? template.split("{task_id}").join(encodeURIComponent(taskId))
      : template.replace(/\/+$/, "") + "/" + encodeURIComponent(taskId);
  }
  async submit(payload) {
    let response;
    try {
      response = await this.transport(this.createUrl(), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(payload),
        timeout_ms: this.config.request_timeout_ms ?? 30000,
        allow_http: this.config.allow_http === true,
      });
    } catch (e) {
      if (e instanceof NodeError) throw e;
      throw new NodeError("SUBMISSION_UNKNOWN", "提交时连接中断，无法确认是否受理；请核对平台任务记录，禁止直接重发", "submit", null, "unknown");
    }
    if (response.status < 200 || response.status >= 300) {
      const ambiguous = response.status >= 500 || response.status === 408 || response.status < 100;
      throw new NodeError(ambiguous ? "SUBMISSION_UNKNOWN" : "SUBMIT_REJECTED",
        ambiguous ? "提交返回异常，受理结果不确定；请核对平台任务记录" : "接口拒绝了生成请求",
        "submit", providerErrorDetails(this.config, response), ambiguous ? "unknown" : "failed");
    }
    const taskId = gatewayTaskId(response.body);
    if (!textValue(taskId)) {
      throw new NodeError("SUBMISSION_UNKNOWN", "提交响应未包含有效任务 ID；请核对网关协议和任务记录", "submit", null, "unknown");
    }
    return taskId;
  }
  async query(taskId, timeoutMs) {
    if (!textValue(taskId)) throw new NodeError("INVALID_TASK_ID", "续查必须提供任务 ID", "poll");
    let response;
    try {
      response = await this.transport(this.statusUrl(taskId), {
        method: "GET",
        headers: this.headers(),
        timeout_ms: timeoutMs,
        max_bytes: this.config.max_video_bytes ?? 500000000,
        allow_http: this.config.allow_http === true,
      });
    } catch (e) {
      if (e instanceof NodeError) throw e;
      throw new NodeError("QUERY_UNAVAILABLE", "暂时无法查询任务，可使用同一任务 ID 续查", "poll", null, "pending");
    }
    const body = object(response.body) ? response.body : {};
    const reportedId = gatewayTaskId(body);
    if (textValue(reportedId) && reportedId !== taskId) {
      throw new NodeError("INVALID_RESPONSE", "查询响应与任务不匹配", "poll", null, "pending");
    }
    const message = [body.error?.message, body.message].filter(value => typeof value === "string").join(" ");
    const contentState = /current status:\s*([A-Za-z0-9_-]+)/i.exec(message)?.[1];
    if (response.status === 400) {
      const state = gatewayStatus(contentState);
      if (state === "failed") return this.failed(taskId, body);
      if (contentState) return { id: taskId, status: "running", progress: gatewayProgress(body) };
      throw new NodeError("QUERY_UNAVAILABLE", "任务查询失败；不会重新提交生成", "poll", providerErrorDetails(this.config, response), "pending");
    }
    if (response.status < 200 || response.status >= 300) {
      throw new NodeError("QUERY_UNAVAILABLE", "任务查询失败；不会重新提交生成", "poll", providerErrorDetails(this.config, response), "pending");
    }
    // 完成态：网关直接回视频字节流，或 JSON 里带 base64。
    if (response.bytes && response.bytes.length > 0) {
      return { id: taskId, status: "succeeded", content: { video_bytes: response.bytes } };
    }
    const inline = gatewayBase64(body);
    if (inline) return { id: taskId, status: "succeeded", content: { video_base64: inline } };
    const url = gatewayVideoUrl(body);
    const status = gatewayStatus(gatewayRawStatus(body));
    if (status === "failed") return this.failed(taskId, body);
    if (textValue(url) && (!status || status === "succeeded")) {
      return { id: taskId, status: "succeeded", content: { video_url: url } };
    }
    if (status === "succeeded") return { id: taskId, status: "succeeded", content: {} };
    return { id: taskId, status: status || "running", progress: gatewayProgress(body) };
  }
  failed(taskId, body) {
    return { id: taskId, status: "failed", error: providerErrorDetails(this.config, { status: 200, body }) };
  }
  errorDetails(response) {
    return providerErrorDetails(this.config, response);
  }
}

/** CLI 与调用方按 protocol 取客户端；不写 protocol 时保持火山方舟原行为。 */
export function createClient(config, transport) {
  return config?.protocol === "newapi_video"
    ? new NewApiVideoClient(config, transport)
    : new ArkClient(config, transport);
}

/**
 * 把 .env 里的 SEEDANCE_* 变量映射成节点配置。
 * 用纯函数而不是直接读 process.env，因为映射规则（秒→毫秒、auto→不发字段）容易错，必须能测。
 * 文件配置里的值作为兜底；环境变量一旦给了就覆盖它。
 */
export function configFromEnv(env = {}, fileConfig = {}) {
  const read = (...names) => {
    for (const name of names) {
      const value = env[name];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return undefined;
  };
  const readNumber = (...names) => {
    const value = read(...names);
    if (value === undefined) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const readBool = (...names) => {
    const value = read(...names);
    if (value === undefined) return undefined;
    return ["1", "true", "yes", "on"].includes(value.toLowerCase());
  };
  const config = { ...fileConfig };
  const set = (key, value) => { if (value !== undefined) config[key] = value; };

  set("api_key", read("SEEDANCE_API_KEY"));
  set("model", read("SEEDANCE_MODEL"));
  set("tasks_url", read("SEEDANCE_ENDPOINT", "SEEDANCE_API_URL"));
  set("status_url", read("SEEDANCE_STATUS_ENDPOINT_TEMPLATE", "SEEDANCE_STATUS_URL"));
  set("protocol", read("SEEDANCE_PROTOCOL"));
  // provider=newapi 是作者在 .env 里写明的信号，据此选网关协议，不必再猜地址形状。
  if (config.protocol === undefined && read("SEEDANCE_PROVIDER")?.toLowerCase() === "newapi") {
    config.protocol = "newapi_video";
  }

  // .env 用秒，节点内部用毫秒；不在这里换算，后面所有超时都会差 1000 倍。
  const httpTimeout = readNumber("SEEDANCE_HTTP_TIMEOUT");
  const totalTimeout = readNumber("SEEDANCE_TIMEOUT");
  const pollInterval = readNumber("SEEDANCE_POLL_INTERVAL");
  if (httpTimeout !== undefined && httpTimeout > 0) set("request_timeout_ms", httpTimeout * 1000);
  if (totalTimeout !== undefined && totalTimeout > 0) set("max_wait_ms", totalTimeout * 1000);
  if (pollInterval !== undefined && pollInterval > 0) set("poll_interval_ms", pollInterval * 1000);

  set("ratio", read("SEEDANCE_ASPECT_RATIO"));
  set("resolution", read("SEEDANCE_RESOLUTION"));
  set("watermark", readBool("SEEDANCE_WATERMARK"));
  set("max_duration_seconds", readNumber("SEEDANCE_MAX_DURATION"));
  set("camera_fixed", read("SEEDANCE_CAMERA_FIXED"));
  set("image_role", read("SEEDANCE_IMAGE_ROLE"));
  set("concurrent_tasks", readNumber("SEEDANCE_CONCURRENT_TASKS"));
  set("allow_http", readBool("SEEDANCE_ALLOW_HTTP"));
  set("transcode_delivery", readBool("SEEDANCE_TRANSCODE_DELIVERY"));
  set("delivery_pixel_resolution", read("SEEDANCE_DELIVERY_PIXEL_RESOLUTION"));
  set("delivery_fps", readNumber("SEEDANCE_DELIVERY_FPS"));

  const sourceSn = read("SEEDANCE_SOURCE_SN");
  if (sourceSn !== undefined) {
    config.headers = { ...(object(fileConfig.headers) ? fileConfig.headers : {}), "source-sn": sourceSn };
  }
  return config;
}

/** Step 5/6: orchestration, resumable polling, and durable delivery.
 * runtime: {now, sleep, prepareFrames, saveVideo, record}
 */
export class SeedanceNode {
  constructor(config, client, runtime) {
    this.config = config;
    this.client = client;
    this.runtime = runtime;
    for (const [key, fallback] of [["poll_interval_ms", 5000], ["max_wait_ms", 900000], ["request_timeout_ms", 30000]]) {
      const value = config[key] ?? fallback;
      if (!number(value) || value <= 0) throw new NodeError("INVALID_CONFIG", key + " 必须大于 0", "config");
    }
  }
  async finish(taskId, stage, work) {
    try {
      return await work();
    } catch (e) {
      return {
        status: e instanceof NodeError ? e.status : "failed",
        video: null, task_id: taskId,
        error: {
          code: e instanceof NodeError ? e.code : "LOCAL_ERROR",
          message: e instanceof NodeError ? e.message : "本地处理失败，请检查当前阶段与运行环境",
          stage: e instanceof NodeError ? e.stage : stage,
          details: e instanceof NodeError ? e.details : null
        }
      };
    }
  }
  /** 组装请求并提交，拿到 task_id 立刻返回，不在这里等出片。
   *  并行模式下先让所有镜头同时提交，轮询交给调用方统一安排。 */
  async submit(input) {
    let taskId = null;
    let stage = "validate";
    try {
      const { request } = await this.prepare(input, next => { stage = next; });
      stage = "submit";
      taskId = await this.client.submit(request);
      stage = "record_task";
      await this.runtime.record({ event: "submitted", task_id: taskId });
      return { status: "submitted", video: null, task_id: taskId, error: null };
    } catch (e) {
      return this.finish(taskId, stage, async () => { throw e; });
    }
  }
  /** 校验 + 读帧 + 组装请求 + 记录 prepared 事件。stage 回调用于把出错阶段带回给调用方。 */
  async prepare(input, onStage = () => {}) {
    const stage = "prepare";
    onStage(stage);
    const report = validateInput(input);
    if (!report.valid) throw new NodeError("INVALID_INPUT", "输入校验失败", "validate", report.errors);
    // Snapshot before async I/O, so later caller mutations cannot alter the request.
    const snapshot = JSON.parse(JSON.stringify(input));
    // Validate execution options before reading images.
    buildRequest(snapshot, this.config, snapshot.reference_frames);
    onStage("prepare_frames");
    const frames = await this.runtime.prepareFrames(snapshot.reference_frames);
    onStage("build");
    const request = buildRequest(snapshot, this.config, frames);
    // content/prompt/metadata 都是同一份提示词的不同包装，事件里只留一次。
    const parameters = { ...request };
    delete parameters.content;
    delete parameters.prompt;
    delete parameters.metadata;
    await this.runtime.record({
      event: "prepared", prompt_version: "seedance-shot-json-v2",
      prompt_source: textValue(snapshot.prompt) ? "override" : "generated",
      ...(textValue(snapshot.prompt) && { prompt_chars: snapshot.prompt.length }),
      shot_spec: snapshot.shot_spec, request_parameters: parameters,
      reference_frame_roles: request.content.filter(item => item.type === "image_url").map(item => item.role)
    });
    return { request };
  }
  async run(input, { dryRun = false } = {}) {
    if (!dryRun) {
      const submitted = await this.submit(input);
      if (submitted.status !== "submitted") return submitted;
      return await this.resume(submitted.task_id);
    }
    let stage = "validate";
    try {
      const { request } = await this.prepare(input, next => { stage = next; });
      return { status: "prepared", request };
    } catch (e) {
      return this.finish(null, stage, async () => { throw e; });
    }
  }
  async resume(taskId) {
    return this.finish(taskId, "poll", async () => {
      if (!textValue(taskId)) throw new NodeError("INVALID_TASK_ID", "续查必须提供任务 ID", "poll");
      const interval = this.config.poll_interval_ms ?? 5000;
      const maxWait = this.config.max_wait_ms ?? 900000;
      const deadline = this.runtime.now() + maxWait;
      let lastQueryError = null;
      while (this.runtime.now() < deadline) {
        let result;
        try {
          result = await this.client.query(taskId, Math.min(this.config.request_timeout_ms ?? 30000, deadline - this.runtime.now()));
          lastQueryError = null;
        } catch (e) {
          if (!(e instanceof NodeError) || e.code !== "QUERY_UNAVAILABLE") throw e;
          // Retry only transient GET failures. Never submit again.
          const http = e.details?.http_status;
          if (http && http !== 408 && http !== 429 && http < 500) throw e;
          lastQueryError = e;
          await this.runtime.sleep(Math.min(interval, Math.max(0, deadline - this.runtime.now())));
          continue;
        }
        if (result.status === "succeeded") {
          const content = object(result.content) ? result.content : {};
          const hasBytes = (content.video_bytes && content.video_bytes.length > 0) || textValue(content.video_base64);
          // 方舟回 video_url；中转网关直接回视频字节流。两者都算成功，缺两者才续查。
          if (!textValue(content.video_url) && !hasBytes) {
            throw new NodeError("MISSING_VIDEO_URL", "任务成功但未返回视频地址，可用原任务 ID 续查", "poll", null, "pending");
          }
          await this.runtime.record({ event: "generated", task_id: taskId });
          let path;
          try {
            if (textValue(content.video_url)) {
              path = await this.runtime.saveVideo(content.video_url, taskId);
            } else if (typeof this.runtime.saveVideoBytes === "function") {
              path = await this.runtime.saveVideoBytes(content.video_bytes ?? content.video_base64, taskId);
            } else {
              throw new Error("运行环境不支持直接保存视频字节");
            }
          } catch (e) {
            throw new NodeError("VIDEO_SAVE_FAILED", "视频已生成，但下载或文件校验失败；使用同一任务 ID 恢复即可", "save");
          }
          if (!textValue(path)) throw new NodeError("VIDEO_SAVE_FAILED", "视频保存未返回有效文件路径", "save");
          const output = { status: "succeeded", video: { file_path: path }, task_id: taskId, error: null };
          await this.runtime.record({ event: "delivered", ...output });
          return output;
        }
        if (["failed", "cancelled", "expired"].includes(result.status)) {
          await this.runtime.record({ event: "generation_stopped", task_id: taskId, provider_status: result.status });
          throw new NodeError("GENERATION_" + result.status.toUpperCase(), "远端任务已终止：" + result.status, "poll",
            this.client.errorDetails({ status: 200, body: result }));
        }
        if (!["queued", "running"].includes(result.status)) {
          throw new NodeError("UNKNOWN_TASK_STATUS", "网关返回了未识别的任务状态；请核对协议", "poll", null, "pending");
        }
        await this.runtime.sleep(Math.min(interval, Math.max(0, deadline - this.runtime.now())));
      }
      throw new NodeError("WAIT_TIMEOUT", "本地等待超时；远端任务可能仍在运行，可使用原任务 ID 续查",
        "poll", lastQueryError?.details ?? null, "pending");
    });
  }
}
