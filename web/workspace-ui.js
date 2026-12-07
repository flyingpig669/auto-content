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
export function openModal(title) {
  const dialog=document.getElementById('workspace-dialog');
  const body=document.getElementById('workspace-modal');
  body.classList.remove('archive-detail');
  body.replaceChildren(el('h2',title));
  if (!dialog.open) dialog.showModal();
  return {dialog,body};
}
export function peek(name) {
  return name?.split('/').at(-1)?.replace(/^(?:[a-f0-9]{64}|[a-f0-9-]{36})-/u,'') || '';
}
export const beijing = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
export function formatTime(raw) {
  const value = new Date(raw);
  return raw != null && !Number.isNaN(value.getTime()) ? beijing.format(value) : '时间未知';
}

