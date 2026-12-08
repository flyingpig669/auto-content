export function douyinCaption(text: string) {
  return text.replace(/\r\n?|[\u2028\u2029]/gu, '\n').split('\n').map(line => {
    if (/^[\t ]*(?:\\?\*[\t ]*)+$/u.test(line)) return '';
    const emphasis = line.replace(/(?<![\w\\*])(\*{1,3})(?![\s*])([^*\n]+?)(?<!\s)\1(?![\w*])/gu, '$2');
    return emphasis.replace(/^[\t ]*(?:\\?\*)+(?:[\t ]+|(?=[^\s*]))/u, '').trimEnd();
  }).join('\n').trim();
}
