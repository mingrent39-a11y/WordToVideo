'use strict';

const $ = id => document.getElementById(id);
const directions = { front: '正面', left: '左侧面', right: '右侧面', back: '反面' };
let entries = [];

function makeGroup(entry) {
  const group = $('atlasGroup').content.firstElementChild.cloneNode(true);
  group.dataset.atlasId = entry.atlas_id;
  group.querySelector('h3').textContent = entry.name;
  group.querySelector('.atlas-heading span').textContent = entry.style_name;
  const views = entry.views.map(view => {
    const figure = document.createElement('figure');
    const link = document.createElement('a');
    link.href = view.url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.title = '查看原图 · ' + directions[view.direction];
    const image = document.createElement('img');
    image.src = view.url;
    image.alt = entry.name + ' · ' + directions[view.direction];
    image.loading = 'lazy';
    image.addEventListener('error', () => {
      const error = document.createElement('span');
      error.className = 'image-error';
      error.textContent = '原图加载失败，点击重试';
      link.append(error);
    }, { once: true });
    link.append(image);
    const caption = document.createElement('figcaption');
    caption.textContent = directions[view.direction];
    caption.title = view.angle;
    figure.append(link, caption);
    return figure;
  });
  group.querySelector('.atlas-views').append(...views);
  return group;
}

function render() {
  const query = $('atlasSearch').value.trim().toLocaleLowerCase();
  const style = $('styleFilter').value;
  const visible = entries.filter(entry => (!style || entry.style === style) &&
    [entry.name, entry.location, entry.style_name].some(text => text.toLocaleLowerCase().includes(query)));
  $('atlasGroups').replaceChildren(...visible.map(makeGroup));
  $('atlasCount').textContent = `${visible.length} 组场景 · ${visible.reduce((sum, entry) => sum + entry.views.length, 0)} 张独立视角`;
  $('atlasMessage').hidden = Boolean(visible.length);
  $('atlasMessage').textContent = entries.length ? '没有匹配的场景图集。' : '暂无场景图集。';
}

async function load() {
  $('atlasGroups').setAttribute('aria-busy', 'true');
  $('retryAtlas').hidden = true;
  try {
    const response = await fetch('/api/scene-atlases', { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '请求失败');
    entries = result.entries.sort((a, b) => Number(b.style === '3d_animation') - Number(a.style === '3d_animation'));
    const previous = $('styleFilter').value;
    const styles = new Map(entries.map(entry => [entry.style, entry.style_name]));
    const options = [new Option('全部风格', '')];
    for (const [id, label] of styles) options.push(new Option(label, id));
    $('styleFilter').replaceChildren(...options);
    if (styles.has(previous)) $('styleFilter').value = previous;
    render();
  } catch (error) {
    $('atlasMessage').hidden = false;
    $('atlasMessage').textContent = '加载图集失败：' + error.message;
    $('retryAtlas').hidden = false;
  } finally {
    $('atlasGroups').setAttribute('aria-busy', 'false');
  }
}

$('atlasSearch').addEventListener('input', render);
$('styleFilter').addEventListener('change', render);
$('retryAtlas').addEventListener('click', load);
window.addEventListener('pageshow', event => { if (event.persisted) load(); });
load();
