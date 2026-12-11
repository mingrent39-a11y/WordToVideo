// 用最小 DOM 替身检查首帧和 Seedance 面板的渲染与交互。
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const workbenchPath = process.argv[2];
const workbench = await readFile(workbenchPath, 'utf8');

class El {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.style = {}; this.dataset = {};
    this._html = ''; this.textContent = ''; this.hidden = false; this.disabled = false;
    this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
  }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); }
  append(...n) { this.children.push(...n); }
  before() {} after() {}
  querySelector(sel) { return document.getElementById('sel:' + sel); }
  querySelectorAll() { return []; }
  setAttribute() {} getAttribute() { return null; }
  focus() {} closest() { return null; }
}

const nodes = new Map();
const handlers = { click: [], input: [], change: [] };
const document = {
  getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, new El());
    return nodes.get(id);
  },
  querySelector(sel) { return document.getElementById('sel:' + sel); },
  querySelectorAll() { return []; },
  createElement(tag) { return new El(tag); },
  addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
  activeElement: null,
};
document.getElementById('flowCanvas');
document.getElementById('viewReview');

const storage = { getItem() { return null; }, setItem() {}, removeItem() {} };
const escapeHtml = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const ctx = { document, localStorage: storage, sessionStorage: storage, console, window: {}, escapeHtml };
const { createWorkbench } = runInNewContext(workbench + '\n;({ createWorkbench });', ctx);

const shot = {
  shot_id: 'S01-01', scene_id: 'scene_001', duration_seconds: 8, transition_to_next: 'continuous',
  shot_spec: {
    scene_layout: '教室', camera_movement: '固定机位',
    shot: {
      duration_seconds: 8,
      characters: [{ id: 'a', appearance: '红衣男孩' }],
      action_sequence: [{ start_seconds: 0, end_seconds: 8, action: '举手', speaker: '', line: '', props: '' }],
      continuity_locks: ['不切镜'],
    },
  },
};
const state = {
  activeView: 'keyframe', session: { session_id: 'outline-test01' },
  latestTurn: { stage: 'confirmed', turn_number: 1, draft_outline: {} },
  storyboardResult: { storyboard_sheet: { shots: [shot], scenes: [] } },
  keyframeResult: null,
  nodeErrors: {}, includeVisual: true,
};
const calls = [];
const submitted = [];
const batched = [];
const savedPrompts = {};
let savedModes = {};
let failModeSave = false;
let savedDurations = {};
let failDurationSave = false;
let releaseDurationSave;
const wb = createWorkbench({
  state, stages: [], selectView() {}, stageInput() {}, runKeyframeShot() {}, runKeyframeShots() {},
  runSeedanceShot: shotId => { submitted.push(shotId); },
  runSeedanceShots: (ids, concurrency) => { batched.push({ ids, concurrency }); },
  requestJson: async (path, options = {}) => {
    calls.push({ path, body: options.body ? JSON.parse(options.body) : null });
    if (path === '/api/node/seedance/prompt') {
      const { shot_id, prompt } = JSON.parse(options.body);
      if (prompt?.trim()) savedPrompts[shot_id] = prompt;
      else delete savedPrompts[shot_id];
    }
    if (path === '/api/node/seedance/mode') {
      if (failModeSave) throw new Error('模拟保存失败');
      const body = JSON.parse(options.body);
      if (body.mode === null) delete savedModes[body.shot_id];
      else savedModes[body.shot_id] = body.mode;
    }
    if (path === '/api/node/seedance/duration') {
      if (failDurationSave) throw new Error('模拟时长保存失败');
      if (releaseDurationSave) await new Promise(resolve => { releaseDurationSave.resolve = resolve; });
      const body = JSON.parse(options.body);
      if (body.duration_seconds === null) delete savedDurations[body.shot_id];
      else savedDurations[body.shot_id] = body.duration_seconds;
    }
    return { prompts: { ...savedPrompts }, modes: { ...savedModes }, durations: { ...savedDurations }, duration_limits: { min: 4, max: 15 } };
  },
  mediaUrl: () => '', escapeHtml,
});
wb.open('keyframe');
await new Promise(resolve => setTimeout(resolve, 0));

const check = (ok, label) => { console.log((ok ? 'PASS ' : 'FAIL ') + label); if (!ok) process.exitCode = 1; };
const keyframeHtml = () => document.getElementById('keyframeWorkspace')._html;
const seedanceHtml = () => document.getElementById('seedanceWorkspace')._html;
check(/<textarea[^>]*data-seedance-prompt="S01-01"[^>]*aria-labelledby="keyframePromptHeading"/.test(keyframeHtml()),
  '首帧节点在出图前就提供当前镜头的编辑框');
check(keyframeHtml().includes('&quot;scene_layout&quot;'), '首帧节点预填自动生成的 Prompt');
check(calls.some(entry => entry.path?.startsWith('/api/node/seedance/prompts')), '打开首帧节点会读取已保存的 Prompt');

// 从首帧编辑并保存，再从 Seedance 恢复自动生成。
const saveButton = { disabled: true };
const editor = {
  dataset: { seedancePrompt: 'S01-01' }, value: '我改过的提示词',
  closest(sel) {
    if (sel === 'section') return { querySelector: selector => selector.includes('prompt-save') ? saveButton : null };
    return sel.includes('prompt-save') ? saveButton : null;
  },
};
for (const fn of handlers.input) fn({ target: { closest: sel => sel.includes('data-seedance-prompt') ? editor : null } });
check(saveButton.disabled === false, '一开始输入就解锁保存按钮');
editor.closest = sel => sel.includes('data-seedance-prompt-save') ? { dataset: { seedancePromptSave: 'S01-01' }, disabled: false } : null;
for (const fn of handlers.click) fn({ target: editor });
await new Promise(resolve => setTimeout(resolve, 0));
const post = calls.find(entry => entry?.path === '/api/node/seedance/prompt');
check(Boolean(post), '点击保存会 POST 到 /api/node/seedance/prompt');
check(post?.body?.prompt === '我改过的提示词' && post?.body?.shot_id === 'S01-01', '提交的是编辑框里的原文');
check(keyframeHtml().includes('生成视频时使用这段 Prompt'), '首帧节点显示保存结果');

state.keyframeResult = { results: [{ shot_id: 'S01-01', status: 'succeeded',
  first_frame: { file_path: '/run/05_media/keyframe/k/first_frame.png' } }] };
state.activeView = 'seedance';
wb.open('seedance');
const html = seedanceHtml();
check(html.includes('aria-labelledby="seedancePromptHeading"'), 'Seedance 保留独立的编辑框标签');
check(html.includes('我改过的提示词'), 'Seedance 显示首帧节点保存的 Prompt');
for (const fn of handlers.click) fn({ target: { closest: sel => sel === '[data-seedance-prompt-reset]'
  ? { dataset: { seedancePromptReset: 'S01-01' }, disabled: false } : null } });
await new Promise(resolve => setTimeout(resolve, 0));
check(calls.at(-1).body.prompt === null, '恢复自动生成会清除服务器覆盖');
state.activeView = 'keyframe';
wb.open('keyframe');
check(keyframeHtml().includes('&quot;scene_layout&quot;') && !keyframeHtml().includes('我改过的提示词'),
  '首帧节点同步恢复自动生成的 Prompt');
state.activeView = 'seedance';
wb.open('seedance');

// 有首帧时「提交视频任务」可点，并回调 runSeedanceShot。
check(html.includes('data-run-seedance-shot="S01-01"'), '渲染出提交视频任务按钮');
const submitButton = /data-run-seedance-shot="S01-01"([^>]*)>/.exec(html)?.[1] ?? '';
check(!submitButton.includes('disabled'), '有首帧时提交按钮可用');
for (const fn of handlers.click) fn({ target: {
  closest: sel => sel.includes('run-seedance-shot') ? { dataset: { runSeedanceShot: 'S01-01' }, disabled: false } : null,
} });
check(submitted.length === 1 && submitted[0] === 'S01-01', '点提交会回调 runSeedanceShot(镜头)');

// 已有成功视频时的展示
state.seedanceResult = { results: [{ shot_id: 'S01-01', status: 'succeeded', task_id: 'task_x', mode: 'continuous',
  video: { file_path: '/run/06_video/S01-01/x.mp4' } }] };
wb.render();
const doneHtml = document.getElementById('seedanceWorkspace')._html;
check(doneHtml.includes('<video'), '已完成的镜头显示视频播放器');
check(doneHtml.includes('首帧 + 尾帧模式'), '标明用了首尾帧模式');
check(doneHtml.includes('已保存：/run/06_video/S01-01/x.mp4'), '展示本地保存路径');
check(doneHtml.includes('视频结果（1/1）'), '结果画廊显示完成计数');

// 批量按钮：可点，回调 runSeedanceShots(所有有首帧的镜头)；并发由服务端统一处理，前端不再传
const batchTag = /<button[^>]*data-run-seedance-batch[^>]*>/.exec(doneHtml)?.[0] ?? '';
check(batchTag !== '', '渲染出并行生成按钮');
check(!batchTag.includes('disabled'), '有首帧时并行按钮可用');
check(doneHtml.includes('生成全部（1）'), '按钮显示可生成镜头数');
for (const fn of handlers.click) fn({ target: {
  closest: sel => sel.includes('run-seedance-batch') ? { disabled: false } : null,
} });
check(batched.length === 1 && batched[0].ids.length === 1 && batched[0].ids[0] === 'S01-01' && batched[0].concurrency === undefined,
  '点生成全部会回调 runSeedanceShots(镜头列表)');

// 选择部分镜头并行生成
check(/data-seedance-select="S01-01"[^>]*>/.test(doneHtml), '渲染出镜头勾选框');
check(!/data-seedance-select="S01-01"[^>]*disabled/.test(doneHtml), '有首帧的镜头可勾选');
const selectedButtonTag = () => /<button[^>]*data-run-seedance-selected[^>]*>([^<]*)</.exec(document.getElementById('seedanceWorkspace')._html);
check(selectedButtonTag()?.[1]?.includes('（0）'), '未勾选时"并行生成所选"计数为 0');
for (const fn of handlers.change) fn({ target: { closest: sel => sel.includes('data-seedance-select') ? { dataset: { seedanceSelect: 'S01-01' }, checked: true } : null } });
const afterPick = document.getElementById('seedanceWorkspace')._html;
check(afterPick.includes('并行生成所选（1）'), '勾选后计数变为 1');
const selectedTag = /<button[^>]*data-run-seedance-selected[^>]*>/.exec(afterPick)?.[0] ?? '';
check(!selectedTag.includes('disabled'), '勾选后"并行生成所选"可用');
for (const fn of handlers.click) fn({ target: {
  closest: sel => sel.includes('run-seedance-selected') ? { disabled: false } : null,
} });
check(batched.length === 2 && batched[1].ids.length === 1 && batched[1].ids[0] === 'S01-01' && batched[1].concurrency === undefined,
  '只提交勾选的镜头');
for (const fn of handlers.click) fn({ target: { closest: sel => sel.includes('data-seedance-select-clear') ? {} : null } });
check(document.getElementById('seedanceWorkspace')._html.includes('并行生成所选（0）'), '清空后计数归零');

// 生成中的镜头在画廊里显示状态
state.seedanceResult = { results: [
  { shot_id: 'S01-01', status: 'succeeded', task_id: 't1', mode: 'cut', video: { file_path: '/run/a.mp4' } },
  { shot_id: 'S01-02', status: 'running', mode: 'continuous' },
] };
wb.render();
const midHtml = document.getElementById('seedanceWorkspace')._html;
check(midHtml.includes('视频结果（1/2）'), '并行时画廊按完成数递增');
check(midHtml.includes('S01-02：生成中'), '未完成的镜头显示生成中');

// 模式选择会自动保存，缺尾帧时不能提交；失败时保留已保存模式。
state.storyboardResult.storyboard_sheet.shots.push({ ...shot, shot_id: 'S01-02', transition_to_next: 'scene_end' });
state.keyframeResult.results.push({ shot_id: 'S01-02', status: 'succeeded', first_frame_image: '/run/next.png' });
wb.render();
check(document.getElementById('seedanceWorkspace')._html.includes('data-seedance-mode="S01-01"'), '逐镜渲染 continuous / cut 选择器');
async function changeMode(mode) {
  for (const fn of handlers.change) fn({ target: { closest: sel => sel === '[data-seedance-mode]'
    ? { dataset: { seedanceMode: 'S01-01' }, value: mode } : null } });
  await new Promise(resolve => setTimeout(resolve, 0));
}
await changeMode('cut');
check(calls.some(call => call.path === '/api/node/seedance/mode' && call.body.mode === 'cut' && call.body.shot_id === 'S01-01'), '修改模式自动 POST 保存');
check(!document.getElementById('seedanceWorkspace')._html.includes('尾帧参考（S01-02 首帧）'), 'cut 不展示尾帧');
failModeSave = true;
await changeMode('continuous');
check(document.getElementById('seedanceWorkspace')._html.includes('视频模式保存失败'), '保存失败明确显示错误');
check(/value="cut" selected/.test(document.getElementById('seedanceWorkspace')._html), '保存失败保留原模式');
failModeSave = false;
await changeMode('continuous');
check(document.getElementById('seedanceWorkspace')._html.includes('尾帧参考（S01-02 首帧）'), 'continuous 展示下一镜首帧作尾帧');
state.keyframeResult.results.pop();
wb.render();
const noTailHtml = document.getElementById('seedanceWorkspace')._html;
check(/data-run-seedance-shot="S01-01"[^>]*disabled/.test(noTailHtml), '手动 continuous 缺尾帧时禁用生成');
check(noTailHtml.includes('下一镜 S01-02 缺首帧'), '明确说明缺哪一镜的尾帧');
await changeMode('');
check(calls.at(-1).body.mode === null, '跟随分镜会清除手动覆盖');
check(!/data-run-seedance-shot="S01-01"[^>]*disabled/.test(document.getElementById('seedanceWorkspace')._html), '恢复跟随分镜后沿用原有自动降级');

// 时长保存成功前禁用生成；保存失败保留旧值；恢复后回到分镜时长。
async function changeDuration(value) {
  for (const fn of handlers.change) fn({ target: { closest: sel => sel === '[data-seedance-duration]'
    ? { dataset: { seedanceDuration: 'S01-01' }, value } : null } });
  await new Promise(resolve => setTimeout(resolve, 0));
}
check(document.getElementById('seedanceWorkspace')._html.includes('data-seedance-duration="S01-01"'), '逐镜提供生成时长选择器');
releaseDurationSave = {};
await changeDuration('4');
check(/data-run-seedance-shot="S01-01"[^>]*disabled/.test(document.getElementById('seedanceWorkspace')._html), '保存时长期间禁用单镜生成');
check(/data-run-seedance-batch[^>]*disabled/.test(document.getElementById('seedanceWorkspace')._html), '保存时长期间禁用批量生成');
releaseDurationSave.resolve();
releaseDurationSave = null;
await new Promise(resolve => setTimeout(resolve, 0));
check(calls.at(-1).body.duration_seconds === 4, '时长以数字提交到保存接口');
check(document.getElementById('seedanceWorkspace')._html.includes('生成时长已保存为 4 秒'), '保存成功显示选定时长');
check(document.getElementById('seedanceWorkspace')._html.includes('&quot;duration_seconds&quot;: 4'), '自动 Prompt 同步显示选定时长');
failDurationSave = true;
await changeDuration('6');
check(document.getElementById('seedanceWorkspace')._html.includes('生成时长保存失败'), '时长保存失败明确显示错误');
check(/value="4" selected/.test(document.getElementById('seedanceWorkspace')._html), '时长保存失败保留上次已保存值');
failDurationSave = false;
await changeDuration('');
check(calls.at(-1).body.duration_seconds === null, '恢复分镜时长清除覆盖');
check(document.getElementById('seedanceWorkspace')._html.includes('&quot;duration_seconds&quot;: 8'), '恢复后自动 Prompt 回到分镜时长');

// 没有首帧时禁用
state.keyframeResult = null;
state.seedanceResult = null;
wb.render();
const offHtml = document.getElementById('seedanceWorkspace')._html;
check(/data-run-seedance-shot="S01-01"[^>]*disabled/.test(offHtml), '缺首帧时提交按钮禁用');
check(offHtml.includes('先生成这一镜的首帧'), '缺首帧时说明原因');
