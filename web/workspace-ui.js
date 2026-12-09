import { MAX_DOUYIN_TOPICS } from './douyin-caption-text.js';

export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
export function button(text, callback, style='secondary') {
  const node=el('button',text,`button ${style}`);
  node.type='button';
  node.addEventListener('click',callback);
  return node;
}
export function externalLink(text,url,hosts) {
  const address=URL.parse(url);
  if (!address || address.protocol!=='https:' || !hosts.includes(address.hostname)) return null;
  const link=el('a',text,'link');
  link.href=address.href;
  link.target='_blank';
  link.rel='noopener noreferrer';
  return link;
}
export function feedback(text = '') {
  const node = el('p', text, 'feedback');
  node.setAttribute('role', 'status');
  return node;
}

export function message(node, text = '', error = false) {
  node.textContent = text;
  node.dataset.error = String(error);
}

const busyRegions = new WeakSet();

export async function action(root, status, work) {
  if (busyRegions.has(root)) return;
  busyRegions.add(root);
  const buttons = [...root.querySelectorAll('button:not(:disabled)')];
  for (const control of buttons) control.disabled = true;
  message(status, '正在处理…');
  try {
    const result = await work();
    message(status, result?.message, result?.error);
  } catch (error) {
    message(status, error.message, true);
  } finally {
    for (const control of buttons) control.disabled = false;
    busyRegions.delete(root);
  }
}

export function resultCard(className = '') {
  return el('article', undefined, `panel result-card ${className}`.trim());
}

export function modalActions(...controls) {
  const row = el('div', undefined, 'actions modal-actions');
  row.append(...controls);
  return row;
}

export function openModal(title, { size = 'standard' } = {}) {
  const dialog = document.getElementById('workspace-dialog');
  const body = document.getElementById('workspace-modal');
  const heading = el('h2', title, 'modal-title');
  heading.id = 'workspace-modal-title';
  dialog.dataset.size = size;
  body.classList.remove('archive-detail');
  body.replaceChildren(heading);
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  return { dialog, body };
}

export function mediaThumbnail(url, label, alt = label, className = 'archive-thumb') {
  const link = el('a', undefined, className);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const img = el('img');
  img.src = url;
  img.alt = alt;
  img.loading = 'lazy';
  link.append(img, el('span', label));
  return link;
}

export function fillAccountOptions(select, accounts, { boundOnly = false } = {}) {
  const current = select.value;
  const available = boundOnly ? accounts.filter(account => account.handle) : accounts;
  select.replaceChildren(...available.map(({name, handle}) =>
    new Option(handle ? `${name} · ${handle}` : `${name}（未绑定）`, name)));
  if (!available.length) select.add(new Option('请先在设置中绑定账号', ''));
  if (available.some(account => account.name === current)) select.value = current;
}

export function peek(name) {
  return name?.split('/').at(-1)?.replace(/^(?:[a-f0-9]{64}|[a-f0-9-]{36})-/u,'') || '';
}
export const beijing = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
export function formatTime(raw) {
  const value = new Date(raw);
  return raw != null && !Number.isNaN(value.getTime()) ? beijing.format(value) : '时间未知';
}



export { MAX_DOUYIN_TOPICS };

export function splitDouyinTopics(text) {
  return [...new Set(text.split(/[,，\n]+/u).map(topic => topic.trim().replace(/^#+/u, '')).filter(Boolean))];
}

export function parseDouyinTopics(text) {
  const topics = splitDouyinTopics(text);
  if (topics.length > MAX_DOUYIN_TOPICS) {
    throw new Error(`抖音发布话题最多 ${MAX_DOUYIN_TOPICS} 个，请删减后再试。`);
  }
  return topics;
}
