import { FieldMark } from './QuoteChanges';
import React, {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {partChipClass} from './quote-origin';
import dayjs from 'dayjs';
import { logger } from '@lark-apaas/client-toolkit/logger';
import { Input } from '@client/src/components/ui/input';
import { extractApiErrorMessage } from '@client/src/utils/format';
import { ListPlus, Plus, ChevronDown, ChevronRight } from 'lucide-react';
import type { DocumentDto } from '@shared/api.interface';
import { ReviewCitation } from './ReviewCitation';
import { pinLabel } from './review-citations';
import type { ReviewField, ReviewPin, ReviewSuggestion, ReviewTask } from '@shared/review';
import { REVIEW_GROUP_LABELS, REVIEW_GROUP_ORDER } from '@shared/equipment-tree';
import { EquipmentBranch, EquipmentBranchList } from '../items/EquipmentTree';
import { suggestionHeading } from './review-contents';
import { suggestionSources } from './quote-presentation';
import { isInternalTask } from './review-tasks';
import {
  InlineAddDeviationForm,
  InlineTaskActionStrip,
  type InlineTaskPatch,
  type InlineVerifyPayload,
} from './InlineDeviationControls';
import './review-cards.css';

type FieldGroup = ReviewField['group'];
type HistoryEntry = NonNullable<ReviewField['history']>[number];

export interface ReviewQuoteColumn {
  key: string;
  title: string;
  fields: ReviewField[];
  fallbackRows?: Array<{ key: string; label: string; value: string | null }>;
}

interface ReviewViewProps {
  diff?: import('@shared/version-diff').VersionDiff | null;
  partsOnly?: boolean;
  quoteOnly?: boolean;
  quoteColumns?: ReviewQuoteColumn[];
  before?: React.ReactNode;
  issues?: React.ReactNode;
  lockVersion?: number;
  renderPartTask?: (field:ReviewField)=>React.ReactNode;
  lineId: string;
  fields: ReviewField[];
  fieldTasks?: ReviewTask[];
  suggestions: ReviewSuggestion[];
  converted: string[];
  docs: DocumentDto[];
  disabled: boolean;
  focus?: { fieldId: string; stamp: number };
  onView: (pin: ReviewPin) => void;
  onCreateInlineTask?: (field: ReviewField, input: InlineTaskPatch) => Promise<void>;
  onEditTask?: (task: ReviewTask, patch: InlineTaskPatch) => Promise<void>;
  onVerifyTask?: (task: ReviewTask, input: InlineVerifyPayload) => Promise<void>;
  onOpenExchange?: (eventId: string) => void;
  onFocusTask?: (taskId: string) => void;
}

interface ReviewActions {
  onPick: (
    initial: ReviewPin | undefined,
    accept: (pin: ReviewPin) => void,
  ) => void;
  onSave: (field: ReviewField, expectedLockVersion?:number) => Promise<void>;
  onTask: (field: ReviewField) => void;
  onConvert: (suggestion: ReviewSuggestion) => void;
  onDismiss: (suggestion: ReviewSuggestion) => void;
}

export type ReviewCardsProps = ReviewViewProps & (ReviewActions | {
  disabled: true;
  onPick?: never;
  onSave?: never;
  onTask?: never;
  onConvert?: never;
  onDismiss?: never;
});

const formatHistoryTime = (at: string): string => {
  if (!at) return '';
  const parsed = dayjs(at);
  return parsed.isValid() ? parsed.format('MM-DD HH:mm') : at;
};

const pinKey = (pin: ReviewPin, idx: number): string =>
  [
    pin.documentId,
    pin.page,
    pin.clause ?? '',
    pin.x ?? '',
    pin.y ?? '',
    idx,
  ].join(':');

export function ReviewCards(props: ReviewCardsProps) {
  const {
    lineId,
    fields,
    fieldTasks = [],
    suggestions,
    converted,
    docs,
    disabled,
    focus,
    onView,
    onPick,
    onSave,
    onTask,
    onConvert,
    onDismiss,
    onCreateInlineTask,
    onEditTask,
    onVerifyTask,
    onOpenExchange,
    onFocusTask,
  } = props;

  const [addingTaskFieldId, setAddingTaskFieldId] = useState<string | null>(null);
  const [expandedIssueIds, setExpandedIssueIds] = useState<Set<string>>(
    () => new Set(),
  );

  const editVersion = useRef<number | undefined>(undefined);
  const appendVersion = useRef<number | undefined>(undefined);
  const [editingFieldId, setEditingFieldId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState<string>('');
  const [editPin, setEditPin] = useState<ReviewPin | undefined>(undefined);
  const [editError, setEditError] = useState<string | null>(null);
  const [busyFieldId, setBusyFieldId] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<{
    fieldId: string;
    message: string;
  } | null>(null);
  const [historyOpenIds, setHistoryOpenIds] = useState<Set<string>>(
    () => new Set(),
  );

  const appendTrigger = useRef<HTMLButtonElement | null>(null);
  const [addingGroup, setAddingGroup] = useState<FieldGroup | null>(null);
  const [sharedCondition, setSharedCondition] = useState(false);
  const [appendLabel, setAppendLabel] = useState<string>('');
  const [appendValue, setAppendValue] = useState<string>('');
  const [appendPin, setAppendPin] = useState<ReviewPin | undefined>(undefined);
  const [appendSaving, setAppendSaving] = useState<boolean>(false);
  const [appendError, setAppendError] = useState<string | null>(null);

  const [litTarget, setLitTarget] = useState<{
    fieldId: string;
    stamp: number;
  } | null>(null);

  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const editInputRef = useRef<HTMLInputElement | null>(null);
  const appendLabelRef = useRef<HTMLInputElement | null>(null);
  const pendingScrollStamp = useRef<number | null>(null);

  const docsById: Map<string, DocumentDto> = useMemo(
    () => new Map(docs.map((doc: DocumentDto) => [doc.id, doc])),
    [docs],
  );

  const convertedSet: Set<string> = useMemo(
    () => new Set(converted),
    [converted],
  );

  const grouped = useMemo(() => {
    const line: ReviewField[] = [];
    const params: ReviewField[] = [];
    const aux: ReviewField[] = [];
    const supply: ReviewField[] = [];
    for (const field of fields) {
      if (field.group === 'line') line.push(field);
      else if (field.group === 'params') params.push(field);
      else if (field.group === 'aux') aux.push(field);
      else if (field.group === 'supply') supply.push(field);
    }
    return { line, params, aux, supply };
  }, [fields]);

  const [ignoredOpen, setIgnoredOpen] = useState(false);
  const ignored = suggestions.filter(item => item.dismissed);
  const pending = suggestions.filter(item => !item.dismissed && !convertedSet.has(item.id));
  const bases = pending.map((item) => item.basis).filter(Boolean);
  const commonBasis = bases.length > 1 && bases.every((basis) => basis === bases[0]) ? bases[0] : undefined;


  // Reset transient drafts when switching equipment lines.
  useEffect(() => {
    setIgnoredOpen(false);
    setEditingFieldId(null);
    setEditValue('');
    setEditPin(undefined);
    setEditError(null);
    setRestoreError(null);
    setAddingGroup(null);
    setAppendLabel('');
    setAppendValue('');
    setAppendPin(undefined);
    setAppendError(null);
    setAddingTaskFieldId(null);
    setExpandedIssueIds(new Set());
  }, [lineId]);

  // Exit edit/append mode if read-only (keep active save drafts intact).
  useEffect(() => {
    if (!disabled || busyFieldId !== null || appendSaving) return;
    setEditingFieldId(null);
    setEditPin(undefined);
    setEditError(null);
    setAddingGroup(null);
    setAppendError(null);
  }, [disabled, busyFieldId, appendSaving]);

  // Focus edit input when entering inline edit mode.
  useEffect(() => {
    if (!editingFieldId) return;
    const frame: number = requestAnimationFrame(() => {
      const input: HTMLInputElement | null = editInputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [editingFieldId]);

  // Focus first append input when opening "+ 补充".
  useEffect(() => {
    if (!addingGroup) return;
    const frame: number = requestAnimationFrame(() => {
      appendLabelRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [addingGroup]);

  // Handle jump-to-field focus highlight.
  const focusFieldId: string | undefined = focus?.fieldId;
  const focusStamp: number | undefined = focus?.stamp;
  const focusGroup = focusFieldId && fields.find((field) => field.id === focusFieldId)?.group;

  useEffect(() => {
    if (!focusFieldId || focusStamp === undefined) return;
    if (!focusGroup) return;
    pendingScrollStamp.current = focusStamp;
    setExpandedIssueIds((prev) => {
      if (prev.has(focusFieldId)) return prev;
      const next = new Set(prev);
      next.add(focusFieldId);
      return next;
    });
    setLitTarget(null);
    const frame: number = requestAnimationFrame(() => {
      setLitTarget({ fieldId: focusFieldId, stamp: focusStamp });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusFieldId, focusStamp, focusGroup]);

  useEffect(() => {
    if (!litTarget) return;
    if (pendingScrollStamp.current === litTarget.stamp) {
      const node: HTMLDivElement | undefined = rowRefs.current.get(
        litTarget.fieldId,
      );
      if (node) {
        pendingScrollStamp.current = null;
        node.scrollIntoView({ block: 'center' });
      }
    }
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      setLitTarget((prev) =>
        prev && prev.stamp === litTarget.stamp ? null : prev,
      );
    }, 3100);
    return () => clearTimeout(timer);
  }, [litTarget]);

  const setRowRef =
    (fieldId: string) =>
    (node: HTMLDivElement | null): void => {
      if (node) {
        rowRefs.current.set(fieldId, node);
      } else {
        rowRefs.current.delete(fieldId);
      }
    };

  const startEdit = (field: ReviewField): void => {
    if (disabled) return;
    editVersion.current=props.lockVersion;
    setEditingFieldId(field.id);
    setEditValue(field.value);
    setEditPin(undefined);
    setEditError(null);
  };

  const cancelEdit = (): void => {
    setEditingFieldId(null);
    setEditValue('');
    setEditPin(undefined);
    setEditError(null);
  };

  const handleSaveEdit = async (field: ReviewField): Promise<void> => {
    if (disabled || busyFieldId || !onSave) return;
    const nextValue: string = editValue.trim() || '未写明';
    if (nextValue === field.value && !editPin) {
      cancelEdit();
      return;
    }
    const nextField: ReviewField = {
      ...field,
      value: nextValue,
      pins: editPin ? [editPin] : field.pins,
    };
    setBusyFieldId(field.id);
    setEditError(null);
    try {
      await onSave(nextField,editVersion.current);
      cancelEdit();
    } catch (err: unknown) {
      logger.error('保存评审字段失败', err);
      setEditError(extractApiErrorMessage(err, '保存失败'));
    } finally {
      setBusyFieldId(null);
    }
  };

  const handleEditKeyDown = (
    e: KeyboardEvent<HTMLInputElement>,
    field: ReviewField,
  ): void => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleSaveEdit(field);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit();
    }
  };

  const handleRestore = async (
    field: ReviewField,
    targetIndex: number,
  ): Promise<void> => {
    if (disabled || busyFieldId || !onSave) return;
    const history: HistoryEntry[] = field.history ?? [];
    const target: HistoryEntry | undefined = history[targetIndex];
    if (!target) return;
    const nextField: ReviewField = {
      ...field,
      value: target.value.trim() || '未写明',
      pins: target.pins,
    };
    setBusyFieldId(field.id);
    setRestoreError(null);
    try {
      await onSave(nextField);
    } catch (err: unknown) {
      logger.error('恢复评审字段历史版本失败', err);
      setRestoreError({
        fieldId: field.id,
        message: extractApiErrorMessage(err, '恢复失败'),
      });
    } finally {
      setBusyFieldId(null);
    }
  };

  const toggleHistory = (fieldId: string): void => {
    setHistoryOpenIds((prev: Set<string>) => {
      const next = new Set(prev);
      if (!next.delete(fieldId)) next.add(fieldId);
      return next;
    });
  };

  const toggleIssueExpanded = (fieldId: string): void => {
    setExpandedIssueIds((prev: Set<string>) => {
      const next = new Set(prev);
      if (!next.delete(fieldId)) next.add(fieldId);
      return next;
    });
  };

  const startAppend = (group: FieldGroup, button: HTMLButtonElement): void => {
    if (disabled || appendSaving) return;
    if (addingGroup && (appendLabel || appendValue || appendPin || group === addingGroup)) {
      if (group !== addingGroup) setAppendError('请先保存或取消正在补充的内容');
      appendLabelRef.current?.focus();
      return;
    }
    appendTrigger.current = button;
    setSharedCondition(false);
    setAppendLabel('');
    setAppendValue('');
    setAppendPin(undefined);
    setAppendError(null);
    appendVersion.current=props.lockVersion;
    setAddingGroup(group);
  };

  const cancelAppend = (): void => {
    const trigger = appendTrigger.current;
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
    setAddingGroup(null);
    setAppendLabel('');
    setAppendValue('');
    setAppendPin(undefined);
    setAppendError(null);
  };

  const handleSubmitAppend = async (
    e: FormEvent<HTMLFormElement>,
    group: FieldGroup,
  ): Promise<void> => {
    e.preventDefault();
    if (disabled || appendSaving || !onSave) return;
    const labelText: string = appendLabel.trim();
    const valueText: string = appendValue.trim();
    if (!labelText || !valueText) return;
    const newField: ReviewField = {
      id: crypto.randomUUID(),
      lineId: group === 'line' && sharedCondition ? '' : lineId,
      group,
      label: labelText,
      value: valueText,
      pins: appendPin ? [appendPin] : [],
      custom: true,
    };
    setAppendSaving(true);
    setAppendError(null);
    try {
      await onSave(newField,appendVersion.current);
      cancelAppend();
    } catch (err: unknown) {
      logger.error('补充评审字段失败', err);
      setAppendError(extractApiErrorMessage(err, '补充失败'));
    } finally {
      setAppendSaving(false);
    }
  };

  const renderAppendForm = (group: FieldGroup): React.ReactNode => {
    if ((disabled && !appendSaving) || addingGroup !== group) return null;
    return (
      <form
        className="rc-append"
        onKeyDown={e => {
          if (e.key === 'Escape' && !appendSaving && !e.nativeEvent.isComposing) {
            e.stopPropagation();
            cancelAppend();
          }
        }}
        onSubmit={(e: FormEvent<HTMLFormElement>) =>
          void handleSubmitAppend(e, group)
        }
      >
        {group === 'line' && <label className="rc-append-hint inline-flex items-center gap-2">
          <input type="checkbox" checked={sharedCondition} disabled={appendSaving}
            onChange={e=>setSharedCondition(e.target.checked)}/>
          整线共用 <span className="rc-muted">{sharedCondition?'适用于本版全部设备':'未勾选时只补这台设备'}</span>
        </label>}
        <Input
          ref={appendLabelRef}
          name="label"
          className="rc-append-input"
          placeholder="名称"
          aria-label="补充字段名称"
          value={appendLabel}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
            setAppendLabel(e.target.value)
          }
          disabled={appendSaving}
          required
        />
        <Input
          name="value"
          className="rc-append-input rc-append-input-value"
          placeholder="摘录内容"
          aria-label="补充字段摘录内容"
          value={appendValue}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
            setAppendValue(e.target.value)
          }
          disabled={appendSaving}
          required
        />
        <button
          type="button"
          className={appendPin ? 'review-citation' : 'rc-btn-subtle'}
          disabled={appendSaving}
          onClick={() =>
            onPick?.(appendPin, (pin: ReviewPin) => setAppendPin(pin))
          }
        >
          {appendPin ? pinLabel(appendPin, docsById.get(appendPin.documentId)) : '选出处'}
        </button>
        {appendPin && (
          <button
            type="button"
            className="rc-link-action"
            disabled={appendSaving}
            onClick={() => setAppendPin(undefined)}
          >
            清除
          </button>
        )}
        <button
          type="submit"
          className="rc-btn-primary"
          disabled={appendSaving || !appendLabel.trim() || !appendValue.trim()}
        >
          {appendSaving ? '保存中…' : '保存'}
        </button>
        <button
          type="button"
          className="rc-link-action"
          disabled={appendSaving}
          onClick={cancelAppend}
        >
          取消
        </button>
        {appendError && <span className="rc-inline-error">{appendError}</span>}
      </form>
    );
  };

  const renderFieldRow = (
    field: ReviewField,
  ): React.ReactNode => {
    const isBusy: boolean = busyFieldId === field.id;
    const isEditing: boolean =
      (!disabled || isBusy) && editingFieldId === field.id;
    const history: HistoryEntry[] = field.history ?? [];
    const latestHistory: HistoryEntry | undefined =
      history.length > 0 ? history[history.length - 1] : undefined;
    const reclassified = field.quoteSection && latestHistory && latestHistory.value === field.value &&
      JSON.stringify(latestHistory.pins) === JSON.stringify(field.pins);
    const isHistoryOpen: boolean = historyOpenIds.has(field.id);
    const isLit: boolean = litTarget?.fieldId === field.id;

    const lastPin = field.pins.at(-1);
    const detailKind = field.group === 'supply' && field.label.match(/^(厂家分解|厂家配套) · (.+)$/);
    const displayValue=props.partsOnly && commonNote ? field.value.slice(0,-commonNote.length) : field.value;
    const isBlank = !displayValue?.trim() || displayValue.trim()==='未写明';
    const boundTasks = fieldTasks.filter((t) => t.context?.fieldId === field.id);
    const activeBoundTasks = boundTasks.filter((t) => t.status !== 'accepted_deviation');
    const rowTone: 'danger' | 'pending' | 'internal' | 'accepted' | undefined =
      activeBoundTasks.length > 0
        ? activeBoundTasks.some((t) => !isInternalTask(t) && t.context?.kind === 'deviation')
          ? 'danger'
          : activeBoundTasks.some((t) => !isInternalTask(t))
            ? 'pending'
            : 'internal'
        : boundTasks.length > 0
          ? 'accepted'
          : undefined;
    const rowToneTag =
      rowTone === 'danger'
        ? '偏差'
        : rowTone === 'pending'
          ? '待澄清'
          : rowTone === 'internal'
            ? activeBoundTasks.every((t) => t.scopeKind === 'design_institute')
              ? '设计院'
              : '内部'
            : rowTone === 'accepted'
              ? '已接受'
              : null;
    const isAddingDeviation = !disabled && addingTaskFieldId === field.id;
    const hasBoundIssues = boundTasks.length > 0;
    const isIssueExpanded = hasBoundIssues && expandedIssueIds.has(field.id);
    const firstIssuePreview =
      boundTasks[0]?.context?.title?.trim() || boundTasks[0]?.question?.trim() || '';
    const issueToggleTitle = isIssueExpanded
      ? '点击收起偏差详情'
      : firstIssuePreview
        ? `${firstIssuePreview}（点击展开详情与办理）`
        : '点击展开偏差详情与办理';
    const label = <span className="rc-field-label">
      <span className="rc-field-label-name">
        {detailKind ? <>
          {detailKind[2]}{' '}
          {(!sameKind || detailKind[1]==='厂家配套') &&
            <span className={partChipClass(detailKind[1] === '厂家配套'?'accessory':'split')}>{detailKind[1]}</span>}
        </> : <>{field.label}{field.group==='line' && !field.lineId && !field.quoteSection && grouped.line.some(f=>f.lineId) && <small> · 整线</small>}</>}
      </span>
      <FieldMark field={field} change={props.diff?.fieldDiffsById[field.id]} />
      {rowToneTag && (
        <button
          type="button"
          className="rc-issue-toggle"
          data-tone={rowTone}
          aria-expanded={isIssueExpanded}
          aria-label={`${field.label}${rowToneTag}，${isIssueExpanded ? '收起' : '展开'}详情`}
          title={issueToggleTitle}
          onClick={(e) => {
            e.stopPropagation();
            toggleIssueExpanded(field.id);
          }}
        >
          <span className="rc-row-tone-tag" data-tone={rowTone}>
            {rowToneTag}
            {boundTasks.length > 1 ? ` ${boundTasks.length}` : ''}
          </span>
          <span className="rc-issue-chevron" aria-hidden="true">
            <ChevronDown size={15} />
          </span>
        </button>
      )}
    </span>;
    const valueArea: React.ReactNode = isEditing ? (
      <div className="rc-inline-editor">
        <Input
          ref={editInputRef}
          className="rc-inline-input"
          value={editValue}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
            setEditValue(e.target.value)
          }
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>) =>
            handleEditKeyDown(e, field)
          }
          placeholder="输入修订后的条款摘录（留空表示未写明）"
          aria-label={`编辑${field.label}`}
          disabled={isBusy}
        />
        <div className="rc-inline-editor-actions">
          {editPin ? (
            <>
              <button
                type="button"
                className="review-citation"
                disabled={isBusy}
                title="点击重选修订依据"
                onClick={() =>
                  onPick?.(editPin, (pin: ReviewPin) => setEditPin(pin))
                }
              >
                更新依据 · {pinLabel(editPin, docsById.get(editPin.documentId))}
              </button>
              <button
                type="button"
                className="rc-link-action"
                disabled={isBusy}
                onClick={() => setEditPin(undefined)}
              >
                清除依据
              </button>
            </>
          ) : (
            <button
              type="button"
              className="rc-btn-xs-ghost"
              disabled={isBusy}
              onClick={() =>
                onPick?.(field.pins[0], (pin: ReviewPin) => setEditPin(pin))
              }
            >
              选修订依据
            </button>
          )}
          <button
            type="button"
            className="rc-btn-xs-primary"
            disabled={isBusy}
            onClick={() => void handleSaveEdit(field)}
          >
            {isBusy ? '保存中…' : '保存'}
          </button>
          <button
            type="button"
            className="rc-btn-xs-ghost"
            disabled={isBusy}
            onClick={cancelEdit}
          >
            取消
          </button>
        </div>
        {editError && <div className="rc-inline-error">{editError}</div>}
      </div>
    ) : (
      <>
        <div className="rc-field-value-line">
          {disabled ? (
            <span
              className={
                isBlank ? 'rc-value-text is-empty' : 'rc-value-text'
              }
            >
              {isBlank ? '未写明' : displayValue}
            </span>
          ) : (
            <span
              role="button"
              tabIndex={0}
              className={isBlank ? 'rc-value-btn is-empty' : 'rc-value-btn'}
              title="点击修改摘录"
              onClick={e => {
                const selection = window.getSelection();
                if (selection && !selection.isCollapsed && selection.containsNode(e.currentTarget, true)) return;
                startEdit(field);
              }}
              onKeyDown={e => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                e.stopPropagation();
                startEdit(field);
              }}
            >
              {isBlank ? '未写明' : displayValue}
            </span>
          )}
          {field.pins.slice(0, -1).map((pin, index) => (
            <ReviewCitation key={pinKey(pin, index)} pin={pin} label={field.label}
              doc={docsById.get(pin.documentId)} onView={onView} />
          ))}
          <span className="rc-tail">
            {lastPin && <ReviewCitation pin={lastPin} label={field.label}
              doc={docsById.get(lastPin.documentId)} onView={onView} />}
            {!disabled && !isAddingDeviation && (
              onCreateInlineTask ? (
                <button
                  type="button"
                  className="rc-dev-trigger no-print"
                  aria-label={'将' + field.label + '转为偏差'}
                  title={activeBoundTasks.length > 0 ? '再追记一条偏差或待核事项' : '标记为偏差或待核事项'}
                  onClick={() => setAddingTaskFieldId(field.id)}
                >
                  {activeBoundTasks.length > 0 ? '+ 追记' : '+ 转偏差'}
                </button>
              ) : (
                <button type="button" className="rc-icon rc-make no-print"
                  aria-label={'从' + field.label + '记待办'} title="记待办" onClick={() => onTask(field)}>
                  <ListPlus size={16} aria-hidden="true" />
                </button>
              )
            )}
          </span>
        </div>

        {latestHistory ? (
          <div className="rc-edited-meta">
            {!reclassified && <span>● 已手工修订</span>}
            {field.custom && <span className="rc-custom-badge">手工补充</span>}
            {!reclassified && <span className="rc-edited-origin">
              原摘录：{latestHistory.value || '空'}
            </span>}
            <button
              type="button"
              className="rc-link-action"
              aria-expanded={isHistoryOpen}
              onClick={() => toggleHistory(field.id)}
            >
              历史 ({history.length})
            </button>
            {!disabled && !reclassified && (
              <button
                type="button"
                className="rc-link-action"
                disabled={isBusy}
                onClick={() => void handleRestore(field, history.length - 1)}
              >
                还原
              </button>
            )}
          </div>
        ) : field.custom ? (
          <div className="rc-edited-meta">
            <span className="rc-custom-badge">手工补充</span>
          </div>
        ) : null}

        {restoreError && restoreError.fieldId === field.id && (
          <div className="rc-inline-error">{restoreError.message}</div>
        )}

        {isHistoryOpen && history.length > 0 && (
          <div className="rc-history-list">
            {[...history]
              .map((entry: HistoryEntry, idx: number) => ({ entry, idx }))
              .reverse()
              .map(({ entry, idx }: { entry: HistoryEntry; idx: number }) => {
                const timeText: string = formatHistoryTime(entry.at);
                return (
                  <div key={`${entry.at}-${idx}`} className="rc-history-item">
                    <div className="rc-history-val">
                      {entry.value || '（空）'}
                    </div>
                    <div className="rc-history-foot">
                      <div className="rc-history-meta">
                        {entry.pins.map((pin: ReviewPin, pinIdx: number) => (
                          <ReviewCitation key={pinKey(pin, pinIdx)} pin={pin} label={field.label}
                            doc={docsById.get(pin.documentId)} onView={onView} />
                        ))}
                        {timeText && <span>{timeText}</span>}
                        {entry.by && <span>{entry.by}</span>}
                      </div>
                      {!disabled && (
                        <button
                          type="button"
                          className="rc-link-action"
                          disabled={isBusy}
                          onClick={() => void handleRestore(field, idx)}
                        >
                          恢复此版
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        )}
      </>
    );

    return (
      <div
        key={field.id}
        ref={setRowRef(field.id)}
        className={`rc-field-row${isLit ? ' is-lit' : ''}${rowTone ? ' has-inline-issue' : ''}`}
        tabIndex={-1}
        data-row={field.id}
        data-editing={isEditing}
        data-tone={rowTone}
        data-issue-open={hasBoundIssues ? (isIssueExpanded ? 'true' : 'false') : undefined}
        onClick={
          hasBoundIssues && !isEditing
            ? (e) => {
                const target = e.target as HTMLElement | null;
                if (
                  target?.closest(
                    'button, a, input, textarea, select, label, .rc-value-btn, .rc-dev-attached, .rc-dev-inline-box',
                  )
                ) {
                  return;
                }
                const selection = window.getSelection();
                if (selection && !selection.isCollapsed) return;
                toggleIssueExpanded(field.id);
              }
            : undefined
        }
      >
        {label}
        <div className="rc-field-main">
          {valueArea}
          {isIssueExpanded &&
            boundTasks.map((task) => (
              <InlineTaskActionStrip
                key={task.id}
                task={task}
                disabled={disabled}
                docs={docs}
                onView={onView}
                onEdit={onEditTask}
                onVerify={onVerifyTask}
                onOpenExchange={onOpenExchange}
                onInspect={onFocusTask}
              />
            ))}
          {isAddingDeviation && onCreateInlineTask && (
            <InlineAddDeviationForm
              fieldLabel={field.label}
              busy={disabled}
              onSubmit={(patch) => onCreateInlineTask(field, patch)}
              onCancel={() => setAddingTaskFieldId(null)}
            />
          )}
          {props.partsOnly && props.renderPartTask?.(field)}
        </div>
      </div>
    );
  };

  const partFields = grouped.supply.filter(field=>/^(厂家分解|厂家配套) · /.test(field.label));
  const firstKind=partFields[0]?.label.split(' · ')[0];
  const sameKind=partFields.every(f=>f.label.startsWith(firstKind+' · '));
  // Show a shared, verbatim inclusion note once. Editing still uses each complete field.
  const note=partFields[0]?.value?.match(/，已含在[^，。]+内$/)?.[0];
  const commonNote=note && partFields.every(f=>f.value?.endsWith(note)) ? note : '';
  const fieldGroup = (group: FieldGroup, label: string) => {
    const related = group === 'line' && grouped.params.find(f =>
      /^(?:适用|使用|运行)?工况$/.test(f.label.trim()) && f.value?.trim() && f.value.trim() !== '未写明');
    const entries = group==='supply' ? grouped.supply.filter(field=>!partFields.includes(field)) : grouped[group];
    const belongs=(s:ReviewSuggestion)=>(fields.find(f=>f.id===s.fieldId)?.group??'params')===group;
    const notes=pending.filter(belongs);
    const past=ignored.filter(belongs);
    if (!entries.length && !notes.length && !past.length && group === 'line' && disabled && addingGroup !== group) return null;
    return (
      <EquipmentBranch
        key={group}
        group={group}
        termSlot={
          <div className="rc-group-label">
            <span className="eq-term">{label}</span>
            {!disabled && (
              <button className="rc-icon rc-plus no-print" type="button"
                title={'补充' + label}
                aria-label={'补充' + label} aria-expanded={addingGroup === group}
                disabled={appendSaving} onClick={e => startAppend(group, e.currentTarget)}>
                <Plus size={15} aria-hidden="true" />
              </button>
            )}
            {group === 'line' && entries.length > 0 && entries.every(f=>!f.lineId) && <small>整线共用</small>}
          </div>
        }
      >
        <div className="rc-details">
          <div className="rc-field-grid">
            {entries.length ? entries.map(renderFieldRow) : addingGroup !== group && (
              related ? <span className="rc-muted">见参数中的「{related.label}」</span> :
              group==='supply' && partFields.length ? <span className="rc-muted">见设备下的厂家明细</span> :
              <span className="is-empty">未写明</span>
            )}
          </div>
          {renderAppendForm(group)}
          {commonBasis && notes.some(item=>item.basis) && <div className="rc-field-row rc-basis">
            <span className="rc-field-label">共同依据</span>
            <div className="rc-muted">{commonBasis}</div>
          </div>}
          {notes.map(renderSuggestion)}
          {past.length>0 && <div className="rc-ignored">
            <button className="rc-link-action inline-flex items-center gap-1" type="button"
              aria-expanded={ignoredOpen} onClick={()=>setIgnoredOpen(v=>!v)}>
              {ignoredOpen ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}已忽略 {past.length} 条
            </button>
            {ignoredOpen && past.map(renderSuggestion)}
          </div>}
        </div>
      </EquipmentBranch>
    );
  };

  const renderSuggestion = (item: ReviewSuggestion) => {
    const isConverted = convertedSet.has(item.id);
    const isDismissed = !!item.dismissed;
    const { label, heading } = suggestionHeading(item, fields, suggestions.indexOf(item) + 1);
    const pins = suggestionSources(item);
    return (
      <div key={item.id} className={'rc-field-row rc-suggest-item' + (isDismissed ? ' is-dismissed' : '')}>
        <span className="rc-field-label">{label}</span>
        <div className="rc-field-main">
          {heading && <strong className="rc-suggest-summary">{heading}</strong>}
          {item.basis && (isDismissed || !commonBasis) && <div className="rc-muted">{item.basis}</div>}
          <span className="rc-suggest-text">{item.text}</span>
          {pins.slice(0, -1).map((pin, index) => (
            <ReviewCitation key={pinKey(pin, index)} pin={pin} label="核实"
              doc={docsById.get(pin.documentId)} onView={onView} />
          ))}
          <span className="rc-tail">
            {pins.slice(-1).map(pin => <ReviewCitation key={pinKey(pin, pins.length - 1)}
              pin={pin} label="核实" doc={docsById.get(pin.documentId)} onView={onView} />)}
            <span className="rc-suggest-actions">
              {isDismissed ? (
                disabled ? (
                  <span className="rc-muted">已忽略</span>
                ) : (
                  <button
                    type="button"
                    className="rc-link-action"
                    onClick={() => onDismiss(item)}
                  >
                    撤销忽略
                  </button>
                )
              ) : isConverted ? (
                <span className="rc-adopted-pill">✓ 已转待办</span>
              ) : !disabled ? (
                <>
                  <button
                    type="button"
                    className="rc-icon rc-make" aria-label="从核实建议记待办" title="记待办"
                    onClick={() => onConvert(item)}
                  >
                    <ListPlus size={16} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="rc-link-action"
                    onClick={() => { setIgnoredOpen(false); onDismiss(item); }}
                  >
                    忽略
                  </button>
                </>
              ) : null}
            </span>
          </span>
        </div>
      </div>
    );
  };

  if (props.quoteOnly) {
    if (props.quoteColumns) {
      const activeColumns = props.quoteColumns.filter(
        (col) => col.fields.length > 0 || (col.fallbackRows?.length ?? 0) > 0,
      );
      if (!activeColumns.length) return null;
      return (
        <div className="rc-root quote-extracts">
          <div
            className="rc-quote-columns"
            data-cols={activeColumns.length === 1 ? '1' : '2'}
          >
            {activeColumns.map((col) => (
              <section key={col.key} className="rc-quote-col">
                <h4 className="rc-quote-col-title">{col.title}</h4>
                <div className="rc-field-grid">
                  {col.fields.map(renderFieldRow)}
                  {col.fallbackRows?.map((row) => (
                    <div key={row.key} className="rc-field-row rc-fallback-row">
                      <span className="rc-field-label">
                        <span className="rc-field-label-name">{row.label}</span>
                        <FieldMark change={props.diff?.commercialDiffs.find(f => f.legacyKey === row.key || f.key === row.key)} />
                      </span>
                      <div className="rc-field-main">
                        <div className="rc-field-value-line">
                          <span
                            className={
                              row.value
                                ? 'rc-value-text'
                                : 'rc-value-text is-empty'
                            }
                          >
                            {row.value || '未注明'}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      );
    }
    return (
      <div className="rc-root quote-extracts">
        <div className="rc-field-grid">{fields.map(renderFieldRow)}</div>
      </div>
    );
  }
  if(props.partsOnly) return <details open className="rc-root rc-parts" data-group="supply">
    <summary className="eq-part-title">{sameKind?<span className={partChipClass(firstKind==='厂家配套'?'accessory':'split')}>{firstKind}</span>:'厂家明细'} {partFields.length} 项{commonNote && ' · '+commonNote.slice(1)+'，不重复计价'}</summary>
    <div className="rc-field-grid">{partFields.map(renderFieldRow)}</div>
  </details>;
  return (
    <div className="rc-root" data-readonly={disabled}>
      <EquipmentBranchList>
        {props.before}
        {REVIEW_GROUP_ORDER.map((group) => fieldGroup(group, REVIEW_GROUP_LABELS[group]))}
        {props.issues && (
          <EquipmentBranch
            group="verify"
            termSlot={<div className="rc-group-label"><span className="eq-term">核实</span></div>}
          >
            <div className="rc-details">{props.issues}</div>
          </EquipmentBranch>
        )}
      </EquipmentBranchList>
    </div>
  );
}
