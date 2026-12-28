export const MIN_SLOTS = 1;
export const MAX_SLOTS = 5;

export const BASE_LEFT_BY_SLOTS = [188, 188, 168, 152, 140] as const;

export type ZoomMode = 'auto' | 'manual';

export interface ZoomSpec {
  mode: ZoomMode;
  slots?: number | null;
}

export interface SheetSubColumns {
  model: number;
  qty: number;
  up: number;
  tot: number;
}

export interface ComparisonLayoutResult {
  /** 左侧基准列宽 (px) */
  left: number;
  /** 厂家间缝隙宽 (px) */
  gap: number;
  /** 单家列宽 (px) */
  vendor: number;
  /** 表格总宽 (px) */
  width: number;
  /** 兼容保留字段：不再用 CSS zoom 缩小字号，恒为 1 */
  scale: number;
  /** 兼容保留字段：等同于 width */
  scaled: number;
  /** 剩余空白 (viewport - width) */
  spare: number;
  /** 在首个空位显示增加供应商入口 */
  choose: boolean;
  /** 当前实际每屏显示厂家数 (1..5) */
  slots: number;
  /** 手动缩放只受容器可读宽度限制 */
  maxSlots: number;
  /** 适屏时按实际选择的家数铺满 */
  fitSlots: number;
  /** 单家步进宽 (vendor + gap) */
  step: number;
  /** 是否需要横向滚动 */
  overflow: boolean;
  /** 紧凑模式标记（单家宽 < 245px） */
  compact: boolean;
  /** 当前是否处于适屏状态 */
  isFit: boolean;
  /** 已选版本 4 小列宽度分配 */
  sheetCols: SheetSubColumns;
}

export const clampSlots = (n: number, max = MAX_SLOTS): number => {
  const upper = Math.max(MIN_SLOTS, Math.min(MAX_SLOTS, Math.floor(max)));
  if (!Number.isFinite(n)) return upper;
  return Math.max(MIN_SLOTS, Math.min(upper, n));
};

// A short flat area catches the integer. Ease back to the unmodified track
// outside that area, so crossing the magnetic edge never jumps a column.
export function magnetizeSlots(value: number, max = MAX_SLOTS): number {
  const raw = clampSlots(value, max);
  const nearest = Math.round(raw);
  const distance = Math.abs(raw - nearest);
  const radius = 0.075;
  const reach = 0.28;
  if (distance <= radius) return nearest;
  if (distance >= reach) return raw;
  const t = (distance - radius) / (reach - radius);
  return nearest + (raw - nearest) * t * (2 - t);
}

export function nextZoomStop(slots: number, direction: -1 | 1, max = MAX_SLOTS): number {
  return clampSlots(direction < 0 ? Math.ceil(slots) - 1 : Math.floor(slots) + 1, max);
}

export function gapForViewport(viewport: number): number {
  return viewport < 900 ? 4 : 8;
}

export function minVendorFor(sheet = false): number {
  return sheet ? 320 : 204;
}

/**
 * 1232px 桌面下基准列按 188、188、168、152、140px 递减；
 * 窄屏按容器比例适度收窄并保留可读底线。
 */
export function leftForSlots(viewport: number, slots: number, sheet = false): number {
  const safeSlots = clampSlots(slots);
  const lower = Math.floor(safeSlots);
  const from = BASE_LEFT_BY_SLOTS[lower - 1];
  const to = BASE_LEFT_BY_SLOTS[lower] ?? from;
  const base = from + (to - from) * (safeSlots - lower);
  if (viewport >= 1100) return base;
  const minLeft = sheet ? 132 : 114;
  return Math.max(minLeft, Math.min(base, Math.round(viewport * 0.2)));
}

/**
 * 在保证基准列与单家可读最小宽度的前提下，当前容器最多同屏容纳多少家（上限 5，不超过实际厂家数）。
 */
export function maxReadableSlots(viewport: number, count: number, sheet = false): number {
  if (count <= 1) return 1;
  const upper = Math.min(MAX_SLOTS, count);
  const gap = gapForViewport(viewport);
  const minVendor = minVendorFor(sheet);
  for (let s = upper; s >= MIN_SLOTS; s--) {
    const left = leftForSlots(viewport, s, sheet);
    const available = (viewport - left) / s - gap;
    if (available >= minVendor) return s;
  }
  return MIN_SLOTS;
}

export function computeSheetSubColumns(vendor: number): SheetSubColumns {
  const qty = Math.max(46, Math.round(vendor * 0.12));
  const up = Math.max(74, Math.round(vendor * 0.2));
  const tot = Math.max(84, Math.round(vendor * 0.22));
  const model = Math.max(116, Math.round(vendor) - qty - up - tot);
  return { model, qty, up, tot };
}

function resolveRequestedSpec(density?: number | 'fit' | ZoomSpec | null): ZoomSpec {
  if (density == null || density === 'fit') return { mode: 'auto', slots: null };
  if (typeof density === 'number') {
    // 兼容历史只读调用方（如 UnifiedComparisonTable 传入 100 表示适屏）
    if (density > MAX_SLOTS || density <= 0 || !Number.isFinite(density)) {
      return { mode: 'auto', slots: null };
    }
    return { mode: 'manual', slots: clampSlots(density) };
  }
  if (density.mode === 'auto' || density.slots == null) {
    return { mode: 'auto', slots: null };
  }
  return { mode: 'manual', slots: clampSlots(density.slots) };
}

/**
 * 按每屏厂家数（1–5 家磁吸）计算表格精确几何布局。
 * - 不使用 CSS zoom 缩放正文，字号恒定 >= 12px。
 * - 适屏按实际厂家数铺满。手动只决定列宽，空位留在右侧，不生成虚拟报价。
 */
export function comparisonLayout(
  viewport: number,
  count: number,
  density?: number | 'fit' | ZoomSpec | null,
  sheet = false,
): ComparisonLayoutResult {
  const safeViewport = Math.max(280, Math.round(viewport || 1232));
  const safeCount = Math.max(0, Math.floor(count));
  const gap = gapForViewport(safeViewport);
  const minVendor = minVendorFor(sheet);
  const spec = resolveRequestedSpec(density);

  if (safeCount === 0) {
    const left = leftForSlots(safeViewport, 1, sheet);
    const vendor = Math.max(minVendor, safeViewport - left - gap);
    return {
      left,
      gap,
      vendor,
      width: safeViewport,
      scale: 1,
      scaled: safeViewport,
      spare: 0,
      choose: false,
      slots: 1,
      maxSlots: 1,
      fitSlots: 1,
      step: vendor + gap,
      overflow: false,
      compact: vendor < 245,
      isFit: true,
      sheetCols: computeSheetSubColumns(vendor),
    };
  }

  const maxSlots = maxReadableSlots(safeViewport, MAX_SLOTS, sheet);
  const fitSlots = Math.min(safeCount, maxSlots);
  const slots =
    spec.mode === 'manual' && spec.slots != null
      ? clampSlots(spec.slots, maxSlots)
      : fitSlots;

  const left = leftForSlots(safeViewport, slots, sheet);
  const rawVendor = (safeViewport - left) / slots - gap;
  const vendor = Math.max(minVendor, rawVendor);
  const step = vendor + gap;
  // 恰好铺满视口时对齐整数像素，避免浮点舍入导致 1px 假滚动条
  const exactFit = safeCount === slots && rawVendor >= minVendor;
  const width = exactFit ? safeViewport : Math.round(left + safeCount * step);
  const spare = safeViewport - width;
  const overflow = width > safeViewport + 1;

  return {
    left,
    gap,
    vendor,
    width,
    scale: 1,
    scaled: width,
    spare,
    choose: safeCount < slots && spare - gap >= 148,
    slots,
    maxSlots,
    fitSlots,
    step,
    overflow,
    compact: vendor < 245,
    isFit: spec.mode === 'auto',
    sheetCols: computeSheetSubColumns(vendor),
  };
}

/**
 * 滑块值与每屏厂家数的双向映射：
 * 向右放大至 1 家（slider = maxSlots），向左缩小至最多 maxSlots 家（slider = 1）。
 */
export function slotsToSliderValue(slots: number, maxSlots: number): number {
  const max = Math.max(MIN_SLOTS, Math.min(MAX_SLOTS, Math.floor(maxSlots)));
  const s = clampSlots(slots, max);
  return max + 1 - s;
}

export function sliderValueToSlots(sliderValue: number, maxSlots: number): number {
  const max = Math.max(MIN_SLOTS, Math.min(MAX_SLOTS, Math.floor(maxSlots)));
  const clamped = clampSlots(sliderValue, max);
  return max + 1 - clamped;
}

/**
 * 计算当前水平滚动位置对应的首个可见厂家索引（0-based）与展示范围（1-based）。
 */
export function visibleVendorRange(
  scrollLeft: number,
  step: number,
  count: number,
  slots: number,
  maxScrollLeft?: number,
): { startIndex: number; start: number; end: number; total: number; label: string } {
  if (count <= 0) {
    return { startIndex: 0, start: 0, end: 0, total: 0, label: '0 / 0' };
  }
  const safeSlots = Math.max(1, Math.min(count, Math.floor(slots)));
  const maxStart = Math.max(0, count - safeSlots);
  let startIndex = 0;
  if (maxStart > 0 && step > 0) {
    if (maxScrollLeft != null && maxScrollLeft > 0 && scrollLeft >= maxScrollLeft - 2) {
      startIndex = maxStart;
    } else {
      startIndex = Math.max(0, Math.min(maxStart, Math.round(Math.max(0, scrollLeft) / step)));
    }
  }
  const start = startIndex + 1;
  const end = Math.min(count, startIndex + safeSlots);
  const label = start === end ? `${start} / ${count}` : `${start}–${end} / ${count}`;
  return { startIndex, start, end, total: count, label };
}

/**
 * 按整家横移一步（delta = -1 上一家，+1 下一家），返回目标 scrollLeft。
 */
export function stepVendorScroll(
  scrollLeft: number,
  step: number,
  count: number,
  slots: number,
  delta: -1 | 1,
  maxScrollLeft?: number,
): { targetIndex: number; left: number } {
  const safeSlots = Math.max(1, Math.min(count, Math.floor(slots)));
  const maxStart = Math.max(0, count - safeSlots);
  const { startIndex } = visibleVendorRange(scrollLeft, step, count, safeSlots, maxScrollLeft);
  const targetIndex = Math.max(0, Math.min(maxStart, startIndex + delta));
  const rawLeft = Math.round(targetIndex * step);
  const left =
    maxScrollLeft != null && targetIndex === maxStart
      ? Math.max(0, Math.round(maxScrollLeft))
      : Math.max(0, rawLeft);
  return { targetIndex, left };
}

/**
 * 切换每屏厂家数时的水平锚点计算：
 * 1. 先定位切换前「首个完整可见」的厂家索引；
 * 2. 切换后锚定该厂家，若处于末尾则允许往前补齐，避免右侧留空。
 */
export function anchorHorizontalScroll(
  prevScrollLeft: number,
  prevStep: number,
  nextStep: number,
  count: number,
  nextSlots: number,
  nextMaxScrollLeft?: number,
): { anchorIndex: number; startIndex: number; left: number } {
  if (count <= 0) return { anchorIndex: 0, startIndex: 0, left: 0 };
  const safeSlots = Math.max(1, Math.min(count, Math.floor(nextSlots)));
  const maxStart = Math.max(0, count - safeSlots);
  const safePrevLeft = Math.max(0, prevScrollLeft);
  let anchorIndex = 0;
  if (safePrevLeft > 2 && prevStep > 0) {
    anchorIndex = Math.min(count - 1, Math.ceil((safePrevLeft - 2) / prevStep));
  }
  // At fractional densities the final viewport starts part-way through a
  // vendor. Do not force the trailing edge until the actual limit is reached.
  const startIndex = Math.max(0, Math.min(anchorIndex, maxStart));
  const rawLeft = Math.round(startIndex * nextStep);
  const left =
    nextMaxScrollLeft != null && startIndex === maxStart
      ? Math.max(0, Math.round(nextMaxScrollLeft))
      : Math.max(0, rawLeft);
  return { anchorIndex, startIndex, left };
}

/**
 * Resolve horizontal scroll position preferring business column identity
 * (`vendorId` or `proposalVersionId`) so removing or reordering columns
 * while in panorama never shifts the user onto a different supplier.
 */
export function resolveIdentityHorizontalScroll(
  anchorColumnId: string | null | undefined,
  currentColumnIds: readonly string[] | undefined,
  prevScrollLeft: number,
  prevStep: number,
  nextStep: number,
  count: number,
  nextSlots: number,
  nextMaxScrollLeft?: number,
): { anchorIndex: number; startIndex: number; left: number; matchedByIdentity: boolean } {
  if (count <= 0) {
    return { anchorIndex: 0, startIndex: 0, left: 0, matchedByIdentity: false };
  }
  if (anchorColumnId && currentColumnIds && currentColumnIds.length > 0) {
    const foundIdx = currentColumnIds.indexOf(anchorColumnId);
    if (foundIdx !== -1) {
      const safeSlots = Math.max(1, Math.min(count, Math.floor(nextSlots)));
      const maxStart = Math.max(0, count - safeSlots);
      const startIndex = Math.max(0, Math.min(foundIdx, maxStart));
      const rawLeft = Math.round(startIndex * nextStep);
      const left =
        nextMaxScrollLeft !== undefined
          ? Math.min(Math.max(0, nextMaxScrollLeft), rawLeft)
          : rawLeft;
      return { anchorIndex: foundIdx, startIndex, left, matchedByIdentity: true };
    }
  }
  const fallback = anchorHorizontalScroll(
    prevScrollLeft,
    prevStep,
    nextStep,
    count,
    nextSlots,
    nextMaxScrollLeft,
  );
  return { ...fallback, matchedByIdentity: false };
}
