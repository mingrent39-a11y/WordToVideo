export async function runChecks(api) {
  const { validateInput, buildRequest, buildNewApiRequest, buildArkRequest, ArkClient, NewApiVideoClient, SeedanceNode, configFromEnv, requestUrl, planSequence, filterPlan, runSequence, runSequenceParallel } = api;
  const results = [];
  const check = (condition, message = "断言失败") => { if (!condition) throw new Error(message); };
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const input = () => ({
    shot_spec: {
      scene_layout: "操场，两名男孩相对站立",
      camera_movement: "固定机位",
      shot: {
        duration_seconds: 5,
        characters: [{ id: "a", appearance: "红衣男孩" }, { id: "b", appearance: "蓝衣男孩" }],
        action_sequence: [
          { start_seconds: 0, end_seconds: 3, action: "甲传球给乙并大声喊话", speaker: "a", line: "Catch the ball!", props: "唯一的篮球转移到乙手中" },
          { start_seconds: 3, end_seconds: 5, action: "乙持球站稳微笑回应", speaker: "", line: "", props: "" }
        ],
        continuity_locks: ["人物身份保持一致", "无切镜"]
      }
    },
    reference_frames: { first_frame: "first.png", last_frame: "last.png" }
  });
  const config = () => ({
    model: "test-model", tasks_url: "https://example.invalid/tasks", api_key: "test-only-secret",
    poll_interval_ms: 1, max_wait_ms: 5, request_timeout_ms: 2, generate_audio: true
  });
  function harness(responses = [{ status: 200, body: { id: "task-1" } },
      { status: 200, body: { id: "task-1", status: "succeeded", content: { video_url: "https://example.invalid/video.mp4" } } }]) {
    let clock = 0;
    const calls = [], saved = [], records = [], frameCalls = [];
    const queue = [...responses];
    const cfg = config();
    const transport = async (url, options) => {
      calls.push({ url, ...options });
      const response = queue.shift();
      if (response instanceof Error) throw response;
      return response ?? { status: 200, body: { id: "task-1", status: "running" } };
    };
    const runtime = {
      now: () => clock, sleep: async ms => { clock += ms; },
      prepareFrames: async frames => {
        frameCalls.push(frames);
        const prepared = { first_frame: "data:image/png;base64,FIRST" };
        if (frames.last_frame !== undefined && frames.last_frame !== null) {
          prepared.last_frame = "data:image/png;base64,LAST";
        }
        return prepared;
      },
      saveVideo: async (url, id) => { saved.push({ url, id }); return "/test/video.mp4"; },
      record: async event => { records.push(event); }
    };
    const client = new ArkClient(cfg, transport);
    return { cfg, client, runtime, calls, saved, records, frameCalls, node: new SeedanceNode(cfg, client, runtime) };
  }
  async function test(name, fn) {
    try { await fn(); results.push({ name, passed: true }); }
    catch (e) { results.push({ name, passed: false, error: e.message }); }
  }

  await test("合法输入通过且不被修改", () => {
    const v = input(), before = JSON.stringify(v);
    check(validateInput(v).valid); check(JSON.stringify(v) === before);
  });
  await test("非对象输入不崩溃", () => {
    for (const v of [null, 3, [], "x", undefined]) check(!validateInput(v).valid);
  });
  await test("仅首帧模式（省略 last_frame 或为 null）均合法", () => {
    const v1 = input(); delete v1.reference_frames.last_frame;
    check(validateInput(v1).valid);
    const v2 = input(); v2.reference_frames.last_frame = null;
    check(validateInput(v2).valid);
    const v3 = input(); v3.reference_frames.last_frame = "  ";
    check(validateInput(v3).errors.some(e => e.field === "reference_frames.last_frame"));
  });
  await test("缺少首帧被定位", () => {
    const v = input(); delete v.reference_frames.first_frame;
    check(validateInput(v).errors.some(e => e.field === "reference_frames.first_frame"));
  });
  await test("上游不允许再传 music 或其他未知字段", () => {
    const v1 = input(); v1.shot_spec.music = false;
    check(validateInput(v1).errors.some(e => e.code === "UNKNOWN_FIELD" && e.field === "shot_spec.music"));
    const v2 = input(); v2.shot_spec.shot.camera_angle = "俯视";
    check(validateInput(v2).errors.some(e => e.code === "UNKNOWN_FIELD"));
  });
  await test("支持空镜 characters: [] 与画外音 speaker 不在 characters[]", () => {
    const v = input();
    v.shot_spec.shot.characters = [];
    v.shot_spec.shot.action_sequence = [
      { start_seconds: 0, end_seconds: 5, action: "足球在教室角落的阳光下微微反光", speaker: "miss_white", line: "Look at the football.", props: "足球静置在角落" }
    ];
    check(validateInput(v).valid);
  });
  await test("speaker 与 line 必须成对出现或同为空字符串", () => {
    const v1 = input(); v1.shot_spec.shot.action_sequence[0].line = "";
    check(validateInput(v1).errors.some(e => e.code === "MISSING_DIALOGUE_LINE"));
    const v2 = input(); v2.shot_spec.shot.action_sequence[0].speaker = "  ";
    check(validateInput(v2).errors.some(e => e.code === "MISSING_DIALOGUE_SPEAKER"));
  });
  await test("NaN Infinity 布尔值和数字字符串不是有效时间", () => {
    for (const value of [NaN, Infinity, true, "5", 0, -1]) {
      const v = input(); v.shot_spec.shot.duration_seconds = value; check(!validateInput(v).valid);
    }
  });
  await test("开始为负数、结束不大于开始、动作超时均被拒绝", () => {
    for (const [start, end] of [[-1, 2], [2, 2], [3, 2], [0, 6]]) {
      const v = input(); Object.assign(v.shot_spec.shot.action_sequence[0], { start_seconds: start, end_seconds: end });
      check(!validateInput(v).valid);
    }
  });
  await test("时间轴必须从 0 开始、严格串行不重叠、最大 end 等于 duration_seconds", () => {
    const v1 = input(); v1.shot_spec.shot.action_sequence[0].start_seconds = 0.5;
    check(validateInput(v1).errors.some(e => e.code === "TIMELINE_START_NOT_ZERO"));
    const v2 = input(); v2.shot_spec.shot.action_sequence[1].end_seconds = 4.5;
    check(validateInput(v2).errors.some(e => e.code === "TIMELINE_END_MISMATCH"));
    const v3 = input();
    v3.shot_spec.shot.action_sequence = [
      { start_seconds: 2, end_seconds: 5, action: "后半段", speaker: "", line: "", props: "" },
      { start_seconds: 0, end_seconds: 2, action: "前半段", speaker: "", line: "", props: "" }
    ];
    check(validateInput(v3).errors.some(e => e.code === "OVERLAPPING_TIME"));
    const v4 = input(); v4.shot_spec.shot.action_sequence[1].start_seconds = 2.5;
    check(validateInput(v4).errors.some(e => e.code === "OVERLAPPING_TIME"));
  });
  await test("角色 ID 重复被拒绝", () => {
    const v = input(); v.shot_spec.shot.characters[1].id = " a ";
    check(validateInput(v).errors.some(e => e.code === "DUPLICATE_ID"));
  });
  await test("空动作被拒绝，无道具与无台词空字符串允许", () => {
    const v = input(); v.shot_spec.shot.action_sequence[0].props = ""; check(validateInput(v).valid);
    v.shot_spec.shot.action_sequence[0].action = " "; check(!validateInput(v).valid);
  });
  await test("串行动作可有空档、支持小数秒；不做语义判断", () => {
    const v = input(); v.shot_spec.shot.action_sequence[0].end_seconds = 2.5; v.shot_spec.shot.action_sequence[1].start_seconds = 2.5; check(validateInput(v).valid);
    v.shot_spec.shot.action_sequence[1].start_seconds = 4; check(validateInput(v).valid);
    v.shot_spec.shot.action_sequence[0].action = "一秒跑完一百米"; check(validateInput(v).valid);
  });
  await test("一次收集多个输入错误", () => {
    const v = input(); v.shot_spec.music = true; delete v.reference_frames.first_frame;
    v.shot_spec.shot.duration_seconds = -1; check(validateInput(v).errors.length >= 3);
  });
  await test("首尾帧模式请求：内部固化 music:false、精简空可选字段、保留全部有效内容", () => {
    const v = input(), before = JSON.stringify(v), frames = { first_frame: "FIRST", last_frame: "LAST" };
    const body = buildRequest(v, config(), frames);
    const parsed = JSON.parse(body.content[0].text);
    check(parsed.camera_movement === v.shot_spec.camera_movement);
    check(parsed.scene_layout === v.shot_spec.scene_layout);
    check(parsed.music === false);
    check(equal(parsed.shot.characters, v.shot_spec.shot.characters));
    check(equal(parsed.shot.continuity_locks, v.shot_spec.shot.continuity_locks));
    check(equal(parsed.shot.action_sequence[0], {
      start_seconds: 0, end_seconds: 3, action: "甲传球给乙并大声喊话",
      speaker: "a", line: "Catch the ball!", props: "唯一的篮球转移到乙手中"
    }));
    // Empty speaker / line / props are omitted from the model prompt payload.
    check(equal(parsed.shot.action_sequence[1], {
      start_seconds: 3, end_seconds: 5, action: "乙持球站稳微笑回应"
    }));
    check(body.content.length === 3);
    check(body.content[1].role === "first_frame" && body.content[1].image_url.url === "FIRST");
    check(body.content[2].role === "last_frame" && body.content[2].image_url.url === "LAST");
    check(body.duration === v.shot_spec.shot.duration_seconds);
    check(JSON.stringify(v) === before);
  });
  await test("仅首帧模式请求只附带 first_frame，不附带 last_frame", async () => {
    const h = harness();
    const v = input(); v.reference_frames.last_frame = null;
    const dry = await h.node.run(v, { dryRun: true });
    check(dry.status === "prepared");
    check(dry.request.content.length === 2);
    check(dry.request.content[1].role === "first_frame");
    check(h.records.some(r => r.event === "prepared" && r.prompt_version === "seedance-shot-json-v2" && equal(r.reference_frame_roles, ["first_frame"])));
  });
  await test("关闭 BGM 不会关闭全部同步声音", () => {
    const body = buildRequest(input(), config(), { first_frame: "F", last_frame: "L" });
    check(body.generate_audio === true); check(JSON.parse(body.content[0].text).music === false);
  });
  await test("输入键顺序不同仍生成相同提示词", () => {
    const v = input(), w = input(); w.shot_spec = Object.fromEntries(Object.entries(w.shot_spec).reverse());
    w.shot_spec.shot = Object.fromEntries(Object.entries(w.shot_spec.shot).reverse());
    const frames = { first_frame: "F", last_frame: "L" };
    check(buildRequest(v, config(), frames).content[0].text === buildRequest(w, config(), frames).content[0].text);
  });
  await test("小数总时长不被偷偷取整", () => {
    const v = input();
    v.shot_spec.shot.duration_seconds = 5.5;
    v.shot_spec.shot.action_sequence[1].end_seconds = 5.5;
    check(validateInput(v).valid);
    let rejected = false; try { buildRequest(v, config(), { first_frame: "F", last_frame: "L" }); } catch { rejected = true; }
    check(rejected);
  });
  await test("无效输入不会读图或调用接口", async () => {
    const h = harness(), v = input(); v.shot_spec.music = true;
    const result = await h.node.run(v);
    check(result.status === "failed" && result.error.stage === "validate");
    check(h.calls.length === 0 && h.frameCalls.length === 0);
  });
  await test("图片检查失败不会提交任务", async () => {
    const h = harness(); h.runtime.prepareFrames = async () => { throw new Error("invalid image"); };
    const result = await h.node.run(input());
    check(result.status === "failed" && result.error.stage === "prepare_frames"); check(h.calls.length === 0);
  });
  await test("dry-run 准备完整请求但零次提交", async () => {
    const h = harness(); const result = await h.node.run(input(), { dryRun: true });
    check(result.status === "prepared" && result.request.content.length === 3); check(h.calls.length === 0);
  });
  await test("模拟生成成功且保存后才返回成功", async () => {
    const h = harness(); const result = await h.node.run(input());
    check(equal(result, { status: "succeeded", video: { file_path: "/test/video.mp4" }, task_id: "task-1", error: null }));
    check(h.saved.length === 1 && h.calls.filter(c => c.method === "POST").length === 1);
    check(h.records.some(r => r.event === "submitted" && r.task_id === "task-1"));
  });
  await test("排队和运行会继续查询而非重复提交", async () => {
    const h = harness([
      { status: 200, body: { id: "task-1" } },
      { status: 200, body: { status: "queued" } }, { status: 200, body: { status: "running" } },
      { status: 200, body: { status: "succeeded", content: { video_url: "https://example.invalid/v.mp4" } } }
    ]);
    check((await h.node.run(input())).status === "succeeded");
    check(h.calls.filter(c => c.method === "POST").length === 1 && h.calls.length === 4);
  });
  await test("提交网络异常标为 unknown 且不自动重发", async () => {
    const h = harness([new Error("connection closed")]); const r = await h.node.run(input());
    check(r.status === "unknown" && r.task_id === null && h.calls.length === 1);
  });
  await test("提交 500 标为 unknown，400 为明确拒绝", async () => {
    for (const [status, expected] of [[500, "unknown"], [400, "failed"]]) {
      const h = harness([{ status, body: { error: { message: "test-only-secret rejected" } } }]);
      const r = await h.node.run(input()); check(r.status === expected && h.calls.length === 1);
      check(!JSON.stringify(r).includes("test-only-secret"));
    }
  });
  await test("成功响应缺少任务 ID 不会盲目重发", async () => {
    const h = harness([{ status: 200, body: {} }]); const r = await h.node.run(input());
    check(r.status === "unknown" && h.calls.length === 1);
  });
  await test("本地等待超时保留 ID，不能误报远端失败", async () => {
    const h = harness([{ status: 200, body: { id: "task-1" } }]); const r = await h.node.run(input());
    check(r.status === "pending" && r.error.code === "WAIT_TIMEOUT" && r.task_id === "task-1");
    check(h.calls.filter(c => c.method === "POST").length === 1);
  });
  await test("查询网络错误可以恢复，POST 始终只有一次", async () => {
    const h = harness([
      { status: 200, body: { id: "task-1" } }, new Error("network"),
      { status: 200, body: { status: "succeeded", content: { video_url: "https://example.invalid/v.mp4" } } }
    ]);
    check((await h.node.run(input())).status === "succeeded");
    check(h.calls.filter(c => c.method === "POST").length === 1);
  });
  await test("生成 failed、cancelled、expired 正确终止且不下载", async () => {
    for (const status of ["failed", "cancelled", "expired"]) {
      const h = harness([{ status: 200, body: { id: "task-1" } }, { status: 200, body: { status } }]);
      const r = await h.node.run(input()); check(r.status === "failed" && r.task_id === "task-1");
      check(h.saved.length === 0 && h.calls.length === 2);
    }
  });
  await test("未知状态和成功但缺视频地址不会被当成已交付", async () => {
    for (const body of [{ status: "other" }, { status: "succeeded" }]) {
      const h = harness([{ status: 200, body: { id: "task-1" } }, { status: 200, body }]);
      const r = await h.node.run(input()); check(r.status === "pending" && h.saved.length === 0);
    }
  });
  await test("查询响应任务 ID 不匹配被拒绝", async () => {
    const h = harness([{ status: 200, body: { id: "task-1" } }, { status: 200, body: { id: "task-2", status: "running" } }]);
    const r = await h.node.run(input()); check(r.error.code === "INVALID_RESPONSE" && h.saved.length === 0);
  });
  await test("下载失败保留原任务 ID，resume 只查询和保存", async () => {
    const h = harness(); h.runtime.saveVideo = async () => { throw new Error("disk full"); };
    const r = await h.node.run(input()); check(r.error.code === "VIDEO_SAVE_FAILED" && r.task_id === "task-1");
    const recovered = harness([{ status: 200, body: { status: "succeeded", content: { video_url: "https://example.invalid/v.mp4" } } }]);
    check((await recovered.node.resume(r.task_id)).status === "succeeded");
    check(recovered.calls.every(c => c.method === "GET"));
  });
  await test("任务提交后记录失败仍返回任务 ID", async () => {
    const h = harness(); h.runtime.record = async e => { if (e.event === "submitted") throw new Error("disk full"); };
    const r = await h.node.run(input()); check(r.task_id === "task-1" && r.error.stage === "record_task");
    check(h.calls.filter(c => c.method === "POST").length === 1);
  });
  await test("异步读图时外部修改输入不影响既定请求", async () => {
    const h = harness(), v = input();
    h.runtime.prepareFrames = async () => { v.shot_spec.shot.action_sequence[0].action = "被外部修改"; return { first_frame: "F", last_frame: "L" }; };
    await h.node.run(v);
    const sent = JSON.parse(h.calls[0].body);
    check(JSON.parse(sent.content[0].text).shot.action_sequence[0].action === "甲传球给乙并大声喊话");
  });
  await test("配置的模型时长限制会阻止提交", async () => {
    const h = harness(); h.cfg.max_duration_seconds = 4;
    const r = await h.node.run(input()); check(r.error.code === "UNSUPPORTED_DURATION" && h.calls.length === 0);
  });
  await test("dry-run 同样检查请求体大小", async () => {
    const h = harness(); h.cfg.max_request_bytes = 10;
    const r = await h.node.run(input(), { dryRun: true });
    check(r.error.code === "REQUEST_TOO_LARGE" && h.calls.length === 0);
  });
  await test("请求字节数按 UTF-8 计算，包括中文和表情", () => {
    const v = input(); v.shot_spec.camera_movement = "固定🎬";
    const frames = { first_frame: "F", last_frame: "L" };
    const body = buildRequest(v, config(), frames);
    const exactBytes = encodeURIComponent(JSON.stringify(body)).replace(/%[A-F\d]{2}/gi, "x").length;
    check(buildRequest(v, { ...config(), max_request_bytes: exactBytes }, frames).duration === 5);
    let rejected = false;
    try { buildRequest(v, { ...config(), max_request_bytes: exactBytes - 1 }, frames); } catch { rejected = true; }
    check(rejected);
  });
  // ---- 中转网关（newapi_video）----
  // 这些断言对应 2026-12-10 对真实网关的探测结果，不是想象出来的协议。
  const gatewayConfig = (overrides = {}) => ({
    protocol: "newapi_video", model: "test-model",
    tasks_url: "https://gw.invalid/v1/video/generations",
    status_url: "https://gw.invalid/v1/videos/{task_id}/content",
    headers: { "source-sn": "huaxiao" },
    api_key: "test-only-secret", poll_interval_ms: 1, max_wait_ms: 50, request_timeout_ms: 2,
    ...overrides
  });
  const runningBody = { error: { message: "The task is not ready, current status: in_progress", progress: 42 } };
  function gateway(responses = [], overrides = {}) {
    let clock = 0;
    const calls = [], saved = [], savedBytes = [], records = [];
    const queue = [...responses];
    const cfg = gatewayConfig(overrides);
    const transport = async (url, options) => {
      calls.push({ url, ...options });
      const response = queue.shift();
      if (response instanceof Error) throw response;
      return response ?? { status: 400, body: runningBody };
    };
    const runtime = {
      now: () => clock, sleep: async ms => { clock += ms; },
      prepareFrames: async frames => {
        const prepared = { first_frame: "data:image/png;base64,FIRST" };
        if (frames.last_frame !== undefined && frames.last_frame !== null) prepared.last_frame = "data:image/png;base64,LAST";
        return prepared;
      },
      saveVideo: async (url, id) => { saved.push({ url, id }); return "/test/video.mp4"; },
      saveVideoBytes: async (bytes, id) => { savedBytes.push({ bytes, id }); return "/test/video-bytes.mp4"; },
      record: async event => { records.push(event); }
    };
    const client = new NewApiVideoClient(cfg, transport);
    return { cfg, client, runtime, calls, saved, savedBytes, records, node: new SeedanceNode(cfg, client, runtime) };
  }

  await test("网关请求体带 prompt、seconds 为字符串，角色保留方舟首尾帧语义", () => {
    const cfg = gatewayConfig({ generate_audio: true });
    const body = buildNewApiRequest(input(), cfg, { first_frame: "F", last_frame: "L" });
    check(typeof body.prompt === "string" && body.prompt.length > 0);
    check(body.prompt === body.content[0].text);
    check(body.seconds === "5" && body.duration === 5);
    check(body.content.length === 3);
    // 官方文档：首尾帧模式要求 role 必填且为 first_frame/last_frame；改成 reference_image 会降级成参考图模式。
    check(body.content[1].role === "first_frame" && body.content[2].role === "last_frame");
    check(body.ratio === "16:9" && body.watermark === false);
    check(equal(body.metadata.content, body.content.slice(1)));
    check(body.metadata.duration === 5 && body.generate_audio === true);
  });
  await test("首帧模式只发一张图，role 为 first_frame；显式 image_role 可统一替换", () => {
    const alone = buildNewApiRequest({ ...input(), reference_frames: { first_frame: "first.png" } },
      gatewayConfig(), { first_frame: "F" });
    check(alone.content.length === 2 && alone.content[1].role === "first_frame");
    const forced = buildNewApiRequest(input(), gatewayConfig({ image_role: "reference_image" }), { first_frame: "F", last_frame: "L" });
    check(forced.content[1].role === "reference_image" && forced.content[2].role === "reference_image");
    const fallback = buildNewApiRequest(input(), gatewayConfig({ image_role: "  " }), { first_frame: "F", last_frame: "L" });
    check(fallback.content[1].role === "first_frame" && fallback.content[2].role === "last_frame");
  });
  await test("不写 protocol 时仍是火山方舟形状（没有 prompt、duration 是数字）", () => {
    const body = buildRequest(input(), config(), { first_frame: "F", last_frame: "L" });
    check(body.prompt === undefined && body.seconds === undefined && body.metadata === undefined);
    check(body.duration === 5 && typeof body.duration === "number");
    check(equal(body, buildArkRequest(input(), config(), { first_frame: "F", last_frame: "L" })));
  });
  await test("网关任务 ID 兼容 id、task_id、data.*", async () => {
    for (const body of [{ id: "t1" }, { task_id: "t2" }, { data: { id: "t3" } }, { data: { task_id: "t4" } }]) {
      const h = gateway([{ status: 200, body }]);
      const id = await h.client.submit({ model: "m" });
      check(["t1", "t2", "t3", "t4"].includes(id), "未取到任务 ID：" + JSON.stringify(body));
    }
  });
  await test("400「current status: in_progress」属于等待，不会被当成查询失败", async () => {
    const h = gateway([
      { status: 200, body: { id: "t1", task_id: "t1", status: "queued" } },
      { status: 400, body: runningBody },
      { status: 200, body: null, contentType: "video/mp4", bytes: new Uint8Array([1, 2, 3]) }
    ]);
    const r = await h.node.run(input());
    check(r.status === "succeeded" && r.video.file_path === "/test/video-bytes.mp4");
    check(h.savedBytes.length === 1 && h.savedBytes[0].bytes.length === 3);
    check(h.calls.filter(c => c.method === "POST").length === 1 && h.calls.length === 3);
    check(h.calls[1].url === "https://gw.invalid/v1/videos/t1/content");
  });
  await test("任务完成后直接回字节流时不需要 video_url", async () => {
    const h = gateway([
      { status: 200, body: { data: { id: "t1", status: "running" } } },
      { status: 200, body: null, contentType: "video/mp4", bytes: new Uint8Array([9, 9]) }
    ]);
    const r = await h.node.run(input());
    check(r.status === "succeeded" && h.saved.length === 0 && h.savedBytes.length === 1);
  });
  await test("网关回 video_url 或 base64 时分别走下载和字节写入", async () => {
    const byUrl = gateway([
      { status: 200, body: { id: "t1" } },
      { status: 200, body: { status: "succeeded", url: "https://example.invalid/v.mp4" } }
    ]);
    check((await byUrl.node.run(input())).video.file_path === "/test/video.mp4" && byUrl.saved.length === 1);
    const byBase64 = gateway([
      { status: 200, body: { id: "t1" } },
      { status: 200, body: { status: "completed", b64_json: "AAAA" } }
    ]);
    const r = await byBase64.node.run(input());
    check(r.status === "succeeded" && byBase64.savedBytes[0].bytes === "AAAA");
  });
  await test("网关失败态（200 failed 或 400 current status: failed）都终止且不保存", async () => {
    for (const response of [
      { status: 200, body: { id: "t1", status: "failed", error: { message: "content policy" } } },
      { status: 400, body: { error: { message: "current status: failed" } } }
    ]) {
      const h = gateway([{ status: 200, body: { id: "t1" } }, response]);
      const r = await h.node.run(input());
      check(r.status === "failed" && r.task_id === "t1");
      check(h.saved.length === 0 && h.savedBytes.length === 0);
    }
  });
  await test("未识别的网关状态不会被当成成功", async () => {
    const h = gateway([{ status: 200, body: { id: "t1" } }, { status: 200, body: { id: "t1", status: "weird_phase" } }]);
    const r = await h.node.run(input());
    check(r.status === "pending" && r.error.code === "UNKNOWN_TASK_STATUS" && h.savedBytes.length === 0);
  });
  await test("网关查询响应任务 ID 不匹配被拒绝", async () => {
    const h = gateway([{ status: 200, body: { id: "t1" } }, { status: 200, body: { id: "t2", status: "running" } }]);
    check((await h.node.run(input())).error.code === "INVALID_RESPONSE");
  });
  await test("缺 status_url 时明确报配置错误，而不是猜地址", async () => {
    const h = gateway([{ status: 200, body: { id: "t1" } }], { status_url: "" });
    const r = await h.node.run(input());
    check(r.error.code === "INVALID_CONFIG" && r.task_id === "t1");
  });
  await test("网关提交 500 标为 unknown，400 为明确拒绝且不泄漏密钥", async () => {
    for (const [status, expected] of [[500, "unknown"], [400, "failed"]]) {
      const h = gateway([{ status, body: { code: "invalid_request", message: "prompt is required: test-only-secret" } }]);
      const r = await h.node.run(input());
      check(r.status === expected && h.calls.length === 1);
      check(!JSON.stringify(r).includes("test-only-secret"));
    }
  });
  await test("网关状态超时保留任务 ID，resume 只发 GET", async () => {
    const h = gateway([{ status: 200, body: { id: "t1" } }, { status: 400, body: runningBody }]);
    const r = await h.node.run(input());
    check(r.status === "pending" && r.error.code === "WAIT_TIMEOUT" && r.task_id === "t1");
    const recovery = gateway([{ status: 200, body: null, contentType: "video/mp4", bytes: new Uint8Array([7]) }]);
    check((await recovery.node.resume("t1")).status === "succeeded");
    check(recovery.calls.every(c => c.method === "GET"));
  });
  await test("网关请求体大小限制独立复查（prompt 与 metadata 会放大体积）", () => {
    const ctx = { first_frame: "F", last_frame: "L" };
    const full = JSON.stringify(buildNewApiRequest(input(), gatewayConfig(), ctx)).length;
    const arkOnly = JSON.stringify(buildArkRequest(input(), config(), ctx)).length;
    check(full > arkOnly);
    let rejected = false;
    try { buildNewApiRequest(input(), gatewayConfig({ max_request_bytes: arkOnly }), ctx); } catch { rejected = true; }
    check(rejected);
  });
  await test("网关请求会带上配置里的额外请求头", async () => {
    const h = gateway([{ status: 200, body: { id: "t1" } }, { status: 200, body: null, contentType: "video/mp4", bytes: new Uint8Array([1]) }]);
    await h.node.run(input());
    check(h.calls[0].headers["source-sn"] === "huaxiao");
    check(h.calls[0].headers.Authorization === "Bearer test-only-secret");
  });

  // ---- .env（VideoStudio 那份结构）映射 ----
  const sampleEnv = () => ({
    SEEDANCE_PROVIDER: "newapi",
    SEEDANCE_API_BASE: "http://new-api.dev.service.yuaiweiwu.com/v1",
    SEEDANCE_API_KEY: "sk-env-only",
    SEEDANCE_SOURCE_SN: "huaxiao",
    SEEDANCE_ENDPOINT: "http://new-api.dev.service.yuaiweiwu.com/v1/video/generations",
    SEEDANCE_STATUS_ENDPOINT_TEMPLATE: "http://new-api.dev.service.yuaiweiwu.com/v1/videos/{task_id}/content",
    SEEDANCE_HTTP_TIMEOUT: "600",
    SEEDANCE_TIMEOUT: "3600",
    SEEDANCE_POLL_INTERVAL: "10",
    SEEDANCE_MODEL: "doubao-seedance-2-0-fast-260128",
    SEEDANCE_DURATION: "15",
    SEEDANCE_MAX_DURATION: "15",
    SEEDANCE_ASPECT_RATIO: "16:9",
    SEEDANCE_RESOLUTION: "720p",
    SEEDANCE_CAMERA_FIXED: "auto",
    SEEDANCE_WATERMARK: "false",
    SEEDANCE_ALLOW_HTTP: "1",
    SEEDANCE_TRANSCODE_DELIVERY: "true",
    SEEDANCE_DELIVERY_FPS: "24",
    SEEDANCE_DELIVERY_PIXEL_RESOLUTION: "1920x1080"
  });

  await test("env 的秒会换算成毫秒，否则超时差 1000 倍", () => {
    const cfg = configFromEnv(sampleEnv(), {});
    check(cfg.request_timeout_ms === 600000);
    check(cfg.max_wait_ms === 3600000);
    check(cfg.poll_interval_ms === 10000);
  });
  await test("provider=newapi 自动选网关协议，并带出全部连接字段", () => {
    const cfg = configFromEnv(sampleEnv(), {});
    check(cfg.protocol === "newapi_video");
    check(cfg.tasks_url.endsWith("/v1/video/generations"));
    check(cfg.status_url.includes("{task_id}"));
    check(cfg.api_key === "sk-env-only" && cfg.model === "doubao-seedance-2-0-fast-260128");
    check(cfg.headers["source-sn"] === "huaxiao");
    check(cfg.ratio === "16:9" && cfg.resolution === "720p");
    check(cfg.watermark === false && cfg.allow_http === true);
    check(cfg.max_duration_seconds === 15);
    check(cfg.transcode_delivery === true && cfg.delivery_fps === 24);
    check(cfg.delivery_pixel_resolution === "1920x1080");
  });
  await test("环境变量覆盖文件配置，文件里没写的保持原值", () => {
    const cfg = configFromEnv({ SEEDANCE_MODEL: "m-env" }, { model: "m-file", ratio: "9:16", min_duration_seconds: 4 });
    check(cfg.model === "m-env" && cfg.ratio === "9:16" && cfg.min_duration_seconds === 4);
    check(cfg.protocol === undefined, "没写 provider 就不该擅自改成网关协议");
  });
  await test("camera_fixed=auto 不发字段，显式 true/false 才发", () => {
    const ctx = { first_frame: "F", last_frame: "L" };
    check(buildNewApiRequest(input(), gatewayConfig({ camera_fixed: "auto" }), ctx).camera_fixed === undefined);
    check(buildNewApiRequest(input(), gatewayConfig({ camera_fixed: true }), ctx).camera_fixed === true);
    check(buildNewApiRequest(input(), gatewayConfig({ camera_fixed: false }), ctx).camera_fixed === false);
    let rejected = false;
    try { buildNewApiRequest(input(), gatewayConfig({ camera_fixed: "yes" }), ctx); } catch { rejected = true; }
    check(rejected);
  });
  await test("http 只对 allow_http 放行；默认仍然只接受 https", () => {
    check(requestUrl("https://a.invalid/x", false).startsWith("https://"));
    let rejected = false;
    try { requestUrl("http://a.invalid/x", false); } catch { rejected = true; }
    check(rejected, "未声明 allow_http 时 http 必须被拒");
    check(requestUrl("http://a.invalid/x", true) === "http://a.invalid/x");
    let creds = false;
    try { requestUrl("http://u:p@a.invalid/x", true); } catch { creds = true; }
    check(creds, "凭据放在 URL 里必须被拒");
  });

  await test("序列：continuous 接下一镜首帧作尾帧，cut 只发首帧", () => {
    const plan = planSequence([
      { shot_id: "S1", transition_to_next: "continuous", first_frame: "/f/S1.png" },
      { shot_id: "S2", transition_to_next: "cut", first_frame: "/f/S2.png" },
      { shot_id: "S3", transition_to_next: "scene_end", first_frame: "/f/S3.png" },
    ]);
    check(equal(plan.summary, { total: 3, continuous: 1, cut: 2, blocked: 0 }), JSON.stringify(plan.summary));
    const [first, second, third] = plan.shots;
    check(first.mode === "continuous" && first.reason === "next_shot_continuous");
    check(first.reference_frames.first_frame === "/f/S1.png" && first.reference_frames.last_frame === "/f/S2.png");
    check(first.last_frame_from_shot_id === "S2");
    check(second.mode === "cut" && second.reason === "transition_cut");
    check(!Object.hasOwn(second.reference_frames, "last_frame"), "cut 镜头不能带尾帧");
    check(third.mode === "cut" && third.reason === "scene_end");
  });
  await test("序列：手动模式覆盖分镜，筛选单镜后仍使用下一镜尾帧", () => {
    const spec = input().shot_spec;
    const shots = [
      { shot_id: "A", transition_to_next: "cut", mode_override: "continuous", first_frame: "A.png", shot_spec: spec },
      { shot_id: "B", transition_to_next: "continuous", mode_override: "cut", first_frame: "B.png", shot_spec: spec },
      { shot_id: "C", first_frame: "C.png", shot_spec: spec },
    ];
    const plan = planSequence(shots);
    check(plan.shots[0].mode === "continuous" && plan.shots[0].mode_source === "override");
    check(plan.shots[1].mode === "cut" && !plan.shots[1].reference_frames.last_frame);
    const selected = filterPlan(plan, ["A"]);
    check(selected.shots[0].input.reference_frames.last_frame === "B.png");
    check(shots[0].transition_to_next === "cut", "不能修改原始分镜");
    const roles = buildArkRequest(selected.shots[0].input, { model: "m" }, { first_frame: "A", last_frame: "B" })
      .content.filter(item => item.type === "image_url").map(item => item.role);
    check(equal(roles, ["first_frame", "last_frame"]));
  });
  await test("序列：手动 continuous 缺尾帧时阻止提交，不能降级为 cut", async () => {
    const plan = planSequence([
      { shot_id: "A", mode_override: "continuous", first_frame: "A.png", shot_spec: input().shot_spec },
      { shot_id: "B", mode_override: "continuous", first_frame: null },
      { shot_id: "C", mode_override: "continuous", first_frame: "C.png", shot_spec: input().shot_spec },
    ]);
    check(plan.summary.blocked === 3 && plan.summary.cut === 0);
    check(plan.shots[0].reason === "next_first_frame_missing" && plan.shots[2].reason === "no_next_shot");
    const result = await runSequenceParallel({ plan, makeNode() { throw new Error("不应创建生成节点"); } });
    check(result.shots.every(shot => shot.status === "blocked"));
    check(result.shots[0].error.message.includes("下一镜缺少首帧"));
  });
  await test("序列：拒绝未知手动模式", () => {
    let rejected = false;
    try { planSequence([{ shot_id: "A", first_frame: "a", mode_override: "other" }]); }
    catch (error) { rejected = error.code === "INVALID_MODE"; }
    check(rejected);
  });
  await test("序列：下一镜缺首帧时降级为首帧模式并写明原因", () => {
    const plan = planSequence([
      { shot_id: "S1", transition_to_next: "continuous", first_frame: "/f/S1.png" },
      { shot_id: "S2", transition_to_next: "cut", first_frame: null },
    ]);
    check(plan.shots[0].mode === "cut" && plan.shots[0].reason === "next_first_frame_missing");
    check(plan.shots[0].last_frame === null && !Object.hasOwn(plan.shots[0].reference_frames, "last_frame"));
    check(plan.summary.blocked === 1, "缺首帧的是 S2 自己，应计入 blocked");
  });
  await test("序列：没有写 transition 时按切镜处理", () => {
    const plan = planSequence([
      { shot_id: "S1", first_frame: "/f/S1.png" },
      { shot_id: "S2", first_frame: "/f/S2.png" },
    ]);
    check(plan.shots[0].mode === "cut" && plan.shots[0].reason === "transition_unset");
    check(plan.shots[1].mode === "cut" && plan.shots[1].reason === "no_next_shot");
  });
  await test("序列：镜号重复被拒绝", () => {
    let rejected = false;
    try { planSequence([{ shot_id: "A", first_frame: "a" }, { shot_id: "A", first_frame: "b" }]); }
    catch { rejected = true; }
    check(rejected);
    let empty = false;
    try { planSequence([]); } catch { empty = true; }
    check(empty);
  });
  await test("序列：编排结果直接交给请求组装，首尾帧角色正确", () => {
    const spec = input().shot_spec;
    const plan = planSequence([
      { shot_id: "A", transition_to_next: "continuous", first_frame: "A.png", shot_spec: spec },
      { shot_id: "B", transition_to_next: "cut", first_frame: "B.png", shot_spec: spec },
      { shot_id: "C", transition_to_next: "cut", first_frame: "C.png", shot_spec: spec },
    ]);
    const roles = payload => payload.content.filter(item => item.type === "image_url").map(item => item.role);
    const continuous = buildArkRequest(plan.shots[0].input, { model: "m" }, { first_frame: "F", last_frame: "L" });
    check(equal(roles(continuous), ["first_frame", "last_frame"]));
    const cut = buildArkRequest(plan.shots[1].input, { model: "m" }, { first_frame: "F" });
    check(equal(roles(cut), ["first_frame"]));
    let rejected = false;
    try { buildArkRequest(plan.shots[1].input, { model: "m" }, { first_frame: "F", last_frame: "L" }); } catch { rejected = true; }
    check(!rejected, "切镜输入只要求首帧，多给尾帧不应报错");
  });
  await test("序列：缺首帧的镜头标 blocked，不调用节点；其余镜头照常执行", async () => {
    const spec = input().shot_spec;
    const plan = planSequence([
      { shot_id: "A", transition_to_next: "cut", first_frame: null, shot_spec: spec },
      { shot_id: "B", transition_to_next: "cut", first_frame: "B.png", shot_spec: spec },
    ]);
    check(plan.shots[0].blocked === true && plan.shots[0].mode === "blocked");
    const started = [];
    let calls = 0;
    const result = await runSequence({
      plan,
      makeNode: async entry => { calls += 1; return { node: {
        run: async () => ({ status: "succeeded", video: { file_path: "/v/" + entry.shot_id + ".mp4" }, task_id: "task-" + entry.shot_id }),
      } }; },
      onShot: async ({ phase, entry }) => { if (phase === "start") started.push(entry.shot_id); },
    });
    check(calls === 1 && equal(started, ["B"]));
    check(result.shots[0].status === "blocked" && result.shots[0].error.code === "SHOT_NOT_GENERATABLE");
    check(result.shots[1].status === "succeeded" && result.shots[1].video.file_path === "/v/B.mp4");
    check(result.status === "partial", "有镜头没出片时整体只能是 partial");
    check(equal(result.summary, { total: 2, succeeded: 1, prepared: 0, failed: 0, pending: 0, unknown: 0, blocked: 1 }));
  });
  await test("序列：单镜失败不影响其他镜头，任务 ID 保留在结果里", async () => {
    const spec = input().shot_spec;
    const plan = planSequence([
      { shot_id: "A", transition_to_next: "cut", first_frame: "A.png", shot_spec: spec },
      { shot_id: "B", transition_to_next: "cut", first_frame: "B.png", shot_spec: spec },
    ]);
    const result = await runSequence({
      plan, concurrency: 2,
      makeNode: async entry => ({
        node: {
          run: async () => {
            if (entry.shot_id === "A") {
              return {
                status: "failed", video: null, task_id: "task-A",
                error: { code: "GENERATION_FAILED", message: "远端失败", stage: "poll", details: null },
              };
            }
            return { status: "succeeded", video: { file_path: "/v/B.mp4" }, task_id: "task-B", error: null };
          },
        },
      }),
    });
    check(result.summary.failed === 1 && result.summary.succeeded === 1);
    check(result.shots[0].task_id === "task-A" && result.shots[0].error.code === "GENERATION_FAILED");
    check(result.status === "partial");
  });
  await test("序列：dry-run 全部准备成功时整体为 prepared，不提交", async () => {
    const spec = input().shot_spec;
    const plan = planSequence([
      { shot_id: "A", transition_to_next: "continuous", first_frame: "A.png", shot_spec: spec },
      { shot_id: "B", transition_to_next: "cut", first_frame: "B.png", shot_spec: spec },
    ]);
    const modes = [];
    const result = await runSequence({
      plan, dryRun: true,
      makeNode: async entry => ({ node: { run: async (shotInput, options) => {
        modes.push({ id: entry.shot_id, dry: options.dryRun });
        return { status: "prepared", request: { shot_id: entry.shot_id } };
      } } }),
    });
    check(equal(modes, [{ id: "A", dry: true }, { id: "B", dry: true }]));
    check(result.status === "prepared" && result.summary.prepared === 2);
  });

  await test("Prompt 覆盖：有 override 就用原文，没有就回到 shot_spec", () => {
    const withPrompt = input();
    withPrompt.prompt = "  老师在黑板前转身，粉笔点向 Oliver  \n";
    const request = buildArkRequest(withPrompt, { model: "m" }, { first_frame: "F", last_frame: "L" });
    check(request.content[0].text === withPrompt.prompt, "覆盖必须原样发送，不做 trim 或重排");
    const gateway = buildNewApiRequest(withPrompt, gatewayConfig(), { first_frame: "F", last_frame: "L" });
    check(gateway.prompt === withPrompt.prompt && gateway.content[0].text === withPrompt.prompt);
    const plain = buildArkRequest(input(), { model: "m" }, { first_frame: "F", last_frame: "L" });
    check(plain.content[0].text.startsWith("{"), "没有覆盖时仍然是 shot_spec 的 JSON");
    check(plain.content[0].text !== withPrompt.prompt);
  });
  await test("Prompt 覆盖：空串、非字符串被拒绝", () => {
    for (const bad of ["", "   ", 42, null]) {
      const value = input();
      if (bad === null) value.prompt = null; else value.prompt = bad;
      check(validateInput(value).valid === false, JSON.stringify(bad) + " 应该被拒绝");
    }
    const ok = input();
    ok.prompt = "ok";
    check(validateInput(ok).valid === true);
  });
  await test("Prompt 覆盖：编排把它带进每镜输入，并标明来源", () => {
    const spec = input().shot_spec;
    const plan = planSequence([
      { shot_id: "A", transition_to_next: "cut", first_frame: "A.png", shot_spec: spec, prompt: "自定义 A" },
      { shot_id: "B", transition_to_next: "cut", first_frame: "B.png", shot_spec: spec },
    ]);
    check(plan.shots[0].prompt_source === "override" && plan.shots[0].input.prompt === "自定义 A");
    check(plan.shots[1].prompt_source === "generated" && !Object.hasOwn(plan.shots[1].input, "prompt"));
    const request = buildArkRequest(plan.shots[0].input, { model: "m" }, { first_frame: "F" });
    check(request.content[0].text === "自定义 A");
  });

  await test("image_role=ark 保留 first_frame/last_frame，其余角色统一替换", () => {
    const ctx = { first_frame: "F", last_frame: "L" };
    const roles = message => message.content.filter(item => item.type === "image_url").map(item => item.role);
    check(equal(roles(buildNewApiRequest(input(), gatewayConfig({ image_role: "ark" }), ctx)), ["first_frame", "last_frame"]));
    check(equal(roles(buildNewApiRequest(input(), gatewayConfig({ image_role: "reference_image" }), ctx)),
      ["reference_image", "reference_image"]));
  });

  await test("序列：--shots 只筛镜号，不破坏已算好的连续关系", () => {
    const plan = planSequence([
      { shot_id: "A", transition_to_next: "continuous", first_frame: "/f/A.png" },
      { shot_id: "B", transition_to_next: "cut", first_frame: "/f/B.png" },
      { shot_id: "C", transition_to_next: "cut", first_frame: "/f/C.png" },
    ]);
    const only = filterPlan(plan, ["A"]);
    check(only.shots.length === 1 && only.shots[0].shot_id === "A");
    check(only.shots[0].mode === "continuous", "只跑 A 也不能把 A 的尾帧弄丢");
    check(only.shots[0].reference_frames.last_frame === "/f/B.png");
    check(equal(only.summary, { total: 1, continuous: 1, cut: 0, blocked: 0 }));
    check(equal(only.unknown, []));
    check(equal(filterPlan(plan, ["A", "Z"]).unknown, ["Z"]));
  });

  await test("并行：所有镜头先一次性全部提交，再各自轮询，谁先出片谁先落盘", async () => {
    const spec = input().shot_spec;
    const plan = planSequence([
      { shot_id: "A", transition_to_next: "cut", first_frame: "A.png", shot_spec: spec },
      { shot_id: "B", transition_to_next: "cut", first_frame: "B.png", shot_spec: spec },
      { shot_id: "C", transition_to_next: "cut", first_frame: "C.png", shot_spec: spec },
    ]);
    const events = [];
    const submitted = [];
    let pollsStartedAfterSubmit = null;
    const result = await runSequenceParallel({
      plan,
      makeNode: async entry => ({ node: {
        submit: async () => {
          events.push("submit:" + entry.shot_id);
          // 提交快慢不一，也不影响其余镜头先交出去。
          await new Promise(resolve => setTimeout(resolve, entry.shot_id === "A" ? 20 : 1));
          submitted.push(entry.shot_id);
          return { status: "submitted", task_id: "task-" + entry.shot_id, video: null, error: null };
        },
        resume: async taskId => {
          if (pollsStartedAfterSubmit === null) pollsStartedAfterSubmit = submitted.length;
          const id = taskId.slice(5);
          await new Promise(resolve => setTimeout(resolve, id === "C" ? 1 : id === "B" ? 5 : 15));
          events.push("done:" + id);
          return { status: "succeeded", video: { file_path: "/v/" + id + ".mp4" }, task_id: taskId, error: null };
        },
      } }),
      onShot: async ({ phase, entry }) => { if (phase === "done") events.push("settle:" + entry.shot_id); },
    });
    check(pollsStartedAfterSubmit === 3, "轮询必须在三镜全部提交之后才开始，实际=" + pollsStartedAfterSubmit);
    check(equal(events.filter(item => item.startsWith("submit:")), ["submit:A", "submit:B", "submit:C"]));
    check(result.summary.succeeded === 3 && result.status === "succeeded");
    const settled = events.filter(item => item.startsWith("settle:")).map(item => item.slice(7));
    check(equal(settled, ["C", "B", "A"]), "先完成的先落盘，实际顺序=" + settled.join(","));
    check(result.shots[0].video.file_path === "/v/A.mp4" && result.shots[2].video.file_path === "/v/C.mp4");
  });
  await test("并行：单镜提交失败不影响其他镜头继续轮询", async () => {
    const spec = input().shot_spec;
    const plan = planSequence([
      { shot_id: "A", transition_to_next: "cut", first_frame: "A.png", shot_spec: spec },
      { shot_id: "B", transition_to_next: "cut", first_frame: "B.png", shot_spec: spec },
    ]);
    const result = await runSequenceParallel({
      plan,
      makeNode: async entry => ({ node: {
        submit: async () => entry.shot_id === "A"
          ? { status: "failed", video: null, task_id: null,
              error: { code: "SUBMIT_REJECTED", message: "接口拒绝了生成请求", stage: "submit", details: null } }
          : { status: "submitted", task_id: "task-B", video: null, error: null },
        resume: async () => ({ status: "succeeded", video: { file_path: "/v/B.mp4" }, task_id: "task-B", error: null }),
      } }),
    });
    check(result.shots[0].status === "failed" && result.shots[0].error.code === "SUBMIT_REJECTED");
    check(result.shots[1].status === "succeeded");
    check(result.status === "partial" && result.summary.failed === 1 && result.summary.succeeded === 1);
  });
  await test("并行：缺首帧的镜头标 blocked，不提交", async () => {
    const spec = input().shot_spec;
    const plan = planSequence([
      { shot_id: "A", transition_to_next: "cut", first_frame: null, shot_spec: spec },
      { shot_id: "B", transition_to_next: "cut", first_frame: "B.png", shot_spec: spec },
    ]);
    let submits = 0;
    const result = await runSequenceParallel({
      plan,
      makeNode: async () => ({ node: {
        submit: async () => { submits += 1; return { status: "submitted", task_id: "t", video: null, error: null }; },
        resume: async () => ({ status: "succeeded", video: { file_path: "/v/B.mp4" }, task_id: "t", error: null }),
      } }),
    });
    check(submits === 1);
    check(result.shots[0].status === "blocked" && result.shots[0].error.code === "SHOT_NOT_GENERATABLE");
    check(result.summary.blocked === 1 && result.summary.succeeded === 1);
  });

  await test("序列：并发数从 SEEDANCE_CONCURRENT_TASKS 映射，缺省不写", () => {
    check(configFromEnv({ SEEDANCE_CONCURRENT_TASKS: "2" }, {}).concurrent_tasks === 2);
    check(configFromEnv({}, {}).concurrent_tasks === undefined);
    check(configFromEnv({ SEEDANCE_CONCURRENT_TASKS: "abc" }, {}).concurrent_tasks === undefined);
  });

  return results;
}
