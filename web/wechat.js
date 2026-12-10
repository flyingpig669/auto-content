import { button, el, externalLink, feedback, mediaThumbnail, modalActions, openModal } from './workspace-ui.js';

import { showManualResultForm } from './publishing-ui.js';

const formatLabels = { news: '图文文章', newspic: '图片消息' };

export function publicationControls({ api, action }, { workUrl, publishId }, status) {
  const actions = el('div', undefined, 'actions');
  const link = externalLink(workUrl ? '查看公众号文章' : '打开公众号后台',
    workUrl || 'https://mp.weixin.qq.com/', ['mp.weixin.qq.com']);
  if (link) actions.append(link);
  if (!workUrl && publishId) {
    actions.append(button('回查微信发表状态', () => action(actions, status, async () => {
      const result = await api('/api/wechat/publication', { publishId });
      const article = externalLink('查看公众号文章', result.workUrl, ['mp.weixin.qq.com']);
      if (article) actions.replaceChildren(article);
      return { message: result.message, error: result.failed };
    }), 'secondary'));
  }
  return actions;
}

function label(text, control) {
  const node = el('label', text);
  node.append(control);
  return node;
}

export function mountWechat({ api, action, byId, message, queue }) {
  const config = byId('wechat-config');
  const configFeedback = byId('wechat-config-feedback');
  const browserConfig = byId('wechat-browser-config');
  const browserFeedback = byId('wechat-browser-feedback');
  const setting = name => config.elements.namedItem(name);

  async function loadSettings() {
    try {
      const { account, browserAccount } = await api('/api/wechat/settings');
      message(browserFeedback, browserAccount ? `已绑定「${browserAccount.name}」` : '打开专用 Chrome 扫码后，点击「绑定扫码登录的公众号」。');
      if (!account || config.contains(document.activeElement)) return;
      setting('name').value = account.name;
      setting('appId').value = account.appId;
      setting('allowPublish').checked = account.allowPublish;
    } catch (error) {
      message(configFeedback, error.message, true);
    }
  }

  byId('wechat-browser-open').addEventListener('click', () => action(browserConfig, browserFeedback, async () => {
    await api('/api/wechat/browser/open', {});
    return { message: '请在公众号专用 Chrome 中扫码，然后回来点击「绑定扫码登录的公众号」。' };
  }));
  byId('wechat-browser-bind').addEventListener('click', () => action(browserConfig, browserFeedback, async () => {
    const { browserAccount } = await api('/api/wechat/browser/bind', {});
    return { message: `已绑定「${browserAccount.name}」，可以通过浏览器保存或发表图文。` };
  }));

  config.addEventListener('submit', event => {
    event.preventDefault();
    void action(config, configFeedback, async () => {
      const appSecret = setting('appSecret').value.trim();
      await api('/api/wechat/settings', {
        name: setting('name').value, appId: setting('appId').value,
        allowPublish: setting('allowPublish').checked,
        ...(appSecret ? { appSecret } : {}),
      });
      setting('appSecret').value = '';
      const { account } = await api('/api/wechat/check', {});
      return { message: account.canPublish ? '已连接，草稿和发表接口可用。' : '已连接草稿箱，发表可在公众号后台完成。' };
    });
  });

  byId('wechat-check').addEventListener('click', () => action(config, configFeedback, async () => {
    const { account } = await api('/api/wechat/check', {});
    return { message: account.canPublish ? '草稿和发表接口可用。' : '草稿箱可用，可在公众号后台发表。' };
  }));

  function showConfirmation(source, data, previous, verifiedMessage) {
    const { dialog, body } = openModal('核对微信公众号图文', { size: 'editor' });
    body.append(el('p', `${data.account.name} · ${formatLabels[data.format]} · ${data.channel === 'browser' ? '专用 Chrome' : '官方 API'}`, 'meta'));
    const article = el('article', undefined, 'wechat-preview');
    article.append(el('h3', data.fields.title));
    if (data.format === 'news') {
      const cover = data.images[data.fields.cover];
      article.append(mediaThumbnail(cover.url, '封面', data.fields.title));
      if (data.fields.author) article.append(el('p', data.fields.author, 'meta'));
      if (data.fields.digest) article.append(el('p', data.fields.digest, 'meta'));
      const content = el('div', undefined, 'wechat-article');
      content.innerHTML = data.html;
      article.append(content);
    } else {
      article.append(el('p', data.fields.body));
      const strip = el('div', undefined, 'archive-strip');
      data.images.forEach(({ url, name }, index) => strip.append(mediaThumbnail(url, index ? name : '封面 · 首图')));
      article.append(strip);
    }
    body.append(article);

    const status = feedback(verifiedMessage || data.problem || (data.manualReview?.result === 'published' ? '人工确认公众号已发表。'
      : data.published ? '公众号已发表此稿件。'
      : data.channel === 'browser' && data.draftSaved && !data.readyToPublish ? '当前预览与已保存草稿不同。请重新打开已同步版本，或在公众号草稿箱编辑原稿。'
        : data.readyToPublish ? '当前版本已在微信草稿箱。' : ''));
    const actions = modalActions(
      button('返回编辑', () => showEditor(source, { ...previous, fields: data.fields }), 'quiet'),
      publicationControls({ api, action }, data, status),
    );
    const send = (labelText, mode, style) => {
      const control = button(labelText, () => action(actions, status, async () => {
        await api('/api/wechat/submit', { previewId: data.previewId, mode });
        dialog.close();
        location.hash = 'queue';
        void queue.refresh();
      }), style);
      control.dataset.commit = '';
      return control;
    };
    if (data.channel === 'browser' && data.canRecheckDraft) {
      const check = (labelText, repairMissingImages) => {
        const control = button(labelText, () => action(actions, status, async () => {
          const input = { source, channel: 'browser', format: data.format, fields: data.fields };
          const result = await api('/api/wechat/browser/recheck', { ...input, repairMissingImages });
          const refreshed = await api('/api/wechat/preview', input);
          if (dialog.open && status.isConnected) {
            const id = result.draftId ? `（草稿 ${result.draftId}）` : '';
            showConfirmation(source, refreshed, previous, `已从微信草稿箱读回正文和 ${result.images} 张图片${id}。`);
          }
        }), 'secondary');
        control.dataset.commit = '';
        return control;
      };
      actions.append(check('回查微信草稿', false));
      if (data.problem && data.format === 'newspic') actions.append(check('检查并补齐原草稿图片', true));
    }
    if (data.canReviewPublication) {
      actions.append(button('人工核实发表结果', () => showManualResultForm({
        action,title:data.fields.title,linkLabel:'公众号文章链接（可选）',
        help:'请先核对公众号后台的发表记录，再填写人工结果。',
        async save(result) {
          await api('/api/wechat/manual-result', {previewId:data.previewId,...result});
          void queue.refresh();
          const refreshed=await api('/api/wechat/preview', {source,channel:data.channel,format:data.format,fields:data.fields});
          return {afterClose:()=>showConfirmation(source,refreshed,previous,
            result.result==='published' ? '人工确认公众号已发表。' : '人工确认未发表。')};
        },
      }), 'secondary'));
    }
    if (!data.problem && !data.publishId && !data.published) {
      if (data.channel === 'browser') {
        if (!data.draftSaved) actions.append(send('用 Chrome 存草稿', 'draft', 'secondary'), send('用 Chrome 发表', 'publish', 'primary'));
        else if (data.readyToPublish) actions.append(send('发表微信草稿', 'publish', 'primary'));
      } else if (data.readyToPublish && data.account.canPublish) actions.append(send('确认发表', 'publish', 'primary'));
      else actions.append(send(data.draftSaved ? '同步到草稿箱' : '保存到草稿箱', 'draft', 'primary'));
    }
    body.append(status, actions);
  }

  function showEditor(source, data) {
    const { dialog, body } = openModal('发微信公众号', { size: 'editor' });
    body.append(el('p', data.account.name, 'meta'));
    const form = el('form');
    const channel = el('select');
    channel.add(new Option('专用 Chrome', 'browser'));
    channel.add(new Option('微信官方 API', 'api'));
    channel.value = data.channel;
    const format = el('select');
    for (const [value, text] of Object.entries(formatLabels)) format.add(new Option(text, value));
    format.value = data.format;
    const title = el('input');
    title.value = data.fields.title;
    title.maxLength = 64;
    title.required = true;
    const author = el('input');
    author.value = data.fields.author;
    author.maxLength = 16;
    const digest = el('input');
    digest.value = data.fields.digest;
    digest.maxLength = 120;
    const content = el('textarea');
    content.value = data.fields.body;
    content.rows = 9;
    content.maxLength = data.bodyLimit;
    content.required = true;
    const cover = el('select');
    data.images.forEach(({ name }, index) => cover.add(new Option(`${index + 1} · ${name}`, String(index))));
    cover.value = String(data.fields.cover);
    const details = el('div', undefined, 'fields-grid');
    details.append(label('作者', author), label('摘要', digest), label('封面', cover));
    details.hidden = data.format !== 'news';
    const description = label(data.format === 'news' ? '正文（Markdown）' : `图片说明（最多 ${data.bodyLimit} 字）`, content);
    const status = feedback(data.problem || (data.publishId ? '此版本已提交发表，可在公众号后台或发布队列回查。' : ''));
    const strip = el('div', undefined, 'archive-strip');
    data.images.forEach(({ url, name }, index) => strip.append(mediaThumbnail(url, `${index + 1} · ${name}`)));
    const review = button('预览公众号图文', () => {}, 'primary');
    review.type = 'submit';
    form.append(label('连接方式', channel), label('发布形式', format), label('标题', title), details, description, strip, status,
      modalActions(button('关闭', () => dialog.close(), 'quiet'), review));
    const values = () => ({
      title: title.value.trim(), author: author.value.trim(), digest: digest.value.trim(), body: content.value.trim(),
      cover: data.format === 'news' ? Number(cover.value) : 0,
    });
    format.addEventListener('change', () => action(form, status, async () => {
      const requested = format.value;
      const fields = values();
      try {
        const updated = await api('/api/wechat/preview', { source, format: requested, channel: data.channel });
        if (dialog.open && form.isConnected) {
          showEditor(source, { ...updated, fields: {
            ...updated.fields, title: fields.title === data.fields.title ? updated.fields.title : fields.title,
            body: fields.body === data.fields.body ? updated.fields.body : fields.body,
          } });
        }
      } catch (error) {
        format.value = data.format;
        throw error;
      }
    }));
    channel.addEventListener('change', () => action(form, status, async () => {
      const requested = channel.value;
      const fields = values();
      try {
        const updated = await api('/api/wechat/preview', { source, format: data.format, channel: requested });
        if (dialog.open && form.isConnected) {
          const edited = Object.fromEntries(Object.entries(fields).filter(([name, value]) => value !== data.fields[name]));
          showEditor(source, { ...updated, fields: { ...updated.fields, ...edited } });
        }
      } catch (error) {
        channel.value = data.channel;
        throw error;
      }
    }));
    form.addEventListener('submit', event => {
      event.preventDefault();
      void action(form, status, async () => {
        const prepared = await api('/api/wechat/preview', { source, format: data.format, channel: data.channel, fields: values() });
        if (dialog.open && form.isConnected) showConfirmation(source, prepared, data);
      });
    });
    body.append(form);
  }

  async function open(source) {
    const { dialog, body } = openModal('发微信公众号', { size: 'editor' });
    const status = feedback('正在读取素材…');
    body.append(status);
    try {
      const { account, browserAccount } = await api('/api/wechat/settings');
      if (!dialog.open || !status.isConnected) return;
      if (!browserAccount) {
        message(status, '请先用专用 Chrome 扫码并绑定微信公众号。');
        const link = el('a', '打开公众号扫码设置', 'link');
        link.href = '#wechat';
        link.addEventListener('click', () => dialog.close());
        body.append(link);
        if (account) body.append(button('改用官方 API', () => action(body, status, async () => {
          const data = await api('/api/wechat/preview', { source, channel: 'api' });
          if (dialog.open && status.isConnected) showEditor(source, data);
        })));
        return;
      }
      const data = await api('/api/wechat/preview', { source, channel: 'browser' });
      if (dialog.open && status.isConnected) showEditor(source, data);
    } catch (error) {
      message(status, error.message, true);
    }
  }

  return { open, loadSettings };
}
