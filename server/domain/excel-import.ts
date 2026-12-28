/* 通用标准化采购清单 Excel 解析与清洗引擎（零行业硬编码；深度清洗空格/符号/重复单位/规格型号/表尾隔离） */
import JSZip from 'jszip';
import { autoCode,parseGrid,pasteAt } from '@shared/requirements-grid';
import ExcelJS from 'exceljs';
import type {
  ImportItemPreviewRow,
  ImportItemsPreviewResponse,
  ItemRole,
  ItemSpecParam,
} from '@shared/api.interface';
import { parseQuantityInput } from './quantity';

/** 标准化清洗文本：去除全角空格、不间断空格、首尾空白、折叠多余空格并规范常见工程符号 */
const cleanCellString = (raw: string): { text: string; changed: boolean } => {
  const step1: string = raw
    .replace(/\u00a0/g, ' ')
    .replace(/\u3000/g, ' ')
    .replace(/\r?\n/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  // 规范 Excel 数字浮点尾缀（如 "1.0" / "2.00" 仅针对纯数字）
  const step2: string = /^-?\d+\.0+$/.test(step1) ? step1.replace(/\.0+$/, '') : step1;
  return { text: step2, changed: step2 !== raw };
};

const normalizeEngineeringSymbols = (val: string): { text: string; changed: boolean } => {
  const next: string = val
    .replace(/Φ/g, 'φ')
    .replace(/(\d)\s*\*\s*(\d)/g, '$1×$2')
    .trim();
  return { text: next, changed: next !== val };
};

const cellToText = (val: ExcelJS.CellValue): { text: string; cleaned: boolean } => {
  if (val === null || val === undefined) return { text: '', cleaned: false };
  let raw: string = '';
  if (typeof val === 'string') {
    raw = val;
  } else if (typeof val === 'number' || typeof val === 'boolean') {
    raw = String(val);
  } else if (val instanceof Date) {
    raw = val.toISOString().slice(0, 10);
  } else if (typeof val === 'object') {
    if ('richText' in val && Array.isArray(val.richText)) {
      raw = val.richText.map((rt: { text: string }) => rt.text).join('');
    } else if ('result' in val && val.result !== undefined && val.result !== null) {
      raw = String(val.result);
    } else if ('text' in val && typeof val.text === 'string') {
      raw = val.text;
    }
  }
  if (typeof val === 'string' && /[\n\r\t]/.test(raw)) return {text:raw.replace(/\r\n?/g,'\n'),cleaned:false};
  const c = cleanCellString(raw);
  return { text: c.text, cleaned: c.changed && raw.trim() !== '' };
};

/** 仅读取非合并从单元格的值（防止 ExcelJS 合并单元格把主格文字污染到每一列！） */
const readOwnCell = (row: ExcelJS.Row, colNumber: number): { text: string; cleaned: boolean } => {
  const cell: ExcelJS.Cell = row.getCell(colNumber);
  if (cell.isMerged && cell.master !== cell) {
    return { text: '', cleaned: false };
  }
  if(typeof cell.value==='number' && /^0{2,}$/.test(cell.numFmt || ''))
    return {text:String(cell.value).padStart(cell.numFmt.length,'0'),cleaned:false};
  return cellToText(cell.value);
};

const readOwnCellText = (row: ExcelJS.Row, colNumber: number): string =>
  readOwnCell(row, colNumber).text;

/** 检测该行是否在核心表格列区间内发生了跨列合并（典型特征：分组大标题或表尾说明行） */
const hasHorizontalMergeAcrossDataCols = (
  row: ExcelJS.Row,
  maxCol: number,
  nameCol: number,
): boolean => {
  let mergedSlaveCount: number = 0;
  for (let c: number = 1; c <= maxCol; c += 1) {
    const cell: ExcelJS.Cell = row.getCell(c);
    if (cell.isMerged && cell.master !== cell && Number(cell.master.row) === row.number) {
      mergedSlaveCount += 1;
    }
  }
  const nameCell: ExcelJS.Cell = row.getCell(nameCol);
  const nameIsMergedSlave: boolean =
    nameCell.isMerged && nameCell.master !== nameCell && Number(nameCell.master.row) === row.number;
  return nameIsMergedSlave || mergedSlaveCount >= 3;
};

const extractHeaderNameAndUnit = (rawHeader: string): { name: string; unit?: string } => {
  const cleaned: string = rawHeader.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  const m: RegExpExecArray | null = /^(.*?)\s*[（(]([^()（）]{1,20})[）)]$/.exec(cleaned);
  if (m && m[1].trim()) {
    return { name: m[1].trim(), unit: m[2].trim() };
  }
  return { name: cleaned };
};

const MODEL_SPEC_HEADERS: Set<string> = new Set([
  '规格型号',
  '型号规格',
  '规格与型号',
  '设备型号',
  '型号',
  '规格',
]);

const FOOTER_PREFIXES: string[] = [
  '清单说明',
  '编号说明',
  '流程代码',
  '报价口径',
  '注：',
  '注:',
  '说明：',
  '说明:',
  '备注说明',
  '总计',
  '合计',
];

const INTERNAL_LEDGER_SHEETS: string[] = [
  '01_设备总台账',
  '02_询价与商务',
  '03_供应商管理',
  '04_分包与工况',
  '05_报价明细',
  '06_澄清与待办',
];

const INTERNAL_LEDGER_HEADERS: string[] = [
  '已报价厂家名单',
  '同厂整套最低价',
  '最低价厂家',
  '关键偏差与缺口提示',
  '报价覆盖状态',
  '有效家数',
];

const isRepeatedHeaderRow = (codeText: string, nameText: string): boolean => {
  const c = codeText.replace(/\s+/g, '');
  const n = nameText.replace(/\s+/g, '');
  return (
    (c.includes('采购编号') || c === '编号' || c === '设备编号') &&
    (n.includes('设备名称') || n === '名称' || n.includes('条目名称'))
  );
};

export const parseStandardExcelBuffer = async (
  fileName: string,
  buffer: Buffer,
  existingCodes: string[],
): Promise<ImportItemsPreviewResponse> => {
  const workbook: ExcelJS.Workbook = new ExcelJS.Workbook();
  // Some Office exporters explicitly prefix the spreadsheet namespace.
  // Only normalize element names for that namespace, never text or relationship prefixes.
  const zip = await JSZip.loadAsync(buffer);
  const workbookXml = await zip.file('xl/workbook.xml')?.async('string');
  if (!workbookXml) throw new Error('缺少 Excel 工作簿，请检查文件格式');
  const matchedLedgerSheets = INTERNAL_LEDGER_SHEETS.filter((name) =>
    workbookXml.includes(`name="${name}"`),
  );
  if (matchedLedgerSheets.length >= 2) {
    throw new Error('检测到本地内部采购台账工作簿，请勿直接导入内部总表；请改用标准化对外设备清单导入');
  }
  if (/<[\w-]+:workbook\b/.test(workbookXml)) {
    for (const path of Object.keys(zip.files).filter(x=>/^xl\/.*\.xml$/.test(x))) {
      const xml = await zip.files[path].async('string');
      const prefix = xml.match(/xmlns:([\w-]+)="http:\/\/schemas\.openxmlformats\.org\/spreadsheetml\/2006\/main"/)?.[1];
      if (!prefix) continue;
      zip.file(path,xml.replace(new RegExp('<(/?)'+prefix+':','g'),'<$1').replace('xmlns:'+prefix+'=', 'xmlns='));
    }
    buffer = await zip.generateAsync({type:'nodebuffer'});
  }
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);

  const sheet: ExcelJS.Worksheet | undefined = workbook.worksheets[0];
  if (!sheet) {
    throw new Error('Excel 文件中没有可读工作表');
  }

  // Per-code metadata survives sorting. The main sheet remains authoritative for edits.
  const schema=workbook.getWorksheet('字段映射');
  const mapped=schema?.getCell('A1').text==='清单字段 v1';
  const byCode=new Map<string,ExcelJS.Row[]>();
  const mappedTitles=new Set<string>();
  if(mapped)schema?.eachRow((row,i)=>{
    if(i===1)return;
    const code=row.getCell(1).text;
    if(!byCode.has(code))byCode.set(code,[]);
    byCode.get(code)!.push(row);
    const title=row.getCell(2).text;
    mappedTitles.add(title);mappedTitles.add(title+' · 说明');
  });

  // 隐藏契约 Sheet「系统导入契约」（由 Skill 1 标准清单生成器输出，100% 精准表达机组/主配角色/单机上级/设备大类）
  interface ImportContractEntry {
    assemblyGroup: string | null;
    isGroup: boolean;
    itemRole: ItemRole | null;
    parentCode: string | null;
    equipmentClass: string | null;
    sourceOrigin: string | null;
  }
  const contractSheet = workbook.getWorksheet('系统导入契约');
  const contractHeader = contractSheet ? readOwnCellText(contractSheet.getRow(1), 1) : '';
  const hasImportContract = contractHeader === '系统导入契约 v1';
  const contractByCode = new Map<string, ImportContractEntry>();
  if (hasImportContract && contractSheet) {
    contractSheet.eachRow((cRow, idx) => {
      if (idx === 1) return;
      const code = readOwnCellText(cRow, 1).replace(/\s+/g, '');
      if (!code) return;
      const grp = readOwnCellText(cRow, 2).trim() || null;
      const roleRaw = readOwnCellText(cRow, 3).trim().toLowerCase();
      const isContractGroup = roleRaw === 'group' || roleRaw === '机组' || roleRaw === '目录';
      const role: ItemRole | null =
        isContractGroup || roleRaw === 'main' || roleRaw === '主项'
          ? 'main'
          : roleRaw === 'accessory' || roleRaw === '配套' || roleRaw === '子项' || roleRaw === '共用配套'
            ? 'accessory'
            : null;
      const pCode = readOwnCellText(cRow, 4).replace(/\s+/g, '') || null;
      const eqClass = readOwnCellText(cRow, 5).trim() || null;
      const srcOrig = readOwnCellText(cRow, 6).trim() || null;
      contractByCode.set(code, {
        assemblyGroup: grp,
        isGroup: isContractGroup,
        itemRole: role,
        parentCode: pCode,
        equipmentClass: eqClass,
        sourceOrigin: srcOrig,
      });
    });
  }
  const positions=new Map<string,number>();
  let headerRowNo: number = 1;
  const colMap: Record<string, number> = {};
  const specColumns: Array<{ colNumber: number; name: string; unit?: string }> = [];

  for (let r: number = 1; r <= Math.min(12, sheet.rowCount); r += 1) {
    const row: ExcelJS.Row = sheet.getRow(r);
    const found: Record<string, number> = {};
    const extraSpecs: Array<{ colNumber: number; name: string; unit?: string }> = [];

    for (let colNumber: number = 1; colNumber <= Math.max(sheet.columnCount, 24); colNumber += 1) {
      const rawText: string = readOwnCellText(row, colNumber);
      if (!rawText) continue;
      if(mappedTitles.has(row.getCell(colNumber).text)){
        positions.set(row.getCell(colNumber).text,colNumber);continue;
      }
      const compact: string = rawText.replace(/\s+/g, '');

      if (compact === '序号' || compact === '清单顺序' || compact === '行号') {
        found.seq = colNumber;
      } else if (INTERNAL_LEDGER_HEADERS.some((kw) => compact.includes(kw))) {
        throw new Error('检测到本地内部采购台账汇总列，请勿直接导入内部总表；请改用标准化对外设备清单导入');
      } else if (
        compact.includes('父项') ||
        compact.includes('所属主项') ||
        compact.includes('主项编号') ||
        compact.includes('上级采购编号')
      ) {
        found.parentCode = colNumber;
      } else if (
        compact.includes('采购编号') ||
        compact.includes('条目编号') ||
        compact === '编号' ||
        compact === '位号' ||
        compact === '设备编号'
      ) {
        found.itemCode = colNumber;
      } else if (compact === '层级' || compact.includes('层级') || compact.includes('主子') || compact === '类型') {
        found.level = colNumber;
      } else if (
        compact === '所属机组' ||
        compact === '机组' ||
        compact === '所属系统' ||
        compact === '机组名称' ||
        compact === '所属总成'
      ) {
        found.assemblyGroup = colNumber;
      } else if (compact==='设备分类' || compact==='分类') {
        found.equipmentClass=colNumber;
      } else if (compact==='初选规格及功率') {
        found.combined=colNumber;
      } else if (
        compact.includes('归属流程') ||
        compact.includes('工段') ||
        compact.includes('专业') ||
        compact.includes('系统')
      ) {
        if (!found.category) found.category = colNumber;
      } else if (
        compact.includes('设备名称') ||
        compact.includes('条目名称') ||
        compact.includes('物资名称') ||
        compact === '名称'
      ) {
        found.name = colNumber;
      } else if (
        compact === '数量' ||
        compact === '需求数量' ||
        compact.startsWith('数量(') ||
        compact.startsWith('数量（')
      ) {
        found.quantity = colNumber;
      } else if (compact === '单位' || compact === '计量单位') {
        found.unit = colNumber;
      } else if (compact.includes('工况')) {
        found.conditions = colNumber;
      } else if (compact === '备注' || compact === '说明' || compact === '来源') {
        found.note = colNumber;
      } else {
        const parsedHeader = extractHeaderNameAndUnit(rawText);
        if (MODEL_SPEC_HEADERS.has(parsedHeader.name) && !found.modelSpec) {
          found.modelSpec = colNumber;
          if(mapped)continue;
        }
        extraSpecs.push({ colNumber, name: parsedHeader.name, unit: parsedHeader.unit });
      }
    }

    if (found.name && (found.itemCode || found.quantity)) {
      headerRowNo = r;
      Object.assign(colMap, found);
      specColumns.push(...extraSpecs);
      break;
    }
  }

  if (!colMap.name) {
    throw new Error('未识别到标准表头（需至少包含“采购编号/编号”与“名称/设备名称”列）');
  }

  const maxCol: number = Math.max(
    sheet.columnCount,
    ...Object.values(colMap),
    ...specColumns.map((s) => s.colNumber),
  );

  const existingCodeSet: Set<string> = new Set<string>(existingCodes);
  const seenCodes: Set<string> = new Set<string>();
  const rows: ImportItemPreviewRow[] = [];
  const footerNotes: string[] = [];
  let lastMainCode: string | null = null;
  let footerStarted: boolean = false;
  let cleanedCount: number = 0;
  let dedupedUnitCount: number = 0;
  let symbolNormCount: number = 0;
  let skippedHeaderCount: number = 0;

  const reserved = new Set(existingCodes);
  if(colMap.itemCode) for(let r=headerRowNo+1;r<=sheet.rowCount;r++)
    reserved.add(readOwnCellText(sheet.getRow(r),colMap.itemCode).trim());
  for (let r: number = headerRowNo + 1; r <= sheet.rowCount; r += 1) {
    const row: ExcelJS.Row = sheet.getRow(r);

    const ownTexts: string[] = [];
    for (let c: number = 1; c <= maxCol; c += 1) {
      const t: string = readOwnCellText(row, c);
      if (t) ownTexts.push(t);
    }
    if (ownTexts.length === 0) continue;

    const joinedOwn: string = ownTexts.join('：');
    const levelPeek: string = colMap.level ? readOwnCellText(row, colMap.level).trim() : '';
    const codePeek: string = colMap.itemCode ? readOwnCellText(row, colMap.itemCode).trim() : '';
    const isExplicitGroupDataRow: boolean = Boolean(codePeek) && (levelPeek === '机组' || levelPeek.includes('目录') || levelPeek.includes('分组'));
    const isMergedBanner: boolean =
      !isExplicitGroupDataRow && hasHorizontalMergeAcrossDataCols(row, maxCol, colMap.name);
    const firstText: string = ownTexts[0] ?? '';

    const startsWithFooterKeyword: boolean =
      !isExplicitGroupDataRow &&
      FOOTER_PREFIXES.some(
        (kw: string) => firstText.startsWith(kw) || joinedOwn.startsWith(kw),
      );

    if (footerStarted || isMergedBanner || startsWithFooterKeyword) {
      if (rows.length > 0 && (isMergedBanner || startsWithFooterKeyword)) {
        footerStarted = true;
      }
      footerNotes.push(`第 ${r} 行：${joinedOwn}`);
      continue;
    }

    const codeCell = colMap.itemCode ? readOwnCell(row, colMap.itemCode) : { text: '', cleaned: false };
    const nameCell = readOwnCell(row, colMap.name);
    if (isRepeatedHeaderRow(codeCell.text, nameCell.text)) {
      skippedHeaderCount += 1;
      continue;
    }

    const itemCodeRaw: string = codeCell.text.replace(/\s+/g, '');
    const nameRaw: string = mapped?row.getCell(colMap.name).text:nameCell.text;
    const levelRaw: string = colMap.level ? readOwnCellText(row, colMap.level) : '';
    const parentRaw: string = colMap.parentCode
      ? readOwnCellText(row, colMap.parentCode).replace(/\s+/g, '')
      : '';
    const assemblyGroupColRaw: string = colMap.assemblyGroup
      ? readOwnCellText(row, colMap.assemblyGroup).trim()
      : '';
    const categoryRaw: string = colMap.category ? readOwnCellText(row, colMap.category) : '';
    const qtyCell = colMap.quantity ? readOwnCell(row, colMap.quantity) : { text: '', cleaned: false };
    const qtyRawCell: string = qtyCell.text;
    const unitRaw: string = colMap.unit ? readOwnCellText(row, colMap.unit) : '';
    const condRaw: string = colMap.conditions ? readOwnCellText(row, colMap.conditions) : '';
    const noteRaw: string = colMap.note ? readOwnCellText(row, colMap.note) : '';
    const modelRaw: string = colMap.modelSpec ? readOwnCellText(row, colMap.modelSpec) : '';

    if (!itemCodeRaw && !nameRaw) {
      footerNotes.push(`第 ${r} 行：${joinedOwn}`);
      continue;
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    const cleaningNotes: string[] = [];
    if (codeCell.cleaned || nameCell.cleaned) {
      cleaningNotes.push('已清理全角/多余空格');
    }
    if (qtyCell.cleaned) {
      cleaningNotes.push('数量格式已规范化');
    }

    let cleanModelSpec: string | null = null;
    if (modelRaw) {
      const sym = mapped?{text:row.getCell(colMap.modelSpec).text,changed:false}:normalizeEngineeringSymbols(modelRaw);
      cleanModelSpec = sym.text || null;
      if (sym.changed) {
        symbolNormCount += 1;
        cleaningNotes.push('规格符号已标准化');
      }
    }

    const itemCode: string = itemCodeRaw || autoCode(reserved);
    if (!itemCodeRaw) warnings.push('缺少编号，已分配项目内新编号');
    if (!nameRaw) errors.push('缺少条目名称');

    if (seenCodes.has(itemCode)) {
      errors.push(`文件内编号重复：${itemCode}`);
    } else {
      seenCodes.add(itemCode);
    }

    const isDuplicate: boolean = existingCodeSet.has(itemCode);
    if (isDuplicate) {
      warnings.push(`项目内已存在编号 ${itemCode}（只更新确认的差异）`);
    }

    const contractEntry = hasImportContract ? contractByCode.get(itemCode) : undefined;
    if (hasImportContract && !contractEntry) {
      warnings.push(`隐藏契约缺少编号 ${itemCode}，已按主表列规则解析`);
    }

    const resolvedAssemblyGroup: string | null =
      assemblyGroupColRaw || contractEntry?.assemblyGroup || null;

    const sheetIsGroup: boolean =
      levelRaw === '机组' || levelRaw.includes('目录') || levelRaw.includes('分组');
    const isGroup: boolean = sheetIsGroup || Boolean(contractEntry?.isGroup);
    let isSub: boolean = false;
    let resolvedRole: ItemRole = 'main';
    let resolvedParentCode: string | null = null;

    if (contractEntry) {
      if (contractEntry.isGroup !== sheetIsGroup && levelRaw) {
        errors.push(`主表层级「${levelRaw}」与系统导入契约机组角色不一致`);
      }
      const sheetRole: ItemRole | null = sheetIsGroup
        ? 'main'
        : levelRaw.includes('主')
          ? 'main'
          : levelRaw.includes('子') || levelRaw.includes('配') || levelRaw.includes('附')
            ? 'accessory'
            : null;
      if (!isGroup && contractEntry.itemRole && sheetRole && contractEntry.itemRole !== sheetRole) {
        errors.push(`主表层级「${levelRaw}」与系统导入契约角色「${contractEntry.itemRole}」不一致`);
      }
      resolvedRole = isGroup
        ? 'main'
        : (sheetRole ?? contractEntry.itemRole ?? (parentRaw || contractEntry.parentCode ? 'accessory' : 'main'));
      isSub = !isGroup && resolvedRole === 'accessory';
      // 有契约时严格信契约（组内共用配套与机组行 parentCode 显式为 null，绝不盲挂 lastMainCode！）
      resolvedParentCode = isGroup ? null : (parentRaw || contractEntry.parentCode || null);
      if (resolvedRole === 'main' && !isGroup) {
        lastMainCode = itemCode;
      }
    } else {
      if (isGroup) {
        isSub = false;
        resolvedRole = 'main';
        resolvedParentCode = null;
      } else {
        if (parentRaw) {
          isSub = true;
        } else if (levelRaw) {
          if (levelRaw.includes('主')) {
            isSub = false;
          } else if (levelRaw.includes('子') || levelRaw.includes('配') || levelRaw.includes('附')) {
            isSub = true;
          }
        } else if (
          lastMainCode &&
          (itemCode.startsWith(`${lastMainCode}-`) || itemCode.startsWith(`${lastMainCode}.`))
        ) {
          isSub = true;
        }

        resolvedRole = isSub ? 'accessory' : 'main';
        // 若无契约但处于机组内且显式无 parentRaw 且非上一主项前缀子编号，视为组内共用配套（parentCode=null）
        const isImplicitSharedAccessory =
          isSub &&
          !parentRaw &&
          Boolean(resolvedAssemblyGroup) &&
          (!lastMainCode || (!itemCode.startsWith(`${lastMainCode}-`) && !itemCode.startsWith(`${lastMainCode}.`)));

        if (isSub && !parentRaw && !lastMainCode && !isImplicitSharedAccessory) {
          errors.push('配套缺少所属主项');
        }
        resolvedParentCode =
          parentRaw || (isSub && !isImplicitSharedAccessory ? lastMainCode : null);

        if (!isSub) {
          lastMainCode = itemCode;
        }
      }
    }

    // 深度清洗数量与单位：当存在独立「单位」列且「数量」列又重复带了同单位（如 "1 台" + "台"），剥离重复单位，杜绝 "1 台 台"！
    const parsedQty = parseQuantityInput(qtyRawCell, unitRaw || null);
    let finalQtyRaw: string | null = parsedQty.quantityRaw;
    if (
      unitRaw &&
      finalQtyRaw &&
      parsedQty.quantityNum !== null &&
      finalQtyRaw.endsWith(unitRaw) &&
      finalQtyRaw !== parsedQty.quantityNum
    ) {
      finalQtyRaw = parsedQty.quantityNum;
      dedupedUnitCount += 1;
      cleaningNotes.push(`已去除重复单位「${unitRaw}」`);
    }

    if (finalQtyRaw === null) {
      warnings.push('数量为空（原样保留空白，不补 0 或 1）');
    } else if (parsedQty.quantityNum === '0') {
      warnings.push(`数量明确为零值（原文：${finalQtyRaw}），已原样保留`);
    }

    const specs: ItemSpecParam[] = [];
    if(mapped){
      for(const meta of byCode.get(itemCode)??[]){
        const get=(n:number)=>meta.getCell(n).text;
        const key=get(2),pos=positions.get(key),notePos=positions.get(key+' · 说明');
        if(!pos){errors.push('字段列已改名或移除 '+key);continue}
        const value=row.getCell(pos).text||get(8);
        const section=get(5),format=get(6);
        const spec:ItemSpecParam={name:get(3),value,unit:get(4)||undefined,note:(notePos?row.getCell(notePos).text:'')||get(7)||undefined,
          sourceType:'design_original',sourceRef:sheet.name+'!R'+r+'C'+pos};
        if(section==='工况'||section==='供货'||section==='参数')spec.section=section;
        if(format==='table'||format==='field'||format==='text')spec.format=format;
        if(format==='table'){
          const cells=value===get(8)?JSON.parse(get(9)):pasteAt([],parseGrid(value));
          if(!Array.isArray(cells)||!cells.every(line=>Array.isArray(line)&&line.every(v=>typeof v==='string')))throw Error('表格结构无效 '+key);
          spec.cells=cells;
        }
        specs.push(spec);
      }
      for(const title of mappedTitles){
        const pos=positions.get(title);
        if(!pos||!row.getCell(pos).text||title.endsWith(' · 说明')||byCode.get(itemCode)?.some(m=>m.getCell(2).text===title))continue;
        const meta=schema?.findRow(2);
        if(meta)specs.push({name:title,value:row.getCell(pos).text,sourceType:'design_original',sourceRef:sheet.name+'!R'+r+'C'+pos});
      }
    }
    if (colMap.combined) {
      const model: string[]=[];
      for (const line of readOwnCellText(row,colMap.combined).split('\n')) {
        const m=line.match(/^(单机|合计)\s+(.+?)\s+kW$/i);
        const src={sourceType:'design_original' as const,sourceRef:sheet.name+'!R'+r+'C'+colMap.combined};
        if(m) specs.push({...src,name:m[1]==='单机'?'单机功率':'总功率',unit:'kW',value:m[2]});
        else if (/^(功率请|分机功率)/.test(line)) specs.push({...src,name:'功率说明',value:line});
        else model.push(line);
      }
      cleanModelSpec=model.join('\n')||null;
    }
    for (const sc of specColumns) {
      const val: string = readOwnCellText(row, sc.colNumber);
      if (!val) continue;
      const norm = normalizeEngineeringSymbols(val);
      specs.push({
        name: sc.name,
        value: /供货|技术要求/.test(sc.name) ? val : norm.text,
        unit: sc.unit,
        sourceType: 'design_original',
        sourceRef: `${sheet.name}!R${r}C${sc.colNumber}`,
      });
    }

    if (cleaningNotes.length > 0) cleanedCount += 1;

    const resolvedEquipmentClass =
      (colMap.equipmentClass ? readOwnCellText(row, colMap.equipmentClass).trim() : '') ||
      contractEntry?.equipmentClass ||
      undefined;

    // 机组行（G:I 合并）若把组成与报价说明写在 G 列（conditions），归入供货范围说明而非工况
    const rawCondText = (mapped && colMap.conditions ? row.getCell(colMap.conditions).text : condRaw) || '';
    const isMergedGroupScopeInCond =
      isGroup &&
      Boolean(rawCondText) &&
      (rawCondText.startsWith('含主项') || rawCondText.includes('本行不单独计价'));
    if (isMergedGroupScopeInCond) {
      specs.push({
        name: '供货范围、配套及报价说明',
        section: '供货',
        value: rawCondText,
        sourceType: 'design_original',
        sourceRef: `${sheet.name}!R${r}C${colMap.conditions}`,
      });
    }

    rows.push({
      rowNo: r,
      itemCode,
      name: nameRaw || '(未命名)',
      modelSpec: cleanModelSpec,
      parentCode: resolvedParentCode,
      itemKind: isGroup ? 'group' : 'demand',
      itemRole: resolvedRole,
      assemblyGroup: resolvedAssemblyGroup,
      equipmentClass: resolvedEquipmentClass,
      categoryPath: categoryRaw || null,
      quantityRaw: finalQtyRaw,
      quantityNum: parsedQty.quantityNum,
      unit: parsedQty.unit,
      specs,
      operatingConditions: isMergedGroupScopeInCond ? null : (rawCondText || null),
      sourceNote: [
        noteRaw,
        contractEntry?.sourceOrigin ? `原表出处：${contractEntry.sourceOrigin}` : '',
        `来源：${fileName} (${sheet.name} 第${r}行)`,
      ]
        .filter(Boolean)
        .join('｜'),
      isDuplicate,
      cleaningNotes,
      warnings,
      errors,
    });
  }

  const allFileCodes: Set<string> = new Set<string>(
    rows.map((r: ImportItemPreviewRow) => r.itemCode),
  );
  const fileRowByCode = new Map<string, ImportItemPreviewRow>(rows.map((r) => [r.itemCode, r]));
  for (const row of rows) {
    if (
      row.parentCode &&
      !allFileCodes.has(row.parentCode) &&
      !existingCodeSet.has(row.parentCode)
    ) {
      row.errors.push(`找不到主项编号 ${row.parentCode}，请补齐主项`);
    } else if (row.parentCode) {
      const pRow = fileRowByCode.get(row.parentCode);
      if (pRow && (pRow.itemKind === 'group' || pRow.itemRole === 'accessory' || pRow.parentCode)) {
        row.errors.push(
          pRow.itemKind === 'group'
            ? `上级编号 ${row.parentCode} 为成套机组行，组内成员请通过所属机组关联而非单机上级编号`
            : `上级编号 ${row.parentCode} 自身为配套项，系统仅支持两层主配挂靠（共用配套请清空上级编号并填所属机组）`,
        );
      }
    }
  }

  const groupCount: number = rows.filter((r: ImportItemPreviewRow) => r.itemKind === 'group').length;
  const mainCount: number = rows.filter(
    (r: ImportItemPreviewRow) =>
      r.itemKind !== 'group' && (r.itemRole ?? (r.parentCode ? 'accessory' : 'main')) === 'main',
  ).length;
  const subCount: number = rows.filter(
    (r: ImportItemPreviewRow) =>
      r.itemKind !== 'group' && (r.itemRole ?? (r.parentCode ? 'accessory' : 'main')) === 'accessory',
  ).length;
  const assemblyGroupCount: number = new Set(
    rows.map((r) => r.assemblyGroup?.trim()).filter((g): g is string => Boolean(g)),
  ).size;
  const errorCount: number = rows.filter((r: ImportItemPreviewRow) => r.errors.length > 0).length;
  const warningCount: number = rows.filter(
    (r: ImportItemPreviewRow) => r.warnings.length > 0,
  ).length;
  const duplicateCount: number = rows.filter(
    (r: ImportItemPreviewRow) => r.errors.length === 0 && Boolean(r.isDuplicate),
  ).length;
  const newCount: number = rows.filter(
    (r: ImportItemPreviewRow) => r.errors.length === 0 && !r.isDuplicate,
  ).length;

  const cleaningHighlights: string[] = [];
  if (hasImportContract) cleaningHighlights.push('已自动读取隐藏「系统导入契约 v1」精准映射机组、主配与分类');
  if (assemblyGroupCount > 0) cleaningHighlights.push(`已识别 ${assemblyGroupCount} 个所属机组`);
  if (colMap.modelSpec) cleaningHighlights.push('已自动提取独立「规格型号」列');
  if (dedupedUnitCount > 0) cleaningHighlights.push(`已清理 ${dedupedUnitCount} 处重复单位`);
  if (symbolNormCount > 0) cleaningHighlights.push(`已标准化 ${symbolNormCount} 处工程符号（φ/×）`);
  if (skippedHeaderCount > 0) cleaningHighlights.push(`已过滤 ${skippedHeaderCount} 行表内重复表头`);
  if (footerNotes.length > 0) cleaningHighlights.push(`已隔离 ${footerNotes.length} 行表尾合并说明`);

  return {
    fileName,
    sheetName: sheet.name,
    ...(hasImportContract ? { contractVersion: 'v1' } : {}),
    ...(assemblyGroupCount > 0 ? { assemblyGroupCount } : {}),
    ...(groupCount > 0 ? { groupCount } : {}),
    totalRows: rows.length,
    mainCount,
    subCount,
    validRows: rows.length - errorCount,
    newCount,
    duplicateCount,
    cleanedCount,
    cleaningHighlights,
    errorCount,
    warningCount,
    capturedSpecColumns: specColumns.map((s) => (s.unit ? `${s.name}(${s.unit})` : s.name)),
    footerNotes,
    rows,
  };
};
