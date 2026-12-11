import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createKeyframe } from '../keyframe_node_v1/node.mjs';
import { createCameraSetup, previewCameraSetup } from './node.mjs';

const input = JSON.parse(await readFile(new URL('./input.example.json', import.meta.url), 'utf8'));
const shot = input.storyboard_shot;
const views = input.scene_views_by_location.track;

const preview = previewCameraSetup(input);
assert.equal(preview.shot_id, 'relay-01');
assert.deepEqual(preview.meta, {
  shot_id: 'relay-01',
  location_id: 'track',
  reference_view_id: 'track-stands',
});
assert.deepEqual(preview.image_bindings.map(view => view.id), ['track-stands']);
assert.equal(preview.request.image, '<图1>');
assert.doesNotMatch(preview.request.prompt, /图2/);
assert.match(preview.request.prompt, /统一视觉风格/);
assert.match(preview.request.prompt, /冻结三维场地/);
assert.match(preview.request.prompt, /严禁为了凑前景构图而凭空多画/);
assert.doesNotMatch(preview.request.prompt, /held_by_character|in_scene|camera_base_image/);
assert.equal(preview.request.size, '2560x1440');
assert.equal(previewCameraSetup(input, { model: 'mt-gpt-image-2' }).request.size, '1536x864');

const selectedShot = structuredClone(shot);
selectedShot.opening_camera.reference_view_id = 'track-finish';
selectedShot.opening_camera.support_view_id = 'track-stands';
selectedShot.opening_camera.support_view_detail = '看台扶栏与跑道边线的连接位置';
const pairPreview = previewCameraSetup({
  visual_style: input.visual_style,
  scene_views_by_location: input.scene_views_by_location,
  storyboard_shot: selectedShot,
});
assert.deepEqual(pairPreview.image_bindings.map(view => [view.id, view.role]), [
  ['track-finish', 'primary'], ['track-stands', 'support'],
]);
assert.deepEqual(pairPreview.request.image, ['<图1>', '<图2>']);

const oldCamera = structuredClone(shot);
delete oldCamera.opening_camera.reference_view_id;
assert.throws(
  () => previewCameraSetup({ ...input, storyboard_shot: oldCamera }),
  /reference_view_id/,
);

// 兼容旧 scene_views（单地点）
const legacyViewsInput = {
  visual_style: input.visual_style,
  scene_views: views,
  storyboard_shot: {
    ...shot,
    opening_camera: { ...shot.opening_camera },
  },
};
delete legacyViewsInput.storyboard_shot.opening_camera.location_id;
assert.equal(previewCameraSetup(legacyViewsInput).image_bindings[0].id, 'track-stands');

const reverse = structuredClone(selectedShot);
reverse.opening_camera.support_view_id = 'track-start';
assert.throws(
  () => previewCameraSetup({ ...input, storyboard_shot: reverse }),
  /adjacent_view_ids/,
);

const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAGUlEQVR4nGNkYPjPQApgIUn1qIZRDUNKAwBsIAE94xryDgAAAABJRU5ErkJggg==';
const imageResponse = () => Response.json({ data: [{ b64_json: png }] });
const tempDir = await mkdtemp(join(tmpdir(), 'camera-setup-v2-'));
try {
  const sceneFile = 'track-finish.png';
  await writeFile(join(tempDir, sceneFile), Buffer.from(png, 'base64'));
  const references = views.map(view => ({
    ...view,
    image: {
      'track-finish': sceneFile,
      'track-stands': 'https://assets.example.test/track-stands.png',
    }[view.id] ?? `unused-${view.id}.png`,
  }));
  const requestInput = {
    visual_style: input.visual_style,
    scene_views_by_location: { track: references },
    storyboard_shot: selectedShot,
  };
  let calls = 0;
  const config = {
    apiKey: 'offline-test',
    inputDir: tempDir,
    outputDir: tempDir,
    fetchImpl: async () => {
      calls++;
      return imageResponse();
    },
  };

  const legacy = structuredClone(shot);
  delete legacy.opening_camera;
  assert.equal((await createCameraSetup({ ...requestInput, storyboard_shot: legacy }, config)).status, 'invalid_input');
  assert.equal((await createCameraSetup({ ...requestInput, storyboard_shot: oldCamera }, config)).status, 'needs_input');
  assert.equal(calls, 0);

  const cameraResult = await createCameraSetup(requestInput, {
    ...config,
    fetchImpl: async (_, { body }) => {
      calls++;
      const request = JSON.parse(body);
      assert.deepEqual(request.image, [
        `data:image/png;base64,${png}`,
        'https://assets.example.test/track-stands.png',
      ]);
      assert.ok(request.prompt.includes(shot.opening_camera.angle));
      assert.ok(!request.prompt.includes(shot.shot_spec.camera_movement));
      assert.ok(!request.prompt.includes(shot.first_frame.characters[0].state));
      return imageResponse();
    },
  });
  assert.equal(calls, 1);
  assert.equal(cameraResult.status, 'succeeded', cameraResult.issue);
  assert.equal(cameraResult.shot_id, shot.shot_id);
  assert.equal(cameraResult.camera_base_image, cameraResult.camera_image.file_path);
  assert.ok(isAbsolute(cameraResult.camera_base_image));
  assert.deepEqual(cameraResult.meta.reference_view_id, 'track-finish');

  const singleResult = await createCameraSetup({
    ...requestInput,
    storyboard_shot: shot,
  }, {
    ...config,
    fetchImpl: async (_, { body }) => {
      const request = JSON.parse(body);
      assert.equal(request.image, 'https://assets.example.test/track-stands.png');
      assert.doesNotMatch(request.prompt, /图2/);
      return imageResponse();
    },
  });
  assert.equal(singleResult.status, 'succeeded', singleResult.issue);

  const characterUrl = 'https://assets.example.test/character.png';
  const keyframe = await createKeyframe({
    camera_base_image: cameraResult.camera_base_image,
    visual_style: input.visual_style,
    character_images: {
      [shot.first_frame.characters[0].id]: characterUrl,
    },
    storyboard_shot: shot,
  }, {
    ...config,
    textModel: 'offline-writer',
    fetchImpl: async (url, { body }) => {
      const request = JSON.parse(body);
      if (url.endsWith('/chat/completions')) {
        const person = shot.first_frame.characters[0];
        const written = {
          placements: [{ character_id: person.id, anchor_id: null, pose: person.state, position: '跑道内', occlusion: '' }],
          missing: [],
        };
        return Response.json({ choices: [{ message: { content: JSON.stringify(written) } }] });
      }
      assert.deepEqual(request.image, [`data:image/png;base64,${png}`, characterUrl]);
      return imageResponse();
    },
  });
  assert.equal(keyframe.status, 'succeeded', keyframe.issue);
  assert.ok(isAbsolute(keyframe.first_frame_image));
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

console.log('离线检查通过：scene_views_by_location、camera_base_image、visual_style 与下游 keyframe 交接。');
