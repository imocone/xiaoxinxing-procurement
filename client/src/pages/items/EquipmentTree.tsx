import React, { createContext, useContext, useState } from 'react';
import { ChevronDown, FileText } from 'lucide-react';
import type { TreeRowGeometry } from '@shared/equipment-tree';
import './equipment-tree.css';

// Keep native table semantics. The arrow is the keyboard control for the whole header.
export function equipmentRowProps(toggle?: () => void) {
  if (!toggle) return {};
  return {
    'data-foldable': true,
    onClick(event: React.MouseEvent<HTMLElement>) {
      const target = event.target;
      if (!(target instanceof Element) || !event.currentTarget.contains(target) || event.defaultPrevented) return;
      if (target.closest('button, a, input, textarea, select, label, [role="button"], [contenteditable], .eq-pick, summary, .eq-information')) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
      toggle();
    },
  };
}

export function EquipmentDisclosure({
  open,
  code,
  toggle,
  controls,
}: {
  open: boolean;
  code: string;
  toggle: () => void;
  controls: string;
}) {
  return (
    <button
      type="button"
      id={controls + '-trigger'}
      className="eq-fold no-print"
      aria-expanded={open}
      aria-label={(open ? '收起' : '展开') + '设备 ' + code}
      aria-controls={open ? controls : undefined}
      onClick={toggle}
    >
      <ChevronDown size={16} aria-hidden="true" />
    </button>
  );
}

type Branch = {
  code: string;
  controls: string;
  count: number;
  open: boolean;
  toggle?: () => void;
};
const RowContext = createContext<Branch | null>(null);
function useRow() {
  const branch = useContext(RowContext);
  if (!branch) throw Error('设备标题需要在设备行中使用');
  return branch;
}

// One expansion state for the header, technical sections, and child records.
// The secondary reading preference only hides text, never the dependent rows.
export function useEquipmentTree() {
  const [expanded, setExpanded] = useState(new Set<string>());
  const [compact, setCompact] = useState(new Set<string>());
  const open = (ids: Iterable<string>, text = true) => {
    const keys = [...ids];
    setExpanded((old) => new Set([...old, ...keys]));
    setCompact((old) => {
      const next = new Set(old);
      for (const id of keys)
        if (text) next.delete(id);
        else next.add(id);
      return next;
    });
  };
  const toggle = (id: string) => {
    if (!expanded.has(id)) {
      open([id]);
      return;
    }
    setExpanded((old) => {
      const next = new Set(old);
      next.delete(id);
      return next;
    });
  };
  const text = (id: string, show: boolean) =>
    setCompact((old) => {
      const next = new Set(old);
      if (show) next.delete(id);
      else next.add(id);
      return next;
    });
  const reset = (parents: string[] = []) => {
    setExpanded(new Set(parents));
    setCompact(new Set(parents));
  };
  return { expanded, compact, open, toggle, text, reset };
}

type RowProps = React.ComponentPropsWithRef<'tr'> &
  Branch & {
    geometry?: TreeRowGeometry;
    depth?: number;
    last?: boolean;
    continuations?: number[];
    /** 子行数量（仅指下方真实子 tr 行，不含内嵌在当前行里的厂家明细） */
    linkedRows?: number;
  };

export function EquipmentTreeRow({
  code,
  controls,
  count,
  open,
  toggle,
  geometry,
  depth = geometry?.depth ?? 0,
  last = geometry?.isLast ?? true,
  continuations = geometry?.continuations ?? [],
  linkedRows,
  className,
  children,
  ...props
}: RowProps) {
  const effectiveDepth = geometry?.depth ?? depth;
  const effectiveLast = geometry?.isLast ?? last;
  const effectiveContinuations = geometry?.continuations ?? continuations;
  const hasChildRows = (linkedRows ?? count) > 0;

  const ancestryImg =
    effectiveContinuations
      .map(() => 'linear-gradient(var(--m-rule),var(--m-rule))')
      .join(',') || 'none';
  const ancestryPos =
    effectiveContinuations
      .map((level) => 'calc(var(--tree-anchor) + ' + level + ' * var(--tree-step)) 0')
      .join(',') || '0 0';

  return (
    <RowContext.Provider value={{ code, controls, count, open, toggle }}>
      <tr
        {...props}
        {...equipmentRowProps(toggle)}
        className={'eq-line tree-row ' + (className ?? '')}
        style={
          {
            '--depth': effectiveDepth,
            '--ancestry-img': ancestryImg,
            '--ancestry-pos': ancestryPos,
          } as React.CSSProperties
        }
        data-level={effectiveDepth}
        data-child={effectiveDepth > 0}
        data-last={effectiveLast}
        data-linked={open && hasChildRows}
      >
        {children}
      </tr>
    </RowContext.Provider>
  );
}

export function EquipmentTitle({
  children,
  hint,
}: {
  children: React.ReactNode;
  hint?: string;
}) {
  const { code, controls, count, open, toggle } = useRow();
  return (
    <div className="eq-title">
      {children}
      {(count > 0 || toggle) && (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
          {count > 0 && (
            <small className="tree-count" title={hint}>
              含 {count} 项
            </small>
          )}
          {toggle && (
            <EquipmentDisclosure
              code={code}
              controls={controls}
              open={open}
              toggle={toggle}
            />
          )}
        </span>
      )}
    </div>
  );
}

/** 唯一资料分支容器（供设备清单、询价单、询价范围、报价单统一复用） */
export function EquipmentBranchList({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={className ? 'eq-requirements ' + className : 'eq-requirements'}>
      {children}
    </div>
  );
}

/** 唯一资料分支项（左侧圆角 L 型弯钩 + 统一宽度标签徽章 + 右侧内容区） */
export function EquipmentBranch({
  term,
  termSlot,
  children,
  expanded,
  group,
  className,
}: {
  term?: React.ReactNode;
  termSlot?: React.ReactNode;
  children: React.ReactNode;
  expanded?: boolean;
  group?: string;
  className?: string;
}) {
  return (
    <div
      className={className ? 'eq-section ' + className : 'eq-section'}
      data-expanded={expanded}
      data-group={group}
    >
      {termSlot ?? <span className="eq-term">{term}</span>}
      {children}
    </div>
  );
}

export function EquipmentDetails({
  children,
  compact = false,
  onText,
  actions,
  remarks,
  parts,
  issues = 0,
}: {
  children?: React.ReactNode;
  compact?: boolean;
  onText?: (show: boolean) => void;
  actions?: React.ReactNode;
  remarks?: React.ReactNode;
  /** 随本行展开且不受「收起资料」隐藏的子明细块（如报价单内的厂家分解/厂家配套） */
  parts?: React.ReactNode;
  issues?: number;
}) {
  const { code, controls, open, count } = useRow();
  if (!open) return null;
  const hasCopy = Boolean(remarks || children);
  return (
    <td
      className="eq-information"
      aria-label={'技术资料 ' + code}
      id={controls}
    >
      <div className="tree-body">
        {hasCopy && (
          <div hidden={compact} className="tree-copy">
            {remarks}
            {children}
          </div>
        )}
        {parts && <div className="tree-parts">{parts}</div>}
        {(actions || (onText && count > 0)) && (
          <div className="tree-actions no-print">
            {onText && count > 0 && (
              <button
                type="button"
                aria-expanded={!compact}
                onClick={() => onText(compact)}
              >
                <FileText size={14} aria-hidden="true" />
                {compact
                  ? '展开资料' + (issues ? ' · ' + issues + '项问题' : '')
                  : '收起资料，保留子项'}
              </button>
            )}
            {!compact && actions}
          </div>
        )}
      </div>
    </td>
  );
}
