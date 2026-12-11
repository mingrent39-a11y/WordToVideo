import { execFile } from 'node:child_process';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const SLOT_COORDS = {
  top_left: { col: 0, row: 0 },
  top_right: { col: 1, row: 0 },
  bottom_left: { col: 0, row: 1 },
  bottom_right: { col: 1, row: 1 },
};

export const DEFAULT_GRID_TRIM_RATIO = 0.016;

export async function probeImageDimensions(imagePath) {
  const { stdout } = await exec('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'json',
    resolve(imagePath),
  ], { timeout: 15_000 });
  const parsed = JSON.parse(stdout);
  const stream = parsed?.streams?.[0];
  if (!Number.isInteger(stream?.width) || !Number.isInteger(stream?.height) || stream.width < 4 || stream.height < 4) {
    throw new Error(`无法读取有效图片尺寸：${imagePath}`);
  }
  return { width: stream.width, height: stream.height };
}

/**
 * 计算 2x2 四宫格每格裁切矩形（默认每边向内微缩 1.6%，将约 8px 窄纯白分隔条彻底切净）。
 */
export function computeGridCropBoxes(width, height, trimRatio = DEFAULT_GRID_TRIM_RATIO) {
  if (!Number.isFinite(trimRatio) || trimRatio < 0 || trimRatio >= 0.2) {
    throw new Error('trimRatio 必须在 [0, 0.2) 范围内');
  }
  const cellW = Math.floor(width / 2);
  const cellH = Math.floor(height / 2);
  const padX = Math.floor(cellW * trimRatio);
  const padY = Math.floor(cellH * trimRatio);
  const cropW = Math.max(2, cellW - padX * 2);
  const cropH = Math.max(2, cellH - padY * 2);

  const boxes = {};
  for (const [slot, { col, row }] of Object.entries(SLOT_COORDS)) {
    boxes[slot] = {
      x: col * cellW + padX,
      y: row * cellH + padY,
      w: cropW,
      h: cropH,
    };
  }
  return { source: { width, height }, cell: { width: cellW, height: cellH }, pad: { x: padX, y: padY }, boxes };
}

/**
 * 将 2x2 四宫格图片按 slotLayout 裁切为 4 张独立 PNG（按 direction 命名：front/back/left/right）。
 */
export async function cropFourGridImage(
  gridImagePath,
  outputDir,
  slotLayout,
  { trimRatio = DEFAULT_GRID_TRIM_RATIO } = {},
) {
  const srcPath = resolve(gridImagePath);
  const outDir = resolve(outputDir);
  await mkdir(outDir, { recursive: true });

  const { width, height } = await probeImageDimensions(srcPath);
  const geometry = computeGridCropBoxes(width, height, trimRatio);
  const outputs = [];

  for (const entry of slotLayout) {
    const box = geometry.boxes[entry.slot];
    if (!box) throw new Error(`无效格位名称：${entry.slot}`);
    const finalPath = join(outDir, `${entry.direction}.png`);
    const tmpPath = join(outDir, `.${entry.direction}.${process.pid}.${Date.now()}.tmp.png`);
    try {
      await exec('ffmpeg', [
        '-nostdin', '-v', 'error', '-y',
        '-i', srcPath,
        '-vf', `crop=${box.w}:${box.h}:${box.x}:${box.y}`,
        '-frames:v', '1',
        tmpPath,
      ], { timeout: 30_000 });
      await rename(tmpPath, finalPath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw new Error(`裁切 ${entry.slot}（${entry.direction}）失败：${error.message}`, { cause: error });
    }
    outputs.push({
      slot: entry.slot,
      label: entry.label,
      direction: entry.direction,
      file_path: finalPath,
      width: box.w,
      height: box.h,
      crop_box: box,
    });
  }

  return {
    source_image: srcPath,
    source_size: geometry.source,
    trim_ratio: trimRatio,
    crops: outputs,
  };
}
