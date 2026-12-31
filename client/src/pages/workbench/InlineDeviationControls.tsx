import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  HelpCircle,
  Info,
  Lock,
  Paperclip,
} from 'lucide-react';
import type { DocumentDto } from '@shared/api.interface';
import type { ReviewPin, ReviewTask } from '@shared/review';
import { ReviewCitation } from './ReviewCitation';
import {
  findTaskOutboundCorrespondenceId,
  getTaskLegacySource,
  getTaskPins,
  isInternalTask,
  taskInlineDetails,
  taskIssueText,
} from './review-tasks';

export type InlineKindChoice =
  | 'deviation'
  | 'clarify'
  | 'design_institute'
  | 'internal_decision';

export interface InlineTaskPatch {
  question: string;
  scopeKind: 'supplier' | 'design_institute' | 'internal_decision';
  kind: 'deviation' | 'clarify' | 'internal';
}

export interface InlineVerifyPayload {
  decision: 'satisfied' | 'accepted' | 'mistake';
  summary: string;
  channel?: 'phone' | 'wechat' | 'letter';
  files?: File[];
}

const CHOICE_META: Array<{
  id: InlineKindChoice;
  label: string;
  tone: 'danger' | 'pending' | 'internal';
}> = [
  { id: 'deviation', label: '偏差', tone: 'danger' },
  { id: 'clarify', label: '待澄清', tone: 'pending' },
  { id: 'design_institute', label: '设计院核实', tone: 'internal' },
  { id: 'internal_decision', label: '内部决策', tone: 'internal' },
];

export function choiceToPatch(choice: InlineKindChoice, question: string): InlineTaskPatch {
  if (choice === 'design_institute' || choice === 'internal_decision') {
    return { question, scopeKind: choice, kind: 'internal' };
  }
  return { question, scopeKind: 'supplier', kind: choice };
}

export function taskToChoice(task: ReviewTask): InlineKindChoice {
  if (task.scopeKind === 'design_institute') return 'design_institute';
  if (task.scopeKind === 'internal_decision' || isInternalTask(task)) return 'internal_decision';
  return task.context?.kind === 'deviation' ? 'deviation' : 'clarify';
}

export function InlineAddDeviationForm({
  fieldLabel,
  busy,
  onSubmit,
  onCancel,
}: {
  fieldLabel: string;
  busy?: boolean;
  onSubmit: (patch: InlineTaskPatch) => Promise<void>;
  onCancel: () => void;
}) {
  const [choice, setChoice] = useState<InlineKindChoice>('deviation');
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const handleSave = async () => {
    const q = text.trim();
    if (!q) {
      setErr('请写一句具体偏差或疑问原因');
      inputRef.current?.focus();
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      await onSubmit(choiceToPatch(choice, q));
      onCancel();
    } catch {
      setSaving(false);
    }
  };

  return (
    <div
      className="rc-dev-inline-box no-print"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="rc-dev-pills" role="radiogroup" aria-label="选择问题性质">
        {CHOICE_META.map((opt) => (
          <button
            key={opt.id}
            type="button"
            role="radio"
            aria-checked={choice === opt.id}
            data-tone={opt.tone}
            data-active={choice === opt.id ? 'true' : undefined}
            className="rc-dev-pill"
            disabled={saving || busy}
            onClick={() => setChoice(opt.id)}
          >
            {opt.label}
          </button>
        ))}
      </div>
      <div className="rc-dev-input-row">
        <input
          ref={inputRef}
          type="text"
          className="rc-inline-input"
          placeholder={`说明「${fieldLabel}」哪里不符或需要核实（回车确认）`}
          value={text}
          disabled={saving || busy}
          onChange={(e) => {
            setText(e.target.value);
            if (err) setErr(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleSave();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onCancel();
            }
          }}
        />
        <button
          type="button"
          className="rc-btn-xs-primary"
          disabled={saving || busy || !text.trim()}
          onClick={() => void handleSave()}
        >
          {saving ? '保存中…' : '确认转偏差'}
        </button>
        <button
          type="button"
          className="rc-btn-xs-ghost"
          disabled={saving}
          onClick={onCancel}
        >
          取消
        </button>
      </div>
      {err && <div className="rc-inline-error">{err}</div>}
    </div>
  );
}

export function InlineTaskActionStrip({
  task,
  disabled,
  hideTitle = false,
  docs,
  onView,
  onEdit,
  onVerify,
  onOpenExchange,
  onInspect,
}: {
  task: ReviewTask;
  disabled?: boolean;
  hideTitle?: boolean;
  docs?: DocumentDto[];
  onView?: (pin: ReviewPin) => void;
  onEdit?: (task: ReviewTask, patch: InlineTaskPatch) => Promise<void>;
  onVerify?: (task: ReviewTask, input: InlineVerifyPayload) => Promise<void>;
  onOpenExchange?: (eventId: string) => void;
  onInspect?: (taskId: string) => void;
}) {
  const [mode, setMode] = useState<'idle' | 'edit' | 'verify'>('idle');
  const [choice, setChoice] = useState<InlineKindChoice>(() => taskToChoice(task));
  const [editText, setEditText] = useState(task.question ?? '');
  const [verifyNote, setVerifyNote] = useState('');
  const [acceptDiff, setAcceptDiff] = useState(false);
  const [verifyFiles, setVerifyFiles] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (mode !== 'idle') {
      const t = requestAnimationFrame(() => inputRef.current?.focus());
      return () => cancelAnimationFrame(t);
    }
    return undefined;
  }, [mode]);

  const isLocked = task.status === 'sent';
  const isAccepted = task.status === 'accepted_deviation';
  const canEdit = !disabled && task.status === 'open' && Boolean(onEdit);
  const canVerify =
    !disabled &&
    (task.status === 'open' || task.status === 'replied_pending_verify') &&
    Boolean(onVerify);
  const outboundId = findTaskOutboundCorrespondenceId(task);
  const summaryText = taskIssueText(task);
  const inlineDetails = taskInlineDetails(task, summaryText);
  const hasInlineDetails = Boolean(
    inlineDetails.requirement ||
      inlineDetails.response ||
      inlineDetails.impact ||
      inlineDetails.guidance ||
      inlineDetails.fallbackDetail,
  );
  const reasonText = summaryText || task.question?.trim() || '';
  const taskTone: 'danger' | 'pending' | 'internal' = isInternalTask(task)
    ? 'internal'
    : task.context?.kind === 'deviation'
      ? 'danger'
      : 'pending';
  const TaskIcon =
    taskTone === 'danger'
      ? AlertCircle
      : taskTone === 'pending'
        ? HelpCircle
        : Info;
  const hoverHint = canEdit ? '点击可直接修改偏差说明' : undefined;
  const docMap = new Map((docs ?? []).map((d) => [d.id, d]));
  const taskPins = onView ? getTaskPins(task, docMap) : [];
  const legacySource = taskPins.length === 0 ? getTaskLegacySource(task, docMap) : null;

  const handleSaveEdit = async () => {
    const q = editText.trim();
    if (!q || !onEdit) {
      setErr('偏差说明不能为空');
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      await onEdit(task, choiceToPatch(choice, q));
      setMode('idle');
    } catch {
      setErr('未能保存，请刷新重试');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveVerify = async () => {
    if (!onVerify) return;
    const summary =
      verifyNote.trim() || (acceptDiff ? '经评审决定接受厂家当前方案' : '经核实满足我方要求');
    setSaving(true);
    setErr(null);
    try {
      await onVerify(task, {
        decision: acceptDiff ? 'accepted' : 'satisfied',
        summary,
        channel: verifyFiles.length > 0 ? 'wechat' : undefined,
        files: verifyFiles,
      });
      setVerifyFiles([]);
      setVerifyNote('');
      setAcceptDiff(false);
      setMode('idle');
    } catch {
      setErr('未能保存核实结论，请刷新重试');
    } finally {
      setSaving(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pasted: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (it.kind === 'file') {
        const f = it.getAsFile();
        if (f) pasted.push(f);
      }
    }
    if (pasted.length > 0) {
      e.preventDefault();
      setVerifyFiles((prev) => [...prev, ...pasted]);
    }
  };

  if (isAccepted) {
    return (
      <div className="rc-dev-card is-accepted" data-tone="accepted">
        <div className="rc-dev-card-head">
          <CheckCircle2 size={14} className="rc-dev-card-icon" aria-hidden="true" />
          <span className="rc-dev-card-title">
            已接受差异：{task.resolutionNote || reasonText}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="rc-dev-attached"
      onClick={(e) => e.stopPropagation()}
    >
      {mode === 'idle' && (
        <div className="rc-dev-card" data-tone={taskTone}>
          {!hideTitle && (
            <div className="rc-dev-card-head">
              <TaskIcon size={14} className="rc-dev-card-icon" aria-hidden="true" />
              <span
                className={canEdit ? 'rc-dev-card-title is-editable' : 'rc-dev-card-title'}
                title={hoverHint}
                onClick={() => {
                  if (!canEdit) return;
                  setChoice(taskToChoice(task));
                  setEditText(task.question ?? reasonText);
                  setErr(null);
                  setMode('edit');
                }}
              >
                {reasonText}
              </span>
            </div>
          )}
          {hasInlineDetails && (
            <div className="rc-dev-card-body">
              {inlineDetails.requirement && (
                <p className="rc-dev-card-kv">
                  <span className="rc-dev-card-k">我方要求：</span>
                  {inlineDetails.requirement}
                </p>
              )}
              {inlineDetails.response && (
                <p className="rc-dev-card-kv">
                  <span className="rc-dev-card-k">厂家原报：</span>
                  {inlineDetails.response}
                </p>
              )}
              {inlineDetails.impact && (
                <p className="rc-dev-card-kv">
                  <span className="rc-dev-card-k">影响：</span>
                  {inlineDetails.impact}
                </p>
              )}
              {inlineDetails.fallbackDetail && (
                <p className="rc-dev-card-detail">{inlineDetails.fallbackDetail}</p>
              )}
              {inlineDetails.guidance && (
                <p className="rc-dev-card-guidance">
                  <span>建议处置：</span>
                  {inlineDetails.guidance}
                </p>
              )}
            </div>
          )}
          <div className="rc-dev-card-foot no-print">
            {isLocked ? (
              <button
                type="button"
                className="rc-dev-pill-locked"
                onClick={() => {
                  if (outboundId && onOpenExchange) onOpenExchange(outboundId);
                  else onInspect?.(task.id);
                }}
              >
                <Lock size={12} aria-hidden="true" />
                <span>已发起澄清 · 查看进度</span>
              </button>
            ) : (
              <>
                {canVerify && (
                  <button
                    type="button"
                    className="rc-dev-pill-verify"
                    onClick={() => {
                      setVerifyNote('');
                      setAcceptDiff(false);
                      setVerifyFiles([]);
                      setErr(null);
                      setMode('verify');
                    }}
                  >
                    <Check size={12} aria-hidden="true" />
                    <span>核实无误</span>
                  </button>
                )}
                {canEdit && (
                  <button
                    type="button"
                    className="rc-dev-pill-ghost"
                    onClick={() => {
                      setChoice(taskToChoice(task));
                      setEditText(task.question ?? reasonText);
                      setErr(null);
                      setMode('edit');
                    }}
                  >
                    修改
                  </button>
                )}
                {onInspect && (
                  <button
                    type="button"
                    className="rc-dev-pill-ghost"
                    title="在右侧待办栏定位办理"
                    onClick={() => onInspect(task.id)}
                  >
                    待办
                  </button>
                )}
              </>
            )}
            {(taskPins.length > 0 || legacySource) && (
              <span className="rc-dev-card-sources">
                {taskPins.map((pin, idx) => (
                  <ReviewCitation
                    key={`${pin.documentId}:${pin.page}:${pin.clause ?? ''}:${idx}`}
                    pin={pin}
                    label="偏差依据"
                    doc={docMap.get(pin.documentId)}
                    onView={onView!}
                  />
                ))}
                {legacySource && (
                  <span className="rc-dev-legacy-src">{legacySource.label}</span>
                )}
              </span>
            )}
          </div>
        </div>
      )}

      {mode === 'edit' && (
        <div className="rc-dev-inline-box no-print">
          <div className="rc-dev-pills" role="radiogroup" aria-label="调整问题性质">
            {CHOICE_META.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={choice === opt.id}
                data-tone={opt.tone}
                data-active={choice === opt.id ? 'true' : undefined}
                className="rc-dev-pill"
                disabled={saving}
                onClick={() => setChoice(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="rc-dev-input-row">
            <input
              ref={inputRef}
              type="text"
              className="rc-inline-input"
              value={editText}
              disabled={saving}
              onChange={(e) => {
                setEditText(e.target.value);
                if (err) setErr(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveEdit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setMode('idle');
                }
              }}
            />
            <button
              type="button"
              className="rc-btn-xs-primary"
              disabled={saving || !editText.trim()}
              onClick={() => void handleSaveEdit()}
            >
              {saving ? '保存中…' : '保存'}
            </button>
            <button
              type="button"
              className="rc-btn-xs-ghost"
              disabled={saving}
              onClick={() => setMode('idle')}
            >
              取消
            </button>
          </div>
          {err && <div className="rc-inline-error">{err}</div>}
        </div>
      )}

      {mode === 'verify' && (
        <div className="rc-dev-inline-box no-print" onPaste={handlePaste}>
          <div className="rc-dev-input-row">
            <input
              ref={inputRef}
              type="text"
              className="rc-inline-input"
              placeholder={
                acceptDiff
                  ? '写明接受该差异的理由与条件（支持 Ctrl/⌘+V 贴微信截图）'
                  : '写一句核实结论，如：电话核实满足要求（支持 Ctrl/⌘+V 贴微信截图）'
              }
              value={verifyNote}
              disabled={saving}
              onChange={(e) => setVerifyNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveVerify();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setMode('idle');
                }
              }}
            />
            <button
              type="button"
              className="rc-btn-xs-ghost"
              disabled={saving}
              title="附微信聊天截图或核实文件"
              onClick={() => fileRef.current?.click()}
            >
              <Paperclip size={12} aria-hidden="true" />
              <span>{verifyFiles.length ? `已选 ${verifyFiles.length} 件` : '贴截图'}</span>
            </button>
            <input
              ref={fileRef}
              type="file"
              multiple
              accept="image/*,.pdf,.doc,.docx,.xlsx,.xls"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  setVerifyFiles((prev) => [...prev, ...Array.from(e.target.files!)]);
                  e.target.value = '';
                }
              }}
            />
            <button
              type="button"
              className="rc-btn-xs-primary"
              disabled={saving}
              onClick={() => void handleSaveVerify()}
            >
              {saving ? '提交中…' : acceptDiff ? '确认接受差异' : '确认取消偏差'}
            </button>
            <button
              type="button"
              className="rc-btn-xs-ghost"
              disabled={saving}
              onClick={() => setMode('idle')}
            >
              取消
            </button>
          </div>
          {verifyFiles.length > 0 && (
            <div className="rc-dev-files">
              {verifyFiles.map((f, idx) => (
                <span key={`${f.name}-${idx}`} className="rc-dev-file-chip">
                  {f.name}
                  <button
                    type="button"
                    aria-label="移除附件"
                    onClick={() =>
                      setVerifyFiles((prev) => prev.filter((_, i) => i !== idx))
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <label className="rc-dev-accept-opt">
            <input
              type="checkbox"
              checked={acceptDiff}
              disabled={saving}
              onChange={(e) => setAcceptDiff(e.target.checked)}
            />
            <span>确有客观差异，但我方经评估决定接受（保留差异留痕而非标记无偏差）</span>
          </label>
          {err && <div className="rc-inline-error">{err}</div>}
        </div>
      )}
    </div>
  );
}
