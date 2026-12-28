import type JSZip from 'jszip';
import React, { useEffect, useState } from 'react';
import { axiosForBackend } from '@client/src/api/procurement-http';

// Read only document.xml. No HTML, external references, macros or embedded media.
async function readBody(path: string) {
  const res = await axiosForBackend<Blob>({ url: path, method: 'GET', responseType: 'blob' });
  if (res.data.size > 10 * 1024 * 1024) throw Error('size');
  const zip = await (await import('jszip')).default.loadAsync(await res.data.arrayBuffer());
  const entry = zip.file('word/document.xml');
  if (!entry) throw Error('missing body');
  const xml = await new Promise<string>((resolve, reject) => {
    // JSZip 3 exposes the helper at runtime but omits it from JSZipObject.
    const stream = (entry as typeof entry & {
      internalStream(type:'string'): JSZip.JSZipStreamHelper<string>;
    }).internalStream('string');
    let text = '';
    stream
      .on('data', (chunk) => {
        text += chunk;
        if (text.length > 4 * 1024 * 1024) {
          stream.pause();
          reject(Error('size'));
        }
      })
      .on('error', reject)
      .on('end', () => resolve(text))
      .resume();
  });
  if (/<!DOCTYPE/i.test(xml)) throw Error('unexpected document');
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  const body = document.getElementsByTagNameNS('*', 'body')[0];
  if (!body || body.getElementsByTagName('*').length > 85000) throw Error('unsupported document');
  const children = (el: Element, name: string) => Array.from(el.children).filter((e) => e.localName === name);
  const text = (el: Element) =>
    Array.from(el.getElementsByTagNameNS('*', 't'))
      .map((t) => t.textContent)
      .join('');
  const blocks = Array.from(body.children).map((el, i) => {
    if (el.localName === 'tbl')
      return (
        <table key={i} className="my-3 w-full border-collapse text-xs">
          <tbody>
            {children(el, 'tr').map((tr, r) => (
              <tr key={r} className="first:bg-zinc-100">
                {children(tr, 'tc').map((td, j) => {
                  const span = td.getElementsByTagNameNS('*', 'gridSpan')[0];
                  const cols = Number(span?.getAttributeNS(span.namespaceURI, 'val')) || 1;
                  return (
                    <td key={j} className="whitespace-pre-wrap border px-2 py-1" colSpan={Math.min(cols, 48)}>
                      {children(td, 'p').map(text).join('\n')}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      );
    if (el.localName !== 'p') return null;
    const line = text(el);
    return line ? (
      <p key={i} className="my-1 whitespace-pre-wrap">
        {line}
      </p>
    ) : null;
  });
  if (!blocks.some(Boolean)) throw Error('empty');
  return blocks;
}

export function WordPreview({ path }: { path: string }) {
  const [content, setContent] = useState<React.ReactNode>();
  useEffect(() => {
    let active = true;
    readBody(path)
      .then((body) => {
        if (active) setContent(body);
      })
      .catch(() => {
        if (active) setContent('此文件无法预览，请下载原件核对。');
      });
    return () => {
      active = false;
    };
  }, [path]);
  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-2">
      <p className="text-xs text-zinc-600">正文与表格预览。图片、签章、编号及原排版请下载原件核对。</p>
      <article className="min-h-0 flex-1 overflow-auto rounded border bg-white p-5 text-sm leading-6 text-zinc-800">
        {content ?? '正在读取正文…'}
      </article>
    </div>
  );
}
