import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRequest, createClient, SeedanceNode } from '../core.mjs';
import { loadStoryboardSequence, planFromSheet, readDurationOverrides, validateVideoDuration, VIDEO_DURATIONS_FILE } from '../sequence.mjs';

const example = JSON.parse(await readFile(new URL('../input.example.json', import.meta.url), 'utf8'));
const config = { protocol: 'newapi_video', model: 'test-model', api_key: 'test-only',
  tasks_url: 'https://example.invalid/video', min_duration_seconds: 4, max_duration_seconds: 15 };
const frames = { first_frame: 'first.png', last_frame: 'last.png' };
const shot = (id = 'A') => ({ shot_id: id, duration_seconds: example.shot_spec.shot.duration_seconds,
  shot_spec: structuredClone(example.shot_spec), transition_to_next: 'cut',
  media: { keyframe: { first_frame: { file_path: '/local/first.png' } } } });

test('selected duration reaches the serialized gateway POST in all three fields; prompt stays verbatim', async () => {
  const input = { ...structuredClone(example), duration_seconds: 4, prompt: '用户原文 {"shot":{"duration_seconds":8}}' };
  const original = structuredClone(input);
  const calls = [];
  const records = [];
  const client = createClient(config, async (url, options) => {
    calls.push({ url, ...options });
    return { status: 200, body: { id: 'duration-task' } };
  });
  const runtime = { prepareFrames: async () => frames, record: async event => records.push(event) };
  const result = await new SeedanceNode(config, client, runtime).submit(input);
  assert.equal(result.status, 'submitted');
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].body);
  assert.equal(body.duration, 4);
  assert.equal(body.seconds, '4');
  assert.equal(body.metadata.duration, 4);
  assert.equal(body.prompt, input.prompt);
  assert.equal(body.content[0].text, input.prompt);
  assert.equal(records.find(e => e.event === 'prepared').request_parameters.duration, 4);
  assert.deepEqual(input, original);
});

test('generated prompt and timeline follow selected duration without modifying the storyboard', () => {
  const input = { ...structuredClone(example), duration_seconds: 15 };
  const original = structuredClone(input);
  const payload = buildRequest(input, config, frames);
  const prompt = JSON.parse(payload.prompt);
  assert.equal(prompt.shot.duration_seconds, 15);
  assert.equal(prompt.shot.action_sequence[0].start_seconds, 0);
  assert.equal(prompt.shot.action_sequence.at(-1).end_seconds, 15);
  assert.deepEqual(input, original);
  const fallback = buildRequest(example, config, frames);
  assert.equal(fallback.duration, example.shot_spec.shot.duration_seconds);
});

test('invalid selections are rejected before any frame I/O or network request', async () => {
  for (const value of [0, 3, 16, 4.5, '4', null, NaN, Infinity]) {
    assert.throws(() => validateVideoDuration(value, config));
    let touched = false;
    const node = new SeedanceNode(config, { submit() { touched = true; } }, {
      prepareFrames() { touched = true; }, record() {},
    });
    const result = await node.submit({ ...structuredClone(example), duration_seconds: value });
    assert.equal(result.status, 'failed', String(value));
    assert.equal(touched, false, String(value));
  }
});

test('per-shot duration overrides survive reload, affect web and CLI plans, and reset to storyboard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'seedance-duration-'));
  try {
    const sheet = { shots: [shot('A'), shot('B')] };
    await writeFile(join(dir, 'first.png'), 'test-frame-path-only');
    for (const item of sheet.shots) item.media.keyframe.first_frame.file_path = join(dir, 'first.png');
    await writeFile(join(dir, '05_final_storyboard_sheet.json'), JSON.stringify(sheet));
    await writeFile(join(dir, VIDEO_DURATIONS_FILE), JSON.stringify({ durations: { A: 4, B: 15 } }));
    const { durations } = await readDurationOverrides(dir, config);
    const web = await planFromSheet(sheet, {}, null, {}, durations);
    const cli = await loadStoryboardSequence(dir);
    for (const plan of [web, cli.plan]) {
      assert.deepEqual(plan.shots.map(e => e.duration_seconds), [4, 15]);
      assert.deepEqual(plan.shots.map(e => e.duration_source), ['override', 'override']);
      assert.deepEqual(plan.shots.map(e => buildRequest(e.input, config, { first_frame: 'F' }).seconds), ['4', '15']);
    }
    await writeFile(join(dir, VIDEO_DURATIONS_FILE), JSON.stringify({ durations: {} }));
    const reset = await loadStoryboardSequence(dir);
    assert.equal(reset.plan.shots[0].duration_source, 'storyboard');
    assert.equal(reset.plan.shots[0].duration_seconds, example.shot_spec.shot.duration_seconds);
    assert.equal(Object.hasOwn(reset.plan.shots[0].input, 'duration_seconds'), false);
    await writeFile(join(dir, VIDEO_DURATIONS_FILE), JSON.stringify({ durations: { A: '4' } }));
    await assert.rejects(readDurationOverrides(dir), /整数/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
