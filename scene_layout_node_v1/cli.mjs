#!/usr/bin/env node
/**
 * 场景布局节点 CLI
 *
 *   node cli.mjs                     读取 input.example.json
 *   node cli.mjs 我的输入.json        输出到标准输出
 *   node cli.mjs 我的输入.json 输出.json
 */
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveSceneLayout } from './node.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));

function usage() {
  console.log(`用法:
  node cli.mjs [输入.json] [输出.json] [--force]

不传输入时读取 ${resolve(here, 'input.example.json')}
传一个参数时结果打印到标准输出。
输出文件已存在时不会覆盖，除非加 --force。`);
}

const args = process.argv.slice(2).filter(a => a !== '--force');
const force = process.argv.includes('--force');
if (args.includes('-h') || args.includes('--help')) { usage(); process.exit(0); }

const inputPath = resolve(args[0] || resolve(here, 'input.example.json'));
const outputPath = args[1] ? resolve(args[1]) : null;

let input;
try {
  input = JSON.parse(await readFile(inputPath, 'utf8'));
} catch (error) {
  console.error(`读取输入失败：${error.message}`);
  process.exit(1);
}

const result = deriveSceneLayout(input);
const text = JSON.stringify(result, null, 2) + '\n';

if (!outputPath) {
  process.stdout.write(text);
} else {
  if (existsSync(outputPath) && !force) {
    console.error(`输出文件已存在，未覆盖：${outputPath}\n如确认覆盖请加 --force`);
    process.exit(1);
  }
  await writeFile(outputPath, text);
  console.error(`已写入 ${outputPath}`);
}

if (result.status !== 'ready') {
  console.error(`status: ${result.status}`);
  for (const message of result.errors) console.error(`  错误：${message}`);
  process.exitCode = 1;
} else {
  const seats = result.locations.reduce((n, l) => n + l.seats.length, 0);
  console.error(`status: ready，地点 ${result.locations.length} 个，座位 ${seats} 个`);
  for (const message of result.warnings) console.error(`  提示：${message}`);
}
