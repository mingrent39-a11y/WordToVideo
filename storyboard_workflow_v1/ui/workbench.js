'use strict';

// 批量生成：服务端会把所选镜头一次性全部提交，谁先出片谁先下载，前端不再限并发。

const workflowNodes = {
  interaction: { name: '交互', title: '交互节点', summary: '输入课文 · 多轮对话', icon: '⋯', position: [50, 11], pane: '导演对话' },
  outline: { name: '大纲', title: '大纲节点', summary: '审阅并确认定稿', icon: '≡', position: [50, 94], pane: '大纲审阅' },
  script: { name: '剧本', title: '剧本节点', summary: '规划场次 · 扩写正文', icon: '▤', position: [20, 187], pane: '拆场与正文' },
  layout: { name: '场景布局', title: '场景布局节点', summary: '空间契约 · 生成清单', icon: '▦', position: [50, 187], pane: '地点与空间契约' },
  action: { name: '动作序列', title: '动作序列节点', summary: '动作、时间和台词', icon: '⌁', position: [20, 283], pane: '动作时间轴' },
  atlas: { name: '场景图集', title: '场景图集节点', summary: '按地点选图集 · 预览四视图', icon: '▧', position: [50, 283], pane: '场景图集' },
  art: { name: '美术资产', title: '美术资产节点', summary: '场景、人物和道具参考图', icon: '◫', position: [80, 283], pane: '资产预览' },
  storyboard: { name: '分镜', title: '分镜节点', summary: '合镜 · 规划机位和首帧', icon: '▥', position: [50, 399], pane: '场次与镜头' },
  camera: { name: '架设机位', title: '架设机位节点', summary: '生成每镜无人底图', icon: '◎', position: [20, 512], pane: '机位底图' },
  camera_fallback: { name: '架设机位（保底）', title: '架设机位（保底）', summary: '已有四视图 · 选图裁剪', icon: '⌗', position: [80, 512], pane: '选图与裁剪' },
  keyframe: { name: '首帧', title: '首帧节点', summary: '生成镜头第 0 秒画面', icon: '▣', position: [50, 632], pane: '首帧预览' },
  seedance: { name: 'Seedance 视频', title: 'Seedance 视频节点', summary: '镜头规格和参考帧 · 待接入', icon: '▷', position: [80, 632], pane: '单镜视频输入' },
  review: { name: '分镜表', title: '汇总分镜表', summary: '逐镜审阅和导出' },
};

function seedancePromptPreview({ scene_layout, camera_movement, shot }, selectedDuration = shot.duration_seconds) {
  const { characters, action_sequence, continuity_locks } = shot;
  const scaleTime = value => selectedDuration === shot.duration_seconds ? value
    : Number((value / shot.duration_seconds * selectedDuration).toFixed(6));
  return JSON.stringify({
    scene_layout,
    camera_movement,
    music: false,
    shot: {
      duration_seconds: selectedDuration,
      characters: characters.map(({ id, appearance }) => ({ id, appearance })),
      action_sequence: action_sequence.map(({ start_seconds, end_seconds, action, speaker, line, props }) => ({
        start_seconds: scaleTime(start_seconds), end_seconds: scaleTime(end_seconds), action,
        speaker: speaker?.trim() || undefined,
        line: line?.trim() || undefined,
        props: props?.trim() || undefined,
      })),
      continuity_locks,
    },
  }, null, 2);
}

function createWorkbench({ state, stages, selectView, stageInput, runKeyframeShot, runKeyframeShots, runSeedanceShot, runSeedanceShots, requestJson, mediaUrl, escapeHtml: h }) {
  const $ = id => document.getElementById(id);
  const cap = key => key[0].toUpperCase() + key.slice(1);
  const stageKeys = new Set(stages.map(({ key }) => key));
  const room = key => $('view' + cap(key));
  const picked = {};
  const keyframeSelected = new Set();
  // 视频面板里勾选要一起并行生成的镜头。
  const seedanceSelected = new Set();
  const tabs = {};
  let sceneConfig = {};
  let scenePreview = null;
  let previewError = '';
  let pending = null;
  let revision = '';
  let atlasCatalog = null;
  let atlasCatalogLoading = false;
  let atlasCatalogError = '';
  let atlasCatalogStyle = '3d_animation';
  const atlasViewLabels = { front:'正面', left:'左侧面', right:'右侧面', back:'反面' };
  const sceneStyles = new Map([['auto', '自动匹配']]);

  function buildGraph() {
    const graph = $('flowCanvas');
    const edges = [
      [[50,71],[50,94]], [[50,154],[50,187]],
      [[50,154],[50,169],[20,169],[20,187]],
      [[50,154],[50,169],[80,169],[80,283]],
      [[20,247],[20,283]], [[50,247],[50,283]],
      [[59,247],[59,261],[77,261],[77,283]],
      [[60,314],[70,314]],
      [[20,343],[20,369],[44,369],[44,399]],
      [[80,343],[80,369],[56,369],[56,399]],
      [[50,459],[50,632]], [[50,459],[50,480],[20,480],[20,512]],
      [[50,480],[80,480],[80,512]], [[20,572],[20,600],[44,600],[44,632]],
      [[80,572],[80,600],[56,600],[56,632]], [[62,662],[68,662]],
    ];
    const labels = [[35,169,'剧本包'],[65,169,'美术包'],[67,261,'场景清单'],[65,314,'命中'],
      [31,369,'动作与场次'],[68,369,'场景视角'],[35,480,'开场机位'],[50,535,'首帧布置'],
      [65,480,'开场机位'],[31,600,'生成底图'],[69,600,'裁剪底图'],[65,662,'参考帧']];
    for (const [index, points] of edges.entries()) {
      for (let i = 1; i < points.length; i++) {
        const [x,y] = points[i-1], [endX,endY] = points[i];
        const segment = document.createElement('span');
        segment.className = 'edge ' + (x === endX ? 'edge-v' : 'edge-h');
        if (index === edges.length - 1) segment.classList.add('planned');
        if (i === points.length-1) segment.classList.add('arrow');
        segment.style.left = Math.min(x,endX) + '%';
        segment.style.top = y + 'px';
        if (x === endX) segment.style.height = (endY-y) + 'px';
        else segment.style.width = Math.abs(endX-x) + '%';
        segment.setAttribute('aria-hidden','true');
        graph.append(segment);
      }
    }
    for (const [x,y,label] of labels) {
      const tag = document.createElement('span');
      tag.className = 'edge-label';
      tag.style.left = x + '%';
      tag.style.top = y + 'px';
      tag.textContent = label;
      tag.setAttribute('aria-hidden','true');
      graph.append(tag);
    }
    for (const [key,node] of Object.entries(workflowNodes)) {
      if (!node.position) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'flow-card' + (key === 'interaction' ? ' entry' : key === 'seedance' ? ' planned' : '');
      button.dataset.view = key;
      button.style.left = node.position[0] + '%';
      button.style.top = node.position[1] + 'px';
      button.innerHTML = `<span class="flow-icon" aria-hidden="true">${node.icon}</span><span><strong>${key === 'interaction' ? '开始交互' : node.name}</strong><small>${node.summary}</small><span class="flow-state" data-flow-state="${key}"></span></span><span class="flow-chevron" aria-hidden="true">›</span>`;
      graph.append(button);
    }
  }

  function mountPanels() {
    for (const [key,node] of Object.entries(workflowNodes)) {
      if (key === 'review') continue;
      if (!room(key)) {
        const section = document.createElement('section');
        section.id = 'view' + cap(key);
        section.className = 'view';
        section.innerHTML = `<div class="pane pane-left"><div class="pane-header"><div class="pane-title">${node.pane}</div></div><div class="pane-body" id="${key}Workspace"></div></div><div class="pane pane-right"></div>`;
        $('viewReview').before(section);
      } else if (stageKeys.has(key)) {
        const section = room(key);
        section.querySelector('.pane-title').textContent = node.pane;
        const detail = document.createElement('div');
        detail.className = 'node-review';
        detail.id = key + 'Workspace';
        section.querySelector('.pane-left .pane-body').append(detail);
      }
      room(key).querySelector('.pane-right').innerHTML = `
        <div class="pane-header"><div class="pane-title">节点交付包</div><div class="pane-tabs" aria-label="查看方式">
          <button class="tab-btn active" data-packet-tab="fields" type="button" aria-pressed="true">字段</button>
          <button class="tab-btn" data-packet-tab="json" type="button" aria-pressed="false">JSON</button>
        </div></div><div class="pane-body" id="${key}Packets"></div>
        ${key === 'seedance' ? '<div class="pane-body video-fields-panel" id="seedancePromptFields"></div>' : ''}`;
    }
  }

  const packet = (title, route, fields, mapping, view, planned = false) =>
    ({ title, route, fields: fields ?? null, mapping, view, planned });
  const take = (value, ...keys) => value && Object.fromEntries(keys.filter(key => Object.hasOwn(value,key)).map(key => [key,value[key]]));
  const named = (key,value) => value == null ? null : { [key]:value };
  const choose = (list,key,id) => {
    const option = list?.find(item => item[id] === picked[key]) || list?.[0];
    return option || null;
  };
  const confirmed = () => state.latestTurn?.stage === 'confirmed';
  const outline = () => state.latestTurn?.draft_outline || state.session?.draft_outline;
  const locations = () => outline()?.locations?.items || [];
  const shots = () => state.storyboardResult?.storyboard_sheet?.shots || [];
  const selectOptions = (items, key, id, label) => items.map(item =>
    `<option value="${h(item[id])}" ${choose(items,key,id) === item ? 'selected' : ''}>${h(label(item))}</option>`).join('');
  const selector = (label,key,items,id,text) => items.length ? `<label>${label}<select data-pick="${key}">${selectOptions(items,key,id,text)}</select></label>` : '';
  const sceneLabel = item => item.id + ' · ' + (item.location?.name || '');
  const shotLabel = item => item.shot_id + ' · ' + (item.duration_seconds == null ? '' : item.duration_seconds + ' 秒 · ') + (item.opening_camera?.shot_size || '');
  const shotButtons = ({ shot, shotList }, key) => !shot ? '' : `<div class="shot-picker">
    <div class="shot-picker-header"><span>镜头</span><span>${h(shotLabel(shot))}</span></div>
    <div class="shot-picker-buttons" role="group" aria-label="选择镜头">
      ${shotList.map((item,index) => `<button type="button" data-shot-picker="${key}" data-shot-id="${h(item.shot_id)}"
        aria-label="镜头 ${index + 1}" aria-pressed="${item === shot}" title="${h(shotLabel(item))}">${index + 1}</button>`).join('')}
    </div>
  </div>`;
  const locationLabel = item => item.location_id + ' · ' + (item.name || '');
  const keyframeFrameStatus = shotId => {
    if (state.keyframeRunningShot === 'batch' && keyframeSelected.has(shotId)) return { label: '生成中', tone: 'running' };
    const frame = state.keyframeResult?.results?.find(item => item.shot_id === shotId);
    if (!frame) return { label: '未生成', tone: 'missing' };
    if (frame.status === 'succeeded') return { label: '已生成', tone: 'ok' };
    if (frame.status === 'needs_reframe') return { label: '需重取景', tone: 'failed' };
    return { label: frame.status === 'failed' ? '失败' : (frame.status || '待生成'), tone: 'failed' };
  };
  function keyframeBatchPanel({ shotList }) {
    if (!shotList?.length) return '';
    const running = Boolean(state.chainRunning || state.busy || state.keyframeJob);
    const selected = shotList.filter(item => keyframeSelected.has(item.shot_id));
    const blocked = selected.filter(item => !stageInput('keyframe', item.shot_id));
    return `<section class="batch-regenerate" aria-label="批量重生成首帧">
      <div class="batch-regenerate-head">
        <strong>批量重生成</strong>
        <span>勾选多个镜头，并行重新生成多张首帧（默认同时 3 个）</span>
      </div>
      <div class="batch-shot-list">
        ${shotList.map((item, index) => {
          const status = keyframeFrameStatus(item.shot_id);
          const checked = keyframeSelected.has(item.shot_id);
          return `<label class="batch-shot batch-${status.tone}${checked ? ' checked' : ''}">
            <input type="checkbox" data-keyframe-shot="${h(item.shot_id)}" ${checked ? 'checked' : ''} ${running ? 'disabled' : ''}>
            <span class="batch-shot-index">${index + 1}</span>
            <span class="batch-shot-status">${h(status.label)}</span>
          </label>`;
        }).join('')}
      </div>
      <div class="batch-regenerate-actions">
        <button type="button" data-keyframe-select-pending ${running ? 'disabled' : ''}>选中未成功</button>
        <button type="button" data-keyframe-select-all ${running ? 'disabled' : ''}>全选</button>
        <button type="button" data-keyframe-select-clear ${running || !selected.length ? 'disabled' : ''}>清除</button>
        <button class="btn-primary" type="button" data-run-keyframe-shots
          ${running || !selected.length || blocked.length ? 'disabled' : ''}
          title="${blocked.length ? '所选镜头缺少机位底图：' + h(blocked.map(item => item.shot_id).join('、')) : '重新生成勾选的首帧'}">
          ${state.keyframeRunningShot === 'batch' ? '正在批量生成…' : '重新生成选中 ' + selected.length + ' 张'}
        </button>
      </div>
      ${blocked.length ? `<p class="pane-note">${h(blocked.map(item => item.shot_id).join('、'))} 缺少可用的机位底图，请先生成架设机位。</p>` : ''}
    </section>`;
  }
  const text = (value,fallback = '—') => h(value ?? fallback);
  const block = (title,value) => value ? `<div class="review-detail"><strong>${h(title)}</strong><p>${text(value)}</p></div>` : '';
  const gallery = (items,single = false) => {
    const figures = items.filter(item => item.path || item.url).map(({ label,path,url }) => {
      const src = h(url || mediaUrl(path));
      return `<figure><a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="${h(label)}" loading="lazy"></a><figcaption>${h(label)}</figcaption></figure>`;
    });
    return figures.length ? `<div class="node-gallery${single ? ' single' : ''}">${figures.join('')}</div>` : '';
  };

  function sceneContext() {
    const art = state.artResult;
    const layout = scenePreview?.layout_stage || art?.scene_layout_stage;
    return {
      layout,
      layoutInput: scenePreview?.layout_input || (outline() && {
        schema_version: layout?.layout?.schema_version || '2.0', outline: outline(),
        ...(sceneConfig.scene_layout_overrides && { overrides: sceneConfig.scene_layout_overrides }),
      }),
      atlas: scenePreview ? scenePreview.atlas_stage : art?.scene_atlas_stage,
      atlasInput: scenePreview?.atlas_input || (layout && { locations: layout.layout?.locations, style: art?.scene_atlas_stage?.style_requested || 'auto' }),
    };
  }

  function floorPlan(place) {
    const { width_m: width, depth_m: depth } = place?.space?.bounds || {};
    const objects = place?.objects?.filter(item => Number.isFinite(item.geometry?.x_m) && Number.isFinite(item.geometry?.z_m)) || [];
    if (!(width > 0 && depth > 0) || !objects.length) return '';
    const scale = Math.min(34, 370/width, 250/depth);
    const outside = place.space.enclosure === 'open';
    const markers = objects.map((item,index) => {
      const { x_m, z_m, width_m, depth_m, rotation_deg } = item.geometry;
      const edge = item.slot?.startsWith('edge:');
      const name = item.name || item.id;
      return `<span class="floor-marker${edge ? ' edge-object' : ''}"
        style="left:${50 + 100*x_m/width}%;top:${50 + 100*z_m/depth}%;width:${Math.max(12,(width_m || .3)*scale)}px;height:${Math.max(12,(depth_m || .3)*scale)}px;--angle:${Number(rotation_deg) || 0}deg"
        title="${h(name)}" aria-hidden="true"><span>${index + 1}</span></span>`;
    }).join('');
    const directionNames = { north:'北', east:'东', south:'南', west:'西' };
    return `<div class="review-detail">
      <strong>俯视布局</strong> <small>${width} m × ${depth} m · 正向朝${directionNames[place.space.front_direction] || '北'}</small>
      <div class="floor-frame">
        <div class="floor-plan${outside ? ' outdoor' : ''}" role="img" aria-label="场景地图，编号对应下方空间锚点"
          style="width:${width*scale}px;aspect-ratio:${width}/${depth}">${markers}</div>
      </div>
      <ol class="floor-legend">${objects.map(item => `<li>${h(item.name || item.id)} · ${h(item.slot || item.kind)}${item.count > 1 ? ' ×' + h(item.count) : ''}</li>`).join('')}</ol>
    </div>`;
  }

  function showAtlasCatalog() {
    if (!atlasCatalog) return `<section class="atlas-catalog"><h3>已入库场景图集</h3><p class="pane-note">${h(atlasCatalogError || '正在加载场景图集…')}</p>${atlasCatalogError ? '<button type="button" data-reload-atlas>重新加载</button>' : ''}</section>`;
    const styles = new Map(atlasCatalog.map(entry => [entry.style, entry.style_name]));
    const entries = atlasCatalog.filter(entry => !atlasCatalogStyle || entry.style === atlasCatalogStyle);
    return `<section class="atlas-catalog"><h3>已入库场景图集</h3>
      <div class="scene-controls"><label>浏览风格<select data-atlas-catalog-style><option value="" ${!atlasCatalogStyle ? 'selected' : ''}>全部风格</option>${[...styles].map(([id,label]) => `<option value="${h(id)}" ${id === atlasCatalogStyle ? 'selected' : ''}>${h(label)}</option>`).join('')}</select></label></div>
      <p class="pane-note">${entries.length} 组场景 · ${entries.reduce((sum,entry) => sum + entry.views.length,0)} 张独立视角 · 点击图片查看原图</p>
      ${entries.map(entry => `<article data-catalog-atlas="${h(entry.atlas_id)}"><h4>${h(entry.name)}</h4>${gallery(entry.views.map(view => ({ label:atlasViewLabels[view.direction], url:view.url })))}</article>`).join('') || '<p class="pane-note">该风格暂无场景图集。</p>'}
      <p><a href="/art-library" target="_blank" rel="noopener">打开完整美术图集 ↗</a></p></section>`;
  }

  async function loadAtlasCatalog() {
    if (atlasCatalogLoading) return;
    atlasCatalogLoading = true;
    atlasCatalogError = '';
    try {
      const result = await requestJson('/api/scene-atlases');
      atlasCatalog = result.entries.sort((a,b) => Number(b.style === '3d_animation') - Number(a.style === '3d_animation'));
      if (!atlasCatalog.some(entry => entry.style === atlasCatalogStyle)) atlasCatalogStyle = '';
    } catch (error) {
      atlasCatalogError = error.message;
    } finally {
      atlasCatalogLoading = false;
      renderActive();
    }
  }

  function showSceneControls(view,context) {
    const all = context.layout?.layout?.locations?.length ? context.layout.layout.locations
      : locations().map(item => ({...item, location_id:item.id}));
    const place = choose(all,'place','location_id');
    const id = place?.location_id;
    const config = sceneConfig.scene_layout_overrides?.[id] || {};
    const storyboardSpace = sceneConfig.storyboard_space_guidance?.[id] || '';
    const opts = [...sceneStyles].map(([key,label]) => `<option value="${h(key)}" ${key === (sceneConfig.scene_atlas_style || 'auto') ? 'selected' : ''}>${h(label)}</option>`);
    const selections = sceneConfig.scene_atlas_by_location || {};
    const selectedId = id && Object.hasOwn(selections,id) ? selections[id] : '';
    const variants = (atlasCatalog || []).filter(entry => entry.scene_type === place?.type);
    const unavailable = selectedId && !variants.some(entry => entry.atlas_id === selectedId)
      ? `<option value="${h(selectedId)}" selected disabled>${h(selectedId)}</option>` : '';
    const variantOptions = variants.map(entry => `<option value="${h(entry.atlas_id)}" ${entry.atlas_id === selectedId ? 'selected' : ''}>${h(entry.name)}</option>`).join('');
    const atlasDisabled = !confirmed() || pending;
    const fields = view === 'layout'
      ? (id ? `<label>场景模板覆盖<input id="sceneTemplate" type="text" placeholder="自动识别，例如 classroom" value="${h(config.scene_type || '')}"></label>
        <label>座位数<input id="sceneSeats" type="number" min="0" placeholder="自动推导" value="${h(config.seat_count ?? '')}"></label>
        <label>分镜空间约束<textarea id="sceneStoryboardSpace" rows="3" maxlength="1600" placeholder="填写这个地点在画面中必须遵守的布局">${h(storyboardSpace)}</textarea></label>` : '')
      : `<label>自动匹配风格<select id="sceneAtlasStyle" ${atlasDisabled ? 'disabled' : ''}>${opts}</select></label>
        <label class="atlas-choice">使用的场景图集<select id="sceneAtlasChoice" ${atlasDisabled || (!variantOptions && !selectedId) ? 'disabled' : ''}>
          <option value="">按风格自动选择</option>${variantOptions}${unavailable}</select></label>`;
    const currentMatch = context.atlas?.matched?.find(entry => entry.location_id === id);
    const matchedAtlas = atlasCatalog?.find(entry => entry.atlas_id === currentMatch?.atlas_id);
    const shownViews = matchedAtlas ? matchedAtlas.views.map(view => ({ label:atlasViewLabels[view.direction], url:view.url }))
      : (context.atlas?.bindings?.[id] || []).map(image => ({ label:image.id, path:image.image }));
    const appliedId = state.artResult?.scene_atlas_stage?.matched?.find(entry => entry.location_id === id)?.atlas_id;
    const overview = view === 'layout'
      ? block('地点空间', [place?.type,place?.space?.enclosure].filter(Boolean).join(' · ')) + floorPlan(place)
      : gallery(shownViews) + block('当前匹配', matchedAtlas?.name || currentMatch?.atlas_id ||
          (context.atlas && id ? '此地点没有命中所选图集，交给美术资产生成。' : '')) +
        (state.artResult && currentMatch?.atlas_id !== appliedId ? '<p class="pane-note">重新运行美术资产后应用到下游节点。</p>' : '');
    const layoutErrors = context.layout?.layout?.errors || [];
    const controls = `<div class="scene-controls">${selector('地点','place',all,'location_id',locationLabel)}${fields}</div>
      <div class="action-row"><button type="button" class="btn-primary" data-preview="${view}" ${!confirmed() || pending ? 'disabled' : ''}>${pending ? '正在读取…' : view === 'layout' ? '预览空间契约' : '查找四视图'}</button>
      <button type="button" data-view="art">查看美术资产</button></div>
      <div class="scene-review node-review">${!confirmed() ? '<p class="pane-note">等待大纲定稿。</p>' : view === 'atlas'
        ? '<p class="pane-note">选择后自动保存，供下次运行美术资产使用。</p>'
        : '<p class="pane-note">场景设置用于本会话下一次生成。分镜空间约束会覆盖这个地点在分镜输入中的空间说明。</p>'}
      ${previewError ? block('预览异常',previewError) : ''}${layoutErrors.length ? block('布局校验',layoutErrors.join('\n')) : ''}${overview}</div>`;
    return view === 'atlas' ? controls + showAtlasCatalog() : controls;
  }

  async function loadScene(view, update = false) {
    if (!confirmed() || pending) return;
    let options = sceneConfig;
    if (update && view === 'layout') {
      const id = room(view).querySelector('[data-pick="place"]')?.value;
      if (id) {
        const template = $('sceneTemplate').value.trim();
        const seats = $('sceneSeats').value;
        if (!$('sceneSeats').checkValidity()) {
          $('sceneSeats').reportValidity();
          return;
        }
        const overrides = { ...sceneConfig.scene_layout_overrides };
        if (template || seats !== '') {
          Object.defineProperty(overrides,id,{ enumerable:true, configurable:true, value:{
            ...(template && { scene_type:template }), ...(seats !== '' && { seat_count:Number(seats) }),
          } });
        } else delete overrides[id];
        const guidance = $('sceneStoryboardSpace').value.trim();
        const storyboardSpace = { ...sceneConfig.storyboard_space_guidance };
        if (guidance) Object.defineProperty(storyboardSpace,id,{ enumerable:true, configurable:true, value:guidance });
        else delete storyboardSpace[id];
        options = { ...options, scene_layout_overrides:overrides, storyboard_space_guidance:storyboardSpace };
        if (template !== (sceneConfig.scene_layout_overrides?.[id]?.scene_type || '') &&
            Object.hasOwn(sceneConfig.scene_atlas_by_location || {},id)) {
          options.scene_atlas_by_location = { ...sceneConfig.scene_atlas_by_location };
          delete options.scene_atlas_by_location[id];
        }
      }
    }
    if (update && view === 'atlas') {
      const style = $('sceneAtlasStyle').value;
      options = { ...options, scene_atlas_style:style };
      if (style !== (sceneConfig.scene_atlas_style || 'auto')) delete options.scene_atlas_variant;
      const id = room(view).querySelector('[data-pick="place"]')?.value;
      const choice = $('sceneAtlasChoice');
      if (id && choice && !choice.disabled) {
        const selections = { ...sceneConfig.scene_atlas_by_location, [id]:choice.value };
        if (!choice.value) delete selections[id];
        options.scene_atlas_by_location = selections;
      }
    }
    const token = {};
    pending = token;
    previewError = '';
    renderActive();
    try {
      const result = await requestJson('/api/scene-preview', { method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify({ session_id:state.session.session_id, ...options }) });
      if (pending !== token) return;
      sceneConfig = options;
      localStorage.setItem('workflow-scene-options:' + revision,JSON.stringify(options));
      scenePreview = result;
      for (const style of result.styles || []) sceneStyles.set(style.id,style.label);
    } catch (error) {
      if (pending === token) previewError = error.message;
    } finally {
      if (pending === token) {
        pending = null;
        render();
      }
    }
  }

  function outlineReview() {
    const draft = outline();
    if (!draft) return '<p class="pane-note">等待交互节点生成大纲草稿。</p><button data-view="interaction" type="button">开始交互</button>';
    const dir = draft.direction || {};
    const duration = dir.duration_range;
    return `<h2>${h(draft.meta?.title_zh || draft.meta?.title_en || '大纲草稿')}</h2>
      <p>${text(draft.meta?.logline)}</p>
      ${block('画风',dir.visual_style?.label)}${block('镜头感',dir.camera_feel?.label)}
      ${duration ? block('目标时长',`${duration.min_sec}–${duration.max_sec} 秒`) : ''}
      ${block('地点',locations().map(item => item.name).join('、'))}
      ${block('角色',(draft.characters?.items || []).map(item => item.name).join('、'))}
      ${block('情节',(draft.story_beats?.items || []).map(beat => beat.visual_action).filter(Boolean).join('\n'))}
      <button data-view="interaction" type="button">返回交互修改</button>`;
  }

  function selectedStage(key) {
    const result = state[key + 'Result'];
    const scenes = state.scriptResult?.script?.scenes || [];
    const scene = choose(scenes,key,'id');
    const sceneId = scene?.id;
    const shotList = key === 'storyboard' && sceneId ? shots().filter(item => item.scene_id === sceneId) : shots();
    const shot = choose(shotList,key + 'Shot','shot_id');
    const persistedInput = key === 'storyboard' ? result?.storyboard_inputs?.find(item => item.scene_id === sceneId) : null;
    return { result,scenes,scene,sceneId,shotList,shot,persistedInput };
  }

  function stageReview(key,s) {
    const { result,scenes,scene,sceneId,shotList,shot } = s;
    const scenePicker = selector('场次',key,scenes,'id',sceneLabel);
    const shotPicker = selector('镜头',key + 'Shot',shotList,'shot_id',shotLabel);
    const controls = content => content ? `<div class="review-controls">${content}</div>` : '';
    if (key === 'script') return controls(scenePicker) + (scene ? block('场次正文',scene.script) +
      block('空间信息',scene.spatial_context) + block('锁定台词',(scene.locked_dialogue || []).map(x => `${x.speaker} · ${x.line}`).join('\n')) : '');
    if (key === 'action') {
      const actions = result?.action_results?.find(item => item.scene_id === sceneId);
      return controls(scenePicker) + (actions?.action_sequence || []).map(item =>
        `<div class="review-detail"><span class="act-time">${text(item.start_seconds)}–${text(item.end_seconds)} 秒</span>${text(item.action)}
          ${item.line ? `<p>${text(item.speaker)} · ${text(item.line)}</p>` : ''}</div>`).join('');
    }
    if (key === 'storyboard') return controls(scenePicker + shotPicker) + (shot ? block('开场机位',shot.opening_camera?.angle) +
      block('合镜理由',shot.grouping_reason) + block('运镜与切点',[shot.camera_movement,shot.transition_to_next].filter(Boolean).join(' · ')) : '');
    if (key === 'art') {
      const groups = {
        character: { name:'人物', items:(result?.characters || []).map(item => ({ label:item.name || item.id, path:item.image })) },
        prop: { name:'道具', items:(result?.props || []).map(item => ({ label:item.name || item.id, path:item.image })) },
        location: { name:'场景', items:Object.values(result?.downstream_bindings?.scene_views_by_location || {}).flat()
          .map(item => ({ label:item.id, path:item.image })) },
      };
      const category = picked.artKind || 'character';
      return result ? `<div class="review-controls"><label>资产类型<select data-pick="artKind">${Object.entries(groups).map(([id,group]) =>
        `<option value="${id}" ${id === category ? 'selected' : ''}>${group.name}</option>`).join('')}</select></label></div>` +
        (gallery(groups[category].items) || '<p class="pane-note">此类资产暂无成图。</p>') : '';
    }
    const output = result?.results?.find(item => item.shot_id === shot?.shot_id);
    if (key === 'camera_fallback') {
      const meta = output?.meta;
      const box = meta?.crop_box;
      return controls(shotPicker) + gallery([
        { label:'场景原图 · ' + meta?.reference_view_id, path:meta?.source_image },
        { label:meta?.method === 'crop' ? '裁剪底图' : meta?.note ? '退回整图 · 景别未匹配' : '保留整图', path:output?.camera_base_image },
      ]) + block('裁剪框', box && `左 ${box.x} px · 上 ${box.y} px · ${box.width} × ${box.height} px`) +
        block('参考图调整', meta?.requested_view_id && meta.requested_view_id !== meta.reference_view_id
          ? `${meta.requested_view_id} → ${meta.reference_view_id}` : '') +
        block('本镜取景', [meta?.seat_framing?.label, meta?.target_shot_size, output?.framing?.opening_camera?.angle]
          .filter(Boolean).join(' · ')) +
        block('构图说明', output?.issue || meta?.note || result?.framing_note);
    }
    const path = key === 'camera' ? output?.camera_base_image
      : output?.first_frame_image || output?.first_frame?.file_path || output?.candidate_image;
    const placements = output?.placement_plan?.placements || [];
    const attempt = result?.shot_attempt?.shot_id === shot?.shot_id ? result?.shot_attempt : null;
    const shotAction = key === 'keyframe' && shot ? controls(`<button class="btn-primary" type="button" data-run-keyframe-shot="${h(shot.shot_id)}"
      ${state.chainRunning || state.busy || !stageInput('keyframe',shot.shot_id) ? 'disabled' : ''}>
      ${state.keyframeRunningShot === shot.shot_id ? '正在生成本镜…' : path ? '重新生成本镜首帧' : '生成本镜首帧'}</button>`) : '';
    const batchPanel = key === 'keyframe' ? keyframeBatchPanel(s) : '';
    return (key === 'keyframe' ? shotButtons(s,key) + shotAction + batchPanel : controls(shotPicker)) +
      gallery([ { label:key === 'camera' ? '无人机位底图' : '首帧', path },
      ...(output?.previous_frame_image ? [{ label: '补跑前的首帧', path: output.previous_frame_image }] : []),
    ],true) +
      (key === 'keyframe' && shot ? videoPromptEditor(key, shot) : '') +
      (key === 'keyframe' && output ? block('该首帧使用的底图来源',workflowNodes[output.camera_source ?? result.camera_source ?? 'camera'].name) : '') +
      (key === 'keyframe' && output?.edit_reference ? block('生图参考', output.edit_reference.mode === 'repair'
        ? ['修补本镜已有首帧', output.continuity_reference_shot_id && ('连续参考 ' + output.continuity_reference_shot_id)].filter(Boolean).join(' · ')
        : output.edit_reference.shot_id + (output.edit_reference.mode === 'edit' ? ' · 沿用构图'
          : output.continuity_reference_shot_id ? ' · 场景与道具连续参考' : ' · 人物与道具参考')) : '') +
      (key === 'keyframe' && placements.length ? block('底图人物摆位', placements.map(person =>
        [person.character_id, person.position, person.pose, person.occlusion].filter(Boolean).join(' · ')).join('\n')) : '') +
      (key === 'keyframe' ? block('摆位说明', result?.placement_note) : '') +
      (key === 'keyframe' ? block('取景调整原因', output?.reframe_reason) : '') +
      (key === 'keyframe' && attempt?.status !== 'succeeded' ? block('本次生成失败', attempt?.issue) : '') +
      block('生成结果',path && output?.status === 'needs_review' ? '已生成' : output?.issue || output?.status);
  }

  function videoSpec(s) {
    const shot = s.shot;
    const image = state.keyframeResult?.results?.find(item => item.shot_id === shot?.shot_id);
    const path = image?.first_frame?.file_path || image?.first_frame_image;
    return { shot,path };
  }

  // 视频 Prompt 覆盖：工作台直接改、按镜保存，seedance-node-v1 生成时优先用这里的文本。
  let videoPrompts = {};
  let videoPromptsFor = '';
  let videoPromptsLoading = false;
  let videoPromptSaving = false;
  let videoPromptDrafts = {};
  let videoPromptNotice = '';
  let videoFieldErrors = {};
  let videoFieldDurationChanged = {};
  let videoModes = {};
  let videoModeSaving = false;
  let videoModeNotice = '';
  let videoDurations = {};
  let videoDurationLimits = { min: 4, max: 15 };
  let videoDurationSaving = false;
  let videoDurationNotice = '';

  const videoDuration = shot => videoDurations[shot.shot_id] ?? shot.shot_spec?.shot?.duration_seconds ?? shot.duration_seconds;

  function durationSelector(shot, busy) {
    const chosen = videoDurations[shot.shot_id];
    const original = shot.shot_spec?.shot?.duration_seconds ?? shot.duration_seconds;
    const options = [];
    for (let seconds = Math.ceil(videoDurationLimits.min); seconds <= videoDurationLimits.max; seconds++) {
      options.push(`<option value="${seconds}"${chosen === seconds ? ' selected' : ''}>${seconds} 秒</option>`);
    }
    return `<select data-seedance-duration="${h(shot.shot_id)}" aria-label="${h(shot.shot_id)} 生成时长"${busy ? ' disabled' : ''}>
      <option value=""${chosen == null ? ' selected' : ''}>跟随分镜（${h(original)} 秒）</option>${options.join('')}
    </select>`;
  }

  function generatedPrompt(shot) {
    try {
      if (!shot?.shot_spec) return '';
      const frame = state.keyframeResult?.results?.find(item => item.shot_id === shot.shot_id);
      const camera = frame?.camera_override ?? state.cameraResult?.results?.find(item => item.shot_id === shot.shot_id);
      const framing = camera?.framing;
      const spec = framing ? {
        ...shot.shot_spec,
        scene_layout: framing.scene_layout,
        camera_movement: framing.camera_movement ?? shot.camera_movement,
      } : shot.shot_spec;
      return seedancePromptPreview(spec, videoDuration(shot));
    } catch {
      return '';
    }
  }

  async function loadVideoPrompts() {
    const sid = state.session?.session_id;
    if (!sid || videoPromptsLoading || videoPromptsFor === sid) return;
    videoPromptsLoading = true;
    renderActive();
    try {
      const result = await requestJson('/api/node/seedance/prompts?session_id=' + encodeURIComponent(sid));
      if (state.session?.session_id === sid) {
        videoPrompts = result.prompts || {};
        videoModes = result.modes || {};
        videoDurations = result.durations || {};
        videoDurationLimits = result.duration_limits || { min: 4, max: 15 };
        videoPromptsFor = sid;
        videoPromptNotice = '';
      }
    } catch (error) {
      videoPromptNotice = '读取已保存 Prompt 失败：' + error.message;
    } finally {
      videoPromptsLoading = false;
      renderActive();
    }
  }

  async function saveVideoPrompt(shotId, reset = false, fromFields = false) {
    const sid = state.session?.session_id;
    if (!sid || videoPromptsFor !== sid || videoPromptsLoading || videoPromptSaving) return;
    const prompt = reset ? null : videoPromptDrafts[shotId];
    if (prompt === undefined) return;
    if (!reset && Object.keys(videoFieldErrors[shotId] || {}).length) return;
    videoPromptSaving = true;
    videoPromptNotice = '正在保存…';
    renderActive(true);
    try {
      // 字段里的总时长也用于实际视频执行，避免正文与生成参数不一致。
      if (fromFields && !reset && videoFieldDurationChanged[shotId]) {
        const duration = JSON.parse(prompt).shot.duration_seconds;
        const shot = shots().find(item => item.shot_id === shotId);
        if (duration !== videoDuration(shot)) {
          if (!Number.isSafeInteger(duration) || duration < videoDurationLimits.min || duration > videoDurationLimits.max) {
            throw new Error(`总时长必须是 ${videoDurationLimits.min}～${videoDurationLimits.max} 秒之间的整数`);
          }
          const result = await requestJson('/api/node/seedance/duration', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session_id: sid, shot_id: shotId, duration_seconds: duration }) });
          if (state.session?.session_id !== sid) return;
          videoDurations = result.durations || {};
        }
      }
      const result = await requestJson('/api/node/seedance/prompt', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: sid, shot_id: shotId, prompt }) });
      if (state.session?.session_id === sid) {
        videoPrompts = result.prompts || {};
        delete videoPromptDrafts[shotId];
        delete videoFieldErrors[shotId];
        delete videoFieldDurationChanged[shotId];
        videoPromptNotice = prompt?.trim() ? '已保存，生成视频时使用这段 Prompt' : '已恢复自动生成';
      }
    } catch (error) {
      if (state.session?.session_id === sid) videoPromptNotice = '保存失败：' + error.message;
    } finally {
      videoPromptSaving = false;
      renderActive(true);
    }
  }

  async function saveVideoMode(shotId, mode) {
    const sid = state.session?.session_id;
    if (!sid || videoModeSaving || videoDurationSaving || videoPromptsLoading || state.seedanceJob || state.chainRunning) return;
    videoModeSaving = true;
    videoModeNotice = '正在保存视频模式…';
    renderActive();
    try {
      const result = await requestJson('/api/node/seedance/mode', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: sid, shot_id: shotId, mode: mode || null }) });
      if (state.session?.session_id === sid) {
        videoModes = result.modes || {};
        videoModeNotice = shotId + (mode ? ' 已保存为 ' + mode : ' 已恢复跟随分镜');
      }
    } catch (error) {
      if (state.session?.session_id === sid) videoModeNotice = '视频模式保存失败：' + error.message;
    } finally {
      videoModeSaving = false;
      renderActive();
    }
  }

  function seedanceMode(shot) {
    const list = shots();
    const next = list[list.findIndex(item => item.shot_id === shot.shot_id) + 1];
    const nextFrame = state.keyframeResult?.results?.find(item => item.shot_id === next?.shot_id);
    const tail = nextFrame?.first_frame?.file_path || nextFrame?.first_frame_image;
    const chosen = videoModes[shot.shot_id] ?? '';
    const transition = chosen || shot.transition_to_next;
    const error = chosen === 'continuous' && !tail
      ? next ? '下一镜 ' + next.shot_id + ' 缺首帧，请先生成或改选 cut' : '没有下一镜，请改选 cut' : '';
    return { chosen, next, tail, error, mode: transition === 'continuous' && tail ? 'continuous' : 'cut' };
  }

  async function saveVideoDuration(shotId, value) {
    const sid = state.session?.session_id;
    if (!sid || videoDurationSaving || videoModeSaving || videoPromptsLoading || state.seedanceJob || state.chainRunning) return;
    videoDurationSaving = true;
    videoDurationNotice = '正在保存生成时长…';
    renderActive();
    try {
      const result = await requestJson('/api/node/seedance/duration', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: sid, shot_id: shotId, duration_seconds: value === '' ? null : Number(value) }) });
      if (state.session?.session_id === sid) {
        videoDurations = result.durations || {};
        videoDurationNotice = shotId + (value === '' ? ' 已恢复分镜时长' : ' 生成时长已保存为 ' + value + ' 秒');
      }
    } catch (error) {
      if (state.session?.session_id === sid) videoDurationNotice = '生成时长保存失败：' + error.message;
    } finally {
      videoDurationSaving = false;
      renderActive();
    }
  }

  // 有首帧、能直接生成的镜头（并行批量用）。
  function seedanceReadyShots() {
    return shots().filter(item => {
      const frame = state.keyframeResult?.results?.find(x => x.shot_id === item.shot_id);
      return Boolean(frame?.first_frame?.file_path || frame?.first_frame_image) && !seedanceMode(item).error;
    }).map(item => item.shot_id);
  }

  /** 每出一镜就展示一镜：所有已生成结果按镜列出，视频直接可播，并给出本地文件路径。 */
  function seedanceResultsGallery() {
    const results = state.seedanceResult?.results || [];
    if (!results.length) return '';
    const cards = results.map(item => {
      const path = item.video?.file_path;
      const modeLabel = item.mode === 'continuous' ? '首帧 + 尾帧模式' : '首帧模式';
      if (item.status === 'succeeded' && path) {
        return `<figure class="video-card" data-video-shot="${h(item.shot_id)}">
          <video class="shot-video" controls preload="metadata" src="${h(mediaUrl(path))}"></video>
          <figcaption>${h(item.shot_id)} · ${h(modeLabel)} · 任务 ${h(item.task_id || '—')}<br>
          <code class="video-path">已保存：${h(path)}</code></figcaption>
        </figure>`;
      }
      const label = item.status === 'running' || item.status === 'queued' ? '生成中…'
        : item.status === 'blocked' ? '未提交' : item.status;
      return `<p class="pane-note" data-video-shot="${h(item.shot_id)}">${h(item.shot_id)}：${h(label)}${item.error?.message ? ' · ' + h(item.error.message) : ''}</p>`;
    }).join('');
    return `<section class="node-review" id="seedanceResults"><h3>视频结果（${results.filter(item => item.status === 'succeeded').length}/${results.length}）</h3>${cards}</section>`;
  }

  /** 勾选镜头并行生成：可以只选几个，也可以一键全选/选未生成/生成全部。 */
  function seedancePicker(busy) {
    const resultById = new Map((state.seedanceResult?.results || []).map(item => [item.shot_id, item]));
    const rows = shots().map(item => {
      const sid = item.shot_id;
      const frame = state.keyframeResult?.results?.find(x => x.shot_id === sid);
      const modeInfo = seedanceMode(item);
      const ready = Boolean(frame?.first_frame?.file_path || frame?.first_frame_image) && !modeInfo.error;
      const res = resultById.get(sid);
      const status = modeInfo.error ? '缺尾帧' : !ready ? '缺首帧'
        : !res ? '未生成'
          : res.status === 'succeeded' ? '已生成'
            : res.status === 'running' || res.status === 'queued' ? '生成中' : res.status;
      const mode = modeInfo.mode === 'continuous' ? '首尾帧' : '首帧';
      const tone = ready && status === '已生成' ? 'ok' : ready ? 'todo' : 'off';
      return `<div class="seedance-pick">
        <label><input type="checkbox" data-seedance-select="${h(sid)}"${seedanceSelected.has(sid) ? ' checked' : ''}${ready && !busy ? '' : ' disabled'}>
        <span>${h(sid)} · ${h(mode)} · ${h(videoDuration(item) ?? '?')}s</span></label>
        ${durationSelector(item, busy)}
        <select data-seedance-mode="${h(sid)}" aria-label="${h(sid)} 视频模式"${busy ? ' disabled' : ''}>
          <option value=""${modeInfo.chosen ? '' : ' selected'}>跟随分镜</option>
          <option value="continuous"${modeInfo.chosen === 'continuous' ? ' selected' : ''}${modeInfo.next ? '' : ' disabled'}>continuous（首尾帧）</option>
          <option value="cut"${modeInfo.chosen === 'cut' ? ' selected' : ''}>cut（仅首帧）</option>
        </select>
        <span class="seedance-pick-status ${tone}">${h(status)}</span>
        ${modeInfo.error ? `<small class="seedance-mode-error">${h(modeInfo.error)}</small>` : ''}
      </div>`;
    }).join('');
    const readyCount = seedanceReadyShots().length;
    const selectedCount = [...seedanceSelected].filter(id => seedanceReadyShots().includes(id)).length;
    return `<section class="node-review" id="seedancePicker">
      <h3>选择镜头并行生成</h3>
      <p class="pane-note">逐镜选择，修改后自动保存。continuous 使用本镜首帧 + 下一镜首帧；cut 只使用本镜首帧。</p>
      ${videoModeNotice ? `<p class="pane-note" role="status">${h(videoModeNotice)}</p>` : ''}
      ${videoDurationNotice ? `<p class="pane-note" role="status">${h(videoDurationNotice)}</p>` : ''}
      <div class="prompt-actions seedance-pick-actions">
        <button type="button" data-seedance-select-all${readyCount && !busy ? '' : ' disabled'}>全选</button>
        <button type="button" data-seedance-select-pending${readyCount && !busy ? '' : ' disabled'}>选未生成</button>
        <button type="button" data-seedance-select-clear${seedanceSelected.size ? '' : ' disabled'}>清空</button>
      </div>
      <div class="seedance-pick-list">${rows || '<p class="pane-note">还没有镜头。</p>'}</div>
      <div class="prompt-actions">
        <button type="button" data-run-seedance-selected${selectedCount && !busy ? '' : ' disabled'}>${busy ? '并行生成中…' : `并行生成所选（${selectedCount}）`}</button>
        <button type="button" data-run-seedance-batch${readyCount && !busy ? '' : ' disabled'}>${busy ? '并行生成中…' : `生成全部（${readyCount}）`}</button>
      </div>
    </section>`;
  }

  function videoPromptEditor(key, shot) {
    const shotId = shot.shot_id;
    const generated = generatedPrompt(shot);
    const saved = Object.hasOwn(videoPrompts, shotId);
    const original = videoPrompts[shotId] ?? generated;
    const draft = videoPromptDrafts[shotId] ?? original;
    const disabled = videoPromptsLoading || videoPromptSaving || videoPromptsFor !== state.session?.session_id;
    const source = saved ? '已保存自定义 Prompt' : generated ? '自动生成（来自镜头规格）' : '可手动填写 Prompt';
    return `<section class="node-review">
      <h3 id="${key}PromptHeading">Seedance 视频 Prompt</h3>
      <p class="pane-note">${h(source)}${videoPromptsLoading ? ' · 正在读取已保存的 Prompt' : ''}<span data-video-prompt-dirty${draft === original ? ' hidden' : ''}> · 有未保存修改</span></p>
      <textarea class="prompt-editor" data-seedance-prompt="${h(shotId)}" rows="16" spellcheck="false"
        aria-labelledby="${key}PromptHeading" placeholder="直接编辑发给 Seedance 的提示词"${disabled ? ' disabled' : ''}>
${h(draft)}</textarea>
      <div class="prompt-actions">
        <button type="button" data-seedance-prompt-save="${h(shotId)}"${disabled || draft === original ? ' disabled' : ''}>保存 Prompt</button>
        <button type="button" data-seedance-prompt-reset="${h(shotId)}"${disabled || !saved ? ' disabled' : ''}>恢复自动生成</button>
      </div>
      ${videoPromptNotice ? `<p class="pane-note" role="status">${h(videoPromptNotice)}</p>` : ''}
    </section>`;
  }

  // 字段编辑和整段文本编辑共用按镜草稿、保存接口与实际生成输入。
  function videoFieldDocument(shot) {
    let base;
    try { base = JSON.parse(generatedPrompt(shot)); } catch {
      base = { scene_layout: '', camera_movement: '', music: false,
        shot: { duration_seconds: videoDuration(shot), characters: [], action_sequence: [], continuity_locks: [] } };
    }
    const source = videoPromptDrafts[shot.shot_id] ?? videoPrompts[shot.shot_id];
    let value = base, legacy = false;
    if (source !== undefined) {
      try {
        const parsed = JSON.parse(source);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
            || !parsed.shot || typeof parsed.shot !== 'object' || Array.isArray(parsed.shot)) throw new Error();
        value = { ...base, ...parsed, shot: { ...base.shot, ...parsed.shot } };
      } catch { legacy = true; }
    }
    // 自动拼装会省略空台词和道具，表单仍展示它们，方便用户补写。
    if (Array.isArray(value.shot.action_sequence)) {
      value.shot.action_sequence = value.shot.action_sequence.map(action =>
        action && typeof action === 'object' ? { ...action, speaker: action.speaker ?? '', line: action.line ?? '', props: action.props ?? '' } : action);
    }
    return { value, legacy };
  }

  const videoFieldNames = { scene_layout: '场景布局', camera_movement: '运镜', music: '背景音乐', shot: '镜头内容',
    duration_seconds: '总时长（秒）', characters: '角色', id: '角色 ID', appearance: '角色外观',
    action_sequence: '动作序列', start_seconds: '开始时间（秒）', end_seconds: '结束时间（秒）',
    action: '动作', speaker: '说话人', line: '台词', props: '道具', continuity_locks: '连续性约束' };

  function videoFieldControls(value, path, shotId, disabled) {
    const key = path.at(-1);
    const label = typeof key === 'number' ? '第 ' + (key + 1) + ' 项' : videoFieldNames[key] || key;
    const name = path.map(part => typeof part === 'number' ? '[' + part + ']' : part).join('.').replaceAll('.[', '[');
    const pathAttr = h(JSON.stringify(path));
    const off = disabled ? ' disabled' : '';
    if (value && typeof value === 'object') {
      const entries = Array.isArray(value) ? value.map((item, index) => [index, item]) : Object.entries(value);
      return `<fieldset class="video-field-group"><legend>${h(label)} <code>${h(name)}</code></legend>
        ${entries.map(([part, item]) => videoFieldControls(item, [...path, part], shotId, disabled)).join('')}
        ${Array.isArray(value) ? `<button type="button" data-video-field-add="${h(shotId)}" data-video-field-path="${pathAttr}"${off}>添加${h(label)}</button>` : ''}
        ${typeof key === 'number' ? `<button type="button" class="video-field-remove" data-video-field-remove="${h(shotId)}" data-video-field-path="${pathAttr}"${off}>删除这一项</button>` : ''}
      </fieldset>`;
    }
    const kind = typeof value;
    const attrs = `data-video-field="${h(shotId)}" data-video-field-path="${pathAttr}" data-video-field-type="${kind}" aria-label="${h(name)}"${off}`;
    const error = videoFieldErrors[shotId]?.[JSON.stringify(path)];
    const control = kind === 'boolean'
      ? `<select ${attrs}><option value="false"${value ? '' : ' selected'}>false（关闭）</option><option value="true"${value ? ' selected' : ''}>true（开启）</option></select>`
      : kind === 'number' ? `<input type="number" step="any" value="${h(error?.value ?? value)}" ${attrs}>`
        : `<textarea rows="${String(value ?? '').length > 80 ? 4 : 2}" spellcheck="false" ${attrs}>\n${h(value ?? '')}</textarea>`;
    const durationNote = name === 'shot.duration_seconds'
      ? `<small class="pane-note">当前生成时长：${h(videoDuration(shots().find(item => item.shot_id === shotId)))} 秒。修改本字段并保存会同步生成时长，请同时调整动作时间。</small>` : '';
    const field = `<label class="video-field"><span>${h(label)} <code>${h(name)}</code></span>${control}${durationNote}</label>`;
    return typeof key === 'number' ? `<div class="video-field-item">${field}<button type="button" class="video-field-remove" data-video-field-remove="${h(shotId)}" data-video-field-path="${pathAttr}"${off}>删除这一项</button></div>` : field;
  }

  function videoPromptFields() {
    const list = shots();
    const shot = list.find(item => item.shot_id === picked.videoPromptShot) || list[0];
    if (!shot) return '<h3>逐镜 Prompt 字段编辑</h3><p class="pane-note">生成分镜后可选择镜头并编辑字段。</p>';
    const sid = shot.shot_id;
    const { value, legacy } = videoFieldDocument(shot);
    const dirty = Object.hasOwn(videoPromptDrafts, sid) || Object.keys(videoFieldErrors[sid] || {}).length > 0;
    const disabled = videoPromptsLoading || videoPromptSaving || videoDurationSaving || videoPromptsFor !== state.session?.session_id;
    return `<section class="video-field-editor" data-video-fields-shot="${h(sid)}">
      <h3>逐镜 Prompt 字段编辑</h3>
      <p class="pane-note">选择镜号，修改下面各字段，保存后会拼装为该镜头实际使用的 Prompt。</p>
      <div class="video-field-shots" role="group" aria-label="选择要修改 Prompt 的镜头">
        ${list.map(item => `<button type="button" data-video-prompt-shot="${h(item.shot_id)}" aria-pressed="${item === shot}">${h(item.shot_id)}${Object.hasOwn(videoPromptDrafts, item.shot_id) ? ' *' : ''}</button>`).join('')}
      </div>
      <h4>${h(sid)} · Prompt 字段</h4>
      ${legacy ? '<p class="pane-note">原有整段 Prompt 无法拆成字段，仍保留在左侧文本框。下方先显示分镜字段，保存字段后才会替换原有整段 Prompt。</p>' : ''}
      <p class="pane-note" data-video-fields-state role="status">${h(videoPromptNotice || (dirty ? '有未保存修改' : Object.hasOwn(videoPrompts, sid) ? '已保存自定义 Prompt' : '来自镜头规格'))}</p>
      ${Object.entries(value).map(([key, item]) => videoFieldControls(item, [key], sid, disabled)).join('')}
      <div class="prompt-actions">
        <button type="button" data-video-fields-save="${h(sid)}"${disabled || !dirty || Object.keys(videoFieldErrors[sid] || {}).length ? ' disabled' : ''}>保存本镜字段</button>
        <button type="button" data-video-fields-discard="${h(sid)}"${disabled || !dirty ? ' disabled' : ''}>撤销未保存修改</button>
        <button type="button" data-seedance-prompt-reset="${h(sid)}"${disabled || !Object.hasOwn(videoPrompts, sid) ? ' disabled' : ''}>恢复自动拼装</button>
      </div>
      <details class="video-field-preview"><summary>查看拼装后的 Prompt</summary><pre data-video-fields-preview>${h(videoPromptDrafts[sid] ?? videoPrompts[sid] ?? generatedPrompt(shot))}</pre></details>
    </section>`;
  }

  function renderVideoPromptFields(refresh = false) {
    const panel = $('seedancePromptFields');
    if (!panel) return;
    const html = videoPromptFields();
    const focused = document.activeElement;
    const selected = shots().find(item => item.shot_id === picked.videoPromptShot) || shots()[0];
    if (!refresh && focused?.dataset?.videoField === selected?.shot_id && panel.contains(focused)) return;
    if (refresh || panel._lastFields !== html) {
      panel.innerHTML = html;
      panel._lastFields = html;
    }
  }

  function updateVideoFieldDraft(shotId, value) {
    videoPromptDrafts[shotId] = JSON.stringify(value, null, 2);
    videoPromptNotice = '';
    // 输入时只同步状态与整段预览，不重建表单，保留光标。
    const panel = $('seedancePromptFields');
    const invalid = Object.keys(videoFieldErrors[shotId] || {}).length > 0;
    const save = panel?.querySelector('[data-video-fields-save]');
    if (save) save.disabled = invalid;
    const discard = panel?.querySelector('[data-video-fields-discard]');
    if (discard) discard.disabled = false;
    const status = panel?.querySelector('[data-video-fields-state]');
    if (status) status.textContent = invalid ? '数字字段必须填写有效数字' : '有未保存修改，点击“保存本镜字段”后用于生成';
    const preview = panel?.querySelector('[data-video-fields-preview]');
    if (preview) preview.textContent = videoPromptDrafts[shotId];
    for (const editor of document.querySelectorAll('[data-seedance-prompt]')) {
      if (editor.dataset.seedancePrompt !== shotId) continue;
      editor.value = videoPromptDrafts[shotId];
      const section = editor.closest?.('section');
      const savePrompt = section?.querySelector('[data-seedance-prompt-save]');
      if (savePrompt) savePrompt.disabled = invalid;
      const indicator = section?.querySelector('[data-video-prompt-dirty]');
      if (indicator) indicator.hidden = false;
    }
  }

  function editVideoField(editor) {
    const shotId = editor.dataset.videoField;
    const shot = shots().find(item => item.shot_id === shotId);
    if (!shot || editor.disabled) return;
    const path = JSON.parse(editor.dataset.videoFieldPath);
    if (path.length === 2 && path[0] === 'shot' && path[1] === 'duration_seconds') videoFieldDurationChanged[shotId] = true;
    const { value } = videoFieldDocument(shot);
    const kind = editor.dataset.videoFieldType;
    const invalid = kind === 'number' && (!editor.value.trim() || !Number.isFinite(Number(editor.value)));
    const errors = videoFieldErrors[shotId] ||= {};
    if (invalid) errors[JSON.stringify(path)] = { value: editor.value };
    else {
      delete errors[JSON.stringify(path)];
      let parent = value;
      for (const part of path.slice(0, -1)) parent = parent[part];
      parent[path.at(-1)] = kind === 'number' ? Number(editor.value) : kind === 'boolean' ? editor.value === 'true' : editor.value;
    }
    updateVideoFieldDraft(shotId, value);
  }

  function seedanceReview(s) {
    const { shot,path } = videoSpec(s);
    const galleryHtml = seedanceResultsGallery();
    const running = Boolean(state.seedanceJob);
    const busy = running || state.chainRunning || videoModeSaving || videoDurationSaving || videoPromptSaving || videoPromptsLoading || videoPromptsFor !== state.session?.session_id;
    const picker = seedancePicker(busy);
    if (!shot) return `<p class="pane-note">生成分镜后可查看逐镜视频 Prompt。</p>
      ${picker}${galleryHtml}`;
    const shotId = shot.shot_id;
    const result = state.seedanceResult?.results?.find(item => item.shot_id === shotId);
    const modeInfo = seedanceMode(shot);
    const canSubmit = Boolean(path) && !busy && !modeInfo.error;
    const events = (state.seedanceEvents || []).slice(-5);
    const statusLine = running ? '正在生成视频（网关通常需要 2～4 分钟，多镜并行同时跑）…'
      : result ? (result.status === 'succeeded' ? '' : `上次生成：${result.status} · ${result.error?.message || ''}`) : '';
    return `${shotButtons(s,'seedance')}
      ${picker}
      ${galleryHtml}
      ${gallery([{label:'首帧参考',path}],true) || '<p class="pane-note">当前镜头暂无首帧参考。</p>'}
      ${modeInfo.mode === 'continuous' ? gallery([{label:'尾帧参考（' + modeInfo.next.shot_id + ' 首帧）',path:modeInfo.tail}],true) : ''}
      ${modeInfo.error ? `<p class="pane-note" role="alert">${h(modeInfo.error)}</p>` : ''}
      ${videoPromptEditor('seedance', shot)}
      <section class="node-review">
        <h3>生成时长</h3>
        ${durationSelector(shot, busy)}
        <p class="pane-note">选择后自动保存；下次生成使用 ${h(videoDuration(shot))} 秒。自定义 Prompt 正文不自动修改，请同步其中的动作时间。</p>
        ${videoDurationNotice ? `<p class="pane-note" role="status">${h(videoDurationNotice)}</p>` : ''}
      </section>
      ${block('镜头时长',videoDuration(shot) == null ? '' : videoDuration(shot) + ' 秒')}
      ${statusLine ? `<p class="pane-note" role="status">${h(statusLine)}</p>` : ''}
      ${events.length ? `<div class="seedance-events">${events.map(line => `<p class="pane-note">${h(line.message || line.type)}</p>`).join('')}</div>` : ''}
      <button type="button" data-run-seedance-shot="${h(shotId)}"${canSubmit ? '' : ' disabled'}>${running ? '视频生成中…' : result?.status === 'succeeded' ? '重新生成这一镜' : '提交视频任务'}</button>
      ${path ? '' : '<p class="pane-note">先生成这一镜的首帧，才能提交视频任务。</p>'}`;
  }

  function inspect(key,s,context) {
    const t = state.latestTurn, draft = outline(), from = name => '来自 ' + name, to = name => '去往 ' + name;
    const p = packet;
    const art = state.artResult, bindings = art?.downstream_bindings;
    const scene = s.scene, shot = s.shot, result = s.result;
    if (key === 'interaction') {
      const history = state.session?.history || [];
      const lastUser = history.findLast(entry => entry.role === 'user');
      const request = t?.input_payload || take(lastUser,'source_text','user_text','selected_options');
      return [
        [p('本轮请求',from('用户'),request),
         p('课文与前序对话',from('会话'),state.session && { source_text:state.session.source_text, conversation_history:history.filter(entry => entry.turn < t?.turn_number).slice(-8) })],
        [p('大纲草稿',to('大纲'),named('draft_outline',draft),'draft_outline → 大纲工作区.draft_outline','outline'),
         p('对话响应',to('当前对话'),take(t,'stage','assistant_reply','option_groups','ui_hints','guardrail_notes'))],
      ];
    }
    if (key === 'outline') return [
      [p('本轮结构化草稿',from('交互'),draft,'draft_outline → 大纲预览','interaction')],
      [p('完整定稿',to('场景布局'),named('outline',confirmed() ? draft : null),'draft_outline → outline','layout'),
       p('剧本输入',to('剧本'),t?.script_input,'script_input → 剧本输入对象','script'),
       p('美术需求',to('美术资产'),t?.art_input,'art_input → art_input','art'),
       p('导演设定',to('分镜'),t?.direction_spec,'direction_spec → direction_spec','storyboard')],
    ];
    if (key === 'layout') return [
      [p('大纲与模板配置',from('大纲 / 本页配置'),context.layoutInput,'大纲定稿 → outline；覆盖项 → overrides','outline')],
      [p('空间契约',to('场景图集'),context.layout?.layout,'layout.locations → locations','atlas'),
       p('分地点生成清单',to('美术资产'),named('manifests_by_location',context.layout?.manifests_by_location),'manifests_by_location → scene_manifests','art')],
    ];
    if (key === 'atlas') return [
      [p('地点与图集选择',from('场景布局 / 本页配置'),context.atlasInput,'layout.locations → locations；atlasByLocation → 指定图集','layout')],
      [p('命中与缺图清单',to('美术资产'),take(context.atlas,'status','matched_location_ids','matched','unmatched'),'matched_location_ids → skipLocationIds（运行选项）','art'),
       p('四视角绑定',to('美术资产 / 分镜 / 机位'),named('bindings',context.atlas?.bindings),'bindings → 合并至 scene_views_by_location','art')],
    ];
    if (key === 'script') return [
      [p('定稿剧本输入',from('大纲'),result?.script_input || t?.script_input,'script_input → 剧本输入对象','outline')],
      [p('逐场动作输入',to('动作序列'),result?.action_inputs?.find(item => item.scene?.id === s.sceneId),'action_inputs[n] → 动作序列输入对象','action'),
       p('拆场计划与扩写正文',to('分镜 / 审阅'),result && { scene_plan:result.scene_plan, scene },'scene.script → scene_script；location / spatial_context 同名传递','storyboard')],
    ];
    if (key === 'action') {
      const input = (result?.action_inputs || state.scriptResult?.action_inputs)?.find(item => item.scene?.id === s.sceneId);
      return [
        [p('逐场动作输入',from('剧本'),input,'action_inputs[n] → 动作序列输入对象','script')],
        [p('本场动作序列',to('分镜'),result?.action_results?.find(item => item.scene_id === s.sceneId),
          'scene_id / action_sequence → 分镜同名字段；issues 用于就绪检查','storyboard')],
      ];
    }
    if (key === 'art') {
      const manifests = art?.scene_layout_stage?.manifests_by_location || context.layout?.manifests_by_location;
      const atlas = art?.scene_atlas_stage || context.atlas;
      return [
        [p('定稿美术需求',from('大纲'),t?.art_input,'art_input → art_input','outline'),
         p('场景生成清单',from('场景布局'),named('scene_manifests',manifests),'manifests_by_location → scene_manifests','layout'),
         p('命中图集',from('场景图集'),take(atlas,'matched_location_ids','bindings'),'matched_location_ids → skipLocationIds','atlas')],
        [p('场景四视图和风格',to('分镜 / 架设机位'),bindings && { scene_views_by_location:bindings.scene_views_by_location, visual_style:art.visual_style },
          'downstream_bindings.scene_views_by_location → scene_views_by_location','camera'),
         p('人物和道具参考',to('首帧'),bindings && { ...take(bindings,'character_images','prop_images'),visual_style:art.visual_style },
          'downstream_bindings.character_images / prop_images → 首帧同名字段','keyframe')],
      ];
    }
    if (key === 'storyboard') {
      const input = s.persistedInput;
      const action = state.actionResult?.action_results?.find(item => item.scene_id === s.sceneId);
      const request = stageInput('storyboard');
      return [
        [p('动作结果',from('动作序列'),take(input || action,'scene_id','action_sequence'),'action_results[n].action_sequence → action_sequence','action'),
         p('场次上下文',from('剧本'),take(input,'script_outline','scene_script','location','spatial_context') ||
           (scene && { script_outline:state.scriptResult?.script?.script_outline, scene_script:scene.script, ...take(scene,'location','spatial_context') }),
           'action_inputs[n].scene.script → scene_script','script'),
         p('导演设定',from('大纲'),named('direction_spec',input?.direction_spec || t?.direction_spec),'direction_spec → direction_spec','outline'),
         p('参考视角',from('美术 / 图集'),named('scene_views_by_location',input?.scene_views_by_location || (request?.use_art_assets ? bindings?.scene_views_by_location : null)),
           'scene_views_by_location → scene_views_by_location','art'),
         p('镜头约束',from('流程配置'),named('shot_constraints',input?.shot_constraints || request?.shot_constraints))],
        [p('开场机位',to('架设机位'),take(shot,'shot_id','opening_camera'),'shots[n].opening_camera → storyboard_shot.opening_camera','camera'),
         p('保底取景',to('架设机位（保底）'),take(shot,'shot_id','opening_camera','first_frame'),
           'opening_camera / first_frame.frame_layout → 选图与裁剪','camera_fallback'),
         p('首帧布置和镜头规格',to('首帧'),take(shot,'shot_id','first_frame','shot_spec'),'shots[n].first_frame / shot_spec → storyboard_shot.first_frame / shot_spec','keyframe'),
         p('镜头规格',to('Seedance 视频 · 待接入'),named('shot_spec',shot?.shot_spec),'shots[n].shot_spec → shot_spec','seedance',true),
         p('逐镜审阅数据',to('分镜表'),shot,'shots[n] → storyboard_sheet.shots[n]','review')],
      ];
    }
    if (key === 'camera') return [
      [p('逐镜机位要求',from('分镜'),named('storyboard_shot',take(shot,'shot_id','opening_camera')),'shots[n].opening_camera → storyboard_shot.opening_camera','storyboard'),
       p('场景视角和画风',from('美术资产'),bindings && { scene_views_by_location:bindings.scene_views_by_location, visual_style:art.visual_style },
         'scene_views_by_location / visual_style → 机位同名字段','art')],
      [p('无人机位底图',to('首帧 / 分镜表'),result?.results?.find(item => item.shot_id === shot?.shot_id),
        'camera_base_image → 首帧.camera_base_image（按 shot_id 对应）','keyframe')],
    ];
    if (key === 'camera_fallback') {
      const views = bindings?.scene_views_by_location?.[shot?.opening_camera?.location_id];
      return [
        [p('逐镜构图',from('分镜'),named('storyboard_shot',take(shot,'shot_id','opening_camera','first_frame')),
          'reference_view_id / shot_size / 必需地标 → 选图与裁剪','storyboard'),
         p('当前地点四视图',from('美术资产'),named('scene_views',views),'scene_views_by_location[location_id] → 场景原图','art')],
        [p('原图与裁剪底图',to('首帧'),result?.results?.find(item => item.shot_id === shot?.shot_id),
          'camera_base_image → 首帧的可选底图','keyframe')],
      ];
    }
    if (key === 'keyframe') {
      const output = result?.results?.find(item => item.shot_id === shot?.shot_id);
      const source = output?.camera_source ?? result?.camera_source ?? stageInput('keyframe',shot?.shot_id)?.camera_source ?? 'camera';
      const camera = output?.camera_override || state[source+'Result']?.results?.find(item => item.shot_id === shot?.shot_id);
      const framing = camera?.framing;
      const framedShot = take(shot,'shot_id','first_frame','shot_spec');
      if (framing && framedShot?.first_frame) {
        framedShot.first_frame = {
          ...framedShot.first_frame, frame_layout: framing.frame_layout,
          characters: framedShot.first_frame.characters.map(character => ({
            ...character, state: framing.character_states?.[character.id] ?? character.state,
          })),
        };
        framedShot.shot_spec = { ...framedShot.shot_spec, scene_layout: framing.scene_layout,
          camera_movement: framing.camera_movement ?? framedShot.shot_spec.camera_movement };
      }
      return [
        [p('同镜无人底图',from(workflowNodes[source].name),named('camera_base_image',camera?.camera_base_image),'camera_base_image → camera_base_image',source),
         p('首帧布置和角色规格',from(framing ? '保底取景 / 分镜' : '分镜'),named('storyboard_shot',framedShot),
           'shot_id / first_frame / shot_spec → storyboard_shot','storyboard'),
         p('人物、道具及画风',from('美术资产'),bindings && { ...take(bindings,'character_images','prop_images'), visual_style:art.visual_style },
           'character_images / prop_images / visual_style → 首帧同名字段','art')],
        [p('首帧图及生图提示词',to('分镜表'),output,'first_frame_image → media.keyframe.first_frame_image','review'),
         p('视频参考帧',to('Seedance 视频 · 待接入'),take(output,'first_frame'),'first_frame.file_path → reference_frames.first_frame','seedance',true)],
      ];
    }
    const video = videoSpec(s);
    return [
      [p('逐镜规格',from('分镜 · 待接入'),named('shot_spec',video.shot?.shot_spec),'shot_spec → shot_spec','storyboard',true),
       p('参考帧',from('首帧 · 待接入'),video.path ? { reference_frames:{ first_frame:video.path } } : null,
         'first_frame.file_path → reference_frames.first_frame；last_frame 由视频编排按需提供','keyframe',true)],
      [p('视频任务响应',to('视频工作区 · 待接入'),null,'响应字段：status / task_id / video.file_path / error',null,true)],
    ];
  }

  function packetHtml(item,open) {
    const rows = item.fields ? Object.entries(item.fields).map(([key,value]) => {
      const json = JSON.stringify(value,null,2);
      const collapsible = value !== null && typeof value === 'object' || (typeof value === 'string' && value.length > 240);
      return `<div class="packet-field"><code>${h(key)}</code><div class="packet-field-value">${collapsible
        ? `<details class="packet-value"><summary>${Array.isArray(value) ? value.length + ' 项' : typeof value === 'object' ? Object.keys(value).length + ' 个字段' : value.length + ' 字符'}</summary><pre>${h(json)}</pre></details>`
        : h(value == null ? json ?? '—' : String(value))}</div></div>`;
    }).join('') : '<p class="packet-empty">暂无数据</p>';
    const target = item.view ? ` <button type="button" class="back-link" data-view="${item.view}">打开节点 ↗</button>` : '';
    return `<details class="packet ${item.planned ? 'planned' : ''}" ${open ? 'open' : ''}>
      <summary><span class="packet-route">${h(item.route)}</span>${h(item.title)}</summary>
      <div class="packet-content">${rows}${item.mapping ? `<div class="packet-map">字段映射 <code>${h(item.mapping)}</code>${target}</div>` : ''}</div></details>`;
  }

  function renderPackets(key,lists) {
    const panel = $(key + 'Packets');
    const before = [...panel.querySelectorAll('.packet')].map(detail => detail.open);
    const mode = tabs[key] || 'fields';
    room(key).querySelectorAll('[data-packet-tab]').forEach(button => {
      const active = button.dataset.packetTab === mode;
      button.classList.toggle('active',active);
      button.setAttribute('aria-pressed',active);
    });
    const html = lists.map((list,index) => {
      const label = index === 0 ? '输入交付包' : '输出交付包';
      if (mode === 'json') {
        const data = list.map(item => ({ package:item.title, route:item.route, fields:item.fields, ...(item.mapping && { mapping:item.mapping }) }));
        return `<section class="packet-section"><h3>${label}</h3><pre class="packet-json">${h(JSON.stringify(data,null,2))}</pre></section>`;
      }
      const offset = index === 0 ? 0 : lists[0].length;
      return `<section class="packet-section"><h3>${label}</h3>${list.map((item,i) => packetHtml(item,before[offset+i] ?? i === 0)).join('')}</section>`;
    }).join('');
    if (panel._lastPackets !== html) {
      panel.innerHTML = html;
      panel._lastPackets = html;
    }
  }

  function renderActive(refreshPrompt = false) {
    const key = state.activeView;
    if (!workflowNodes[key] || key === 'review') return;
    const s = selectedStage(key), context = sceneContext();
    const panel = $(key + 'Workspace');
    if (panel) {
      const html = key === 'outline' ? outlineReview() : key === 'layout' || key === 'atlas' ? showSceneControls(key,context)
        : key === 'seedance' ? seedanceReview(s) : stageReview(key,s);
      // 正在输入 Prompt 时不重绘左栏，否则光标会被抢走。
      const editor = document.activeElement;
      const editingPrompt = !refreshPrompt && editor?.dataset?.seedancePrompt === s.shot?.shot_id
        && Boolean(s.shot) && panel.contains(editor);
      if ((refreshPrompt || panel._lastReview !== html) && !editingPrompt) {
        panel.innerHTML = html || '<p class="pane-note">节点输出会显示在这里。</p>';
        panel._lastReview = html;
      }
    }
    renderPackets(key,inspect(key,s,context));
    if (key === 'seedance') renderVideoPromptFields(refreshPrompt);
  }

  function render() {
    const next = (state.session?.session_id || '') + ':' + (state.latestTurn?.turn_number || '');
    if (revision !== next) {
      revision = next;
      try {
        const key = 'workflow-scene-options:' + revision;
        sceneConfig = JSON.parse(localStorage.getItem(key) || sessionStorage.getItem(key)) || {};
      }
      catch { sceneConfig = {}; }
      scenePreview = null;
      previewError = '';
      pending = null;
      for (const key of Object.keys(picked)) delete picked[key];
      keyframeSelected.clear();
      seedanceSelected.clear();
      videoPrompts = {};
      videoPromptsFor = '';
      videoPromptDrafts = {};
      videoFieldErrors = {};
      videoFieldDurationChanged = {};
      videoPromptNotice = '';
      videoModes = {};
      videoModeNotice = '';
      videoDurations = {};
      videoDurationLimits = { min: 4, max: 15 };
      videoDurationNotice = '';
    }
    const context = sceneContext();
    const indicator = {
      interaction: state.session ? '已开始' : '',
      outline: confirmed() ? '已定稿' : outline() ? '草稿可审阅' : '',
      layout: context.layout?.layout?.status === 'ready' ? '已推导' : '',
      atlas: context.atlas ? '已匹配' : '',
    };
    const seedanceResults = state.seedanceResult?.results || [];
    indicator.seedance = state.seedanceJob ? '运行中' : state.nodeErrors.seedance ? '请检查结果'
      : !seedanceResults.length ? '' : seedanceResults.every(item => item.status === 'succeeded') ? '已完成' : '部分已生成';
    for (const key of stageKeys) {
      const result = state[key+'Result'];
      const partial = key === 'keyframe' && result?.all_ready === false && result.failed_shots?.length === 0;
      indicator[key] = state[key + 'Job'] ? '运行中' : state.nodeErrors[key] ? '请检查结果' : partial ? '部分已生成'
        : result?.all_ready === false ? '请检查结果' : result ? '已完成' : '';
    }
    for (const [key,label] of Object.entries(indicator)) {
      document.querySelector(`[data-flow-state="${key}"]`).textContent = label;
    }
    $('btnReviewFlow').disabled = !state.storyboardResult?.storyboard_sheet;
    $('currentExecution').textContent = $('includeVisual').checked
      ? '大纲定稿 → 剧本 → 动作序列 → 美术资产 → 分镜 → 架设机位 → 首帧 → 分镜表'
      : '大纲定稿 → 剧本 → 动作序列 → 分镜 → 分镜表';
    renderActive();
  }

  document.addEventListener('click',event => {
    const promptShot = event.target.closest('[data-video-prompt-shot]');
    if (promptShot) {
      picked.videoPromptShot = promptShot.dataset.videoPromptShot;
      videoPromptNotice = '';
      renderVideoPromptFields(true);
      return;
    }
    const fieldsSave = event.target.closest('[data-video-fields-save]');
    if (fieldsSave && !fieldsSave.disabled) {
      const id = fieldsSave.dataset.videoFieldsSave;
      const shot = shots().find(item => item.shot_id === id);
      if (!shot || Object.keys(videoFieldErrors[id] || {}).length) return;
      videoPromptDrafts[id] = JSON.stringify(videoFieldDocument(shot).value, null, 2);
      saveVideoPrompt(id, false, true);
      return;
    }
    const fieldsDiscard = event.target.closest('[data-video-fields-discard]');
    if (fieldsDiscard && !fieldsDiscard.disabled) {
      delete videoPromptDrafts[fieldsDiscard.dataset.videoFieldsDiscard];
      delete videoFieldErrors[fieldsDiscard.dataset.videoFieldsDiscard];
      delete videoFieldDurationChanged[fieldsDiscard.dataset.videoFieldsDiscard];
      videoPromptNotice = '';
      renderActive(true);
      return;
    }
    const addField = event.target.closest('[data-video-field-add]');
    const removeField = event.target.closest('[data-video-field-remove]');
    const fieldAction = addField || removeField;
    if (fieldAction && !fieldAction.disabled) {
      const id = addField?.dataset.videoFieldAdd ?? removeField.dataset.videoFieldRemove;
      const shot = shots().find(item => item.shot_id === id);
      if (!shot) return;
      const path = JSON.parse(fieldAction.dataset.videoFieldPath);
      const { value } = videoFieldDocument(shot);
      let parent = value;
      for (const part of (addField ? path : path.slice(0, -1))) parent = parent[part];
      if (addField) {
        const template = path.at(-1) === 'characters' ? { id: '', appearance: '' }
          : path.at(-1) === 'action_sequence' ? { start_seconds: parent.at(-1)?.end_seconds ?? 0,
            end_seconds: value.shot.duration_seconds, action: '', speaker: '', line: '', props: '' } : '';
        parent.push(template);
      } else parent.splice(path.at(-1), 1);
      // 删除项后清除该数组中旧索引的输入错误，保留其他字段草稿。
      if (removeField) {
        const prefix = path.slice(0, -1);
        for (const key of Object.keys(videoFieldErrors[id] || {})) {
          const errorPath = JSON.parse(key);
          if (prefix.every((part, index) => errorPath[index] === part)) delete videoFieldErrors[id][key];
        }
      }
      updateVideoFieldDraft(id, value);
      renderActive(true);
      return;
    }
    const shot = event.target.closest('[data-shot-picker]');
    if (shot) {
      const key = shot.dataset.shotPicker;
      picked[key + 'Shot'] = shot.dataset.shotId;
      renderActive();
      $(key + 'Workspace').querySelector('[data-shot-picker][aria-pressed="true"]')?.focus({ preventScroll:true });
      return;
    }
    const regenerate = event.target.closest('[data-run-keyframe-shot]');
    if (regenerate && !regenerate.disabled) {
      runKeyframeShot(regenerate.dataset.runKeyframeShot);
      return;
    }
    const regenerateBatch = event.target.closest('[data-run-keyframe-shots]');
    if (regenerateBatch && !regenerateBatch.disabled && keyframeSelected.size) {
      runKeyframeShots([...keyframeSelected]);
      return;
    }
    const promptSave = event.target.closest('[data-seedance-prompt-save]');
    if (promptSave && !promptSave.disabled) {
      saveVideoPrompt(promptSave.dataset.seedancePromptSave);
      return;
    }
    const promptReset = event.target.closest('[data-seedance-prompt-reset]');
    if (promptReset && !promptReset.disabled) {
      saveVideoPrompt(promptReset.dataset.seedancePromptReset, true);
      return;
    }
    const runSeedance = event.target.closest('[data-run-seedance-shot]');
    if (runSeedance && !runSeedance.disabled) {
      runSeedanceShot(runSeedance.dataset.runSeedanceShot);
      return;
    }
    const runBatch = event.target.closest('[data-run-seedance-batch]');
    if (runBatch && !runBatch.disabled) {
      runSeedanceShots(seedanceReadyShots());
      return;
    }
    const runSelected = event.target.closest('[data-run-seedance-selected]');
    if (runSelected && !runSelected.disabled) {
      const ready = seedanceReadyShots();
      runSeedanceShots([...seedanceSelected].filter(id => ready.includes(id)));
      return;
    }
    if (event.target.closest('[data-seedance-select-all]')) {
      for (const id of seedanceReadyShots()) seedanceSelected.add(id);
      renderActive();
      return;
    }
    if (event.target.closest('[data-seedance-select-pending]')) {
      const done = new Set((state.seedanceResult?.results || [])
        .filter(item => item.status === 'succeeded').map(item => item.shot_id));
      for (const id of seedanceReadyShots()) if (!done.has(id)) seedanceSelected.add(id);
      renderActive();
      return;
    }
    if (event.target.closest('[data-seedance-select-clear]')) {
      seedanceSelected.clear();
      renderActive();
      return;
    }
    if (event.target.closest('[data-keyframe-select-all]')) {
      shots().forEach(item => keyframeSelected.add(item.shot_id));
      renderActive();
      return;
    }
    if (event.target.closest('[data-keyframe-select-pending]')) {
      shots().forEach(item => { if (keyframeFrameStatus(item.shot_id).tone !== 'ok') keyframeSelected.add(item.shot_id); });
      renderActive();
      return;
    }
    if (event.target.closest('[data-keyframe-select-clear]')) {
      keyframeSelected.clear();
      renderActive();
      return;
    }
    const link = event.target.closest('[data-view]');
    if (link) selectView(link.dataset.view);
    const tab = event.target.closest('[data-packet-tab]');
    if (tab) {
      tabs[state.activeView] = tab.dataset.packetTab;
      renderActive();
    }
    const preview = event.target.closest('[data-preview]');
    if (preview) loadScene(preview.dataset.preview,true);
    if (event.target.closest('[data-reload-atlas]')) loadAtlasCatalog();
  });
  document.addEventListener('input',event => {
    const field = event.target.closest('[data-video-field]');
    if (field) {
      if (field.tagName !== 'SELECT') editVideoField(field);
      return;
    }
    const editor = event.target.closest('[data-seedance-prompt]');
    if (!editor) return;
    // 只记草稿、不重绘：重绘会抢走光标。保存按钮先解锁，等用户点保存或切镜再统一刷新。
    const shotId = editor.dataset.seedancePrompt;
    delete videoFieldErrors[shotId];
    delete videoFieldDurationChanged[shotId];
    const original = videoPrompts[shotId] ?? generatedPrompt(shots().find(shot => shot.shot_id === shotId));
    const dirty = editor.value !== original;
    if (dirty) videoPromptDrafts[shotId] = editor.value;
    else delete videoPromptDrafts[shotId];
    const section = editor.closest('section');
    const save = section?.querySelector('[data-seedance-prompt-save]');
    if (save) save.disabled = !dirty;
    const indicator = section?.querySelector('[data-video-prompt-dirty]');
    if (indicator) indicator.hidden = !dirty;
    if (state.activeView === 'seedance') renderVideoPromptFields();
  });
  document.addEventListener('change',event => {
    const field = event.target.closest('[data-video-field]');
    if (field) {
      if (field.tagName === 'SELECT') editVideoField(field);
      return;
    }
    const durationSelect = event.target.closest('[data-seedance-duration]');
    if (durationSelect && !durationSelect.disabled) {
      saveVideoDuration(durationSelect.dataset.seedanceDuration, durationSelect.value);
      return;
    }
    const modeSelect = event.target.closest('[data-seedance-mode]');
    if (modeSelect && !modeSelect.disabled) {
      saveVideoMode(modeSelect.dataset.seedanceMode, modeSelect.value);
      return;
    }
    const seedancePick = event.target.closest('[data-seedance-select]');
    if (seedancePick) {
      const id = seedancePick.dataset.seedanceSelect;
      if (seedancePick.checked) seedanceSelected.add(id); else seedanceSelected.delete(id);
      renderActive();
      $('seedanceWorkspace')?.querySelector(`[data-seedance-select="${id}"]`)?.focus({ preventScroll:true });
      return;
    }
    const keyframePick = event.target.closest('[data-keyframe-shot]');
    if (keyframePick) {
      const id = keyframePick.dataset.keyframeShot;
      if (keyframePick.checked) keyframeSelected.add(id); else keyframeSelected.delete(id);
      renderActive();
      [...($('keyframeWorkspace')?.querySelectorAll('[data-keyframe-shot]') || [])]
        .find(box => box.dataset.keyframeShot === id)?.focus({ preventScroll:true });
      return;
    }
    if (event.target.matches('[data-atlas-catalog-style]')) {
      atlasCatalogStyle = event.target.value;
      renderActive();
    }
    if (event.target.matches('#sceneAtlasChoice, #sceneAtlasStyle')) {
      loadScene('atlas',true);
      return;
    }
    if (event.target.dataset.pick) {
      picked[event.target.dataset.pick] = event.target.value;
      renderActive();
    }
  });
  buildGraph();
  mountPanels();
  return {
    render,
    pickKeyframeShot(shotId) {
      picked.keyframeShot = shotId;
      renderActive();
    },
    open(key) {
      render();
      if (key === 'atlas' && !atlasCatalog && !atlasCatalogLoading) loadAtlasCatalog();
      if (['layout','atlas'].includes(key) && !scenePreview && !previewError) loadScene(key);
      if (key === 'keyframe' || key === 'seedance') loadVideoPrompts();
    },
    artOptions() {
      const { storyboard_space_guidance, ...artOptions } = sceneConfig;
      return artOptions;
    },
    storyboardActionInputs(inputs) {
      const guidance = sceneConfig.storyboard_space_guidance;
      if (!guidance || !inputs.some(input => Object.hasOwn(guidance, input.scene.location?.id))) return undefined;
      return inputs.map(input => {
        const id = input.scene.location?.id;
        return Object.hasOwn(guidance,id) ? { ...input, scene:{ ...input.scene, spatial_context:guidance[id] } } : input;
      });
    },
  };
}
