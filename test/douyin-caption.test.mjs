import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertDouyinCaptionLength, douyinCaption } from '../dist/douyin-caption.js';

test('抖音正文去掉翻译中的行首星号和 Markdown 加粗，保留段落、话题和正文中的星号', () => {
  const description = '刚刚发布：#BITCOIN\r\n*他将量子安全的输入送入 ARK\n\\*一笔交易\n\n* **重点**是 #Layer2，计算 2*3*4，型号 A*。';
  const expected = '刚刚发布：#BITCOIN\n他将量子安全的输入送入 ARK\n一笔交易\n\n重点是 #Layer2，计算 2*3*4，型号 A*。';
  assert.equal(douyinCaption(description), expected);
  assert.equal(douyinCaption(expected), expected);
  assert.equal(douyinCaption('这里是*重点*文字\n***\n幂运算 2**3**4'), '这里是重点文字\n\n幂运算 2**3**4');
});

test('抖音图文和视频文案按正文、话题和同栏标题校验 1000 字', () => {
  const body = '文'.repeat(995);
  const gallery = { kind: 'gallery', title: '标题', topics: ['标签'], description: `**${body}😀**` };
  assert.throws(() => assertDouyinCaptionLength(gallery), /当前 1001 字/u);
  gallery.description = `**${body}。**`;
  assert.doesNotThrow(() => assertDouyinCaptionLength(gallery));
  assert.throws(() => assertDouyinCaptionLength({ ...gallery, kind: 'video' }, true), /当前 1003 字/u);
  assert.doesNotThrow(() => assertDouyinCaptionLength({ ...gallery, kind: 'article', body: '文'.repeat(2000) }));
});
