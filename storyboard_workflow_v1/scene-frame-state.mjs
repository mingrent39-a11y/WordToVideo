import { unwrapJsonFence } from './gateway.mjs';

const characterScopes = new Set(['required', 'if_visible', 'offscreen', 'absent']);
const propScopes = new Set(['required', 'if_visible', 'offscreen']);
const isText = value => typeof value === 'string' && value.trim().length > 0;

const system = `根据场次剧本、空间与按顺序排列的分镜动作，重建每镜起始第0秒的在场状态。
输入的角色和道具清单是白名单。对每个镜头，每个角色和道具恰好记录一次。以此前动作的结果为当前起点；镜头切换和动作中的空 props 不会让角色离场、道具消失。动作之后才进场、才拿起或才出现的主体不能提前画进来。
用 required 标记分镜明确要求出镜的主体；角色尚未进场或已经离场用 absent；道具不在场或主体明确完全遮挡时用 offscreen。人物仍在场且实际是否入画取决于底图裁切时，用 if_visible，尤其是仍坐在原座的人。不能仅凭文字机位猜测在场人物出画。将物理位置、姿态和朝向写进 state，采用物理地标，不要把推测的可见性写进 state。座位等稳定位置如能确定可填写 anchor_id，必须来自本镜候选锚点，位置未变就沿用同一锚点；拿不准时省略。不得发明地标、匿名角色或道具。
分镜明确在首帧列出的角色和道具一律 required。仅输出 JSON { "shots": [{ "shot_id": "原ID", "characters": [{ "id": "角色ID", "scope": "if_visible", "state": "已在长椅坐好", "anchor_id": "可省略" }], "props": [{ "item": "道具名", "scope": "if_visible", "state": "在长椅下贴地" }] }] }。`;

function readRows(rows, key, roster, required, anchors) {
  if (!Array.isArray(rows)) throw new Error(`缺少 ${key} 状态列表`);
  const seen = new Set();
  const normalized = [];
  const scopeValues = key === 'id' ? characterScopes : propScopes;
  for (const row of rows) {
    const id = row?.[key];
    if (!roster.has(id) || seen.has(id) || !scopeValues.has(row.scope) || !isText(row.state)) {
      throw new Error(`${key} 状态无效、未登记或重复：${id ?? ''}`);
    }
    if (required.has(id) && row.scope !== 'required') throw new Error(`分镜要求 ${id} 出镜`);
    if (row.anchor_id != null && !anchors?.has(row.anchor_id)) throw new Error(`无效锚点 ${row.anchor_id}`);
    seen.add(id);
    normalized.push({ [key]: id, scope: row.scope, state: row.state.trim(),
      ...(row.anchor_id && { anchor_id: row.anchor_id }) });
  }
  const omitted = [...roster.keys()].filter(id => !seen.has(id));
  if (omitted.length) throw new Error(`遗漏状态：${omitted.join('、')}`);
  return normalized;
}

export async function resolveSceneFrameState(scene, shots, anchorsFor, model, checkpoint) {
  const cast = new Set((scene.characters || []).map(person => person.id).filter(isText));
  const props = new Map((scene.props || []).flatMap(prop => {
    const item = typeof prop === 'string' ? prop : prop?.name || prop?.item;
    return isText(item) ? [[item, prop?.appearance || '']] : [];
  }));
  if (!cast.size && !props.size) return new Map();
  const source = {
    scene_id: scene.scene_id, script: scene.script, spatial_context: scene.spatial_context,
    characters: [...cast], props: [...props].map(([item, appearance]) => ({ item, appearance })),
    shots: shots.map(shot => ({
      shot_id: shot.shot_id, opening_camera: shot.opening_camera,
      actions: shot.action_sequence || shot.shot_spec?.shot?.action_sequence,
      first_frame: shot.first_frame, anchors: anchorsFor(shot.shot_id),
    })),
  };
  const validate = result => {
    if (!Array.isArray(result?.shots) || result.shots.length !== source.shots.length) throw new Error('场次状态镜头数量不匹配');
    return new Map(source.shots.map((shot, index) => {
      const row = result.shots[index];
      if (row?.shot_id !== shot.shot_id) throw new Error(`场次状态缺少镜头 ${shot.shot_id}`);
      const frame = shot.first_frame;
      const actors = new Set((frame?.characters || []).map(person => person.id));
      const items = new Set((frame?.props || []).map(prop => prop.item));
      const characters = readRows(row.characters, 'id', cast, actors, new Set(shot.anchors.map(anchor => anchor.id)));
      const tracked = readRows(row.props, 'item', props, items);
      return [shot.shot_id, {
        characters,
        props: tracked.map(prop => ({ ...prop, appearance: props.get(prop.item) })),
      }];
    }));
  };
  const key = 'keyframe-state-' + encodeURIComponent(scene.scene_id);
  const stored = await checkpoint?.read(key);
  if (stored) {
    try { return validate(stored); }
    catch { /* 旧检查点不能用于新场次状态。 */ }
  }
  let feedback;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await model.complete({ system, input: source, feedback });
    try {
      const value = typeof response === 'string' ? JSON.parse(unwrapJsonFence(response)) : response;
      const result = validate(value);
      await checkpoint?.write(key, value);
      return result;
    } catch (error) {
      feedback = [error.message];
    }
  }
  throw new Error(feedback.join('；'));
}
