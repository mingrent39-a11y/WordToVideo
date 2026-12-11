import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildFinalBundle, createSession, runTurn } from './node.mjs';
import { createGatewayModels } from './gateway.mjs';

const port = Number(process.env.OUTLINE_PORT || 3789);
const host = '127.0.0.1';
const runRoot = resolve(process.env.OUTLINE_RUN_DIR || join(process.cwd(), `web-run-${Date.now()}`));

const [uiHtml, exampleInputRaw] = await Promise.all([
  readFile(new URL('./ui/index.html', import.meta.url), 'utf8'),
  readFile(new URL('./input.example.json', import.meta.url), 'utf8'),
]);
const exampleInput = JSON.parse(exampleInputRaw);

const sessions = new Map();

async function saveJson(filePath, value) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(tmpPath, filePath);
}

async function readBodyJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('请求体过大（超过 1MB）');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function persistTurn(session, turnResult) {
  const dir = join(runRoot, session.session_id);
  await mkdir(join(dir, 'turns'), { recursive: true });
  await saveJson(join(dir, 'turns', String(turnResult.turn_number).padStart(3, '0') + '.json'), turnResult);
  await saveJson(join(dir, 'session.json'), session);
  if (turnResult.stage === 'confirmed') {
    const bundle = buildFinalBundle(session);
    await saveJson(join(dir, 'outline.json'), bundle);
    await saveJson(join(dir, 'script_input.json'), bundle.script_input);
    await saveJson(join(dir, 'art_input.json'), bundle.art_input);
    await saveJson(join(dir, 'direction_spec.json'), bundle.direction_spec);
  }
  return dir;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${host}:${port}`);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(uiHtml);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/example') {
      sendJson(res, 200, exampleInput);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      const configured = Boolean(
        (process.env.OUTLINE_API_KEY || process.env.SCRIPT_API_KEY)
          && (process.env.OUTLINE_MODEL || process.env.SCRIPT_MODEL || process.env.OUTLINE_UPDATER_MODEL),
      );
      sendJson(res, 200, { ok: true, configured, run_dir: runRoot });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/session/start') {
      const body = await readBodyJson(req);
      const models = createGatewayModels();
      const session = createSession({ source_text: body.source_text || '' });
      const result = await runTurn(
        session,
        { source_text: body.source_text, user_text: body.initial_user_text || '' },
        models,
      );
      sessions.set(result.session.session_id, result.session);
      const savedDir = await persistTurn(result.session, result);
      sendJson(res, 200, { ...result, saved_dir: savedDir });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/session/turn') {
      const body = await readBodyJson(req);
      const current = sessions.get(body.session_id) || body.session;
      if (!current) {
        sendJson(res, 404, { error: '找不到对应会话，请重新开始' });
        return;
      }
      const models = createGatewayModels();
      const result = await runTurn(current, body.turn_input, models);
      sessions.set(result.session.session_id, result.session);
      const savedDir = await persistTurn(result.session, result);
      sendJson(res, 200, { ...result, saved_dir: savedDir });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/session/export') {
      const body = await readBodyJson(req);
      const current = sessions.get(body.session_id) || body.session;
      if (!current?.draft_outline) {
        sendJson(res, 400, { error: '当前会话尚无大纲可导出' });
        return;
      }
      const bundle = buildFinalBundle(current);
      const dir = join(runRoot, current.session_id);
      await mkdir(dir, { recursive: true });
      await saveJson(join(dir, 'outline.json'), bundle);
      await saveJson(join(dir, 'script_input.json'), bundle.script_input);
      await saveJson(join(dir, 'art_input.json'), bundle.art_input);
      await saveJson(join(dir, 'direction_spec.json'), bundle.direction_spec);
      sendJson(res, 200, { ...bundle, saved_dir: dir });
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (error) {
    sendJson(res, 500, { error: error.message || '服务器内部错误' });
  }
});

// 启动时提前检查网关配置并提示
try {
  const models = createGatewayModels();
  console.log(`模型配置就绪：Step 1 = ${models.updaterModel.model}，Step 2 = ${models.guideModel.model}`);
} catch (error) {
  console.warn('提示：' + error.message);
}

server.listen(port, host, () => {
  console.log(`\n剧本大纲交互工作台已启动：http://${host}:${port}`);
  console.log(`会话输出将自动保存至：${runRoot}\n`);
});
