import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { buildLetterDocx } from '../../server/domain/letter-export';
import type { LetterContent } from '../../shared/contracts/letters';

const content: LetterContent = {
  name: '项目内部模板名不导出',
  kind: 'clarification',
  title: '技术澄清',
  supplier: '示例厂家',
  project: '测试选厂',
  issuer: '测试采购部',
  date: '2026-12-19',
  reference: '编号 001',
  intro: '开场',
  body: '通用正文',
  closing: '回函要求',
  items: [
    { title: '处理能力', basis: '协议第 3 页', fact: '含水率 < 5% & A > B', request: '请核算\n实际工况' },
    { title: '交付', basis: '', fact: '', request: '请确认交期' },
  ],
};

test('Word 分开输出通用正文和逐项问题，控制字符、换行和特殊字符不会破坏 XML', async () => {
  const file = await JSZip.loadAsync(await buildLetterDocx({ ...content, title: '技术\u0004澄清' }));
  const xml = await file.file('word/document.xml')!.async('text');
  assert.match(
    xml,
    /技术澄清.*示例厂家.*通用正文.*1　处理能力.*协议第 3 页.*请核算.*<w:br\/>.*实际工况.*2　交付.*回函要求.*2026-12-19/,
  );
  assert.match(xml, /含水率 &lt; 5% &amp; A &gt; B/);
  assert.ok(!xml.includes(content.name));
  assert.ok(!Object.keys(file.files).some((name) => name.includes('vbaProject')));
  assert.match(xml, /w:ascii="Helvetica Neue" w:hAnsi="Helvetica Neue" w:eastAsia="苹方-简"/);
  assert.match(xml, /w:insideV w:val="none"/);
  assert.match(await file.file('word/footer1.xml')!.async('text'), /NUMPAGES/);
});

test('通用文件保留正文与本次段落，不加虚构的事项编号或澄清文案', async () => {
  const doc = {
    ...content,
    kind: 'other' as const,
    items: [{ title: '', fact: '本次段落', request: '', basis: '' }],
  };
  const xml = await (await JSZip.loadAsync(await buildLetterDocx(doc)))
    .file('word/document.xml')!
    .async('text');
  assert.match(xml, /通用正文.*本次段落.*回函要求/);
  assert.doesNotMatch(xml, /1　事项|请贵司确认或提供/);
});
