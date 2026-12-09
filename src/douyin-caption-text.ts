export const MAX_DOUYIN_CAPTION = 1000;
export const MAX_DOUYIN_TOPICS = 5;

export function limitDouyinTopics(topics: string[]) {
  return [...new Set(topics)].slice(0, MAX_DOUYIN_TOPICS);
}

export function cleanDouyinTopics(raw: string[]) {
  return limitDouyinTopics(raw.map(t => t.replace(/[#\s]+/gu, '').trim().slice(0, 40)).filter(Boolean));
}

export function douyinCaption(text: string) {
  return text.replace(/\r\n?|[\u2028\u2029]/gu, '\n').split('\n').map(line => {
    if (/^[\t ]*(?:\\?\*[\t ]*)+$/u.test(line)) return '';
    const emphasis = line.replace(/(?<![\w\\*])(\*{1,3})(?![\s*])([^*\n]+?)(?<!\s)\1(?![\w*])/gu, '$2');
    return emphasis.replace(/^[\t ]*(?:\\?\*)+(?:[\t ]+|(?=[^\s*]))/u, '').trimEnd();
  }).join('\n').trim();
}

export function douyinCaptionLength(description: string, topics: string[], sharedTitle = '') {
  const caption = [sharedTitle, douyinCaption(description)].filter(Boolean).join('\n');
  return caption.length + topics.reduce((sum, topic) => sum + topic.length + 2, 0);
}

function markdownToSummary(markdown: string, fallback: string) {
  const plain = markdown
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/---\s*page\s*---/giu, '\n')
    .replace(/[#>*_`~]+/gu, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return (plain || fallback).slice(0, 2000);
}

export function blogCaptionBody(markdown: string, subtitle: string, title: string) {
  return [subtitle, markdownToSummary(markdown, title)].filter(Boolean).join('\n\n').slice(0, 2000);
}
