export function douyinCaption(text: string) {
  return text.replace(/\r\n?/gu, '\n').split('\n').map(line => {
    const emphasis = line.replace(/(?<![\p{L}\p{N}\\*])(\*{1,3})(?![\s*])([^*\n]+?)(?<!\s)\1(?![\p{L}\p{N}*])/gu, '$2')
      .replace(/\*\*([^*\n]+)\*\*/gu, '$1');
    return emphasis.replace(/^[\t ]*(?:\\?\*)+(?:[\t ]+|(?=[^\s*]))/u, '').trimEnd();
  }).join('\n').trim();
}
