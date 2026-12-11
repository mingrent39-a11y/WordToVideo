#!/usr/bin/env node
import "../../shared/project-env.mjs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import { validateInput, buildRequest, createClient, configFromEnv, SeedanceNode, NodeError, filterPlan } from "./core.mjs";
import { LocalRuntime, httpTransport } from "./runtime-node.mjs";
import { loadStoryboardSequence, runSequenceParallel } from "./sequence.mjs";

const usage = [
  "node cli.mjs validate INPUT.json",
  "node cli.mjs preview INPUT.json CONFIG.json",
  "node cli.mjs dry-run INPUT.json CONFIG.json",
  "node cli.mjs run INPUT.json CONFIG.json",
  "node cli.mjs resume TASK_ID CONFIG.json",
  "node cli.mjs sequence-plan STORYBOARD_RUN",
  "node cli.mjs sequence-dry-run STORYBOARD_RUN CONFIG.json [--shots S01-01,S01-02]",
  "node cli.mjs sequence-run STORYBOARD_RUN CONFIG.json [--shots S01-01,S01-02]",
  "",
  "validate: 只检查数据；preview: 展示文本和参数，尚未准备图片，不可直接提交。",
  "dry-run: 读取并检查图片、组装完整请求，不创建生成任务。",
  "run: 真正提交一次生成任务，可能产生模型费用。",
  "resume: 只查询已有任务并下载，不重新提交。",
  "sequence-plan: 从分镜 run 推导每镜用首帧模式还是首尾帧模式，不读图、不提交。",
  "sequence-dry-run / sequence-run: 按同一份编排逐镜执行；--shots 只跑指定镜号。",
  "sequence-run 的 continuous 镜头使用首帧节点的视觉模型核对首尾帧，通过后才提交。",
  "Seedance 密钥从 SEEDANCE_API_KEY 环境变量读取。"
].join("\n");

const sequenceCommands = ["sequence-plan", "sequence-dry-run", "sequence-run"];
const [command, value, configArg, ...rest] = process.argv.slice(2);

function option(names) {
  const args = [configArg, ...rest].filter(item => item !== undefined);
  for (let i = 0; i < args.length; i += 1) {
    for (const name of names) {
      if (args[i] === name && args[i + 1] !== undefined) return args[i + 1];
      if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
    }
  }
  return undefined;
}


async function readJson(path) { return JSON.parse(await readFile(resolve(path), "utf8")); }

function parseShotFilter(raw) {
  if (!raw) return null;
  const ids = String(raw).split(",").map(item => item.trim()).filter(Boolean);
  return ids.length > 0 ? ids : null;
}

/** 序列命令：分镜 run → 编排 → 逐镜执行。产物按镜分目录，序列级另有 plan.json / result.json / events.jsonl。 */
async function runSequenceCommand({ dryRun, loadConfig }) {
  const source = await loadStoryboardSequence(value);
  const filter = parseShotFilter(option(["--shots", "-s"]));
  let plan = source.plan;
  if (filter) {
    // 先按整条序列编排、再筛镜号：先筛会把"下一镜"筛掉，continuous 会被降级成首帧模式。
    const selected = filterPlan(source.plan, filter);
    if (selected.unknown.length > 0) {
      throw new NodeError("UNKNOWN_SHOT", "分镜里没有这些镜号：" + selected.unknown.join("、"), "plan");
    }
    plan = selected;
  }
  const header = {
    source: source.sheet,
    mode: command === "sequence-plan" ? "plan" : dryRun ? "dry_run" : "run",
    summary: plan.summary,
    warnings: source.warnings,
    shots: plan.shots.map(entry => ({
      shot_id: entry.shot_id, mode: entry.mode, reason: entry.reason,
      transition_to_next: entry.transition_to_next,
      first_frame: entry.first_frame, last_frame: entry.last_frame,
      last_frame_from_shot_id: entry.last_frame_from_shot_id, blocked: entry.blocked,
      prompt_source: entry.prompt_source,
      ...(entry.prompt ? { prompt_chars: entry.prompt.length } : {}),
    })),
  };
  if (command === "sequence-plan") {
    // 只读分镜表和首帧是否存在：不读图片内容、不读配置、不提交。
    console.log(JSON.stringify(header, null, 2));
    process.exitCode = plan.summary.blocked > 0 ? 1 : 0;
    return;
  }

  const config = await loadConfig();
  if (!config.api_key) throw new Error("缺少 SEEDANCE_API_KEY 环境变量");
  if (!config.tasks_url || config.tasks_url.includes("REPLACE_")) throw new Error("请填写真实任务接口完整地址");
  if (!dryRun && (!config.model || config.model.includes("REPLACE_"))) throw new Error("请填写真实模型 ID");
  if (!dryRun && config.protocol === "newapi_video" && !config.status_url) {
    throw new Error("newapi_video 协议缺少 SEEDANCE_STATUS_ENDPOINT_TEMPLATE，无法查询任务");
  }

  const root = resolve(dirname(resolve(configArg)), config.output_dir ?? "./runs");
  const sequenceDir = join(root, new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID() + "-seq");
  await mkdir(sequenceDir, { recursive: true });
  const headRuntime = new LocalRuntime({ outputDir: sequenceDir, inputDir: dirname(source.sheet), config });
  await headRuntime.init();
  await headRuntime.record({ event: "sequence_planned", source: header.source, mode: header.mode,
    summary: header.summary, warnings: header.warnings, shots: header.shots });
  const planPath = join(sequenceDir, "plan.json");
  await writeFile(planPath, JSON.stringify(header, null, 2), { mode: 0o600 });

  const transport = async (url, options) => {
    if (options.body && Buffer.byteLength(options.body, "utf8") > (config.max_request_bytes ?? 64000000)) {
      throw new NodeError("REQUEST_TOO_LARGE", "Base64 请求体过大，请减小图片文件或接入图片托管适配器", "build");
    }
    return httpTransport(url, options);
  };
  const shotDirFor = entry => join(sequenceDir, "shots", entry.shot_id.replace(/[^a-zA-Z0-9_-]/g, "_"));
  const makeNode = async entry => {
    const outputDir = shotDirFor(entry);
    const runtime = new LocalRuntime({ outputDir, inputDir: dirname(source.sheet), config });
    await runtime.init();
    return { node: new SeedanceNode(config, createClient(config, transport), runtime) };
  };
  // dry-run 的完整请求含 Base64 图片：按镜落盘，序列结果里只留路径，不打印到终端。
  const savePreparedRequest = async (entry, request) => {
    const path = join(shotDirFor(entry), "request.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(request, null, 2), { mode: 0o600 });
    return path;
  };

  let reviewFrames;
  if (!dryRun && plan.summary.continuous) {
    const { createKeyframeConfig } = await import("../../storyboard_workflow_v1/gateway.mjs");
    const { reviewContinuousFrames } = await import("../../keyframe_node_v1/node.mjs");
    reviewFrames = entry => reviewContinuousFrames(entry, { ...createKeyframeConfig(), inputDir: dirname(source.sheet) });
  }
  const result = await runSequenceParallel({
    plan, dryRun,
    makeNode, reviewFrames, savePreparedRequest,
    onShot: async ({ phase, entry, result: shotResult }) => {
      const line = phase === "start"
        ? { event: "shot_started", shot_id: entry.shot_id, mode: entry.mode }
        : {
            event: "shot_finished", shot_id: entry.shot_id, mode: entry.mode,
            status: shotResult.status, task_id: shotResult.task_id ?? null,
            video_file_path: shotResult.video?.file_path ?? null,
            error: shotResult.error ?? null,
          };
      await headRuntime.record(line).catch(() => {});
      // 进度走 stderr：长序列可以边跑边看，stdout 只留最终 JSON。
      console.error(JSON.stringify(line));
    },
  });

  const output = { ...result, source: source.sheet, mode: header.mode, warnings: source.warnings, plan_file: planPath, record_dir: sequenceDir };
  try {
    await writeFile(join(sequenceDir, "result.json"), JSON.stringify(output, null, 2), { mode: 0o600 });
  } catch {
    output.record_warning = "结果文件写入失败，请保留本次输出中的任务 ID";
  }
  console.log(JSON.stringify(output, null, 2));
  if (dryRun) process.exitCode = result.status === "prepared" ? 0 : 1;
  else process.exitCode = result.status === "succeeded" ? 0 : result.summary.pending > 0 ? 3 : 1;
}

async function main() {
  if (!command || !value || (command !== "validate" && command !== "sequence-plan" && !configArg)) {
    console.log(usage);
    process.exitCode = 2;
    return;
  }
  const loadConfig = async () => {
    const fileConfig = await readJson(configArg);
    if (Object.hasOwn(fileConfig, "api_key")) throw new Error("请从环境变量提供密钥，不要写入配置文件");
    return configFromEnv(process.env, fileConfig);
  };
  if (sequenceCommands.includes(command)) {
    await runSequenceCommand({ dryRun: command === "sequence-dry-run", loadConfig });
    return;
  }
  const input = command === "resume" ? null : await readJson(value);
  if (command === "validate") {
    const result = validateInput(input);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.valid ? 0 : 1;
    return;
  }
  // .env 的 SEEDANCE_* 覆盖文件配置；映射规则（秒→毫秒、provider→protocol）都在 configFromEnv 里。
  const config = await loadConfig();
  if (command === "preview") {
    const hasLast = input?.reference_frames?.last_frame !== undefined && input?.reference_frames?.last_frame !== null;
    const previewFrames = hasLast
      ? { first_frame: "[首帧将在资源检查后填入]", last_frame: "[尾帧将在资源检查后填入]" }
      : { first_frame: "[首帧将在资源检查后填入]" };
    const request = buildRequest(input, config, previewFrames);
    console.log(JSON.stringify({ status: "preview_only", resources_checked: false, request }, null, 2));
    return;
  }
  if (["run", "resume"].includes(command) && !config.api_key) throw new Error("缺少 SEEDANCE_API_KEY 环境变量");
  if (!config.tasks_url || config.tasks_url.includes("REPLACE_")) throw new Error("请填写真实任务接口完整地址");
  if (command === "run" && (!config.model || config.model.includes("REPLACE_"))) throw new Error("请填写真实模型 ID");
  // 任务提交后才会用到 status_url；在这里先拦住，避免"交了钱才发现查不了"。
  if (["run", "resume"].includes(command) && config.protocol === "newapi_video" && !config.status_url) {
    throw new Error("newapi_video 协议缺少 SEEDANCE_STATUS_ENDPOINT_TEMPLATE，无法查询任务");
  }
  const root = resolve(dirname(resolve(configArg)), config.output_dir ?? "./runs");
  const outputDir = join(root, new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID());
  await mkdir(outputDir, { recursive: true });
  const runtime = new LocalRuntime({ outputDir, inputDir: input ? dirname(resolve(value)) : dirname(resolve(configArg)), config });
  await runtime.init();
  const transport = async (url, options) => {
    if (options.body && Buffer.byteLength(options.body, "utf8") > (config.max_request_bytes ?? 64000000)) {
      throw new NodeError("REQUEST_TOO_LARGE", "Base64 请求体过大，请减小图片文件或接入图片托管适配器", "build");
    }
    return httpTransport(url, options);
  };
  const node = new SeedanceNode(config, createClient(config, transport), runtime);
  let result;
  if (command === "resume") {
    result = await node.resume(value);
  } else {
    result = await node.run(input, { dryRun: command === "dry-run" });
  }
  if (result.status === "prepared") {
    const requestPath = join(outputDir, "request.json");
    await writeFile(requestPath, JSON.stringify(result.request, null, 2), { mode: 0o600 });
    result = { status: "prepared", request_file: requestPath, task_id: null, submitted: false };
  }
  try {
    await writeFile(join(outputDir, "result.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
  } catch {
    // Never lose a known task ID because writing the local receipt failed.
    result = { ...result, record_warning: "结果文件写入失败，请保留本次输出中的任务 ID" };
  }
  console.log(JSON.stringify({ ...result, record_dir: outputDir }, null, 2));
  process.exitCode = ["succeeded", "prepared"].includes(result.status) ? 0 : result.status === "pending" ? 3 : result.status === "unknown" ? 4 : 1;
}
main().catch(e => {
  console.error(JSON.stringify({
    status: "failed", video: null, task_id: null,
    error: { code: e.code ?? "CLI_ERROR", message: e.message, stage: e.stage ?? "prepare" }
  }, null, 2));
  process.exitCode = 1;
});
