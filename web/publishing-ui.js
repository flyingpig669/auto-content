import { douyinCaption, douyinCaptionLength, MAX_DOUYIN_CAPTION } from './douyin-caption-text.js';
import { button, el, feedback, formatTime, modalActions, openModal, parseDouyinTopics } from './workspace-ui.js';

export const douyinHosts = ['www.douyin.com', 'douyin.com', 'creator.douyin.com'];
export const visibilityLabels = { platform_default:'页面默认', public:'公开', friends:'好友可见', private:'仅自己可见' };
export const publicationModes = { now:'立即发布', native:'抖音排期', local:'本机排期' };
export const publicationStates = {
  preview:'待预览', confirmed:'已确认', queued:'等待本机执行', running:'正在提交', submitted:'已提交', scheduled:'排期中',
  reviewing:'审核中', published:'发布成功', failed:'发布失败', blocked:'需要处理', missed:'错过排期', unknown:'结果待核实',
  receipt_pending:'发布成功回执 · 待核实', manual_published:'人工确认已发布', manual_not_published:'人工确认未发布', cancelled:'已取消', updated:'已改期',
};

export function publicationDisplayState({ state, mode, message, receipt, manualReview }) {
  if (manualReview) return manualReview.result === 'published' ? 'manual_published' : 'manual_not_published';
  if (['submitted', 'unknown'].includes(state) && receipt === '发布成功') return 'receipt_pending';
  if (state === 'submitted' && message) return 'unknown';
  if (state === 'queued' && mode === 'local') return 'scheduled';
  return state;
}

export function publicationLookupResult(job) {
  if (job.refreshError) return { state:'lookup_error', message:`回查失败 · ${job.refreshError}`, error:true };
  const state = publicationDisplayState(job);
  const messages = {
    published:'已从抖音作品列表核实发布成功。',
    receipt_pending:'已收到发布成功回执，作品状态仍待核实。',
    unknown:'回查后结果仍待核实。',
  };
  if (job.collectionWarning) return { state, message:job.collectionWarning, error:true };
  return { state, message:messages[state] ?? `回查结果 · ${publicationStates[state] ?? state}` };
}

export function manualReviewDetails(review) {
  return review ? [`核实于 ${formatTime(review.reviewedAt)}（北京时间）`, review.note].filter(Boolean).join(' · ') : '';
}

export function manualReviewButton({ api, action, submissionId, title, onSaved }) {
  return button('人工核实', () => {
    const { dialog, body } = openModal('回填人工核实结果');
    const status = feedback();
    const form = el('form', undefined, 'stack');
    const resultLabel = el('label', '核实结果');
    const result = el('select');
    result.id = 'manual-review-result';
    resultLabel.htmlFor = result.id;
    result.required = true;
    result.append(new Option('请选择', ''), new Option('已发布', 'published'), new Option('未发布', 'not_published'));
    const workLabel = el('label', '抖音作品链接（可选）');
    const workUrl = el('input');
    workUrl.id = 'manual-review-work';
    workLabel.htmlFor = workUrl.id;
    workUrl.type = 'url';
    workUrl.maxLength = 2048;
    workUrl.placeholder = 'https://www.douyin.com/video/…';
    const workField = el('div');
    workField.append(workLabel, workUrl);
    workField.hidden = true;
    workUrl.disabled = true;
    result.addEventListener('change', () => {
      workField.hidden = result.value !== 'published';
      workUrl.disabled = workField.hidden;
    });
    const noteLabel = el('label', '核实备注（可选）');
    const note = el('textarea');
    note.id = 'manual-review-note';
    noteLabel.htmlFor = note.id;
    note.maxLength = 500;
    note.rows = 3;
    const save = el('button', '保存人工结果', 'button primary');
    save.type = 'submit';
    form.addEventListener('submit', event => {
      event.preventDefault();
      void action(form, status, async () => {
        const response = await api('/api/douyin/job/manual-result', {
          submissionId, result:result.value, note:note.value.trim() || undefined,
          workUrl:workUrl.disabled ? undefined : workUrl.value.trim() || undefined,
        });
        dialog.close();
        onSaved(response);
        return { message:'人工核实结果已保存。' };
      });
    });
    form.append(resultLabel, result, workField, noteLabel, note, status,
      modalActions(save, button('取消', () => dialog.close())));
    body.append(el('p', title), el('p', '请先核对抖音后台。确认未发布后，可退回待发重新配置。', 'meta'), form);
  });
}

export function publicationStatusBadge(state, label = publicationStates[state] ?? state) {
  const node = el('span', label, 'publication-status');
  node.dataset.outcome = state;
  return node;
}

export function publicationScheduleTime(time) {
  return el('p', time ? `计划发布 · ${time}（北京时间）` : '计划发布时间待核实', 'publication-schedule');
}

const segmenter = new Intl.Segmenter('zh', { granularity:'grapheme' });
export function truncateUtf16(text, max = 20) {
  let result = '';
  for (const {segment} of segmenter.segment(text)) {
    if (result.length + segment.length > max) break;
    result += segment;
  }
  return result.trim();
}

export function formatBeijingInput(raw) {
  return raw ? `${raw.slice(0, 16)}+08:00` : undefined;
}

export function bindTitleCounter(input, counter, trim, limited = () => true, describe = null) {
  function update() {
    const length = input.value.trim().length;
    const constrained = limited();
    const over = constrained && length > 20;
    counter.textContent = describe ? describe(length, constrained) : constrained ? `${length} / 20` : `${length} 字`;
    counter.dataset.over = String(over);
    if (trim) trim.hidden = !over;
  }
  input.addEventListener('input', update);
  trim?.addEventListener('click', () => {
    input.value = truncateUtf16(input.value);
    update();
  });
  update();
  return update;
}

export function createTitleField(id, label, value) {
  const head = el('div', undefined, 'field-head');
  const heading = el('label', label);
  heading.htmlFor = id;
  const tools = el('div', undefined, 'field-head-tools');
  const counter = el('span', '', 'char-counter');
  const trim = el('button', '安全截断至 20 字', 'button quiet btn-xs');
  trim.type = 'button';
  const input = el('input');
  input.id = id;
  input.maxLength = 120;
  input.value = value;
  tools.append(counter, trim);
  head.append(heading, tools);
  return { head, input, update:bindTitleCounter(input, counter, trim) };
}

export function showCaptionCount(counter, description, topics = [], constrained = true) {
  const bodyLength = constrained ? douyinCaption(description).length : description.trim().length;
  const total = constrained ? douyinCaptionLength(description, topics) : bodyLength;
  counter.textContent = constrained
    ? `正文 ${bodyLength} 字 · 含话题 ${total} / ${MAX_DOUYIN_CAPTION}`
    : `正文 ${bodyLength} 字`;
  counter.dataset.over = String(constrained && total > MAX_DOUYIN_CAPTION);
  return total;
}

export function captionLimitWarning(total) {
  return total > MAX_DOUYIN_CAPTION
    ? `抖音文案当前 ${total} 字（含话题），最多 ${MAX_DOUYIN_CAPTION} 字。请删减后再接受。`
    : '';
}

export function aiBodyLengthNote(length, target) {
  if (!target) return `AI 正文 ${length} 字`;
  const outside = length < target.min || length > target.max;
  return `AI 正文 ${length} 字 · 目标 ${target.min}–${target.max} 字${outside ? ' · 未达到目标范围' : ''}`;
}

export const aiBodyEditLabels = { polish:'润色', shorten:'缩写', rewrite:'改写' };

export function createAiBodyLengthFields(id) {
  const fields = el('div', undefined, 'fields-grid');
  function appendField(key, label, placeholder) {
    const wrapper = el('div');
    const heading = el('label', label);
    const input = el('input');
    input.id = `${id}-${key}`;
    input.inputMode = 'numeric';
    input.placeholder = placeholder;
    heading.htmlFor = input.id;
    wrapper.append(heading, input);
    fields.append(wrapper);
    return input;
  }
  const min = appendField('min', 'AI 正文最少字数（可选）', '例如 300');
  const max = appendField('max', 'AI 正文最多字数（可选）', `最多 ${MAX_DOUYIN_CAPTION}`);
  return {
    fields,
    read({ useDouyinLimit = false } = {}) {
      const lower = min.value.trim();
      const upper = max.value.trim();
      if (!lower && !upper && !useDouyinLimit) return undefined;
      const bodyLength = { min: lower ? Number(lower) : 1, max: upper ? Number(upper) : MAX_DOUYIN_CAPTION };
      if ([lower, upper].some(value => value && !/^\d+$/u.test(value)) ||
          Object.values(bodyLength).some(value => value < 1 || value > MAX_DOUYIN_CAPTION)) {
        throw new Error(`请输入 1 到 ${MAX_DOUYIN_CAPTION} 之间的整数。`);
      }
      if (bodyLength.min > bodyLength.max) throw new Error('最少字数不能大于最多字数。');
      return bodyLength;
    },
    reset() {
      min.value = '';
      max.value = '';
    },
  };
}

export function createTopicsField(id, topics) {
  const label = el('label', '发布话题（最多 5 个，逗号或换行分隔）');
  label.htmlFor = id;
  const input = el('input');
  input.id = id;
  input.maxLength = 400;
  input.value = topics.join('，');
  return { label, input, read:() => parseDouyinTopics(input.value) };
}

export const dispatchModes = { now:'立即发布', auto:'优先抖音排期', local:'本机定时排期' };

export function fillOptions(select, values) {
  select.replaceChildren(...Object.entries(values).map(([value,label])=>new Option(label,value)));
  return select;
}

export function collectionImageUrl(path) {
  return `/api/collection/image?path=${encodeURIComponent(path)}`;
}

export function copyAccountOptions(target, source, selected = source.value) {
  target.replaceChildren(...[...source.options].map(option=>new Option(option.text,option.value)));
  target.value = selected;
}

export function fillMusicOptions(select, tracks, enabled, selectedPlan, { includeKeep = false } = {}) {
  const sources = { history:'历史', favorite:'收藏', manual:'手动' };
  select.replaceChildren();
  if (includeKeep) select.add(new Option('沿用当前配乐','__keep__'));
  select.add(new Option(enabled.length ? `配乐库随机（${enabled.length} 首）` : '配乐库随机（暂无启用曲目）','__random__'));
  select.add(new Option('不配乐','__none__'));
  for (const track of tracks) select.add(new Option(`♪ ${track.title}（${sources[track.source] ?? '曲库'}）`,`track:${track.title}`));
  if (includeKeep && !selectedPlan) select.value = '__keep__';
  else if (selectedPlan?.mode === 'none') select.value = '__none__';
  else if (selectedPlan?.mode === 'library_single' && selectedPlan.trackTitle) {
    const target = `track:${selectedPlan.trackTitle}`;
    if (![...select.options].some(option=>option.value===target)) select.add(new Option(`♪ ${selectedPlan.trackTitle}`,target));
    select.value = target;
  } else select.value = '__random__';
}

export function musicPlanFromValue(value) {
  if (!value || value === '__keep__') return undefined;
  if (value === '__none__') return { mode:'none', onMissing:'skip' };
  if (value.startsWith('track:')) return { mode:'library_single', trackTitle:value.slice(6), onMissing:'fail' };
  return { mode:'library_random', onMissing:'skip' };
}


export function confirmPublication({ title, rows, action, submit, label = '确认无误，加入发布队列', closeOnSuccess = false }) {
  const { dialog, body } = openModal(title);
  const status = feedback();
  const details = el('div', undefined, 'stack');
  for (const row of rows) details.append(el('p', row.text ?? row, row.className));
  let finished = false;
  const confirm = button(label, () => action(body, status, async () => {
    if (finished) return { message:'操作已记录。' };
    const result = await submit();
    finished = true;
    confirm.hidden = true;
    if (closeOnSuccess) dialog.close();
    return result;
  }), 'primary');
  confirm.dataset.commit = '';
  body.append(details, status, modalActions(confirm,button('关闭',()=>dialog.close())));
}
