import { EquipmentChoice } from '../items/EquipmentChoice';
import { parseGrid, sectionOf, block } from '@shared/requirements-grid';
import { changeParameters, fromNote, supplierData, supplierFields } from '@shared/supplier-requirements';
import type { SupplierRequirements } from '@shared/api.interface';
import { RequirementBlocks } from '../items/RequirementBlocks';
import '../items/sheet.css';
import { matchesName } from '@client/src/utils/name-search';
import { SearchSelect, SearchChoice } from '@client/src/components/SearchChoice';
import {
  decimalToMinorString,
  formatMinorToDecimal,
  multiplyDecimalToMinor,
  normalizeDecimalText,
  parseStrictDecimal,
  sanitizePastedMoney,
} from '@shared/money';
import {
  formatCurrencyPrefix,
  formatMinorMoney,
  formatQtyWithUnit,
  formatUnitPriceDisplay,
  formatYuanWanHint,
  isDecimalMoneyInputInvalid,
} from '@client/src/utils/format';
import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  ClipboardPaste,
  Link2,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@client/src/components/ui/badge';
import { Button } from '@client/src/components/ui/button';
import { Checkbox } from '@client/src/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import { Input } from '@client/src/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@client/src/components/ui/table';
import {
  applyCostModeToDraft,
  buildEditorGroupFromItemIds,
  computeDraftHierarchy,
  COST_MODE_LABELS,
  insertChildAfterSubtree,
  PART_KIND_LABELS,
  partChipClass,
  removeRowsPreservingChildren,
  resolveEditorGroupMemberIds,
  type ManualPartKind,
  type PendingRawGroupRecord,
  type QuoteCostMode,
} from './quote-origin';
import { shortItemCode } from './review-tasks';
import { STATUS_TONE_DOT_CLASS } from './quote-presentation';
import {
  DEVIATION_LEVEL_LABELS,
  FEE_BINDING_MODE_LABELS,
  type BundleBreakableMode,
  type CoverageRole,
  type DeviationLevel,
  type FeeBindingMode,
  type ProjectItemDto,
  type QuotePricingRole,
  type QuoteResponseType,
  type ScopeItemSnapshotDto,
} from '@shared/api.interface';

export interface PreservedLineItemLink {
  projectItemId: string;
  coverageRole: CoverageRole;
  offeredQtyRaw?: string | null;
  offeredQtyNum?: string | null;
  offeredUnit?: string | null;
}

export type SimpleLineKind =
  | 'single_item'
  | 'bundle_total'
  | 'separate_fee'
  | 'discount'
  | 'free_of_charge'
  | 'included_in_line'
  | 'info_breakdown'
  | 'not_offered'
  | 'tech_only';

export const SIMPLE_LINE_KIND_LABELS: Record<SimpleLineKind, string> = {
  single_item: '单项价',
  bundle_total: '整套打包',
  separate_fee: '独立费用',
  discount: '优惠折扣',
  free_of_charge: '免费(0元)',
  included_in_line: '已含于他行',
  info_breakdown: '构成说明(不计)',
  not_offered: '不供',
  tech_only: '仅技术',
};

export const toSimpleKind = (rt: QuoteResponseType, pr: QuotePricingRole): SimpleLineKind => {
  if (rt === 'not_offered') return 'not_offered';
  if (rt === 'tech_only') return 'tech_only';
  if (
    pr === 'bundle_total' ||
    pr === 'separate_fee' ||
    pr === 'discount' ||
    pr === 'free_of_charge' ||
    pr === 'included_in_line' ||
    pr === 'info_breakdown'
  ) {
    return pr;
  }
  return 'single_item';
};

export const fromSimpleKind = (
  kind: SimpleLineKind,
): { responseType: QuoteResponseType; pricingRole: QuotePricingRole } => {
  if (kind === 'not_offered') return { responseType: 'not_offered', pricingRole: 'single_item' };
  if (kind === 'tech_only') return { responseType: 'tech_only', pricingRole: 'single_item' };
  return { responseType: 'offered', pricingRole: kind };
};

export interface GridLineDraft {
  localKey: string;
  sourceLineId?: string | null;
  parentLineKey?: string | null;
  partKind?: ManualPartKind | null;
  costMode?: QuoteCostMode | null;
  accessoryParentCode?: string;
  groupCodes?: string[];
  groupItemIds?: string[];
  groupReconfirmReason?: string | null;
  pendingRawGroup?: PendingRawGroupRecord | null;
  includedInQuoteLineId?: string | null;
  requiredWithQuoteLineId?: string | null;
  sourceDocumentId?: string | null;
  sourcePageRef?: string | null;
  deviationNote?: string | null;
  conditionNote?: string | null;
  originalItemLinks?: PreservedLineItemLink[];
  supplierItemName: string;
  supplierSpecText: string;
  simpleKind: SimpleLineKind;
  bundleBreakable: BundleBreakableMode;
  quantityRaw: string;
  unit: string;
  unitPriceDecimal: string;
  totalYuanText: string;
  totalAutoFilled?: boolean;
  coveredItemIds: string[];
  supplierRequirements?: SupplierRequirements | null;
  techNote: string;
  deviationLevel: DeviationLevel;
  feeBindingMode: FeeBindingMode;
}

export const makeGridRow = (patch?: Partial<GridLineDraft>): GridLineDraft => ({
  localKey: `r-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
  parentLineKey: null,
  partKind: null,
  costMode: null,
  groupCodes: [],
  groupItemIds: [],
  groupReconfirmReason: null,
  pendingRawGroup: null,
  supplierItemName: '',
  supplierSpecText: '',
  simpleKind: 'single_item',
  bundleBreakable: 'no',
  quantityRaw: '',
  unit:'',
  unitPriceDecimal: '',
  totalYuanText: '',
  totalAutoFilled: false,
  coveredItemIds: [],
  techNote: '',
  deviationLevel: 'normal',
  feeBindingMode: 'independent',
  ...patch,
});

const PASTE_COLS = [
  'supplierItemName',
  'supplierSpecText',
  'quantityRaw',
  'unit',
  'unitPriceDecimal',
  'totalYuanText',
  'techNote',
] as const;
type PasteColField = (typeof PASTE_COLS)[number];

const DEVIATION_DOT_CLASS: Record<DeviationLevel, string> = {
  normal: STATUS_TONE_DOT_CLASS.neutral,
  conforming: STATUS_TONE_DOT_CLASS.positive,
  minor_deviation: STATUS_TONE_DOT_CLASS.pending,
  major_deviation: STATUS_TONE_DOT_CLASS.danger,
  pending_clarify: STATUS_TONE_DOT_CLASS.pending,
};

function exactTotal(q: string, p: string, scale: number): string {
  const qty = q.trim().match(/^(\d+(?:\.\d+)?)\s*[a-zA-Z\u4e00-\u9fa5%²³]{0,16}$/)?.[1];
  const price = parseStrictDecimal(p, { allowCurrencySymbol: true });
  if (!qty || !price) return '';
  try {
    const minor = multiplyDecimalToMinor(price, qty, scale);
    return minor === null ? '' : formatMinorToDecimal(minor, scale);
  } catch {
    return '';
  }
}
const isNumericInputInvalid = (raw: string): boolean => isDecimalMoneyInputInvalid(raw);

interface Props {
  lines: GridLineDraft[];
  onChangeLines: React.Dispatch<React.SetStateAction<GridLineDraft[]>>;
  projectItems: ProjectItemDto[];
  scopeDemandItems: ScopeItemSnapshotDto[];
  scopeBlockedReason?: string | null;
  sources: {id:string;fileName:string}[];
  coverYuanText: string;
  currency?: string;
  minorUnit?: number;
}

export const QuoteLineEditorGrid: React.FC<Props> = ({
  lines,
  onChangeLines,
  projectItems,
  scopeDemandItems,
  scopeBlockedReason,
  sources,
  coverYuanText,
  currency = 'CNY',
  minorUnit = 2,
}) => {
  const [agentRows,importRows]=useState<GridLineDraft[]>([]);
  const [assistantOpen,setAssistantOpen]=useState(false);
  const [chooseItems, setChooseItems] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [itemSearch, setItemSearch] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const lastClickedIdxRef = useRef<number | null>(null);
  const [flashedKeys, setFlashedKeys] = useState<Set<string>>(new Set());
  const [bulkNoteInput, setBulkNoteInput] = useState<string>('');

  // 单行覆盖设备微调弹窗
  const [editingCovRowKey, setEditingCovRowKey] = useState<string | null>(null);
  const [covSearch, setCovSearch] = useState<string>('');
  const [showAllCovItems, setShowAllCovItems] = useState<boolean>(false);

  const itemById: Map<string, ProjectItemDto> = useMemo(
    () => new Map(projectItems.map((i) => [i.id, i])),
    [projectItems],
  );
  const demandItems: ProjectItemDto[] = useMemo(
    () => projectItems.filter((i) => i.itemKind === 'demand' && i.status === 'active'),
    [projectItems],
  );
  const hierarchy = useMemo(() => computeDraftHierarchy(lines), [lines]);
  const hostGroupSummaries = useMemo(() => {
    const out = new Map<string, { totalMinor: bigint; count: number; incomplete: boolean }>();
    const rowByKey = new Map<string, GridLineDraft>(lines.map((l) => [l.localKey, l]));
    for (const row of lines) {
      if (!row.parentLineKey) continue;
      const isMandatoryAdditional =
        row.costMode === 'additional' ||
        (row.simpleKind === 'separate_fee' && row.feeBindingMode === 'mandatory');
      if (!isMandatoryAdditional) continue;
      const rootKey = hierarchy.rootKeyByKey.get(row.localKey);
      if (!rootKey || rootKey === row.localKey) continue;
      const host = rowByKey.get(rootKey);
      if (!host) continue;
      const existing = out.get(rootKey) ?? {
        totalMinor: BigInt(decimalToMinorString(host.totalYuanText, minorUnit) ?? '0'),
        count: 0,
        incomplete: decimalToMinorString(host.totalYuanText, minorUnit) === null,
      };
      const addMinor = decimalToMinorString(row.totalYuanText, minorUnit);
      existing.count += 1;
      if (addMinor === null || isNumericInputInvalid(row.totalYuanText)) {
        existing.incomplete = true;
      } else {
        existing.totalMinor += BigInt(addMinor);
      }
      out.set(rootKey, existing);
    }
    return out;
  }, [lines, hierarchy, minorUnit]);

  const addChildRow = (parentRow: GridLineDraft, partKind: ManualPartKind = 'split'): void => {
    const child = makeGridRow({
      parentLineKey: parentRow.localKey,
      partKind,
      ...applyCostModeToDraft('included', 'included_in_line'),
    });
    onChangeLines((prev) => insertChildAfterSubtree(prev, parentRow.localKey, child));
  };

  const attachRowToParent = (row: GridLineDraft, parentKey: string | null): void => {
    if (!parentKey) {
      updateRow(row.localKey, {
        parentLineKey: null,
        partKind: null,
        costMode: null,
        requiredWithQuoteLineId: null,
        includedInQuoteLineId: null,
      });
      return;
    }
    const defaultCost: QuoteCostMode =
      row.costMode ??
      (row.simpleKind === 'included_in_line' || row.simpleKind === 'info_breakdown'
        ? 'included'
        : row.simpleKind === 'separate_fee' && row.feeBindingMode === 'optional'
          ? 'optional'
          : row.simpleKind === 'separate_fee' && row.feeBindingMode === 'mandatory'
            ? 'additional'
            : row.totalYuanText.trim()
              ? 'additional'
              : 'included');
    updateRow(row.localKey, {
      parentLineKey: parentKey,
      partKind: row.partKind ?? 'split',
      groupCodes: [],
      groupItemIds: [],
      groupReconfirmReason: null,
      pendingRawGroup: null,
      coveredItemIds: [],
      originalItemLinks: [],
      ...applyCostModeToDraft(defaultCost, row.simpleKind),
    });
  };

  const updateRow = (key: string, patch: Partial<GridLineDraft>): void => {
    onChangeLines((prev) => prev.map((r) => (r.localKey === key ? { ...r, ...patch } : r)));
  };

  /** 受保护的「数量 × 单价 → 合价」自动填充：仅在合价原本为空或上次由系统自动填入时生效，绝不覆盖手改或原件合价 */
  const updateQtyOrUnitWithAutoTotal = (
    key: string,
    patch: Pick<Partial<GridLineDraft>, 'quantityRaw' | 'unitPriceDecimal'>,
  ): void => {
    onChangeLines((prev) =>
      prev.map((r) => {
        if (r.localKey !== key) return r;
        const next: GridLineDraft = { ...r, ...patch };
        const noPrice: boolean =
          next.simpleKind === 'not_offered' ||
          next.simpleKind === 'tech_only' ||
          next.simpleKind === 'free_of_charge' ||
          next.simpleKind === 'included_in_line';
        if (noPrice) return next;
        const canAutoFill: boolean =
          next.totalYuanText.trim() === '' || Boolean(next.totalAutoFilled);
        if (!canAutoFill) return next;

        const computed=exactTotal(next.quantityRaw,next.unitPriceDecimal,minorUnit);
        if(computed){
          return {
            ...next,
            totalYuanText: String(computed),
            totalAutoFilled: true,
          };
        }
        if (next.totalAutoFilled) {
          return { ...next, totalYuanText: '', totalAutoFilled: false };
        }
        return next;
      }),
    );
  };

  // 带 5 秒「撤销」保护的批量修改器（防误改神器！）
  const applyWithUndo = (
    description: string,
    updater: (prev: GridLineDraft[]) => GridLineDraft[],
  ): void => {
    const snapshot: GridLineDraft[] = lines.map((l) => ({
      ...l,
      coveredItemIds: [...l.coveredItemIds],
    }));
    onChangeLines(updater);
    toast.success(description, {
      duration: 5000,
      action: {
        label: '撤销',
        onClick: () => {
          onChangeLines(snapshot);
          toast.info('已撤销刚才的批量操作');
        },
      },
    });
  };

  const toggleRowSelection = (key: string, idx: number, shiftKey: boolean): void => {
    setSelectedKeys((prev) => {
      if (shiftKey && lastClickedIdxRef.current !== null) {
        const start: number = Math.min(lastClickedIdxRef.current, idx);
        const end: number = Math.max(lastClickedIdxRef.current, idx);
        const rangeKeys: string[] = lines.slice(start, end + 1).map((r) => r.localKey);
        return Array.from(new Set([...prev, ...rangeKeys]));
      }
      return prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
    });
    lastClickedIdxRef.current = idx;
  };

  // Excel / WPS 整块矩阵 Ctrl+V 粘贴引擎
  const handleCellPaste = (
    e: React.ClipboardEvent<HTMLInputElement>,
    rowIdx: number,
    startField: PasteColField,
  ): void => {
    const text: string = e.clipboardData.getData('text/plain');
    if (!text || (!text.includes('\t') && !text.includes('\n'))) {
      return; // 单格普通粘贴交给浏览器默认行为
    }
    e.preventDefault();

    const rawRows=parseGrid(text);
    const hasCode=startField==='supplierItemName'&&['采购编号','设备编号'].includes(rawRows[0]?.[0]?.trim());
    const headed:PasteColField[]=[];
    if(hasCode){
      const names:Record<string,PasteColField>={
        名称:'supplierItemName',设备名称:'supplierItemName',厂家名称及型号:'supplierItemName',
        型号:'supplierSpecText',规格:'supplierSpecText',规格型号:'supplierSpecText',
        数量:'quantityRaw',实报数量:'quantityRaw',单位:'unit',实报单位:'unit',
        单价:'unitPriceDecimal',合价:'totalYuanText',总价:'totalYuanText',金额:'totalYuanText',
        备注:'techNote',说明:'techNote',技术说明:'techNote'
      };
      for(const name of rawRows.shift()!.slice(1)){
        const field=names[name.trim().replace(/[（(]元[）)]$/,'')];
        if(!field||headed.includes(field)){toast.error('请核对报价表头「'+name+'」，本次粘贴未写入');return}
        headed.push(field);
      }
      if(rawRows.some(row=>row.length!==headed.length+1)){
        toast.error('报价明细与表头列数不一致，请核对空列');return;
      }
    }
    if (rawRows.length === 0) return;

    const startColIdx: number = PASTE_COLS.indexOf(startField);
    if (startColIdx < 0) return;

    const snapshot: GridLineDraft[] = lines.map((l) => ({
      ...l,
      coveredItemIds: [...l.coveredItemIds],
    }));
    const touchedKeys: string[] = [];
    let maxColsPasted: number = 0;

    const nextLines: GridLineDraft[] = assistantOpen?[]:lines.map((l) => ({ ...l }));
    for (let rOff: number = 0; rOff < rawRows.length; rOff += 1) {
      const targetIdx: number = rowIdx + rOff;
      while (nextLines.length <= targetIdx) {
        nextLines.push(makeGridRow());
      }
      const cols=rawRows[rOff].slice();
      const code=hasCode?cols.shift()?.trim():null;
      maxColsPasted = Math.max(maxColsPasted, cols.length);
      const targetRow: GridLineDraft = nextLines[targetIdx];
      if(code!=null){
        const match=projectItems.find(i=>i.status==='active'&&i.itemKind==='demand'&&i.itemCode===code);
        if(!match){toast.error('请先在清单核对采购编号 '+code+'，本次粘贴未写入');return}
        targetRow.coveredItemIds=[match.id];targetRow.originalItemLinks=[];
      }
      touchedKeys.push(targetRow.localKey);

      for (let cOff: number = 0; cOff < cols.length; cOff += 1) {
        // Legacy sheets omit a separate unit column. A price must never become a unit.
        const skipUnit=!hasCode&&startColIdx<3 && /^[¥￥$+\-.\d]/.test(cols[3-startColIdx]?.trim()??'');
        const colIdx=startColIdx+cOff+(skipUnit&&startColIdx+cOff>=3?1:0);
        if (colIdx >= PASTE_COLS.length) break;
        const field: PasteColField = headed[cOff]??PASTE_COLS[colIdx];
        let val: string = cols[cOff].trim();
        if (field === 'unitPriceDecimal' || field === 'totalYuanText') {
          val = sanitizePastedMoney(val);
        }
        if (field === 'totalYuanText') {
          targetRow.totalAutoFilled = false;
        }
        if (field === 'techNote' && targetRow.supplierRequirements)
          Object.assign(targetRow,changeParameters(targetRow,fromNote('参数',val)));
        else targetRow[field] = val;
      }
      if(!targetRow.totalYuanText||targetRow.totalAutoFilled){
        targetRow.totalYuanText=exactTotal(targetRow.quantityRaw,targetRow.unitPriceDecimal,minorUnit);
        targetRow.totalAutoFilled=!!targetRow.totalYuanText;
      }
    }

    if(assistantOpen){
      importRows(nextLines);return;
    }
    onChangeLines(nextLines);
    setFlashedKeys(new Set(touchedKeys));
    window.setTimeout(() => setFlashedKeys(new Set()), 1600);

    toast.success(`已整块粘贴 ${rawRows.length} 行 × ${maxColsPasted} 列`, {
      duration: 5000,
      action: {
        label: '撤销粘贴',
        onClick: () => {
          onChangeLines(snapshot);
          toast.info('已撤销整块粘贴');
        },
      },
    });
  };

  // 键盘高速流：Enter 垂直跳到下一行同列（限定当前编辑表格内部，防止双栏对照时误跳背景表）
  const gridContainerRef = useRef<HTMLDivElement | null>(null);
  const handleGridKeyDown = (
    e: React.KeyboardEvent<HTMLInputElement>,
    rowIdx: number,
    colIdx: number,
  ): void => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const scope: ParentNode | null =
        gridContainerRef.current ?? e.currentTarget.closest('table');
      const nextEl = scope?.querySelector<HTMLInputElement>(
        `input[data-grid-row="${rowIdx + 1}"][data-grid-col="${colIdx}"]`,
      );
      if (nextEl) {
        nextEl.focus();
        nextEl.select();
      }
    }
  };

  // 同上快速复制（把上一行的规格/备注复制到当前行）
  const [details,setDetails]=React.useState<Set<string>>(new Set());
  const fillDownFromPrev = (rowIdx: number, field: 'supplierSpecText' | 'techNote'): void => {
    if (rowIdx <= 0) return;
    if (field === 'techNote') {
      const parameters = supplierData(lines[rowIdx-1]).specs.filter(s=>sectionOf(s)==='参数');
      if (parameters.length) updateRow(lines[rowIdx].localKey,changeParameters(lines[rowIdx],parameters));
      return;
    }
    const prevVal: string = lines[rowIdx - 1][field];
    if (!prevVal) return;
    updateRow(lines[rowIdx].localKey, { [field]: prevVal });
  };

  // 明细合计实时核对
  const { missing,liveSumYuan, invalidCount, pricedCount } = useMemo(() => {
    let sum=0n;let missing=0;
    let invalid: number = 0;
    let priced: number = 0;
    for (const l of lines) {
      if (
        l.simpleKind === 'not_offered' ||
        l.simpleKind === 'tech_only' ||
        l.simpleKind === 'free_of_charge' ||
        l.simpleKind === 'included_in_line' ||
        l.simpleKind === 'info_breakdown'
      ) {
        continue;
      }
      if (isNumericInputInvalid(l.unitPriceDecimal) || isNumericInputInvalid(l.totalYuanText)) {
        invalid += 1;
      }
      if(!l.supplierItemName.trim())continue;
      const n=decimalToMinorString(l.totalYuanText,minorUnit);
      if(n===null)missing++;
      if (n !== null && !isNumericInputInvalid(l.totalYuanText)) {
        sum+=BigInt(n);
        priced += 1;
      }
    }
    return { missing,liveSumYuan: sum, invalidCount: invalid, pricedCount: priced };
  }, [lines,minorUnit]);

  const coverNum=decimalToMinorString(coverYuanText,minorUnit);
  const coverDiff=coverNum!==null&&pricedCount>0?BigInt(coverNum)-liveSumYuan:null;
  const displaySum=formatMinorMoney(liveSumYuan.toString(),minorUnit);

  const editingCovRow: GridLineDraft | undefined = lines.find(
    (l) => l.localKey === editingCovRowKey,
  );

  const covCandidateItems: Array<{ id: string; code: string; name: string; modelSpec?: string | null }> =
    useMemo(() => {
      const base =
        showAllCovItems || scopeDemandItems.length === 0
          ? demandItems.map((d) => ({
              id: d.id,
              code: d.itemCode,
              name: d.currentRevision?.name ?? '',
              modelSpec: d.currentRevision?.modelSpec,
            }))
          : scopeDemandItems.map((si) => ({
              id: si.projectItemId,
              code: si.itemCode,
              name: si.snapshotName,
              modelSpec: si.snapshotModelSpec,
            }));
      const kw: string = covSearch.trim().toLowerCase();
      if (!kw) return base;
      return base.filter(
        (x) =>
          matchesName(kw,x.code,x.name,x.modelSpec),
      );
    }, [showAllCovItems, scopeDemandItems, demandItems, covSearch]);

  const selectedSet: Set<string> = useMemo(() => new Set(selectedKeys), [selectedKeys]);

  return (
    <div ref={gridContainerRef} className="space-y-2.5">
      {/* 顶部高效提示条：Excel 粘贴 + 快捷键 + 添加行 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50/80 px-3 py-1.5 text-xs text-zinc-600">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1 font-medium text-zinc-800">
            <ClipboardPaste className="h-3.5 w-3.5 text-zinc-600" />
            支持直接从 Excel/WPS 复制多行多列 Ctrl+V 整块粘贴
          </span>
          <span className="hidden text-zinc-500 sm:inline">
            Enter 跳下行 · Shift+点选批量改状态
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" className="p-2 text-zinc-600 hover:text-zinc-950 hover:underline" onClick={()=>{importRows([]);setAssistantOpen(true)}}>核对代录表</button>
          <Dialog open={assistantOpen} onOpenChange={setAssistantOpen}><DialogContent className="max-h-[85vh] overflow-auto">
            <DialogTitle>核对代录报价 · {agentRows.length} 行</DialogTitle>
            <p className="text-xs">从 Excel 或助手整理结果粘贴，首行从「采购编号」开始，依次为名称、型号、数量、单位、单价、合价、说明。只关联当前项目已有编号。确认后替换编辑区，原函和已发布版本不变。</p>
            <Input placeholder="粘贴含采购编号的报价表" onPaste={e=>{
              if(!/^(采购编号|设备编号)\t/.test(e.clipboardData.getData('text/plain'))){e.preventDefault();toast.error('请带上采购编号表头');return}
              importRows([]);handleCellPaste(e,0,'supplierItemName');
            }}/>
            {agentRows.map(row=>{
              const id=row.coveredItemIds[0],scope=scopeDemandItems.find(s=>s.projectItemId===id);
              const qtyDiff = scope && (
                (normalizeDecimalText(scope.snapshotQuantityRaw) ?? '') !== (normalizeDecimalText(row.quantityRaw) ?? '') ||
                (scope.snapshotUnit ?? '').trim() !== (row.unit ?? '').trim()
              );
              return <div className="border-b py-1 text-sm" key={row.localKey}>{itemById.get(id)?.itemCode} {row.supplierItemName} · {formatQtyWithUnit(row.quantityRaw, row.unit) || '待补'} · 单价 {row.unitPriceDecimal ? formatUnitPriceDisplay(row.unitPriceDecimal) : '待补'} · 合价 {row.totalYuanText ? formatUnitPriceDisplay(row.totalYuanText) : '待补'}
                {!scope?<b> 另报</b>:qtyDiff?<b> 原询 {formatQtyWithUnit(scope.snapshotQuantityRaw, scope.snapshotUnit)}</b>:null}</div>
            })}
            <Button disabled={!agentRows.length} onClick={()=>{onChangeLines(agentRows);setAssistantOpen(false)}}>确认这批明细</Button>
          </DialogContent></Dialog>
          {scopeDemandItems.length>0 && <Button type="button" variant="outline" className="min-h-11 text-xs"
            onClick={()=>{setPicked([]);setItemSearch('');setChooseItems(true)}}>选实报设备</Button>}
          <Dialog open={chooseItems} onOpenChange={setChooseItems}>
            <DialogContent className="flex max-h-[85dvh] flex-col overflow-hidden">
              <DialogTitle>选实报设备 · 已选 {picked.length} 项</DialogTitle>
              <Input placeholder="搜索编号或名称" value={itemSearch} onChange={e=>setItemSearch(e.target.value)}/>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {scopeDemandItems.filter(s=>matchesName(itemSearch,s.itemCode,s.snapshotName)).map(s=>{
                  const id=s.projectItemId;
                  const exists = lines.some(
                    (l) =>
                      l.coveredItemIds.includes(id) ||
                      resolveEditorGroupMemberIds(l, scopeDemandItems).includes(id),
                  );
                  return <label key={id} className="flex min-h-12 items-center gap-3 border-b border-zinc-100 text-sm">
                    <input type="checkbox" disabled={exists} checked={exists||picked.includes(id)}
                      onChange={()=>setPicked(prev=>prev.includes(id)?prev.filter(i=>i!==id):[...prev,id])}/>
                    <EquipmentChoice parent={itemById.get(itemById.get(id)?.parentId??'')?.itemCode} code={s.itemCode} name={s.snapshotName} /> {exists?'· 已添加':''}
                  </label>;
                })}
              </div>
              <Button type="button" disabled={!picked.length} onClick={()=>{
                const added=scopeDemandItems.filter(s=>picked.includes(s.projectItemId)).map(s=>makeGridRow({
                  supplierItemName:s.snapshotName,supplierSpecText:s.snapshotModelSpec??'',quantityRaw:s.snapshotQuantityRaw??'',coveredItemIds:[s.projectItemId],
                }));
                onChangeLines(prev=>prev.length===1 && !prev[0].supplierItemName && !prev[0].sourceLineId &&
                  !prev[0].quantityRaw && !prev[0].techNote && !prev[0].conditionNote && !prev[0].supplierRequirements && !prev[0].supplierSpecText && !prev[0].unitPriceDecimal &&
                  !prev[0].totalYuanText && !prev[0].coveredItemIds.length ? added : [...prev,...added]);
                setChooseItems(false);
              }}>加入报价单</Button>
            </DialogContent>
          </Dialog>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 bg-white px-2 text-xs"
            onClick={() => onChangeLines((prev) => [...prev, makeGridRow()])}
          >
            <Plus className="mr-1 h-3 w-3" />
            新增一行
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 bg-white px-2 text-xs"
            onClick={() =>
              onChangeLines((prev) => [
                ...prev,
                makeGridRow({
                  simpleKind: 'separate_fee',
                  feeBindingMode: 'mandatory',
                  supplierItemName: '安装调试费 / 运输费',
                }),
              ])
            }
          >
            <Plus className="mr-1 h-3 w-3" />
            加拆项费用
          </Button>
        </div>
      </div>

      {/* 黑色悬浮批量操作条（Airtable / Linear 同款，勾选 ≥1 行时立即浮现！） */}
      {selectedKeys.length > 0 ? (
        <div className="sticky top-2 z-20 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-900 px-3 py-2 text-xs text-white shadow-lg">
          <div className="flex flex-wrap items-center gap-2">
            <Badge className="bg-white text-zinc-900 hover:bg-white">
              已选 {selectedKeys.length} 行
            </Badge>

            <SearchSelect aria-label="批量改计价" className="h-7 w-[112px] border-zinc-700 bg-zinc-800 text-xs text-white data-[placeholder]:text-zinc-200 [&_svg]:text-zinc-300" placeholder="批量改计价"
              onValueChange={(v: string) =>
                applyWithUndo(
                  `已将 ${selectedKeys.length} 行设为「${SIMPLE_LINE_KIND_LABELS[v as SimpleLineKind]}」`,
                  (prev) =>
                    prev.map((r) =>
                      selectedSet.has(r.localKey)
                        ? { ...r, simpleKind: v as SimpleLineKind }
                        : r,
                    ),
                )
              }
            >
                {Object.entries(SIMPLE_LINE_KIND_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ))}
              </SearchSelect>

            <SearchSelect aria-label="必配或选配" className="h-7 w-[112px] border-zinc-700 bg-zinc-800 text-xs text-white data-[placeholder]:text-zinc-200 [&_svg]:text-zinc-300" placeholder="必配/选配"
              onValueChange={(v: string) =>
                applyWithUndo(
                  `已将 ${selectedKeys.length} 行设为「${FEE_BINDING_MODE_LABELS[v as FeeBindingMode]}」`,
                  (prev) =>
                    prev.map((r) =>
                      selectedSet.has(r.localKey)
                        ? { ...r, feeBindingMode: v as FeeBindingMode }
                        : r,
                    ),
                )
              }
            >
                {Object.entries(FEE_BINDING_MODE_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ))}
              </SearchSelect>

            <SearchSelect aria-label="批量标偏差" className="h-7 w-[118px] border-zinc-700 bg-zinc-800 text-xs text-white data-[placeholder]:text-zinc-200 [&_svg]:text-zinc-300" placeholder="批量标偏差"
              onValueChange={(v: string) =>
                applyWithUndo(
                  `已将 ${selectedKeys.length} 行技术偏差标为「${DEVIATION_LEVEL_LABELS[v as DeviationLevel]}」`,
                  (prev) =>
                    prev.map((r) =>
                      selectedSet.has(r.localKey)
                        ? { ...r, deviationLevel: v as DeviationLevel }
                        : r,
                    ),
                )
              }
            >
                {Object.entries(DEVIATION_LEVEL_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ))}
              </SearchSelect>

            <SearchSelect aria-label="批量设为子项" className="h-7 w-[126px] border-zinc-700 bg-zinc-800 text-xs text-white data-[placeholder]:text-zinc-200 [&_svg]:text-zinc-300" placeholder="归属到行"
              onValueChange={(v: string) => {
                if (v === '__detach__') {
                  applyWithUndo(`已解除 ${selectedKeys.length} 行的子项归属`, (prev) =>
                    prev.map((r) =>
                      selectedSet.has(r.localKey)
                        ? {
                            ...r,
                            parentLineKey: null,
                            partKind: null,
                            costMode: null,
                            requiredWithQuoteLineId: null,
                            includedInQuoteLineId: null,
                          }
                        : r,
                    ),
                  );
                  return;
                }
                const targetIdx = lines.findIndex((r) => r.localKey === v);
                if (targetIdx < 0) return;
                applyWithUndo(
                  `已将 ${selectedKeys.length} 行挂为第 ${targetIdx + 1} 行子项`,
                  (prev) =>
                    prev.map((r) => {
                      if (!selectedSet.has(r.localKey) || r.localKey === v) return r;
                      if (hierarchy.descendantsByKey.get(r.localKey)?.has(v)) return r;
                      const nextCost: QuoteCostMode =
                        r.costMode ??
                        (r.totalYuanText.trim() ? 'additional' : 'included');
                      return {
                        ...r,
                        parentLineKey: v,
                        partKind: r.partKind ?? 'split',
                        groupCodes: [],
                        groupItemIds: [],
                        groupReconfirmReason: null,
                        pendingRawGroup: null,
                        coveredItemIds: [],
                        originalItemLinks: [],
                        ...applyCostModeToDraft(nextCost, r.simpleKind),
                      };
                    }),
                );
              }}
            >
              <option value="__detach__">解除子项（独立行）</option>
              {lines
                .map((r, idx) => ({ r, idx }))
                .filter(({ r }) => !selectedSet.has(r.localKey))
                .map(({ r, idx }) => (
                  <option key={r.localKey} value={r.localKey}>
                    挂到第 {idx + 1} 行 · {r.supplierItemName.trim() || '未命名'}
                  </option>
                ))}
            </SearchSelect>

            <div className="flex items-center gap-1">
              <Input
                className="h-7 w-28 border-zinc-700 bg-zinc-800 text-xs text-white placeholder:text-zinc-500"
                placeholder="批量追加备注..."
                value={bulkNoteInput}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setBulkNoteInput(e.target.value)
                }
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 px-2 text-xs"
                disabled={!bulkNoteInput.trim()}
                onClick={() => {
                  const noteToAdd: string = bulkNoteInput.trim();
                  applyWithUndo(`已为 ${selectedKeys.length} 行追加备注`, (prev) =>
                    prev.map((r) =>
                      selectedSet.has(r.localKey)
                        ? { ...r, ...changeParameters(r, [block('参数','text',noteToAdd)],true) }
                        : r,
                    ),
                  );
                  setBulkNoteInput('');
                }}
              >
                填入
              </Button>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className="h-7 px-2 text-xs"
              onClick={() => {
                const count: number = selectedKeys.length;
                applyWithUndo(`已删除 ${count} 行报价明细`, (prev) => {
                  const rest = removeRowsPreservingChildren(prev, selectedSet);
                  return rest.length > 0 ? rest : [makeGridRow()];
                });
                setSelectedKeys([]);
              }}
            >
              <Trash2 className="mr-1 h-3 w-3" />
              删除
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="取消选择"
              className="h-7 w-7 text-zinc-300 hover:bg-zinc-800 hover:text-white"
              onClick={() => setSelectedKeys([])}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      ) : null}

      {/* 高速报价录单表格 */}
      <div className="supplier-grid overflow-x-auto rounded-lg border border-zinc-200 bg-white">
        <Table>
          <TableHeader>
            <TableRow className="bg-zinc-50/90 text-xs">
              <TableHead className="w-8 px-2">
                <Checkbox
                  checked={lines.length > 0 && selectedKeys.length === lines.length}
                  onCheckedChange={(v: boolean | 'indeterminate') =>
                    setSelectedKeys(v === true ? lines.map((l) => l.localKey) : [])
                  }
                />
              </TableHead>
              <TableHead className="min-w-[180px]">报价设备与对应编号</TableHead>
              <TableHead className="min-w-[130px]">厂家型号</TableHead>
              <TableHead className="w-[104px]">计价方式</TableHead>
              <TableHead className="w-[74px]">数量</TableHead>
              <TableHead className="w-[74px]">实报单位</TableHead>
              <TableHead className="min-w-[108px]">单价({currency})</TableHead>
              <TableHead className="min-w-[122px]">行合价({currency})</TableHead>
              <TableHead className="w-[96px]">技术偏差</TableHead>
              <TableHead className="min-w-[120px]">厂家资料</TableHead>
              <TableHead className="w-8 px-1" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {lines.map((row: GridLineDraft, rowIdx: number) => {
              const isFlashed: boolean = flashedKeys.has(row.localKey);
              const isNoPrice: boolean =
                row.simpleKind === 'not_offered' ||
                row.simpleKind === 'tech_only' ||
                row.simpleKind === 'free_of_charge' ||
                row.simpleKind === 'included_in_line';

              const totalNum=decimalToMinorString(row.totalYuanText,minorUnit);
              const unitInvalid: boolean = !isNoPrice && isNumericInputInvalid(row.unitPriceDecimal);
              const totalInvalid: boolean = !isNoPrice && isNumericInputInvalid(row.totalYuanText);

              // 防呆软提示：数量 × 单价算出的建议合价（绝不静默覆盖！）
              const expectedTotal=isNoPrice||unitInvalid?null:exactTotal(row.quantityRaw,row.unitPriceDecimal,minorUnit)||null;
              const hasCalcMismatch=expectedTotal!==null&&totalNum!==null&&!totalInvalid&&decimalToMinorString(expectedTotal,minorUnit)!==totalNum;
              const wanHint: string = !isNoPrice ? formatYuanWanHint(row.totalYuanText) : '';

              const linkedItems: ProjectItemDto[] = row.coveredItemIds
                .map((id) => itemById.get(id))
                .filter((x): x is ProjectItemDto => Boolean(x));
              const depth: number = hierarchy.depthByKey.get(row.localKey) ?? 0;
              const isChild: boolean = Boolean(row.parentLineKey);
              const parentIdx: number = row.parentLineKey
                ? (hierarchy.indexByKey.get(row.parentLineKey) ?? -1)
                : -1;
              const ownDescendants = hierarchy.descendantsByKey.get(row.localKey) ?? new Set<string>();
              const parentOptions = lines
                .map((cand, cIdx) => ({ cand, cIdx }))
                .filter(
                  ({ cand }) =>
                    cand.localKey !== row.localKey &&
                    !ownDescendants.has(cand.localKey) &&
                    !(cand.groupCodes && cand.groupCodes.length >= 2),
                );
              const groupCodes: string[] = row.groupCodes ?? [];
              const hostGroupSummary = !isChild ? hostGroupSummaries.get(row.localKey) : undefined;

              return [
                <TableRow key={row.localKey}
                  className={`align-top transition-colors ${
                    isFlashed
                      ? 'bg-m-positive-bg/80'
                      : selectedSet.has(row.localKey)
                        ? 'bg-zinc-50/40'
                        : ''
                  }`}
                >
                  <TableCell
                    className="cursor-pointer px-2 pt-2.5"
                    onClick={(e: React.MouseEvent) => {
                      e.stopPropagation();
                      toggleRowSelection(row.localKey, rowIdx, e.shiftKey);
                    }}
                  >
                    <Checkbox
                      checked={selectedSet.has(row.localKey)}
                      onCheckedChange={() => undefined}
                    />
                  </TableCell>

                  {/* 列 1：钉死对应设备编号 + 规格型号芯片 + 厂家设备名 */}
                  <TableCell className="space-y-1 py-1.5">
                    <div
                      style={depth > 0 ? { paddingLeft: `${Math.min(depth, 4) * 12}px` } : undefined}
                      className={depth > 0 ? 'space-y-1 border-l-2 border-zinc-200 pl-2' : 'space-y-1'}
                    >
                      <div className="flex flex-wrap items-center gap-1">
                        {isChild ? (
                          <>
                            <span className="font-mono text-xs text-zinc-400">└</span>
                            <button
                              type="button"
                              aria-label={`切换第 ${rowIdx + 1} 行明细来源（当前：${PART_KIND_LABELS[row.partKind ?? 'split']}）`}
                              title="点击切换厂家分解 / 厂家配套"
                              onClick={() =>
                                updateRow(row.localKey, {
                                  partKind: (row.partKind ?? 'split') === 'split' ? 'accessory' : 'split',
                                })
                              }
                              className={partChipClass(row.partKind ?? 'split')}
                            >
                              {PART_KIND_LABELS[row.partKind ?? 'split']}
                            </button>
                            <SearchSelect
                              aria-label={`第 ${rowIdx + 1} 行归属上级`}
                              className="h-6 max-w-[150px] text-xs"
                              value={row.parentLineKey ?? '__none__'}
                              onValueChange={(v: string) =>
                                attachRowToParent(row, v === '__none__' ? null : v)
                              }
                            >
                              <option value="__none__">解除归属（独立行）</option>
                              {parentOptions.map(({ cand, cIdx }) => (
                                <option key={cand.localKey} value={cand.localKey}>
                                  随第 {cIdx + 1} 行 · {cand.supplierItemName.trim() || '未命名'}
                                </option>
                              ))}
                            </SearchSelect>
                          </>
                        ) : row.groupReconfirmReason ? (
                          <>
                            <span
                              title={row.groupReconfirmReason}
                              className="rounded border border-m-pending-border bg-m-pending-bg px-1.5 py-0.5 text-xs font-medium text-m-pending"
                            >
                              合报需重选
                            </span>
                            <button
                              type="button"
                              disabled={Boolean(scopeBlockedReason)}
                              title={scopeBlockedReason || row.groupReconfirmReason}
                              onClick={() => {
                                if (scopeBlockedReason) {
                                  toast.error(scopeBlockedReason);
                                  return;
                                }
                                setEditingCovRowKey(row.localKey);
                                setCovSearch('');
                              }}
                              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-xs text-m-pending hover:bg-m-pending-bg disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <Link2 className="h-2.5 w-2.5" />
                              重选设备
                            </button>
                          </>
                        ) : groupCodes.length >= 2 ? (
                          <>
                            <span className="rounded border border-zinc-300 bg-zinc-100 px-1.5 py-0.5 text-xs font-medium text-zinc-800">
                              合报 {groupCodes.map(shortItemCode).join('、')}
                            </span>
                            <button
                              type="button"
                              disabled={Boolean(scopeBlockedReason)}
                              title={scopeBlockedReason || '调整本行覆盖的项目设备编号或合报范围'}
                              onClick={() => {
                                if (scopeBlockedReason) {
                                  toast.error(scopeBlockedReason);
                                  return;
                                }
                                setEditingCovRowKey(row.localKey);
                                setCovSearch('');
                              }}
                              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-xs text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <Link2 className="h-2.5 w-2.5" />
                              关联
                            </button>
                          </>
                        ) : (
                          <>
                            {linkedItems.length > 0 ? (
                              linkedItems.slice(0, 2).map((pi) => (
                                <span key={pi.id} className="max-w-[170px] whitespace-normal rounded bg-zinc-100 px-1.5 py-1">
                                  <EquipmentChoice parent={itemById.get(pi.parentId??'')?.itemCode} code={pi.itemCode} name={pi.currentRevision?.name} model={pi.currentRevision?.modelSpec} />
                                </span>
                              ))
                            ) : (
                              row.simpleKind==='single_item' ? (
                                <button type="button" aria-pressed={row.partKind==='accessory'}
                                  title="配套不占主机数量。点关联选择所属工位。"
                                  className={row.partKind==='accessory'?partChipClass('accessory'):'text-xs text-zinc-500'}
                                  onClick={()=>updateRow(row.localKey,{partKind:row.partKind==='accessory'?null:'accessory',accessoryParentCode:undefined})}>
                                  {row.partKind==='accessory' ? (row.accessoryParentCode ? shortItemCode(row.accessoryParentCode)+' · 配套' : '请选择配套工位') : '设为配套'}
                                </button>
                              ) : <span className="text-xs text-zinc-500">未挂项目编号（附加项）</span>
                            )}
                            {linkedItems.length > 2 ? (
                              <span className="rounded bg-zinc-50 px-1 text-xs text-zinc-700">
                                +{linkedItems.length - 2}项
                              </span>
                            ) : null}
                            <button
                              type="button"
                              disabled={Boolean(scopeBlockedReason)}
                              title={scopeBlockedReason || '调整本行覆盖的项目设备编号'}
                              onClick={() => {
                                if (scopeBlockedReason) {
                                  toast.error(scopeBlockedReason);
                                  return;
                                }
                                setEditingCovRowKey(row.localKey);
                                setCovSearch('');
                              }}
                              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-xs text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <Link2 className="h-2.5 w-2.5" />
                              关联
                            </button>
                          </>
                        )}
                        {groupCodes.length < 2 ? (
                          <button
                            type="button"
                            aria-label={`为第 ${rowIdx + 1} 行新增厂家分解或配套子项`}
                            title="在本行下新增厂家分解/配套子项"
                            onClick={() => addChildRow(row, 'split')}
                            className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-xs text-zinc-600 hover:bg-zinc-100 hover:text-zinc-950"
                          >
                            <Plus className="h-2.5 w-2.5" />
                            子项
                          </button>
                        ) : null}
                      </div>
                      <Input
                        data-grid-row={rowIdx}
                        data-grid-col={0}
                        className="h-8 text-xs font-medium"
                        placeholder={isChild ? '分解部件 / 配套名称' : '设备/费用名称'}
                        value={row.supplierItemName}
                        onPaste={(e) => handleCellPaste(e, rowIdx, 'supplierItemName')}
                        onKeyDown={(e) => handleGridKeyDown(e, rowIdx, 0)}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                          updateRow(row.localKey, { supplierItemName: e.target.value })
                        }
                      />
                    </div>
                  </TableCell>

                  {/* 列 2：厂家型号/规格 */}
                  <TableCell className="space-y-1 py-1.5">
                    <div className="flex items-center justify-between text-xs text-zinc-500">
                      <span>型号/参数</span>
                      {rowIdx > 0 ? (
                        <button
                          type="button"
                          title="复制上一行型号"
                          onClick={() => fillDownFromPrev(rowIdx, 'supplierSpecText')}
                          className="inline-flex items-center gap-0.5 text-zinc-500 hover:text-zinc-700"
                        >
                          <ArrowDownToLine className="h-2.5 w-2.5" />
                          同上
                        </button>
                      ) : null}
                    </div>
                    <Input
                      data-grid-row={rowIdx}
                      data-grid-col={1}
                      className="h-8 font-mono text-xs"
                      placeholder="如 φ2700×4500 / 75kW"
                      value={row.supplierSpecText}
                      onPaste={(e) => handleCellPaste(e, rowIdx, 'supplierSpecText')}
                      onKeyDown={(e) => handleGridKeyDown(e, rowIdx, 1)}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        updateRow(row.localKey, { supplierSpecText: e.target.value })
                      }
                    />
                  </TableCell>

                  {/* 列 3：计价方式 / 子项计价归属与主机绑定 */}
                  <TableCell className="space-y-1 py-1.5">
                    <div className="min-h-4 text-xs text-zinc-500">
                      {isChild && parentIdx >= 0 ? `随第 ${parentIdx + 1} 行` : ''}
                    </div>
                    {isChild ? (
                      <>
                        <SearchSelect
                          aria-label={`第 ${rowIdx + 1} 行计价归属`}
                          className="h-8 text-xs"
                          value={row.costMode ?? 'included'}
                          onValueChange={(v: string) =>
                            updateRow(
                              row.localKey,
                              applyCostModeToDraft(v as QuoteCostMode, row.simpleKind),
                            )
                          }
                        >
                          {(Object.keys(COST_MODE_LABELS) as QuoteCostMode[]).map((k) => (
                            <option key={k} value={k}>
                              {k === 'additional'
                                ? '另计（随主机计价）'
                                : k === 'included'
                                  ? '已含（不重计）'
                                  : COST_MODE_LABELS[k]}
                            </option>
                          ))}
                        </SearchSelect>
                        {(row.costMode ?? 'included') === 'included' ? (
                          <button
                            type="button"
                            onClick={() =>
                              updateRow(row.localKey, {
                                simpleKind:
                                  row.simpleKind === 'info_breakdown'
                                    ? 'included_in_line'
                                    : 'info_breakdown',
                              })
                            }
                            className="w-full rounded border border-zinc-200 bg-zinc-50 px-1 py-0.5 text-xs text-zinc-600 hover:bg-zinc-100"
                          >
                            {row.simpleKind === 'info_breakdown'
                              ? '参考拆分价（不计入）'
                              : '已含无单列价'}
                          </button>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <SearchSelect aria-label="计价方式" className="h-8 text-xs"
                          value={row.simpleKind}
                          onValueChange={(v: string) =>
                            updateRow(row.localKey, {
                              simpleKind: v as SimpleLineKind,
                              feeBindingMode:
                                v === 'separate_fee' && row.feeBindingMode === 'independent'
                                  ? 'mandatory'
                                  : row.feeBindingMode,
                            })
                          }
                        >
                            {Object.entries(SIMPLE_LINE_KIND_LABELS).map(([k, lbl]) => (
                              <option key={k} value={k}>
                                {lbl}
                              </option>
                            ))}
                          </SearchSelect>
                        {row.simpleKind === 'separate_fee' ? (
                          <div className="flex gap-1">
                            {(['mandatory', 'optional'] as FeeBindingMode[]).map((mode) => (
                              <button
                                key={mode}
                                type="button"
                                onClick={() => updateRow(row.localKey, { feeBindingMode: mode })}
                                className={`flex-1 rounded px-1 py-0.5 text-xs font-medium transition-colors ${
                                  row.feeBindingMode === mode
                                    ? mode === 'mandatory'
                                      ? 'border border-m-accent-border bg-m-accent-bg text-m-accent'
                                      : 'bg-zinc-100 text-zinc-800'
                                    : 'bg-zinc-100 text-zinc-500 hover:bg-zinc-200'
                                }`}
                              >
                                {mode === 'mandatory' ? '必配' : '选配'}
                              </button>
                            ))}
                          </div>
                        ) : null}
                        {(row.simpleKind === 'separate_fee' ||
                          row.simpleKind === 'included_in_line' ||
                          row.simpleKind === 'info_breakdown') &&
                        parentOptions.length > 0 ? (
                          <SearchSelect
                            aria-label={`第 ${rowIdx + 1} 行绑定主机`}
                            className="h-7 text-xs"
                            value="__none__"
                            onValueChange={(v: string) => {
                              if (v !== '__none__') attachRowToParent(row, v);
                            }}
                          >
                            <option value="__none__">绑定到主机…</option>
                            {parentOptions.map(({ cand, cIdx }) => (
                              <option key={cand.localKey} value={cand.localKey}>
                                第 {cIdx + 1} 行 · {cand.supplierItemName.trim() || '未命名'}
                              </option>
                            ))}
                          </SearchSelect>
                        ) : null}
                      </>
                    )}
                  </TableCell>

                  {/* 列 4：数量 */}
                  <TableCell className="space-y-1 py-1.5">
                    <div className="min-h-4 text-xs text-zinc-500">
                      {linkedItems[0]
                        ? `需 ${formatQtyWithUnit(
                            linkedItems[0].currentRevision?.quantityRaw,
                            linkedItems[0].currentRevision?.unit,
                          )}`
                        : ''}
                    </div>
                    <Input
                      data-grid-row={rowIdx}
                      data-grid-col={2}
                      className="h-8 text-xs"
                      placeholder="数量"
                      value={row.quantityRaw}
                      onPaste={(e) => handleCellPaste(e, rowIdx, 'quantityRaw')}
                      onKeyDown={(e) => handleGridKeyDown(e, rowIdx, 2)}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        updateQtyOrUnitWithAutoTotal(row.localKey, { quantityRaw: e.target.value })
                      }
                    />
                  </TableCell>

                  <TableCell className="space-y-1 py-1.5">
                    <div className="min-h-4"/>
                    <Input data-grid-row={rowIdx} data-grid-col={3} aria-label={'实报单位 第'+(rowIdx+1)+'行'} className="h-8 text-xs" placeholder="单位"
                      value={row.unit??''} onPaste={e=>handleCellPaste(e,rowIdx,'unit')}
                      onKeyDown={e=>handleGridKeyDown(e,rowIdx,3)} onChange={e=>updateRow(row.localKey,{unit:e.target.value})}/>
                  </TableCell>
                  {/* 列 5：单价 */}
                  <TableCell className="space-y-1 py-1.5">
                    <div className="min-h-4" />
                    <Input
                      data-grid-row={rowIdx}
                      data-grid-col={4}
                      disabled={isNoPrice}
                      className={`h-8 font-mono text-xs ${
                        unitInvalid ? 'border-m-danger-border bg-m-danger-bg text-m-danger' : ''
                      }`}
                      placeholder={isNoPrice ? '—' : '单价'}
                      value={isNoPrice ? '' : row.unitPriceDecimal}
                      onPaste={(e) => handleCellPaste(e, rowIdx, 'unitPriceDecimal')}
                      onKeyDown={(e) => handleGridKeyDown(e, rowIdx, 4)}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        updateQtyOrUnitWithAutoTotal(row.localKey, {
                          unitPriceDecimal: e.target.value,
                        })
                      }
                    />
                    {unitInvalid ? (
                      <div className="text-xs text-m-danger">请填纯数字</div>
                    ) : null}
                  </TableCell>

                  {/* 列 6：行合价 + 万元防呆 + 受保护自动填入 */}
                  <TableCell className="space-y-1 py-1.5">
                    <div className="min-h-4 whitespace-nowrap text-xs font-medium text-zinc-600">
                      {currency === 'CNY' ? wanHint : ''}
                    </div>
                    <Input
                      data-grid-row={rowIdx}
                      data-grid-col={5}
                      disabled={isNoPrice}
                      className={`h-8 font-mono text-xs font-semibold ${
                        totalInvalid
                          ? 'border-m-danger-border bg-m-danger-bg text-m-danger'
                          : hasCalcMismatch
                            ? 'border-m-pending-border bg-m-pending-bg/70'
                            : row.totalAutoFilled
                              ? 'border-zinc-300 bg-zinc-50/60 text-zinc-950'
                              : ''
                      }`}
                      placeholder={
                        row.simpleKind === 'free_of_charge' ? '0（免费）' : isNoPrice ? '—' : '合价'
                      }
                      value={isNoPrice ? '' : row.totalYuanText}
                      onPaste={(e) => handleCellPaste(e, rowIdx, 'totalYuanText')}
                      onKeyDown={(e) => handleGridKeyDown(e, rowIdx, 5)}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        updateRow(row.localKey, {
                          totalYuanText: e.target.value,
                          totalAutoFilled: false,
                        })
                      }
                    />
                    {totalInvalid ? (
                      <div className="text-xs text-m-danger">请填纯数字</div>
                    ) : row.totalAutoFilled ? (
                      <div className="inline-flex items-center gap-0.5 text-xs text-zinc-700">
                        <Sparkles className="h-2.5 w-2.5" />
                        自动算得（改写即锁定）
                      </div>
                    ) : expectedTotal !== null && !row.totalYuanText.trim() ? (
                      <button
                        type="button"
                        onClick={() =>
                          updateRow(row.localKey, {
                            totalYuanText: String(expectedTotal),
                            totalAutoFilled: false,
                          })
                        }
                        className="inline-flex items-center gap-0.5 rounded bg-zinc-50 px-1.5 py-0.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
                      >
                        <Sparkles className="h-2.5 w-2.5" />= {expectedTotal.toLocaleString()} 点填
                      </button>
                    ) : hasCalcMismatch && expectedTotal !== null ? (
                      <button
                        type="button"
                        title="与 数量×单价 不一致，点击一键同步或保留厂家原数"
                        onClick={() =>
                          updateRow(row.localKey, {
                            totalYuanText: String(expectedTotal),
                            totalAutoFilled: false,
                          })
                        }
                        className="inline-flex items-center gap-0.5 text-xs text-m-pending hover:underline"
                      >
                        <AlertTriangle className="h-2.5 w-2.5" />
                        算得 {expectedTotal.toLocaleString()}
                      </button>
                    ) : null}
                    {hostGroupSummary ? (
                      <div className="text-xs font-medium text-zinc-700 tabular-nums">
                        {hostGroupSummary.incomplete
                          ? `含 ${hostGroupSummary.count} 项另计（待补齐金额）`
                          : `组价 ${formatMinorMoney(hostGroupSummary.totalMinor.toString(), minorUnit, currency)}（含 ${hostGroupSummary.count} 项另计）`}
                      </div>
                    ) : null}
                  </TableCell>

                  {/* 列 7：结构化技术偏差灯 */}
                  <TableCell className="space-y-1 py-1.5">
                    <div className="min-h-4" />
                    <SearchChoice label="偏差等级" className="h-8 px-2 text-xs"
                      value={row.deviationLevel}
                      onValueChange={(v: string) =>
                        updateRow(row.localKey, { deviationLevel: v as DeviationLevel })
                      }
                      options={(Object.keys(DEVIATION_LEVEL_LABELS) as DeviationLevel[]).map(lvl=>({
                        value: lvl,
                        label: DEVIATION_LEVEL_LABELS[lvl],
                        icon: <i className={`h-2 w-2 shrink-0 rounded-full ${DEVIATION_DOT_CLASS[lvl]}`} />,
                      }))}
                    />
                  </TableCell>

                  {/* 列 8：备注 */}
                  <TableCell className="space-y-1 py-1.5">
                    <div className="flex items-center justify-between text-xs text-zinc-500">
                      <span>说明</span>
                      {rowIdx > 0 ? (
                        <button
                          type="button"
                          onClick={() => fillDownFromPrev(rowIdx, 'techNote')}
                          className="inline-flex items-center gap-0.5 text-zinc-500 hover:text-zinc-700"
                        >
                          <ArrowDownToLine className="h-2.5 w-2.5" />
                          同上
                        </button>
                      ) : null}
                    </div>
                    <button type="button" data-grid-row={rowIdx} data-grid-col={6}
                      aria-expanded={details.has(row.localKey)} className="h-8 rounded border bg-white px-2 text-xs" onClick={()=>setDetails(prev=>{
                        const next=new Set(prev); if(!next.delete(row.localKey))next.add(row.localKey);return next;
                      })}>{details.has(row.localKey)?'收起资料':row.techNote||row.conditionNote||row.supplierRequirements?'展开资料':'＋ 技术资料'}</button>
                  </TableCell>

                  {/* 删除行 */}
                  <TableCell className="px-1 pt-6">
                    <button
                      type="button"
                      aria-label="删除本行"
                      onClick={() =>
                        onChangeLines((prev) => {
                          const rest = removeRowsPreservingChildren(prev, new Set([row.localKey]));
                          return rest.length > 0 ? rest : [makeGridRow()];
                        })
                      }
                      className="rounded p-1 text-zinc-500 hover:bg-m-danger-bg hover:text-m-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </TableCell>
                </TableRow>,
                details.has(row.localKey) && <TableRow key={row.localKey+"more"} className="bg-zinc-50">
                  <TableCell colSpan={11}>
                    <div className="supplier-input grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2 p-2 text-xs">
                      <span className="pt-2">厂家原件</span>
                      <select className="min-w-0 rounded border bg-white p-2" aria-label="参数来源文件" value={row.sourceDocumentId??''} onChange={e=>updateRow(row.localKey,{sourceDocumentId:e.target.value||null})}>
                        <option value="">未指定</option>
                        {sources.map(d=><option key={d.id} value={d.id}>{d.fileName}</option>)}
                      </select>
                      <div className="sheet-edit supplier-editor col-span-2 whitespace-normal">
                        <div className="sheet-grid">
                          <RequirementBlocks {...supplierData(row)}
                            names={Array.from(new Set(projectItems.flatMap(item=>item.currentRevision?.specs.map(s=>s.name)??[])))}
                            labels={{工况:'厂家适用工况', 参数:'厂家技术参数', 供货:'厂家供货说明'}}
                            onChange={(specs,conditions)=>updateRow(row.localKey,supplierFields({specs,conditions}))}/>
                        </div>
                      </div>
                      {([['deviationNote','技术偏差','与询价要求的差异'],['sourcePageRef','原件依据','文件页码、协议条款']] as const).map(([key,label,hint])=>
                        <label className="contents" key={key}><span className="pt-2">{label}</span>
                          <textarea rows={1} aria-label={label} className="min-w-0 rounded border bg-white p-2 leading-5" value={row[key]??''} placeholder={hint}
                            onChange={e=>updateRow(row.localKey,{[key]:e.target.value})}/>
                        </label>)}
                    </div>
                  </TableCell>
                </TableRow>
              ];
            })}
          </TableBody>
        </Table>
      </div>

      {/* 防呆核对条：明细合计 vs 封面总价实时核对（绝不悄悄改数！） */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
          invalidCount > 0
            ? 'border-m-danger-border bg-m-danger-bg text-m-danger'
            : coverDiff !== null && coverDiff!==0n
              ? 'border-m-pending-border bg-m-pending-bg/90 text-m-pending'
              : 'border-m-positive-border bg-m-positive-bg/70 text-m-positive'
        }`}
      >
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-medium">
            明细合计：
            <strong className="ml-1 font-mono text-sm">
              {formatCurrencyPrefix(currency)}
              {pricedCount?displaySum:'—'}
            </strong>
          </span>

          {invalidCount > 0 ? (
            <span className="inline-flex items-center gap-1 font-medium text-m-danger">
              <AlertTriangle className="h-3.5 w-3.5" />
              有 {invalidCount} 行数字格式异常（标红），请修正
            </span>
          ) : missing>0||!pricedCount ? <span>{missing?'有 '+missing+' 项未填合价，暂列已知小计':'尚无计价明细'}</span> : coverNum === null ? (
            <span className="text-zinc-600">原件未列总价时留空，另核原表合计</span>
          ) : coverDiff===0n ? (
            <span className="inline-flex items-center gap-1 font-medium text-m-positive">
              <CheckCircle2 className="h-3.5 w-3.5" />
              明细合计与封面总价一致
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 font-medium text-m-pending">
              <AlertTriangle className="h-3.5 w-3.5" />
              封面总价与明细合计相差 {formatMinorMoney(coverDiff?.toString().replace('-',''),minorUnit,currency)}（请确认是否存在总价优惠或漏行）
            </span>
          )}
        </div>


      </div>

      {/* 单行覆盖项目设备调整弹窗 */}
      <Dialog
        open={Boolean(editingCovRowKey)}
        onOpenChange={(open: boolean) => {
          if (!open) setEditingCovRowKey(null);
        }}
      >
        <DialogContent className="flex max-h-[80vh] max-w-lg flex-col overflow-hidden">
          <DialogHeader className="shrink-0">
            <DialogTitle className="text-sm">
              调整本行对应的项目设备编号（{editingCovRow?.supplierItemName || '当前行'}）
            </DialogTitle>
          </DialogHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden py-1">
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-500" />
                <Input
                  className="h-8 pl-8 text-xs"
                  placeholder="搜编号、名称或型号..."
                  value={covSearch}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setCovSearch(e.target.value)}
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                onClick={() => setShowAllCovItems((v) => !v)}
              >
                {showAllCovItems ? '只看本厂发询' : '查看全项目清单'}
              </Button>
            </div>
            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto rounded-lg border border-zinc-200 p-2">
              {covCandidateItems.map((it) => {
                const isGroupMode: boolean = Boolean(
                  editingCovRow && (editingCovRow.groupCodes?.length ?? 0) >= 2,
                );
                const activeIds: string[] = editingCovRow
                  ? isGroupMode
                    ? resolveEditorGroupMemberIds(editingCovRow, scopeDemandItems)
                    : editingCovRow.coveredItemIds
                  : [];
                const accessory=editingCovRow?.partKind==='accessory' && !editingCovRow.parentLineKey;
                const checked: boolean = accessory ? editingCovRow?.accessoryParentCode===it.code : activeIds.includes(it.id);
                return (
                  <label
                    key={it.id}
                    className={`flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-xs ${
                      checked ? 'bg-zinc-50 text-zinc-950' : 'hover:bg-zinc-50'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() => {
                          if (!editingCovRow) return;
                          if (accessory) {
                            updateRow(editingCovRow.localKey,{accessoryParentCode:checked?undefined:it.code});
                            return;
                          }
                          const nextIds: string[] = checked
                            ? activeIds.filter((x) => x !== it.id)
                            : [...activeIds, it.id];
                          if (isGroupMode && nextIds.length >= 2) {
                            const built = buildEditorGroupFromItemIds(
                              nextIds,
                              scopeDemandItems,
                              projectItems,
                            );
                            if (!built.ok) {
                              toast.error(built.error);
                              return;
                            }
                            updateRow(editingCovRow.localKey, {
                              groupCodes: built.groupCodes,
                              groupItemIds: built.groupItemIds,
                              groupReconfirmReason: null,
                              pendingRawGroup: null,
                              coveredItemIds: [],
                              originalItemLinks: [],
                            });
                          } else {
                            updateRow(editingCovRow.localKey, {
                              coveredItemIds: nextIds,
                              groupCodes: [],
                              groupItemIds: [],
                              groupReconfirmReason: null,
                              pendingRawGroup: null,
                            });
                          }
                        }}
                      />
                      <EquipmentChoice parent={itemById.get(itemById.get(it.id)?.parentId??'')?.itemCode} code={it.code} name={it.name} model={it.modelSpec} />
                    </div>
                  </label>
                );
              })}
            </div>
            {editingCovRow &&
            (editingCovRow.coveredItemIds.length >= 2 ||
              (editingCovRow.groupCodes?.length ?? 0) >= 2) ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-xs">
                <span className="text-zinc-700">
                  {(editingCovRow.groupCodes?.length ?? 0) >= 2
                    ? '当前按「多工位合报」保存（不可拆价排名，原价只计一次）'
                    : '多台设备默认按单行关联保存，也可切换为多工位合报'}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 bg-white text-xs"
                  onClick={() => {
                    if ((editingCovRow.groupCodes?.length ?? 0) >= 2) {
                      const ids = resolveEditorGroupMemberIds(
                        editingCovRow,
                        scopeDemandItems,
                      );
                      updateRow(editingCovRow.localKey, {
                        coveredItemIds: ids,
                        groupCodes: [],
                        groupItemIds: [],
                        groupReconfirmReason: null,
                        pendingRawGroup: null,
                        simpleKind: ids.length >= 2 ? 'bundle_total' : editingCovRow.simpleKind,
                      });
                    } else {
                      const built = buildEditorGroupFromItemIds(
                        editingCovRow.coveredItemIds,
                        scopeDemandItems,
                        projectItems,
                      );
                      if (!built.ok) {
                        toast.error(built.error);
                        return;
                      }
                      updateRow(editingCovRow.localKey, {
                        groupCodes: built.groupCodes,
                        groupItemIds: built.groupItemIds,
                        groupReconfirmReason: null,
                        pendingRawGroup: null,
                        coveredItemIds: [],
                        originalItemLinks: [],
                      });
                    }
                  }}
                >
                  {(editingCovRow.groupCodes?.length ?? 0) >= 2
                    ? '改为成套关联'
                    : '改为多工位合报'}
                </Button>
              </div>
            ) : null}
          </div>
          <DialogFooter className="shrink-0">
            <Button size="sm" onClick={() => setEditingCovRowKey(null)}>
              完成（已选{' '}
              {(editingCovRow?.groupCodes?.length ?? 0) >= 2
                ? `合报 ${editingCovRow?.groupCodes?.length} 工位`
                : `${editingCovRow?.coveredItemIds.length ?? 0} 项`}
              ）
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
