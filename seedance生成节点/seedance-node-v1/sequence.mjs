/**
 * 多镜序列：从分镜 run 目录读到每镜的 shot_spec 和首帧，按 planSequence 的编排
 * （continuous → 首尾帧，cut → 首帧）逐镜提交生成。
 *
 * 这一层不实现协议细节：单镜的校验、请求组装、提交、轮询、落盘仍然全部复用 core.mjs /
 * runtime-node.mjs 的既有实现；这里只负责"哪些镜头、按什么顺序、给哪两张帧"。
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { resolve, dirname, join, isAbsolute } from "node:path";
import { NodeError, planSequence } from "./core.mjs";

const textValue = value => typeof value === "string" && value.trim().length > 0;

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

const SHEET_NAME = "05_final_storyboard_sheet.json";
// 用户在工作台改过的视频 Prompt 就存在这里；节点只读不改。
const PROMPTS_NAME = "07_video_prompts.json";
export const VIDEO_MODES_FILE = "07_video_modes.json";
export const VIDEO_DURATIONS_FILE = "07_video_durations.json";

export function validateVideoDuration(value, config = {}) {
  const min = config.min_duration_seconds ?? 4;
  const max = config.max_duration_seconds ?? 15;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new NodeError("INVALID_DURATION", `生成时长必须是 ${min}～${max} 秒之间的整数`, "source");
  }
  return value;
}

/** 与 Prompt、视频模式分别保存；CLI 与工作台均读取同一份逐镜时长。 */
export async function readDurationOverrides(sheetDir, config) {
  const path = join(sheetDir, VIDEO_DURATIONS_FILE);
  let body;
  try { body = JSON.parse(await readFile(path, "utf8")); } catch (error) {
    if (error.code === "ENOENT") return { path: null, durations: {} };
    throw new NodeError("INVALID_DURATIONS", "无法读取视频时长设置：" + path, "source");
  }
  if (!body?.durations || typeof body.durations !== "object" || Array.isArray(body.durations)) {
    throw new NodeError("INVALID_DURATIONS", "视频时长设置格式不正确：" + path, "source");
  }
  const durations = {};
  for (const [shotId, value] of Object.entries(body.durations)) durations[shotId] = validateVideoDuration(value, config);
  return { path, durations };
}
const SHEET_LIMIT = 20;

/** target 可以是 run 目录、outline 子目录，或分镜表 JSON 本身。
 *  目录里有多张分镜表时不挑一张，列出来让人指定——猜错就是在别的项目上花钱。 */
export async function locateStoryboardSheet(target) {
  const path = resolve(target);
  const info = await stat(path);
  if (info.isFile()) return path;
  const candidates = [];
  const direct = join(path, SHEET_NAME);
  if (await exists(direct)) candidates.push(direct);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = join(path, entry.name, SHEET_NAME);
    if (await exists(nested)) candidates.push(nested);
  }
  if (candidates.length === 0) {
    throw new NodeError("STORYBOARD_NOT_FOUND", "目录里没有 " + SHEET_NAME + "：" + path, "source");
  }
  if (candidates.length > 1) {
    throw new NodeError("STORYBOARD_AMBIGUOUS",
      "目录里有多张分镜表，请直接指定其中一张：" + candidates.map(item => relativeish(path, item)).join("、"),
      "source", { candidates });
  }
  return candidates[0];
}

function relativeish(base, path) {
  const prefix = base.endsWith("/") ? base : base + "/";
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** 分镜表里记录的绝对路径可能来自另一台机器或另一个挂载点；
 *  只有路径真的不存在时才按 "05_media/..." 之后的部分在本地重定位，不做模糊匹配。 */
async function relocateFrame(rawPath, sheetDir) {
  const text = String(rawPath).trim();
  if (!text) return null;
  const direct = isAbsolute(text) ? text : resolve(sheetDir, text);
  if (await exists(direct)) return direct;
  const marker = "/05_media/";
  const at = text.indexOf(marker);
  if (at >= 0) {
    const relocated = join(sheetDir, text.slice(at + 1));
    if (await exists(relocated)) return relocated;
  }
  return null;
}

/** 每镜首帧的查找顺序：分镜表内联路径 → 05_media/keyframe/<shot>_result.json。
 *  两处都没有就返回 null，由 planSequence 把该镜标成 blocked，而不是拖到提交时才发现。 */
async function resolveFirstFrame(shot, sheetDir) {
  const inline = shot?.media?.keyframe?.first_frame?.file_path;
  if (textValue(inline)) {
    const found = await relocateFrame(inline, sheetDir);
    if (found) return { path: found, source: "sheet" };
  }
  const resultPath = join(sheetDir, "05_media", "keyframe", shot.shot_id + "_result.json");
  if (await exists(resultPath)) {
    let body;
    try { body = JSON.parse(await readFile(resultPath, "utf8")); } catch { body = null; }
    for (const raw of [body?.first_frame?.file_path, body?.first_frame_image]) {
      if (!textValue(raw)) continue;
      const found = await relocateFrame(raw, sheetDir);
      if (found) return { path: found, source: "keyframe_result" };
    }
  }
  return { path: null, source: null };
}

/** 读取用户改过的视频 Prompt。工作台写的就是这个文件，节点只读。
 *  兼容两种形状：{ "S01-01": "..." } 和 { prompts: { "S01-01": "..." } }，值也可以是 { prompt: "..." }。
 *  空串等于没有覆盖（恢复自动生成），不当成"用空提示词生成"。 */
export async function readPromptOverrides(sheetDir) {
  const path = join(sheetDir, PROMPTS_NAME);
  if (!(await exists(path))) return { path: null, prompts: {} };
  let body;
  try { body = JSON.parse(await readFile(path, "utf8")); } catch {
    throw new NodeError("INVALID_PROMPTS", "视频 Prompt 覆盖文件不是合法 JSON：" + path, "source");
  }
  const table = body && typeof body === "object" && body.prompts && typeof body.prompts === "object"
    ? body.prompts : body;
  const prompts = {};
  for (const [shotId, value] of Object.entries(table ?? {})) {
    const text = typeof value === "string" ? value : value?.prompt;
    if (typeof text === "string" && text.trim()) prompts[String(shotId).trim()] = text;
  }
  return { path, prompts };
}

/** 视频模式单独保存，不改分镜；工作台与 CLI 共用这份覆盖。 */
export async function readModeOverrides(sheetDir) {
  const path = join(sheetDir, VIDEO_MODES_FILE);
  let body;
  try { body = JSON.parse(await readFile(path, "utf8")); } catch (error) {
    if (error.code === "ENOENT") return { path: null, modes: {} };
    throw new NodeError("INVALID_MODES", "无法读取视频模式设置：" + path, "source");
  }
  if (!body?.modes || typeof body.modes !== "object" || Array.isArray(body.modes)) {
    throw new NodeError("INVALID_MODES", "视频模式设置格式不正确：" + path, "source");
  }
  const modes = {};
  for (const [shotId, mode] of Object.entries(body.modes)) {
    if (mode !== "continuous" && mode !== "cut") {
      throw new NodeError("INVALID_MODES", "视频模式只能是 continuous 或 cut：" + shotId, "source");
    }
    modes[shotId] = mode;
  }
  return { path, modes };
}

/** 读取一个分镜 run，产出 planSequence 需要的输入。
 *  读取 shot_spec、参考帧及用户的 Prompt、模式、执行时长覆盖，不改原分镜。 */
export async function loadStoryboardSequence(target) {
  const sheetPath = await locateStoryboardSheet(target);
  const sheetDir = dirname(sheetPath);
  let sheet;
  try { sheet = JSON.parse(await readFile(sheetPath, "utf8")); } catch (e) {
    throw new NodeError("STORYBOARD_NOT_FOUND", "分镜表无法解析：" + e.message, "source");
  }
  const rawShots = Array.isArray(sheet?.shots) ? sheet.shots : [];
  if (rawShots.length === 0) {
    throw new NodeError("INVALID_SEQUENCE", "分镜表里没有镜头", "source", { sheet: sheetPath });
  }
  const overrides = await readPromptOverrides(sheetDir);
  const { modes } = await readModeOverrides(sheetDir);
  const { durations } = await readDurationOverrides(sheetDir);
  const warnings = [];
  const shots = [];
  for (const shot of rawShots) {
    if (!textValue(shot?.shot_id)) {
      warnings.push("分镜表里有一个镜头缺少 shot_id，已跳过");
      continue;
    }
    const shotId = shot.shot_id.trim();
    const frame = await resolveFirstFrame(shot, sheetDir);
    if (!frame.path) {
      warnings.push(shotId + "：找不到首帧文件，该镜无法生成");
    }
    if (shot.shot_spec === undefined) {
      warnings.push(shotId + "：分镜表里没有 shot_spec，该镜无法生成");
    }
    const prompt = overrides.prompts[shotId] ?? null;
    shots.push({
      shot_id: shotId,
      transition_to_next: shot.transition_to_next ?? null,
      mode_override: modes[shotId] ?? null,
      duration_override: durations[shotId] ?? null,
      shot_spec: shot.shot_spec,
      first_frame: frame.path,
      first_frame_source: frame.source,
      prompt,
      duration_seconds: shot.duration_seconds ?? null,
    });
  }
  for (const shotId of Object.keys(overrides.prompts)) {
    if (!rawShots.some(shot => textValue(shot?.shot_id) && shot.shot_id.trim() === shotId)) {
      warnings.push(shotId + "：Prompt 覆盖里有这个镜号，但分镜表里没有它");
    }
  }
  const plan = planSequence(shots);
  for (const entry of plan.shots) {
    if (entry.reason === "next_first_frame_missing") {
      warnings.push(entry.shot_id + "：下一镜 " + (plan.shots[entry.index + 1]?.shot_id ?? "") + " 没有首帧，"
        + (entry.blocked ? "无法按 continuous 生成" : "本镜降级为首帧模式"));
    }
    if (entry.blocked && entry.reason === "no_next_shot") {
      warnings.push(entry.shot_id + "：没有下一镜，无法按 continuous 生成");
    }
    if (entry.reason === "transition_unset") {
      warnings.push(entry.shot_id + "：分镜没有 transition_to_next，按切镜（首帧模式）处理");
    }
  }
  return { sheet: sheetPath, shots, plan, warnings };
}

/** 内存版：分镜表已经在内存里（工作台路径），不必落盘再读回。
 *  首帧取 shots[].media.keyframe.first_frame.file_path（attachVisualResults 写入的形状），
 *  没有内联媒体时退回 05_media/keyframe/<shot>_result.json；modes 是逐镜的手动模式覆盖。 */
export async function planFromSheet(sheet, prompts = {}, runDir = null, modes = {}, durations = {}) {
  const rawShots = Array.isArray(sheet?.shots) ? sheet.shots : [];
  if (rawShots.length === 0) throw new NodeError("INVALID_SEQUENCE", "分镜表里没有镜头", "source");
  const shots = [];
  for (const shot of rawShots) {
    if (!textValue(shot?.shot_id)) continue;
    const shotId = shot.shot_id.trim();
    let framePath = shot?.media?.keyframe?.first_frame?.file_path ?? shot?.media?.keyframe?.first_frame_image ?? null;
    if (!textValue(framePath) && runDir) {
      const found = await resolveFirstFrame(shot, runDir);
      framePath = found.path;
    }
    shots.push({
      shot_id: shotId,
      transition_to_next: shot.transition_to_next ?? null,
      mode_override: modes[shotId] ?? null,
      duration_override: durations[shotId] ?? null,
      shot_spec: shot.shot_spec,
      first_frame: textValue(framePath) ? framePath : null,
      prompt: prompts[shotId] ?? null,
      duration_seconds: shot.duration_seconds ?? null,
    });
  }
  return planSequence(shots);
}

function failureResult(e) {
  return {
    status: e instanceof NodeError ? e.status : "failed",
    video: null, task_id: null,
    error: {
      code: e instanceof NodeError ? e.code : "LOCAL_ERROR",
      message: e instanceof NodeError ? e.message : "本地处理失败",
      stage: e instanceof NodeError ? e.stage : "run",
      details: e instanceof NodeError ? e.details : null,
    },
  };
}

function blockedMessage(entry) {
  if (entry.mode_source === "override" && entry.transition_to_next === "continuous") {
    if (entry.reason === "no_next_shot") return "已选择 continuous，但没有下一镜，未提交生成";
    if (entry.reason === "next_first_frame_missing") return "已选择 continuous，但下一镜缺少首帧，未提交生成";
  }
  return "本镜缺少首帧或镜头规格，未提交生成";
}

async function continuityBlock(entry, reviewFrames) {
  if (!reviewFrames || entry.mode !== "continuous") return null;
  const pair = entry.shot_id + " → " + entry.last_frame_from_shot_id;
  let error;
  try {
    const conflicts = await reviewFrames(entry);
    if (conflicts.length === 0) return null;
    const summary = conflicts.map(({ object, location, first, last }) =>
      `${location}的${object}（首帧：${first}，尾帧：${last}）`).join("；");
    error = { code: "FRAME_CONTINUITY_CONFLICT",
      message: `${pair} 的首尾帧存在物件冲突：${summary}。请修正冲突首帧后重试`,
      details: { next_shot_id: entry.last_frame_from_shot_id, conflicts } };
  } catch (cause) {
    error = { code: "FRAME_CONTINUITY_REVIEW_FAILED",
      message: `${pair} 的首尾帧检查未完成：${cause.message}`,
      details: { next_shot_id: entry.last_frame_from_shot_id } };
  }
  return { status: "blocked", video: null, task_id: null, error: { ...error, stage: "frame_continuity" } };
}

/** 并行模式：各镜独立检查并提交（拿到 task_id 就算交出去，不再等上一镜出片），
 *  再让每个远端任务各自轮询，谁先完成谁先下载落盘。
 *  单镜提交失败或生成失败只影响自己，其余镜头照常跑。
 *  dry-run 不提交，退回 runSequence（准备阶段本来就快）。 */
export async function runSequenceParallel({ plan, dryRun = false, makeNode, reviewFrames, savePreparedRequest = null, onShot = async () => {} }) {
  if (dryRun) {
    return runSequence({
      plan, dryRun: true, concurrency: Math.max(1, plan.shots.length), makeNode, savePreparedRequest, onShot,
    });
  }
  const results = new Array(plan.shots.length);
  const settle = async (index, entry, result) => {
    results[index] = {
      shot_id: entry.shot_id, mode: entry.mode,
      status: result.status, video: result.video ?? null, task_id: result.task_id ?? null,
      error: result.error ?? null,
    };
    await onShot({ phase: "done", entry, result: results[index] });
  };
  // 阶段一：各镜独立检查并提交。
  const polls = [];
  await Promise.all(plan.shots.map(async (entry, index) => {
    if (entry.blocked || entry.input === null) {
      await settle(index, entry, {
        status: "blocked", video: null, task_id: null,
        error: { code: "SHOT_NOT_GENERATABLE", message: blockedMessage(entry), stage: "plan", details: null },
      });
      return;
    }
    const blocked = await continuityBlock(entry, reviewFrames);
    if (blocked) {
      await settle(index, entry, blocked);
      return;
    }
    await onShot({ phase: "start", entry, index });
    let node;
    try {
      ({ node } = await makeNode(entry, index));
    } catch (e) {
      await settle(index, entry, failureResult(e));
      return;
    }
    // 只有 run() 的实现（测试注入的假节点）没法两段式，退化为"自己提交自己等"。
    if (typeof node.submit !== "function") {
      let result;
      try { result = await node.run(entry.input); } catch (e) { result = failureResult(e); }
      await settle(index, entry, result);
      return;
    }
    let submitted;
    try { submitted = await node.submit(entry.input); } catch (e) { submitted = failureResult(e); }
    if (submitted.status !== "submitted") {
      await settle(index, entry, submitted);
      return;
    }
    polls.push({ index, entry, node, taskId: submitted.task_id });
  }));
  // 阶段二：每个任务各自轮询，先好的先下载，互不阻塞。
  await Promise.all(polls.map(async ({ index, entry, node, taskId }) => {
    let result;
    try { result = await node.resume(taskId); } catch (e) { result = failureResult(e); }
    await settle(index, entry, { ...result, task_id: result.task_id ?? taskId });
  }));
  return { ...summarize(results, { dryRun: false }), shots: results };
}

/** 逐镜执行。makeNode(entry, index) 返回 { node }，node 只需有 run(input, {dryRun})。
 *  这样序列执行不需要知道任何网络或文件细节，离线测试可以注入假节点。
 *  dry-run 的完整请求含 Base64 图片，不能进序列结果：交给 savePreparedRequest 落盘，结果里只留路径。 */
export async function runSequence({ plan, dryRun = false, concurrency = 1, makeNode, savePreparedRequest = null, onShot = async () => {} }) {
  const total = plan.shots.length;
  const results = new Array(total);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, total));
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < total) {
      const index = cursor;
      cursor += 1;
      const entry = plan.shots[index];
      if (entry.blocked || entry.input === null) {
        results[index] = {
          shot_id: entry.shot_id, mode: entry.mode, status: "blocked",
          video: null, task_id: null,
          error: { code: "SHOT_NOT_GENERATABLE", message: blockedMessage(entry), stage: "plan", details: null },
        };
        await onShot({ phase: "done", entry, result: results[index] });
        continue;
      }
      await onShot({ phase: "start", entry, index });
      let result;
      try {
        const { node } = await makeNode(entry, index);
        result = await node.run(entry.input, { dryRun });
      } catch (e) {
        result = {
          status: e instanceof NodeError ? e.status : "failed",
          video: null, task_id: null,
          error: {
            code: e instanceof NodeError ? e.code : "LOCAL_ERROR",
            message: e instanceof NodeError ? e.message : "本地处理失败",
            stage: e instanceof NodeError ? e.stage : "run",
            details: e instanceof NodeError ? e.details : null,
          },
        };
      }
      results[index] = {
        shot_id: entry.shot_id, mode: entry.mode,
        status: result.status, video: result.video ?? null, task_id: result.task_id ?? null,
        error: result.error ?? null,
        ...(result.status === "prepared" && typeof savePreparedRequest === "function"
          ? { request_file: await savePreparedRequest(entry, result.request) }
          : {}),
      };
      await onShot({ phase: "done", entry, result: results[index] });
    }
  });
  await Promise.all(workers);
  return { ...summarize(results, { dryRun }), shots: results };
}

function summarize(results, { dryRun }) {
  const count = status => results.filter(result => result.status === status).length;
  const summary = {
    total: results.length,
    succeeded: count("succeeded"),
    prepared: count("prepared"),
    failed: count("failed"),
    pending: count("pending"),
    unknown: count("unknown"),
    blocked: count("blocked"),
  };
  let status;
  if (results.length === 0) status = "failed";
  else if (dryRun) status = summary.failed ? "partial" : "prepared";
  else if (summary.succeeded === results.length) status = "succeeded";
  else if (summary.succeeded > 0) status = "partial";
  else status = "failed";
  return { status, summary };
}
