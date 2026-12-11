'use strict';

const $ = id => document.getElementById(id);
const panel = $('projectPanel');
const search = $('projectSearch');
const dialog = $('projectDialog');
const nameInput = $('projectName');
const submit = $('submitProject');
const cancel = $('cancelProject');
const formatter = new Intl.DateTimeFormat('zh-CN', {
  year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
});
const labels = {
  init:'未开始', collecting_direction:'草稿已保存', refining_outline:'大纲打磨中',
  ready_to_confirm:'大纲待确认', confirmed:'大纲已定稿',
};
let projects = [];
let editing = null;

async function request(path, options) {
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求失败');
  return result;
}

function workflowUrl(id) {
  return '/workflow?session=' + encodeURIComponent(id);
}

function makeRow(project) {
  const row = $('projectRow').content.firstElementChild.cloneNode(true);
  row.querySelector('.project-open').href = workflowUrl(project.session_id);
  row.querySelector('.project-title').textContent = project.name;
  const badge = row.querySelector('.project-status');
  badge.textContent = labels[project.stage] || '大纲制作中';
  if (project.stage !== 'init') badge.classList.add(project.stage === 'confirmed' ? 'confirmed' : 'active');
  const time = row.querySelector('time');
  if (project.updated_at) {
    time.dateTime = project.updated_at;
    time.textContent = formatter.format(new Date(project.updated_at));
    time.title = '最近更新';
  }
  const rename = row.querySelector('.rename-project');
  rename.id = 'rename-' + project.session_id;
  rename.setAttribute('aria-label', '重命名 ' + project.name);
  rename.addEventListener('click', () => openDialog(project));
  return row;
}

function renderProjects() {
  const query = search.value.trim().toLocaleLowerCase();
  const visible = projects.filter(project => project.name.toLocaleLowerCase().includes(query));
  $('projectCount').textContent = query ? `${visible.length} 个匹配项目` : `${projects.length} 个项目`;
  $('projectCount').hidden = false;
  $('projectToolbar').hidden = !projects.length;
  $('projectList').hidden = !visible.length;
  $('projectMessage').hidden = Boolean(visible.length);
  $('projectMessage').textContent = projects.length ? '没有匹配的项目。' : '还没有项目。点击「新建项目」开始。';
  $('projectList').replaceChildren(...visible.map(makeRow));
}

async function loadProjects() {
  panel.setAttribute('aria-busy', 'true');
  $('projectMessage').hidden = false;
  $('projectMessage').textContent = '正在加载项目…';
  $('retryProjects').hidden = true;
  try {
    projects = await request('/api/projects');
    renderProjects();
  } catch (error) {
    $('projectMessage').textContent = '加载项目失败。' + error.message;
    $('retryProjects').hidden = false;
  } finally {
    panel.setAttribute('aria-busy', 'false');
  }
}

function openDialog(project = null) {
  editing = project;
  $('projectDialogTitle').textContent = project ? '重命名项目' : '新建项目';
  submit.textContent = project ? '保存名称' : '创建并打开';
  nameInput.value = project?.name || '';
  $('formError').hidden = true;
  dialog.showModal();
  nameInput.select();
}

function showNameError(message) {
  $('formError').textContent = message;
  $('formError').hidden = false;
}

$('newProject').addEventListener('click', () => openDialog());
$('retryProjects').addEventListener('click', loadProjects);
search.addEventListener('input', renderProjects);
cancel.addEventListener('click', () => dialog.close());
dialog.addEventListener('cancel', event => { if (submit.disabled) event.preventDefault(); });
$('projectForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.disabled) return;
  const name = nameInput.value.trim();
  if (!name) {
    showNameError('请输入项目名称。');
    nameInput.focus();
    return;
  }
  const path = editing ? '/api/projects/' + encodeURIComponent(editing.session_id) : '/api/projects';
  submit.disabled = cancel.disabled = nameInput.disabled = true;
  $('formError').hidden = true;
  try {
    const project = await request(path, {
      method: editing ? 'PATCH' : 'POST',
      headers: { 'content-type':'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!editing) {
      location.assign(workflowUrl(project.session_id));
      return;
    }
    // 重命名不改变项目在固定顺序中的位置。
    projects = projects.map(item => item.session_id === project.session_id ? { ...item, ...project } : item);
    renderProjects();
    dialog.close();
    ($('rename-' + project.session_id) || search).focus();
  } catch (error) {
    showNameError(error.message);
  } finally {
    submit.disabled = cancel.disabled = nameInput.disabled = false;
  }
});

loadProjects();
window.addEventListener('pageshow', event => { if (event.persisted) loadProjects(); });
