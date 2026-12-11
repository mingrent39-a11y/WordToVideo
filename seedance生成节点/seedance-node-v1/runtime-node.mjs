import { readFile, writeFile, appendFile, mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { NodeError, requestUrl } from "./core.mjs";
const execFile = promisify(execFileCallback);

const httpsUrl = value => requestUrl(value, false);
function mimeOf(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  throw new Error("v1 支持 PNG、JPEG、WebP 图片");
}
async function readResponseBytes(response, limit) {
  if (!response.ok || !response.body) throw new Error("下载响应不成功");
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel();
    throw new Error("文件超过大小限制");
  }
  const parts = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error("文件超过大小限制");
      parts.push(Buffer.from(value));
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts);
}
/** The same timeout covers response headers AND response body reading.
 * JSON 与视频字节流分开处理：中转网关完成时直接回 video/*，当成文本读会把字节读坏。
 */
export async function httpTransport(url, options) {
  const response = await fetch(requestUrl(url, options.allow_http === true), {
    method: options.method, headers: options.headers, body: options.body,
    redirect: "error", signal: AbortSignal.timeout(Math.ceil(options.timeout_ms))
  });
  const contentType = response.headers.get("content-type") || "";
  const limit = options.max_bytes ?? 500000000;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error("响应体超过大小限制");
  }
  if (!contentType || contentType.toLowerCase().includes("json")) {
    const raw = await response.text();
    let body = null;
    // Treat non-JSON error bodies as HTTP errors, not successful responses.
    try { body = JSON.parse(raw); } catch {}
    return { status: response.status, body, contentType, bytes: null };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > limit) throw new Error("响应体超过大小限制");
  let body = null;
  // 有些网关把 JSON 错误体标成 text/plain；小体积时仍尝试解析出错误信息。
  if (bytes.length <= 1024 * 1024) {
    try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch {}
  }
  return { status: response.status, body, contentType, bytes };
}

export class LocalRuntime {
  constructor({ outputDir, inputDir, config = {} }) {
    this.outputDir = resolve(outputDir);
    this.inputDir = resolve(inputDir);
    this.config = config;
    this.journalPath = join(this.outputDir, "events.jsonl");
  }
  now() { return performance.now(); }
  sleep(ms) { return new Promise(resolveSleep => setTimeout(resolveSleep, ms)); }
  async init() {
    await mkdir(this.outputDir, { recursive: true });
    // Fail early before creating any billable generation task.
    for (const binary of [this.config.ffprobe_path ?? "ffprobe", this.config.ffmpeg_path ?? "ffmpeg"]) {
      try { await execFile(binary, ["-version"], { timeout: 10000, maxBuffer: 1024 * 1024 }); }
      catch { throw new NodeError("MISSING_MEDIA_TOOL", "运行前需要可执行的 ffprobe 和 ffmpeg", "prepare"); }
    }
    await this.record({ event: "initialized" });
  }
  async record(event) {
    await appendFile(this.journalPath, JSON.stringify({ timestamp: new Date().toISOString(), ...event }) + "\n",
      { encoding: "utf8", mode: 0o600 });
  }
  async probeAndDecode(file, { image = false } = {}) {
    const { stdout } = await execFile(this.config.ffprobe_path ?? "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", file],
      { timeout: 60000, maxBuffer: 1024 * 1024 });
    const metadata = JSON.parse(stdout);
    const video = metadata.streams?.find(s => s.codec_type === "video" && s.width > 0 && s.height > 0);
    if (!video) throw new Error("缺少有效画面流");
    if (!image && !(Number(metadata.format?.duration) > 0)) throw new Error("视频没有有效时长");
    const args = ["-nostdin", "-v", "error", "-xerror", "-i", file, "-map", "0:v:0"];
    if (image) args.push("-frames:v", "1");
    args.push("-f", "null", "-");
    await execFile(this.config.ffmpeg_path ?? "ffmpeg", args, { timeout: 120000, maxBuffer: 1024 * 1024 });
    return { width: video.width, height: video.height, duration_seconds: Number(metadata.format?.duration) || null };
  }
  async prepareFrames(frames) {
    const dir = await mkdtemp(join(tmpdir(), "seedance-frames-"));
    const prepared = {};
    const roles = frames.last_frame !== undefined && frames.last_frame !== null
      ? ["first_frame", "last_frame"]
      : ["first_frame"];
    try {
      for (const role of roles) {
        const ref = frames[role];
        let bytes;
        const maxBytes = this.config.max_image_bytes ?? 29999999;
        if (/^https:\/\//i.test(ref)) {
          const response = await fetch(httpsUrl(ref), {
            redirect: "error", signal: AbortSignal.timeout(this.config.download_timeout_ms ?? 120000)
          });
          bytes = await readResponseBytes(response, maxBytes);
        } else if (/^data:/i.test(ref)) {
          const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(ref);
          if (!match || match[2].length > Math.ceil(maxBytes / 3) * 4) throw new Error("无效或过大的图片 data URL");
          bytes = Buffer.from(match[2], "base64");
          if (bytes.toString("base64") !== match[2]) throw new Error("图片 Base64 编码无效");
        } else {
          if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) throw new Error("v1 图片输入只支持本地路径、HTTPS 或 data URL");
          // Relative paths are resolved against the input JSON, not the process cwd.
          const file = resolve(this.inputDir, ref);
          const handle = await open(file, "r");
          try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) throw new Error("图片文件不可用或过大");
            bytes = await handle.readFile();
          } finally { await handle.close(); }
        }
        if (bytes.length === 0 || bytes.length > maxBytes) throw new Error("图片为空或过大");
        const mime = mimeOf(bytes);
        const file = join(dir, role + "." + mime.split("/")[1]);
        await writeFile(file, bytes, { mode: 0o600 });
        const info = await this.probeAndDecode(file, { image: true });
        // Limits belong to the selected provider profile; no action content is judged.
        for (const [key, value] of [["width", info.width], ["height", info.height]]) {
          if (this.config.min_image_dimension && value < this.config.min_image_dimension) throw new Error(key + " 小于配置限制");
          if (this.config.max_image_dimension && value > this.config.max_image_dimension) throw new Error(key + " 大于配置限制");
        }
        const ratio = info.width / info.height;
        if (this.config.min_image_ratio && ratio < this.config.min_image_ratio) throw new Error("图片宽高比小于配置限制");
        if (this.config.max_image_ratio && ratio > this.config.max_image_ratio) throw new Error("图片宽高比大于配置限制");
        await this.record({ event: "frame_checked", role, mime, bytes: bytes.length,
          width: info.width, height: info.height, sha256: createHash("sha256").update(bytes).digest("hex") });
        prepared[role] = "data:" + mime + ";base64," + bytes.toString("base64");
      }
      return prepared;
    } catch (e) {
      throw new NodeError("INVALID_FRAME_RESOURCE", "首尾帧读取、格式或解码校验失败：" + e.message, "prepare_frames");
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  /** 只有能解码的视频才会被改名成交付文件；下载流和内联字节共用这段写入逻辑。 */
  async writeVideoFile(chunks, taskId, limit) {
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100) || "task";
    const finalPath = join(this.outputDir, safeId + "-" + randomUUID() + ".mp4");
    const partialPath = finalPath + ".part";
    let handle;
    try {
      handle = await open(partialPath, "wx", 0o600);
      let size = 0;
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > limit) throw new Error("视频过大");
        await handle.writeFile(chunk);
      }
      if (size === 0) throw new Error("下载结果为空");
      await handle.sync();
      await handle.close();
      handle = null;
      await this.probeAndDecode(partialPath);
      // File becomes a delivered artifact only after decoding succeeds.
      await rename(partialPath, finalPath);
      return this.config.transcode_delivery ? await this.transcodeDelivery(finalPath) : finalPath;
    } catch (e) {
      if (handle) await handle.close().catch(() => {});
      await rm(partialPath, { force: true }).catch(() => {});
      throw e;
    }
  }
  /** 转码交付：API 出的规格与最终交付规格常常不同（720p/30 → 1080p/24）。
   *  这是纯本地 ffmpeg 处理，不产生模型费用；失败时保留原片并抛错，由 resume 重试。 */
  async transcodeDelivery(sourcePath) {
    const match = /^(\d+)x(\d+)$/.exec(String(this.config.delivery_pixel_resolution ?? "1920x1080").trim());
    if (!match) throw new Error("delivery_pixel_resolution 必须是 宽x高，例如 1920x1080");
    const [width, height] = [Number(match[1]), Number(match[2])];
    const fps = Number(this.config.delivery_fps);
    if (!Number.isInteger(fps) || fps <= 0 || fps > 120) throw new Error("delivery_fps 必须是 1–120 的整数");
    const target = sourcePath.replace(/\.mp4$/i, "") + "-delivery.mp4";
    const filters = [
      `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
      "setsar=1",
    ].join(",");
    await execFile(this.config.ffmpeg_path ?? "ffmpeg", [
      "-nostdin", "-y", "-v", "error", "-i", sourcePath,
      "-vf", filters, "-r", String(fps),
      "-c:v", "libx264", "-preset", "medium", "-crf", "20",
      "-c:a", "aac", "-b:a", "128k",
      target,
    ], { timeout: Math.max(120000, fps * 30000), maxBuffer: 1024 * 1024 });
    const info = await this.probeAndDecode(target);
    await this.record({ event: "transcoded", source: sourcePath, delivery: target,
      width: info.width, height: info.height, fps });
    return target;
  }
  async saveVideo(url, taskId) {
    const limit = this.config.max_video_bytes ?? 500000000;
    const response = await fetch(requestUrl(url, this.config.allow_http === true), {
      redirect: "error", signal: AbortSignal.timeout(this.config.download_timeout_ms ?? 120000)
    });
    if (!response.ok || !response.body) throw new Error("视频下载失败");
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body.cancel();
      throw new Error("视频过大");
    }
    return await this.writeVideoFile(response.body, taskId, limit);
  }
  /** 中转网关在完成态直接回字节（Uint8Array）或 base64 字符串，没有可下载的 URL。 */
  async saveVideoBytes(source, taskId) {
    const limit = this.config.max_video_bytes ?? 500000000;
    let bytes;
    if (typeof source === "string") {
      const text = /^data:/i.test(source) ? source.slice(source.indexOf(",") + 1) : source.trim();
      if (!text) throw new Error("视频字节为空");
      bytes = Buffer.from(text, "base64");
      if (bytes.length === 0) throw new Error("视频 Base64 解码为空");
    } else if (source instanceof Uint8Array) {
      bytes = source;
    } else if (source instanceof ArrayBuffer) {
      bytes = new Uint8Array(source);
    } else {
      throw new Error("视频字节类型不支持");
    }
    if (bytes.length > limit) throw new Error("视频过大");
    return await this.writeVideoFile([bytes], taskId, limit);
  }
}
