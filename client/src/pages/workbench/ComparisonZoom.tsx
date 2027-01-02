import React, { useState } from 'react';
import { Check, ChevronDown, Minus, Plus } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@client/src/components/ui/popover';
import './comparison-toolbar.css';
import {
  MAX_SLOTS,
  clampSlots,
  magnetizeSlots,
  nextZoomStop,
  comparisonLayout,
  resolveIdentityHorizontalScroll,
  sliderValueToSlots,
  slotsToSliderValue,
  stepVendorScroll,
  visibleVendorRange,
  type ZoomMode,
} from './comparison-layout';

export interface ZoomState {
  mode: ZoomMode;
  manualSlots: number | null;
  viewport: number;
  count: number;
  sheet: boolean;
}

// Only the zoom controls and viewport subscribe; dragging never rebuilds quote rows.
export function createZoom(initialSheet = false) {
  let state: ZoomState = {
    mode: 'auto',
    manualSlots: null,
    viewport: 1232,
    count: 0,
    sheet: initialSheet,
  };
  const listeners = new Set<() => void>();
  const beforeListeners = new Set<(continuous: boolean) => void>();
  let queuedAnchor: AnchorSnapshot | null = null;

  const emit = () => {
    listeners.forEach((notify) => notify());
  };

  const emitBefore = (continuous = false) => {
    beforeListeners.forEach((capture) => capture(continuous));
  };

  const getLayout = () =>
    comparisonLayout(
      state.viewport,
      state.count,
      { mode: state.mode, slots: state.manualSlots },
      state.sheet,
    );

  const setSlots = (slots: number, continuous = false) => {
    const layout = getLayout();
    const next = clampSlots(slots, layout.maxSlots);
    if (state.mode === 'manual' && state.manualSlots === next) return;
    emitBefore(continuous);
    state = { ...state, mode: 'manual', manualSlots: next };
    emit();
  };

  const fit = () => {
    if (state.mode === 'auto') return;
    emitBefore();
    state = { ...state, mode: 'auto', manualSlots: null };
    emit();
  };

  const zoomIn = () => {
    const layout = getLayout();
    if (layout.slots <= 1) return;
    setSlots(nextZoomStop(layout.slots, -1, layout.maxSlots));
  };

  const zoomOut = () => {
    const layout = getLayout();
    if (layout.slots >= layout.maxSlots) return;
    setSlots(nextZoomStop(layout.slots, 1, layout.maxSlots));
  };

  const syncContext = (viewport: number, count: number, sheet: boolean) => {
    const nextViewport = Math.max(280, Math.round(viewport || 1232));
    const nextCount = Math.max(0, Math.floor(count));
    if (
      state.viewport === nextViewport &&
      state.count === nextCount &&
      state.sheet === sheet
    ) {
      return;
    }
    state = { ...state, viewport: nextViewport, count: nextCount, sheet };
    emit();
  };

  return {
    get: () => state,
    getLayout,
    glide: (raw: number) => setSlots(magnetizeSlots(raw, getLayout().maxSlots), true),
    setSlots,
    fit,
    zoomIn,
    zoomOut,
    // Backward-compatible entrypoint: 1..5 sets slots, >5 resets to fit.
    set: (value: number) => {
      if (!Number.isFinite(value) || value > MAX_SLOTS) {
        fit();
      } else {
        setSlots(value);
      }
    },
    syncContext,
    preserveAnchor: () => emitBefore(false),
    scheduleAnchor: (snap: AnchorSnapshot | null) => {
      queuedAnchor = snap ? { ...snap, capturedAt: Date.now() } : null;
    },
    consumeQueuedAnchor: (): AnchorSnapshot | null => {
      const next = queuedAnchor;
      queuedAnchor = null;
      return next;
    },
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    onBeforeChange: (capture: (continuous: boolean) => void) => {
      beforeListeners.add(capture);
      return () => {
        beforeListeners.delete(capture);
      };
    },
  };
}

export type ZoomControl = ReturnType<typeof createZoom>;

export function ComparisonZoom({
  zoom,
  count,
  sheet,
  disabled = false,
  panorama = false,
  panoramaAvailable,
  onEnterPanorama,
  onExitPanorama,
}: {
  zoom: ZoomControl;
  count?: number;
  sheet?: boolean;
  disabled?: boolean;
  panorama?: boolean;
  panoramaAvailable?: boolean;
  onEnterPanorama?: () => void;
  onExitPanorama?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const state = React.useSyncExternalStore(zoom.subscribe, zoom.get);
  const effectiveCount = count ?? state.count;
  const effectiveSheet = sheet ?? state.sheet;
  const layout = comparisonLayout(
    state.viewport,
    effectiveCount,
    { mode: state.mode, slots: state.manualSlots },
    effectiveSheet,
  );
  const supportsPanorama = Boolean(onEnterPanorama && onExitPanorama);
  const canUsePanorama =
    supportsPanorama && (panoramaAvailable === undefined ? effectiveCount > 0 : panoramaAvailable);
  const sliderMax = Math.max(1, layout.maxSlots);
  const sliderMin = supportsPanorama ? 0 : 1;
  const rawSliderVal = panorama ? 0 : slotsToSliderValue(layout.slots, sliderMax);
  const readoutLabel = panorama
    ? '列数'
    : effectiveCount === 0
      ? '0列'
      : Number.isInteger(layout.slots)
        ? `${layout.slots}列`
        : `${layout.slots.toFixed(1)}列`;
  const locked =
    effectiveCount === 0 ||
    (!supportsPanorama && (disabled || layout.maxSlots <= 1));
  const canZoomOut = !locked && !panorama && (layout.slots < layout.maxSlots || canUsePanorama);
  const canZoomIn = !locked && (panorama ? effectiveCount > 0 : layout.slots > 1);
  const progressPct =
    sliderMax > sliderMin
      ? Math.max(0, Math.min(100, ((rawSliderVal - sliderMin) / (sliderMax - sliderMin)) * 100))
      : 100;

  const menuStops = ([5, 4, 3, 2, 1] as const).filter((s) => s <= layout.maxSlots);

  const handleStepOut = () => {
    if (panorama) return;
    if (layout.slots >= layout.maxSlots) {
      if (canUsePanorama) onEnterPanorama?.();
      return;
    }
    zoom.zoomOut();
  };

  const handleStepIn = () => {
    if (panorama) {
      onExitPanorama?.();
      return;
    }
    zoom.zoomIn();
  };

  const handleSliderChange = (val: number) => {
    if (locked) return;
    if (canUsePanorama && val <= 0.45) {
      if (!panorama) onEnterPanorama?.();
      return;
    }
    if (panorama) {
      onExitPanorama?.();
    }
    const clampedForSlots = Math.max(1, Math.min(sliderMax, val));
    zoom.glide(sliderValueToSlots(clampedForSlots, sliderMax));
  };

  const selectStop = (targetSlots: number) => {
    if (effectiveCount === 0) return;
    if (panorama) onExitPanorama?.();
    zoom.setSlots(targetSlots);
    setMenuOpen(false);
  };

  return (
    <div
      className="comparison-zoom inline-flex items-center rounded-md border border-m-border bg-white px-0.5 shrink-0"
      role="group"
      aria-label="全景与列数缩放"
      data-fit={!panorama && layout.isFit ? 'true' : 'false'}
      data-panorama={panorama ? 'true' : 'false'}
    >
      {supportsPanorama && (
        <button
          type="button"
          className="cmp-zoom-stop"
          aria-pressed={panorama}
          disabled={!canUsePanorama}
          title={
            panorama
              ? '当前为全项目全景预算视图（再点一次或向右拖动滑块回到细比）'
              : '缩至全景预算总览（也可将滑块拖至最左）'
          }
          onClick={() => (panorama ? onExitPanorama?.() : onEnterPanorama?.())}
        >
          全景
        </button>
      )}
      <button
        type="button"
        className="cmp-zoom-step cmp-zoom-out"
        aria-label="缩小（同屏显示更多厂家或进入全景）"
        title="缩小（向左滑至最左端进入全景）"
        disabled={!canZoomOut}
        onClick={handleStepOut}
      >
        <Minus size={12} />
      </button>
      <div
        className="cmp-zoom-slider-wrap"
        style={{ '--zoom-pct': `${progressPct}%` } as React.CSSProperties}
      >
        <input
          type="range"
          className="cmp-zoom-track"
          aria-label="视图缩放（最左端为全景，向右放大为 5 至 1 列细比）"
          title={`拖动连续缩放：当前 ${readoutLabel}（最左为全景，向右放大）`}
          min={sliderMin}
          max={sliderMax}
          step="any"
          disabled={locked}
          value={rawSliderVal}
          aria-valuetext={panorama ? '全景预算总览' : `每屏 ${readoutLabel}`}
          onKeyDown={(e) => {
            if (locked) return;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
              e.preventDefault();
              handleStepOut();
            } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
              e.preventDefault();
              handleStepIn();
            } else if (e.key === 'Home') {
              e.preventDefault();
              if (canUsePanorama) onEnterPanorama?.();
              else zoom.setSlots(layout.maxSlots);
            } else if (e.key === 'End') {
              e.preventDefault();
              if (panorama) onExitPanorama?.();
              zoom.setSlots(1);
            }
          }}
          onChange={(e) => handleSliderChange(e.currentTarget.valueAsNumber)}
        />
        <div className="cmp-zoom-ticks" aria-hidden="true">
          {Array.from({ length: sliderMax - sliderMin + 1 }, (_, i) => (
            <span key={i} className="cmp-zoom-tick" />
          ))}
        </div>
      </div>
      <button
        type="button"
        className="cmp-zoom-step cmp-zoom-in"
        aria-label="放大（返回细比或每屏显示更少厂家）"
        title={panorama ? '放大回到细比' : '放大（每屏显示更少厂家）'}
        disabled={!canZoomIn}
        onClick={handleStepIn}
      >
        <Plus size={12} />
      </button>

      {/* Figma/Miro 式读数下拉：将原 3/4/5/适屏 收纳为一格定宽下拉，零位移且省空间 */}
      <Popover open={menuOpen} onOpenChange={setMenuOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="cmp-zoom-readout tabular-nums"
            aria-label={`当前缩放 ${readoutLabel}，点击选择列数或适屏`}
            title="切换全景、1–5 列或自动适屏"
          >
            <span>{readoutLabel}</span>
            <ChevronDown size={11} className="text-m-muted shrink-0" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          collisionPadding={12}
          className="w-40 p-1 bg-white border-m-border text-xs space-y-0.5"
        >
          {supportsPanorama && (
            <>
              <button
                type="button"
                disabled={!canUsePanorama}
                onClick={() => {
                  if (!panorama) onEnterPanorama?.();
                  setMenuOpen(false);
                }}
                className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left ${
                  panorama ? 'bg-m-selected font-semibold text-m-ink' : 'hover:bg-m-hover text-m-body'
                } disabled:opacity-40`}
              >
                <span>全景总览</span>
                {panorama && <Check size={12} className="text-m-accent" />}
              </button>
              <div className="my-1 border-t border-m-border" />
            </>
          )}
          {menuStops.map((stop) => {
            const activeStop = !panorama && !layout.isFit && Number.isInteger(layout.slots) && layout.slots === stop;
            return (
              <button
                key={stop}
                type="button"
                disabled={effectiveCount === 0}
                onClick={() => selectStop(stop)}
                className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left ${
                  activeStop ? 'bg-m-selected font-semibold text-m-ink' : 'hover:bg-m-hover text-m-body'
                } disabled:opacity-40`}
              >
                <span>{stop} 列细比</span>
                {activeStop && <Check size={12} className="text-m-accent" />}
              </button>
            );
          })}
          <div className="my-1 border-t border-m-border" />
          <button
            type="button"
            disabled={effectiveCount === 0}
            onClick={() => {
              if (panorama) onExitPanorama?.();
              zoom.fit();
              setMenuOpen(false);
            }}
            className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left ${
              !panorama && layout.isFit ? 'bg-m-selected font-semibold text-m-ink' : 'hover:bg-m-hover text-m-body'
            } disabled:opacity-40`}
          >
            <span>自动适屏（{layout.fitSlots}列）</span>
            {!panorama && layout.isFit && <Check size={12} className="text-m-accent" />}
          </button>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export interface AnchorSnapshot {
  continuous: boolean;
  prevScrollLeft: number;
  prevStep: number;
  anchorColumnId: string | null;
  anchorAttr: 'data-anchor-row' | 'data-pos' | null;
  anchorValue: string | null;
  offsetFromHead: number;
  capturedAt: number;
}

type Target = React.RefObject<HTMLDivElement | null>;

export function captureViewportAnchor(
  el: HTMLDivElement,
  prevStep: number,
  continuous: boolean,
  columnIds?: readonly string[],
): AnchorSnapshot {
  const head = el.querySelector('thead');
  const headBottom = head ? head.getBoundingClientRect().bottom : el.getBoundingClientRect().top;
  const candidates = el.querySelectorAll<HTMLElement>(
    'tbody tr[data-anchor-row], tbody td[data-pos$="-0"]',
  );
  let anchorAttr: AnchorSnapshot['anchorAttr'] = null;
  let anchorValue: string | null = null;
  let offsetFromHead = 0;

  for (const node of candidates) {
    const rect = node.getBoundingClientRect();
    if (rect.height === 0) continue;
    if (rect.bottom > headBottom + 2) {
      const rowKey = node.getAttribute('data-anchor-row');
      if (rowKey) {
        anchorAttr = 'data-anchor-row';
        anchorValue = rowKey;
      } else {
        const pos = node.getAttribute('data-pos');
        if (pos) {
          anchorAttr = 'data-pos';
          anchorValue = pos;
        }
      }
      offsetFromHead = rect.top - headBottom;
      break;
    }
  }

  let anchorColumnId: string | null = null;
  if (columnIds && columnIds.length > 0) {
    const safeLeft = Math.max(0, el.scrollLeft);
    const colIdx =
      safeLeft > 2 && prevStep > 0
        ? Math.min(columnIds.length - 1, Math.ceil((safeLeft - 2) / prevStep))
        : 0;
    anchorColumnId = columnIds[colIdx] ?? null;
  }

  return {
    continuous,
    prevScrollLeft: el.scrollLeft,
    prevStep,
    anchorColumnId,
    anchorAttr,
    anchorValue,
    offsetFromHead,
    capturedAt: Date.now(),
  };
}

export function ComparisonViewport({
  target,
  zoom,
  viewport = 1232,
  count,
  columnIds,
  full,
  onChoose,
  addVendor,
  children,
  sheet = false,
}: React.PropsWithChildren<{
  target: Target;
  zoom: ZoomControl;
  viewport?: number;
  count: number;
  columnIds?: readonly string[];
  full: boolean;
  onChoose?: () => void;
  addVendor?: React.ReactNode;
  sheet?: boolean;
}>) {
  const state = React.useSyncExternalStore(zoom.subscribe, zoom.get);
  const [measuredWidth, setMeasuredWidth] = React.useState<number>(0);
  const [measuredTop, setMeasuredTop] = React.useState<number>(0);

  React.useLayoutEffect(() => {
    const el = target.current;
    if (!el) return;
    const head = el.querySelector('table.m-zoom-canvas > thead');
    const measure = () => {
      if (head) el.style.setProperty('--cmp-head-height', head.getBoundingClientRect().height + 'px');
      const w = Math.round(el.clientWidth);
      if (w > 0) setMeasuredWidth((prev) => (prev === w ? prev : w));
      if (!full) {
        const docTop = Math.round(el.getBoundingClientRect().top + window.scrollY);
        if (docTop >= 60 && docTop <= 420) {
          setMeasuredTop((prev) => (prev === docTop ? prev : docTop));
        }
      }
    };
    measure();
    window.addEventListener('resize', measure, { passive: true });
    if (typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.parentElement) ro.observe(el.parentElement);
    const matrixHost = el.closest('[data-quote-matrix]');
    if (matrixHost && matrixHost !== el.parentElement) ro.observe(matrixHost);
    if (head) ro.observe(head);
    return () => {
      window.removeEventListener('resize', measure);
      ro.disconnect();
    };
  }, [target, full, count]);

  const effectiveViewport = measuredWidth > 0 ? measuredWidth : viewport;
  const layout = comparisonLayout(
    effectiveViewport,
    count,
    { mode: state.mode, slots: state.manualSlots },
    sheet,
  );

  const layoutRef = React.useRef(layout);
  layoutRef.current = layout;
  const columnIdsRef = React.useRef(columnIds);
  columnIdsRef.current = columnIds;

  const pendingAnchorRef = React.useRef<AnchorSnapshot | null>(null);
  const restoringAnchorRef = React.useRef(false);

  React.useEffect(() => {
    zoom.syncContext(effectiveViewport, count, sheet);
  }, [zoom, effectiveViewport, count, sheet]);

  React.useEffect(() => {
    return zoom.onBeforeChange((continuous) => {
      const el = target.current;
      if (!el) return;
      pendingAnchorRef.current = captureViewportAnchor(
        el,
        layoutRef.current.step,
        continuous,
        columnIdsRef.current,
      );
    });
  }, [zoom, target]);

  // Clear unconsumed anchor snapshots once the user manually scrolls or after the
  // fullscreen layout transition settles without changing width.
  React.useEffect(() => {
    const el = target.current;
    if (!el) return;
    const clearOnUserScroll = () => {
      if (!restoringAnchorRef.current) pendingAnchorRef.current = null;
    };
    el.addEventListener('scroll', clearOnUserScroll, { passive: true });
    return () => el.removeEventListener('scroll', clearOnUserScroll);
  }, [target]);

  React.useEffect(() => {
    if (!pendingAnchorRef.current) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        pendingAnchorRef.current = null;
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [full]);

  React.useLayoutEffect(() => {
    const el = target.current;
    if (!el) return;
    const liveWidth = Math.round(el.clientWidth);
    // Wait for the synchronous re-render triggered by measure() when container width just changed.
    if (liveWidth > 0 && liveWidth !== measuredWidth) return;

    const maxScrollLeft = Math.max(0, layout.width - effectiveViewport);
    let snap = pendingAnchorRef.current;
    if (!snap && measuredWidth > 0) {
      snap = zoom.consumeQueuedAnchor?.() ?? null;
    }
    if (snap && Date.now() - snap.capturedAt < 10_000) {
      pendingAnchorRef.current = null;
      restoringAnchorRef.current = true;
      const { left } = resolveIdentityHorizontalScroll(
        snap.anchorColumnId,
        columnIdsRef.current,
        snap.prevScrollLeft,
        snap.prevStep,
        layout.step,
        count,
        layout.slots,
        maxScrollLeft,
      );
      // During a gesture keep even partial columns stable. A button jump still
      // aligns the first complete vendor with the left edge.
      el.scrollLeft = snap.continuous
        ? Math.min(maxScrollLeft, snap.prevScrollLeft * layout.step / snap.prevStep)
        : left;

      if (snap.anchorAttr && snap.anchorValue) {
        const selector = `[${snap.anchorAttr}="${CSS.escape(snap.anchorValue)}"]`;
        const anchorEl = el.querySelector<HTMLElement>(selector);
        if (anchorEl) {
          const head = el.querySelector('thead');
          const headBottom = head
            ? head.getBoundingClientRect().bottom
            : el.getBoundingClientRect().top;
          const nextOffset = anchorEl.getBoundingClientRect().top - headBottom;
          const deltaY = nextOffset - snap.offsetFromHead;
          if (Math.abs(deltaY) > 1) {
            el.scrollTop = Math.max(0, el.scrollTop + deltaY);
          }
        }
      }
      requestAnimationFrame(() => {
        restoringAnchorRef.current = false;
      });
      return;
    }
    pendingAnchorRef.current = null;

    if (el.scrollLeft > maxScrollLeft) {
      el.scrollLeft = maxScrollLeft;
    }
  }, [layout.slots, layout.step, layout.width, count, effectiveViewport, measuredWidth, full, target, zoom]);

  // Accumulate the raw position across small trackpad deltas. Using the
  // snapped value as the next input would trap slow gestures at a whole column.
  React.useEffect(() => {
    const el = target.current;
    if (!el) return;
    let frame = 0;
    let raw = 0;
    let lastTime = -Infinity;
    let prior = zoom.get();
    function wheel(event: WheelEvent) {
      if (!(event.ctrlKey || event.metaKey) || !event.cancelable || !event.deltaY) return;
      const layout = zoom.getLayout();
      if (layout.maxSlots <= 1) return;
      event.preventDefault();
      if (event.timeStamp - lastTime > 180 || prior !== zoom.get()) raw = layout.slots;
      lastTime = event.timeStamp;
      prior = zoom.get();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 240 : 1;
      raw = clampSlots(raw + event.deltaY * unit / 240, layout.maxSlots);
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        if (prior !== zoom.get()) return;
        zoom.glide(raw);
        prior = zoom.get();
      });
    }
    el.addEventListener('wheel', wheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', wheel);
      cancelAnimationFrame(frame);
    };
  }, [target, zoom]);

  const fallbackLimit = sheet ? (full ? 104 : 184) : full ? 90 : 144;
  const bottomReserve = sheet ? 28 : 34;
  const dynamicLimit =
    !full && measuredTop > 0 ? measuredTop + bottomReserve : fallbackLimit;
  const tableStyle = {
    width: layout.width,
    '--cmp-left': `${layout.left}px`,
    '--cmp-gap': `${layout.gap}px`,
    '--cmp-vendor': `${layout.vendor}px`,
    '--cmp-sheet-model': `${layout.sheetCols.model}px`,
    '--cmp-sheet-qty': `${layout.sheetCols.qty}px`,
    '--cmp-sheet-up': `${layout.sheetCols.up}px`,
    '--cmp-sheet-tot': `${layout.sheetCols.tot}px`,
  } as React.CSSProperties;

  return (
    <>
      <div
        ref={target}
        data-add-slot={layout.choose && (addVendor || onChoose) ? 'true' : undefined}
        className={'relative overflow-auto overscroll-contain ' + (sheet ? 'flex-1 min-h-0' : '')}
        style={{
          WebkitOverflowScrolling: 'touch',
          maxHeight:
            sheet && full
              ? undefined
              : 'max(260px,calc(100dvh - ' + (dynamicLimit + (layout.overflow ? 44 : 0)) + 'px))',
        }}
      >
        {count === 0 && onChoose && (
          <div className="no-print flex justify-end px-3 py-2 border-b border-zinc-200 bg-zinc-50/70">
            <button
              type="button"
              onClick={onChoose}
              className="h-8 rounded-md border border-dashed border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
            >
              ＋ 选择对比厂家
            </button>
          </div>
        )}
        <table
          className="m-zoom-canvas border-collapse table-fixed text-xs"
          data-sheet={sheet ? 'true' : undefined}
          data-slots={layout.slots}
          data-wide={
            layout.vendor >= 295
              ? 'true'
              : layout.vendor >= 250
                ? 'compact'
                : undefined
          }
          data-compact={layout.compact ? 'true' : undefined}
          style={tableStyle}
        >
          {children}
        </table>
        {layout.choose && (addVendor || onChoose) && (
          <div className="cmp-add-slot no-print" style={{ marginLeft: layout.gap, width: Math.min(layout.vendor, layout.spare - layout.gap) }}>
            {addVendor ?? <button type="button" onClick={onChoose}><Plus size={16} />增加供应商</button>}
          </div>
        )}
      </div>
      {layout.overflow && (
        <HorizontalScroll
          target={target}
          width={layout.width}
          viewport={effectiveViewport}
          step={layout.step}
          count={count}
          slots={layout.slots}
        />
      )}
    </>
  );
}

function HorizontalScroll({
  target,
  width,
  viewport,
  step,
  count,
  slots,
}: {
  target: Target;
  width: number;
  viewport: number;
  step: number;
  count: number;
  slots: number;
}) {
  const [pos, setPos] = React.useState(0);
  const max = Math.max(0, width - viewport);

  React.useEffect(() => {
    const el = target.current;
    if (!el) return;
    const sync = () => setPos(Math.round(el.scrollLeft));
    sync();
    el.addEventListener('scroll', sync, { passive: true });
    return () => el.removeEventListener('scroll', sync);
  }, [target, max, step, slots]);

  const range = visibleVendorRange(pos, step, count, slots, max);

  function move(left: number) {
    const clamped = Math.max(0, Math.min(max, Math.round(left)));
    target.current?.scrollTo({ left: clamped });
    setPos(clamped);
  }

  function stepMove(delta: -1 | 1) {
    const currentLeft = target.current ? target.current.scrollLeft : pos;
    const next = stepVendorScroll(currentLeft, step, count, slots, delta, max);
    move(next.left);
  }

  const scrollPct = max > 0 ? Math.max(0, Math.min(100, (pos / max) * 100)) : 0;

  return (
    <div className="no-print cmp-hscroll flex shrink-0 items-center gap-2.5 px-3 py-1.5 pr-32 border-t border-slate-200 bg-slate-50/80 text-xs text-slate-600">
      <button
        type="button"
        className="min-h-7 shrink-0 rounded px-2 font-medium text-slate-700 hover:bg-slate-200/60 disabled:opacity-35 [@media(pointer:coarse)]:min-h-10"
        disabled={range.startIndex <= 0}
        onClick={() => stepMove(-1)}
      >
        ← 上一家
      </button>
      <span
        className="shrink-0 rounded bg-white border border-slate-200 px-2 py-0.5 font-medium text-slate-800 tabular-nums"
        aria-live="polite"
      >
        {range.label}
      </span>
      <button
        type="button"
        className="min-h-7 shrink-0 rounded px-2 font-medium text-slate-700 hover:bg-slate-200/60 disabled:opacity-35 [@media(pointer:coarse)]:min-h-10"
        disabled={range.end >= count}
        onClick={() => stepMove(1)}
      >
        下一家 →
      </button>
      <div
        className="cmp-hscroll-track-wrap min-w-0 flex-1"
        style={{ '--hscroll-pct': `${scrollPct}%` } as React.CSSProperties}
      >
        <input
          aria-label="横向拖动查看厂家"
          type="range"
          min={0}
          max={max}
          value={Math.min(pos, max)}
          onChange={(e) => move(Number(e.currentTarget.value))}
          className="cmp-hscroll-range w-full cursor-grab"
        />
      </div>
    </div>
  );
}
