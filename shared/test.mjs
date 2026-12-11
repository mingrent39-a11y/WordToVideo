import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { editsEndpoint, generateSeedreamImage, previewSeedreamRequest, usesEditTransport } from './seedream.mjs';

// 1x1 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAGUlEQVR4nGNkYPjPQApgIUn1qIZRDUNKAwBsIAE94xryDgAAAABJRU5ErkJggg==';
const dataUrl = `data:image/png;base64,${PNG}`;
const plan = {
  prompt: '把人物从站立改为坐下，其余完全不变',
  roles: [{ image_number: 1, role: 'scene', image: dataUrl }],
};

// 端点与传输选择
assert.equal(editsEndpoint('https://gw.example.test/v1/images/generations'), 'https://gw.example.test/v1/images/edits');
assert.equal(editsEndpoint('https://gw.example.test/custom/route'), 'https://gw.example.test/custom/route');
assert.equal(usesEditTransport('gpt-image-2', 1), true);
assert.equal(usesEditTransport('doubao-seedream-5-0-lite-260128', 1), false);
assert.equal(usesEditTransport('gpt-image-2', 0), false);

// 预览：非 Seedream 且有参考图时应声明 multipart edits
const preview = previewSeedreamRequest(plan, { model: 'gpt-image-2', apiUrl: 'https://gw.example.test/v1/images/generations' }, true);
assert.equal(preview.transport, 'multipart/form-data');
assert.equal(preview.size, '1536x864');
assert.equal(preview.endpoint, 'https://gw.example.test/v1/images/edits');
assert.deepEqual(preview.image, ['<图1>']);
const seedreamPreview = previewSeedreamRequest(plan, { model: 'doubao-seedream-5-0-lite-260128' }, true);
assert.equal(seedreamPreview.transport, undefined);
assert.equal(seedreamPreview.image, '<图1>');

const outputDir = await mkdtemp(join(tmpdir(), 'seedream-edits-'));
try {
  // 2. OpenAI 兼容模型 + 参考图 → /images/edits multipart
  let editsCalls = 0;
  const editsResult = await generateSeedreamImage(plan, {
    apiKey: 'offline-key',
    apiUrl: 'https://gw.example.test/v1/images/generations',
    model: 'mt-gpt-image-2',
    size: '1536x1024',
    outputDir,
    fetchImpl: async (url, options) => {
      editsCalls++;
      assert.equal(url, 'https://gw.example.test/v1/images/edits');
      assert.equal(options.headers.Authorization, 'Bearer offline-key');
      assert.equal(options.headers['Content-Type'], undefined, 'multipart 不能手写 Content-Type');
      assert.ok(options.body instanceof FormData);
      assert.equal(options.body.get('model'), 'mt-gpt-image-2');
      assert.equal(options.body.get('prompt'), plan.prompt);
      assert.equal(options.body.get('size'), '1536x864');
      const images = options.body.getAll('image');
      assert.equal(images.length, 1);
      assert.ok(images[0] instanceof Blob);
      assert.equal(images[0].type, 'image/png');
      return Response.json({ data: [{ b64_json: PNG }] });
    },
  }, { dirPrefix: 'edits-', basename: 'chained', label: '链式首帧', apiKeySetting: 'TEST_KEY' });
  assert.equal(editsResult.status, 'succeeded', editsResult.issue);
  assert.equal(editsCalls, 1);

  // 3. Seedream 原生模型 + 参考图 → 仍走 JSON generations，image 保持 data URL
  let seedreamCalls = 0;
  const seedreamResult = await generateSeedreamImage(plan, {
    apiKey: 'offline-key',
    apiUrl: 'https://gw.example.test/v1/images/generations',
    model: 'doubao-seedream-5-0-lite-260128',
    size: '2K',
    outputDir,
    fetchImpl: async (url, options) => {
      seedreamCalls++;
      assert.equal(url, 'https://gw.example.test/v1/images/generations');
      assert.equal(options.headers['Content-Type'], 'application/json');
      const body = JSON.parse(options.body);
      assert.equal(body.image, dataUrl);
      assert.equal(body.size, '2K');
      assert.equal(body.response_format, 'b64_json');
      return Response.json({ data: [{ b64_json: PNG }] });
    },
  }, { dirPrefix: 'seedream-', basename: 'camera_base', label: '机位底图', apiKeySetting: 'TEST_KEY', singleImage: true });
  assert.equal(seedreamResult.status, 'succeeded', seedreamResult.issue);
  assert.equal(seedreamCalls, 1);

  // 4. 无参考图时即使非 Seedream 也走 JSON generations（纯文生图）
  let textOnlyCalls = 0;
  const textOnly = await generateSeedreamImage({ prompt: '一间空教室' }, {
    apiKey: 'offline-key',
    apiUrl: 'https://gw.example.test/v1/images/generations',
    model: 'gpt-image-2',
    size: '2560x1440',
    outputDir,
    fetchImpl: async (url, options) => {
      textOnlyCalls++;
      assert.equal(url, 'https://gw.example.test/v1/images/generations');
      assert.equal(JSON.parse(options.body).size, '2560x1440');
      assert.equal(bodyHasImage(options.body), false);
      return Response.json({ data: [{ b64_json: PNG }] });
    },
  }, { dirPrefix: 'text-', basename: 'scene', label: '场景图', apiKeySetting: 'TEST_KEY' });
  assert.equal(textOnly.status, 'succeeded', textOnly.issue);
  assert.equal(textOnlyCalls, 1);

  // 5. 参考图是 https URL 时，先下载再嵌入 multipart（不把 URL 字符串当表单值）
  const pngBytes = Buffer.from(PNG, 'base64');
  let remoteCalls = 0;
  const remoteResult = await generateSeedreamImage({
    prompt: '基于参考图只改人物动作',
    roles: [{ image_number: 1, role: 'scene', image: 'https://assets.example.test/ref.png' }],
  }, {
    apiKey: 'offline-key',
    apiUrl: 'https://gw.example.test/v1/images/generations',
    model: 'gpt-image-2',
    size: '1536x1024',
    outputDir,
    fetchImpl: async (url, options) => {
      if (url === 'https://assets.example.test/ref.png') {
        remoteCalls++;
        return new Response(pngBytes, { headers: { 'content-type': 'image/png' } });
      }
      assert.equal(url, 'https://gw.example.test/v1/images/edits');
      assert.ok(options.body instanceof FormData);
      const images = options.body.getAll('image');
      assert.equal(images.length, 1);
      assert.equal(images[0].type, 'image/png');
      return Response.json({ data: [{ b64_json: PNG }] });
    },
  }, { dirPrefix: 'remote-', basename: 'chained', label: '链式首帧', apiKeySetting: 'TEST_KEY' });
  assert.equal(remoteResult.status, 'succeeded', remoteResult.issue);
  assert.equal(remoteCalls, 1);
} finally {
  await rm(outputDir, { recursive: true, force: true });
}

function bodyHasImage(body) {
  const parsed = JSON.parse(body);
  return Object.hasOwn(parsed, 'image');
}

console.log('通过：/v1/images/edits multipart、Seedream JSON 兼容、无参考图文生图与预览声明。');
