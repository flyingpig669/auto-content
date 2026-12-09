import { UserAction } from './model.js';
import type { Content } from './model.js';
import { douyinCaptionLength, limitDouyinTopics, MAX_DOUYIN_CAPTION } from './douyin-caption-text.js';
export { douyinCaption, MAX_DOUYIN_CAPTION } from './douyin-caption-text.js';

export function assertDouyinCaptionLength(content: Content, sharedTitle = false) {
  if (content.kind === 'article') return;
  const length = douyinCaptionLength(content.description ?? '', limitDouyinTopics(content.topics), sharedTitle ? content.title : '');
  if (length > MAX_DOUYIN_CAPTION) {
    throw new UserAction(`作品「${content.title}」的抖音文案上限为 ${MAX_DOUYIN_CAPTION} 字，当前 ${length} 字（含话题${sharedTitle ? '和同栏标题' : ''}）。请用 AI 润色压缩或手动缩短后再发布。`);
  }
}
