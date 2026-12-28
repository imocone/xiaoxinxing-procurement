import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ReviewTask } from '@shared/review';
import type { useAgreement } from './useAgreement';
import {
  getTaskLegacySource,
  getTaskPins,
  isInternalTask,
  taskIssueText,
} from './review-tasks';
import { ReviewCitation } from './ReviewCitation';
import { InlineTaskActionStrip } from './InlineDeviationControls';
import './review-cards.css';

type Desk = ReturnType<typeof useAgreement>;

/**
 * 统一偏差/待澄清条展示（用于尚未挂钩到具体参数行的整单/设备补充事项）。
 * 与 ReviewCards 参数原位偏差严格共用同一套样式与交互：
 * 默认无框无底色仅文字语义变色 + 标签与独立展开箭头；点击或定位跳转自动展开开放式 2px 结构线渐隐微底卡片。
 */
export function EquipmentIssues({ tasks, desk }: { tasks: ReviewTask[]; desk: Desk }) {
  const unique = [...new Map(tasks.map((t) => [t.id, t])).values()];
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [litTaskId, setLitTaskId] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const focusTaskId = desk.focus?.taskId;
  const focusStamp = desk.focus?.stamp;
  const hasFocusTask = Boolean(focusTaskId && unique.some((t) => t.id === focusTaskId));

  useEffect(() => {
    if (!hasFocusTask || !focusTaskId || focusStamp === undefined) return;
    setExpandedIds((prev) => {
      if (prev.has(focusTaskId)) return prev;
      const next = new Set(prev);
      next.add(focusTaskId);
      return next;
    });
    setLitTaskId(focusTaskId);
    const frame = requestAnimationFrame(() => {
      rowRefs.current.get(focusTaskId)?.scrollIntoView({ block: 'center' });
    });
    const timer = window.setTimeout(() => {
      setLitTaskId((cur) => (cur === focusTaskId ? null : cur));
    }, 3100);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [hasFocusTask, focusTaskId, focusStamp]);

  if (!unique.length) return null;

  const docMap = new Map(desk.docs.map((d) => [d.id, d]));
  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const hasDeviation = unique.some(
    (t) => !isInternalTask(t) && t.context?.kind === 'deviation',
  );
  const hasExternal = unique.some((t) => !isInternalTask(t));
  const groupTone = hasDeviation ? 'danger' : hasExternal ? 'pending' : 'internal';

  return (
    <div
      className="rc-root rc-unlinked-issues"
      data-tone={groupTone}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="rc-field-grid">
        {unique.map((task) => {
          const internal = isInternalTask(task);
          const kind = internal ? 'internal' : (task.context?.kind ?? 'clarify');
          const rowTone: 'danger' | 'pending' | 'internal' =
            kind === 'deviation' ? 'danger' : kind === 'internal' ? 'internal' : 'pending';
          const tagLabel =
            kind === 'deviation'
              ? '偏差'
              : task.scopeKind === 'design_institute'
                ? '设计院'
                : kind === 'internal'
                  ? '内部'
                  : '待澄清';
          const reason = taskIssueText(task);
          const pins = getTaskPins(task, docMap);
          const legacySource = pins.length === 0 ? getTaskLegacySource(task, docMap) : null;
          const isOpen = expandedIds.has(task.id);
          const isLit = litTaskId === task.id;

          return (
            <div
              key={task.id}
              ref={(node) => {
                if (node) rowRefs.current.set(task.id, node);
                else rowRefs.current.delete(task.id);
              }}
              data-issue={task.id}
              data-kind={kind}
              data-tone={rowTone}
              data-issue-open={isOpen ? 'true' : 'false'}
              className={`rc-field-row has-inline-issue${isLit ? ' is-lit' : ''}`}
              onClick={(e) => {
                const target = e.target as HTMLElement | null;
                if (
                  target?.closest(
                    'button, a, input, textarea, select, label, .rc-dev-attached, .rc-dev-inline-box',
                  )
                ) {
                  return;
                }
                const selection = window.getSelection();
                if (selection && !selection.isCollapsed) return;
                toggleExpanded(task.id);
              }}
            >
              <span className="rc-field-label">
                <button
                  type="button"
                  className="rc-issue-toggle"
                  aria-expanded={isOpen}
                  title={isOpen ? '收起详情与处理' : '点击展开说明与处理'}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleExpanded(task.id);
                  }}
                >
                  <span className="rc-row-tone-tag" data-tone={rowTone}>
                    {tagLabel}
                  </span>
                  <span className="rc-issue-chevron" aria-hidden="true">
                    <ChevronDown size={15} />
                  </span>
                </button>
              </span>
              <div className="rc-field-main">
                <div className="rc-field-value-line">
                  <span className="rc-value-text">{reason}</span>
                  {pins.map((p, pinIdx) => (
                    <ReviewCitation
                      key={`${p.documentId}:${p.page}:${p.clause ?? ''}:${pinIdx}`}
                      pin={p}
                      label={tagLabel}
                      doc={docMap.get(p.documentId)}
                      onView={desk.onView}
                    />
                  ))}
                  {legacySource && (
                    <span className="rc-dev-legacy-src">{legacySource.label}</span>
                  )}
                </div>
                {isOpen && (
                  <InlineTaskActionStrip
                    task={task}
                    disabled={desk.disabled}
                    hideTitle
                    docs={desk.docs}
                    onView={desk.onView}
                    onEdit={desk.editTask}
                    onVerify={desk.verifyTaskInline}
                    onOpenExchange={desk.onSelectEvent}
                    onInspect={(taskId) => desk.focusTask(taskId, 'inspect')}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
