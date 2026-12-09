import { chromeBridge } from './chrome-x.js';

export function createXCapture(api) {
  const base = '/api/trends/archives';
  let extensionWork = Promise.resolve();

  function withExtension(work) {
    const result = extensionWork.then(work);
    extensionWork = result.catch(() => {});
    return result;
  }

  function capture(url, progress, mode, stillWanted = () => true) {
    if (mode !== 'normal') {
      if (!stillWanted()) return Promise.resolve(null);
      progress?.('正在通过专用 Chrome 截取原帖…');
      return api(base + '/capture', { url });
    }
    return withExtension(async () => {
      if (!stillWanted()) return null;
      progress?.('正在通过常用 Chrome 插件截取原帖…');
      let post = await chromeBridge('capture', { url });
      if (!stillWanted()) return null;
      if (!post.translated?.length && post.text?.trim() && !post.language?.toLowerCase().startsWith('zh')) {
        try {
          progress?.('正在自动翻译并生成中文截图…');
          const translation = await api('/api/trends/translate-text', { text:post.text, language:post.language || '' });
          if (translation?.text && translation.provider !== 'chinese' && stillWanted()) {
            post = { ...post, translatedText:translation.text };
            const localized = await chromeBridge('capture-translated', { url, translatedText:translation.text });
            if (localized?.translated?.length) post.translated = localized.translated;
          }
        } catch { /* Keep the original capture when translation fails. */ }
      }
      if (!stillWanted()) return null;
      return api(base + '/import', { ...post, url });
    });
  }

  function backfill(id, progress) {
    return withExtension(async () => {
      const archivePath = `${base}/${encodeURIComponent(id)}`;
      const { item } = await api(archivePath);
      if (!item) throw new Error('原 X 素材不存在或已删除。');
      let translatedText = item.translation?.text?.trim();
      if (!translatedText && item.text.trim()) {
        progress?.('正在调用翻译引擎生成简体中文…');
        const translation = await api('/api/trends/translate-text', { text:item.text, language:item.language || '' });
        translatedText = translation?.text?.trim();
      }
      if (!translatedText) throw new Error('未能生成中文译文，请检查设置中的翻译引擎配置。');
      progress?.('正在通过 Chrome 扩展截取中文图…');
      const shot = await chromeBridge('capture-translated', { url:item.url, translatedText });
      if (!shot?.translated?.length) throw new Error('未截取到中文图，请确认已授权 X 标签页。');
      await api(`${archivePath}/translated-images`, { translated:shot.translated, translatedText });
      return shot.translated.length;
    });
  }
  return { capture, backfill };
}
