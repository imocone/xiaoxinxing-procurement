import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import type { LetterContent } from '@shared/contracts/letters';

// Only text is accepted. No external relationships, macros or user-provided OOXML.
const xml = (s: string) =>
  s
    .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const header = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const font = '<w:rFonts w:ascii="Helvetica Neue" w:hAnsi="Helvetica Neue" w:eastAsia="苹方-简" w:cs="苹方-简"/>';
const spacing = '<w:spacing w:before="30" w:after="70" w:line="307" w:lineRule="auto"/>';
function paragraph(
  value: string,
  size = 21,
  strong = false,
  align = 'left',
  keep = false,
  color = '2D2D2D',
): string {
  const lines = xml(value)
    .split(/\r?\n/)
    .map((line) => '<w:t xml:space="preserve">' + line + '</w:t>');
  return (
    '<w:p><w:pPr>' +
    (keep ? '<w:keepNext/>' : '') +
    '<w:widowControl/>' +
    spacing +
    '<w:jc w:val="' +
    align +
    '"/></w:pPr>' +
    '<w:r><w:rPr>' +
    font +
    (strong ? '<w:b/>' : '') +
    '<w:color w:val="' +
    color +
    '"/><w:sz w:val="' +
    size +
    '"/>' +
    '<w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr>' +
    lines.join('<w:br/>') +
    '</w:r></w:p>'
  );
}
function infoTable(data: string[][]): string {
  const rows = data.filter(([, value]) => value);
  if (!rows.length) return '';
  const borders =
    '<w:top w:val="single" w:sz="8" w:color="4A4A4A"/>' +
    '<w:bottom w:val="single" w:sz="8" w:color="4A4A4A"/>' +
    '<w:left w:val="none"/><w:right w:val="none"/><w:insideV w:val="none"/>' +
    '<w:insideH w:val="single" w:sz="4" w:color="E2E2E2"/>';
  return (
    '<w:tbl><w:tblPr><w:tblW w:w="9128" w:type="dxa"/><w:tblBorders>' +
    borders +
    '</w:tblBorders><w:tblCellMar><w:top w:w="52" w:type="dxa"/><w:bottom w:w="52" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr>' +
    '<w:tblGrid><w:gridCol w:w="1940"/><w:gridCol w:w="7188"/></w:tblGrid>' +
    rows
      .map(
        ([label, value]) =>
          '<w:tr><w:trPr><w:cantSplit/></w:trPr><w:tc><w:tcPr><w:tcW w:w="1940" w:type="dxa"/>' +
          '<w:shd w:fill="F2F2F2"/></w:tcPr>' +
          paragraph(label, 19, true, 'left', false, '2C2C2C') +
          '</w:tc><w:tc><w:tcPr><w:tcW w:w="7188" w:type="dxa"/>' +
          '</w:tcPr>' +
          paragraph(value, 19, false, 'left', false, '2D2D2D') +
          '</w:tc></w:tr>',
      )
      .join('') +
    '</w:tbl>'
  );
}
function letterBody(c: LetterContent): string {
  const parts = [paragraph(c.title, 36, true, 'center', true, '1A1A1A')];
  if (c.issuer) parts.push(paragraph(c.issuer, 19, false, 'center', true, '737373'));
  parts.push(
    infoTable([
      ['致送单位', c.supplier],
      ['项目名称', c.project],
      ['参考编号与范围', c.reference],
    ]),
  );
  if (c.intro) parts.push(paragraph(c.intro));
  if (c.body) parts.push(paragraph(c.body));
  const isClar = c.kind === 'clarification';
  c.items
    .filter((it) => it.title || it.basis || it.fact || it.request)
    .forEach((it, i) => {
      if (c.kind !== 'other' || it.title)
        parts.push(
          paragraph(
            i + 1 + '　' + (it.title || '事项'),
            22,
            true,
            'left',
            !!(it.basis || it.fact || it.request),
            '1A1A1A',
          ),
        );
      if (it.basis) parts.push(paragraph('核查依据　' + it.basis, 19, false, 'left', true, '737373'));
      if (it.fact) parts.push(paragraph(it.fact, 21, false, 'left', false, '2D2D2D'));
      if (it.request) parts.push(paragraph((isClar ? '请贵司确认或提供　' : '') + it.request, 21, isClar, 'left', false, '1A1A1A'));
    });
  if (c.closing) parts.push(paragraph(c.closing));
  if (c.issuer) parts.push(paragraph(c.issuer, 21, true, 'right', !!c.date, '1A1A1A'));
  if (c.date) parts.push(paragraph(c.date, 20, false, 'right', false, '666666'));
  return parts.join('');
}

export function buildLetterDocx(c: LetterContent): Promise<Buffer> {
  const zip = new JSZip();
  const relationships = (type: string, target: string) =>
    header +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="' +
    rel +
    '/' +
    type +
    '" Target="' +
    target +
    '"/></Relationships>';
  zip.file(
    '[Content_Types].xml',
    header +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>',
  );
  zip.file('_rels/.rels', relationships('officeDocument', 'word/document.xml'));
  zip.file('word/_rels/document.xml.rels', relationships('footer', 'footer1.xml'));
  const footerRPr = '<w:rPr>' + font + '<w:color w:val="AAAAAA"/><w:sz w:val="17"/><w:szCs w:val="17"/></w:rPr>';
  const footerField = (instr: string) =>
    '<w:r>' +
    footerRPr +
    '<w:fldChar w:fldCharType="begin"/></w:r><w:r>' +
    footerRPr +
    '<w:instrText xml:space="preserve"> ' +
    instr +
    ' </w:instrText></w:r><w:r>' +
    footerRPr +
    '<w:fldChar w:fldCharType="separate"/></w:r><w:r>' +
    footerRPr +
    '<w:t>1</w:t></w:r><w:r>' +
    footerRPr +
    '<w:fldChar w:fldCharType="end"/></w:r>';
  zip.file(
    'word/footer1.xml',
    header +
      '<w:ftr xmlns:w="' +
      w +
      '"><w:p><w:pPr><w:jc w:val="center"/>' +
      footerRPr +
      '</w:pPr><w:r>' +
      footerRPr +
      '<w:t xml:space="preserve">-  </w:t></w:r>' +
      footerField('PAGE') +
      '<w:r>' +
      footerRPr +
      '<w:t xml:space="preserve"> / </w:t></w:r>' +
      footerField('NUMPAGES') +
      '<w:r>' +
      footerRPr +
      '<w:t xml:space="preserve">  -</w:t></w:r></w:p></w:ftr>',
  );
  zip.file(
    'word/document.xml',
    header +
      '<w:document xmlns:w="' +
      w +
      '" xmlns:r="' +
      rel +
      '"><w:body>' +
      letterBody(c) +
      '<w:sectPr><w:footerReference w:type="default" r:id="rId1"/><w:pgSz w:w="11906" w:h="16838"/>' +
      '<w:pgMar w:top="1049" w:right="1389" w:bottom="992" w:left="1389" w:header="600" w:footer="620" w:gutter="0"/>' +
      '</w:sectPr></w:body></w:document>',
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// Only our generated document is passed to the converter, never a supplied attachment.
const run = promisify(execFile);
export async function renderLetterPdf(docx: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'rfq-'));
  try {
    const source = join(dir, 'letter.docx');
    await writeFile(source, docx);
    const exe =
      process.env.LETTER_SOFFICE ||
      (process.platform === 'darwin' ? '/Applications/LibreOffice.app/Contents/MacOS/soffice' : 'soffice');
    await run(
      exe,
      [
        '-env:UserInstallation=' + pathToFileURL(join(dir, 'profile')).href,
        '--headless',
        '--convert-to',
        'pdf',
        '--outdir',
        dir,
        source,
      ],
      {
        timeout: 30000,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          LANG: 'zh_CN.UTF-8',
          ...(process.platform === 'darwin'
            ? { FONTCONFIG_FILE: process.env.FONTCONFIG_FILE || '/opt/homebrew/etc/fonts/fonts.conf' }
            : {}),
        },
      },
    );
    return await readFile(join(dir, 'letter.pdf'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
