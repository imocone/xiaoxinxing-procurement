import React, { useEffect, useState } from 'react';
import type { Workbook, Worksheet, Buffer as ExcelBuffer } from 'exceljs';
import { axiosForBackend } from '@client/src/api/procurement-http';

// A text-only view of the supplier's cells. Never run formulas or follow workbook links.
function sheetRows(sheet: Worksheet, target?: number) {
  const start = target && target > 200 ? target - 100 : 0;
  const height = Math.min(sheet.rowCount, start + 200);
  const width = Math.min(sheet.columnCount, 32);
  return Array.from({ length: height - start }, (_, offset) => {
    const i = start + offset;
    const row = sheet.getRow(i + 1);
    const cells: React.ReactNode[] = [];
    for (let j = 1; j <= width; j++) {
      const cell = row.getCell(j);
      if (cell.isMerged && cell.master !== cell) continue;
      let cols = 1,
        rows = 1;
      if (cell.isMerged) {
        while (j + cols <= width && row.getCell(j + cols).master === cell) cols++;
        while (i + rows < height && sheet.getRow(i + rows + 1).getCell(j).master === cell) rows++;
      }
      const value = cell.value;
      const text =
        value instanceof Date
          ? value.toISOString().slice(0, 10)
          : value && typeof value === 'object' && 'formula' in value && value.result == null
            ? '公式未缓存'
            : cell.text;
      cells.push(
        <td
          className="whitespace-pre-wrap break-words border px-2 py-1.5 [overflow-wrap:anywhere]"
          key={j}
          colSpan={cols}
          rowSpan={rows}
        >
          {text}
        </td>,
      );
    }
    return (
      <tr key={i} aria-current={i + 1 === target ? 'location' : undefined}
        className={i + 1 === target ? 'bg-m-accent-bg font-medium text-m-ink' : 'even:bg-m-subheader'}>
        <th className="sticky left-0 border bg-zinc-100 px-1 font-normal text-zinc-500">{i + 1}</th>
        {cells}
      </tr>
    );
  });
}

export function SpreadsheetPreview({ path, row, sheetName, onSheet }: { onSheet: (name: string) => void; path: string; row?: number; sheetName?: string }) {
  const [book, setBook] = useState<Workbook>();
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    async function read() {
      const res = await axiosForBackend<Blob>({ url: path, method: 'GET', responseType: 'blob' });
      if (!active) return;
      if (res.data.size > 5 * 1024 * 1024) throw Error('size');
      const ExcelJS = (await import('exceljs')).default;
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load((await res.data.arrayBuffer()) as ExcelBuffer);
      if (!workbook.worksheets.length) throw Error('empty');
      if (active) {
        setIndex(Math.max(0, workbook.worksheets.findIndex(s => s.name === sheetName)));
        setBook(workbook);
      }
    }
    void read().catch(() => {
      if (active) setFailed(true);
    });
    return () => {
      active = false;
    };
  }, [path, sheetName]);
  const sheet = book?.worksheets[index];
  const region = React.useRef<HTMLDivElement>(null);
  const matched = sheetName ? sheet?.name === sheetName : book?.worksheets.length === 1;
  const target = matched && row && sheet && row <= sheet.rowCount ? row : undefined;
  const rows = React.useMemo(() => (sheet ? sheetRows(sheet, target) : []), [sheet, target]);
  React.useLayoutEffect(() => {
    const el = region.current;
    const tr = el?.querySelector('tr[aria-current]');
    if (el) el.scrollTop = tr ? tr.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - el.clientHeight / 3 : 0;
  }, [rows]);
  if (failed) return <p className="p-3 text-xs">此表无法预览或超过 5 MB，请用上方下载按钮核对原件。</p>;
  if (!book || !sheet) return <p className="text-xs">正在读取报价表…</p>;
  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-1 text-xs">
      <select
        aria-label="原件工作表"
        className="shrink-0 rounded border bg-white p-1"
        value={index}
        onChange={(e) => { const next = Number(e.target.value); setIndex(next); onSheet(book.worksheets[next].name); }}
      >
        {book.worksheets.map((s, i) => (
          <option key={s.name} value={i}>
            {s.name}
          </option>
        ))}
      </select>
      <p className="text-xs text-zinc-600">
        {row && (target ? <strong>{sheet.name} · 第 {row} 行　</strong> :
          !matched ? '仅定位到文件，工作表未指定或与当前表不符。' : '原件中未找到指定行。')}
        仅显示单元格内容，格式和图片请核对原件。
        {(sheet.rowCount > 200 || sheet.columnCount > 32) && '每次最多预览 200 行、32 列。'}
      </p>
      <div ref={region} className="min-h-0 flex-1 overflow-auto rounded border bg-white">
        <table
          key={index}
          className="w-full table-fixed border-collapse tabular-nums"
          style={{ minWidth: 34 + Math.min(sheet.columnCount, 32) * 82 }}
        >
          <thead className="sticky top-0 z-10 bg-zinc-100">
            <tr>
              <th className="w-8">行</th>
              {Array.from({ length: Math.min(sheet.columnCount, 32) }, (_, i) => (
                <th className="border py-1 font-normal" key={i}>
                  {i < 26 ? '' : 'A'}
                  {String.fromCharCode(65 + (i % 26))}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>{rows}</tbody>
        </table>
      </div>
    </div>
  );
}
