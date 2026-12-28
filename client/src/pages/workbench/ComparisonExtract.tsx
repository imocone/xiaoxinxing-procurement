import { ChevronDown, ChevronUp } from 'lucide-react';
import React, { useState } from 'react';
import type { ComparisonCellLineSummary, DocumentDto } from '@shared/api.interface';
import type { ReviewPin, ReviewSheet, ReviewTask } from '@shared/review';
import { REVIEW_EXTRACT_ORDER, REVIEW_GROUP_LABELS } from '@shared/equipment-tree';
import { formatOfferTitle } from '@shared/quote-coverage';
import {
  getComparisonFieldTaskInfo,
  pickPopupFocusForRisk,
  type ComparisonPopupFocusTarget,
} from './comparison-helpers';
import { reviewContents } from './review-contents';
import { ReviewCitation } from './ReviewCitation';
import { ReviewSource } from './ReviewSource';
import { notePresentation, suggestionSources } from './quote-presentation';
import { QuoteNote } from './StructuredQuoteSpecs';
import './comparison-extract.css';

interface Props {
  scroller: React.RefObject<HTMLDivElement | null>;
  projectId: string;
  docs: DocumentDto[];
  line: ComparisonCellLineSummary;
  targetItemCode?: string;
  sheet?: ReviewSheet;
  versionTasks?: ReviewTask[];
  onOpenFocus?: (target: ComparisonPopupFocusTarget) => void;
  compact: boolean;
  levelShown?: boolean;
}

export function ComparisonExtract({
  projectId, docs, line, targetItemCode, sheet, versionTasks, onOpenFocus, compact, levelShown,
}: Props) {
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState<ReviewPin>();
  const id = React.useId();
  if (compact) {
    const compactNode = (
      <QuoteNote level={levelShown ? 'normal' : line.deviationLevel} text={line.deviationNote} />
    );
    if (onOpenFocus && !levelShown && line.deviationLevel !== 'normal' && line.deviationLevel !== 'conforming') {
      return (
        <button
          type="button"
          className="ce-flag-btn"
          title="点击弹窗定位到报价单对应偏差"
          onClick={() =>
            onOpenFocus(
              pickPopupFocusForRisk(versionTasks, {
                lineId: line.quoteLineId,
                flagCode:
                  line.deviationLevel === 'major_deviation'
                    ? 'LINE_MAJOR_DEVIATION'
                    : line.deviationLevel === 'pending_clarify'
                      ? 'LINE_PENDING_CLARIFY'
                      : undefined,
              }),
            )
          }
        >
          {compactNode}
        </button>
      );
    }
    return compactNode;
  }

  const { fields, suggestions } = reviewContents({
    id: line.quoteLineId, supplierSpecText: line.specText, techNote: line.techNote ?? null,
    conditionNote: line.conditionNote ?? null, deviationNote: line.deviationNote ?? null,
  }, sheet, targetItemCode);
  const note = notePresentation(line.deviationLevel);
  const flagged = (!levelShown && line.deviationLevel !== 'normal') || !!line.deviationNote;
  const checks = suggestions.filter(s => !s.dismissed && (s.id !== 'deviation' || s.text !== line.deviationNote));
  const hasDetails = checks.length > 0 || !!line.deviationNote || fields.some(f =>
    f.pins.length || f.custom || (f.id !== 'legacy-model' && f.value && f.value !== '未写明'));
  const show = open && hasDetails;
  const sources = pin ? docs.filter(d => d.id === pin.documentId) : [];
  const citations = (pins: ReviewPin[], label: string) => pins.map((p, index) => (
    <ReviewCitation key={index} pin={p} label={label} doc={docs.find(d => d.id === p.documentId)} onView={setPin} />
  ));
  const bases = [...new Set(checks.map(check => check.basis).filter(Boolean))];
  const commonBasis = bases.length === 1 && checks.every(c => c.basis) ? bases[0] : undefined;
  const openLineDeviation = () =>
    onOpenFocus?.(
      pickPopupFocusForRisk(versionTasks, {
        lineId: line.quoteLineId,
        flagCode:
          line.deviationLevel === 'major_deviation'
            ? 'LINE_MAJOR_DEVIATION'
            : line.deviationLevel === 'pending_clarify'
              ? 'LINE_PENDING_CLARIFY'
              : undefined,
      }),
    );
  return (
    <div className="comparison-extract" data-full={show}>
      {hasDetails && (
        <div className="ce-tools no-print">
          <button
            type="button"
            className="ce-toggle"
            aria-controls={id}
            aria-expanded={show}
            aria-label={(show ? '收起' : '展开全部') + '技术资料 ' + formatOfferTitle(line.supplierItemName, line.specText)}
            onClick={() => setOpen(!show)}
          >
            <span className="ce-toggle-title">{show ? '技术资料' : '技术摘录'}</span>
            <span className="ce-toggle-action">
              <span>{show ? '收起' : '展开'}</span>
              {show ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </span>
          </button>
        </div>
      )}
      <div id={id}>
        {flagged && (
          <div className="ce-line">
            {levelShown ? (
              <span>说明</span>
            ) : onOpenFocus ? (
              <button
                type="button"
                className="ce-flag-pill-btn"
                title="点击弹窗定位到报价单对应偏差"
                onClick={openLineDeviation}
              >
                <strong className={'rounded px-1 ' + note.style}>{note.label}</strong>
              </button>
            ) : (
              <strong className={'rounded px-1 ' + note.style}>{note.label}</strong>
            )}
            {onOpenFocus && line.deviationNote ? (
              <button
                type="button"
                className="ce-flag-btn"
                title="点击弹窗定位到报价单对应偏差"
                onClick={openLineDeviation}
              >
                {line.deviationNote}
              </button>
            ) : (
              <span>{line.deviationNote}</span>
            )}
          </div>
        )}
        {REVIEW_EXTRACT_ORDER.map(group => {
          if (group === 'line' && !show) return null;
          const entries = fields.filter(f => f.group === group);
          // Keep the preview's first fields in place. Reveal repeated model and missing values last.
          const primary = entries.filter(f => f.value && f.value !== '未写明' &&
            !(f.label === '厂家型号' && f.value === line.specText));
          const visible = show ? [...primary, ...entries.filter(f => !primary.includes(f))] : primary;
          if (!visible.length) return null;
          return (
            <div key={group} className="ce-line">
              <span>{REVIEW_GROUP_LABELS[group]}</span>
              <span className="ce-items">
                {visible.map((field, index) => {
                  const redundantPreviewLabel =
                    !show &&
                    /^(供货范围摘录|供货范围|供货边界|厂家型号|报价型号|主要参数|技术参数)$/.test(
                      field.label.trim(),
                    );
                  const taskInfo = getComparisonFieldTaskInfo(
                    versionTasks,
                    line.quoteLineId,
                    field.id,
                  );
                  const showLabel =
                    (!field.id.startsWith('legacy-') || field.id === 'legacy-model') &&
                    !redundantPreviewLabel;
                  const valueNode =
                    !field.value?.trim() || field.value.trim() === '未写明' ? (
                      <span className="quote-blank">未写明</span>
                    ) : (
                      field.value
                    );
                  return (
                    <span
                      key={field.id}
                      className="ce-field"
                      data-tone={taskInfo?.tone}
                    >
                      {index > 0 && !show && <span className="ce-muted"> · </span>}
                      {group === 'line' && !field.lineId && (index === 0 || visible[index - 1].lineId) && (
                        <span className="ce-muted">整线共用 · </span>
                      )}
                      {taskInfo && onOpenFocus ? (
                        <span
                          role="button"
                          tabIndex={0}
                          className="ce-field-btn"
                          title={`${taskInfo.summary} · 点击弹窗定位到报价单对应参数`}
                          onClick={() =>
                            onOpenFocus({
                              focusLineId: line.quoteLineId,
                              focusFieldId: field.id,
                            })
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              onOpenFocus({
                                focusLineId: line.quoteLineId,
                                focusFieldId: field.id,
                              });
                            }
                          }}
                        >
                          {showLabel && (
                            <span className="ce-field-label">{field.label} </span>
                          )}
                          {valueNode}
                        </span>
                      ) : (
                        <>
                          {showLabel && <span className="ce-muted">{field.label} </span>}
                          {valueNode}
                        </>
                      )}
                      {show && citations(field.pins, field.label)}
                    </span>
                  );
                })}
              </span>
            </div>
          );
        })}
        {show && checks.length > 0 && (
          <div className="ce-line">
            <span>核实</span>
            <span>
              {commonBasis && <span className="ce-muted block">{commonBasis}</span>}
              {checks.map(check => (
                <span className="ce-check" key={check.id}>
                  {check.basis && !commonBasis && <span className="ce-muted">{check.basis} </span>}
                  {check.summary && check.summary !== check.text && check.summary + ' '}
                  {check.text}{citations(suggestionSources(check), '核实')}
                </span>
              ))}
            </span>
          </div>
        )}
      </div>
      {pin && (sources.length
        ? <ReviewSource projectId={projectId} docs={sources} initial={pin} onClose={() => setPin(undefined)} />
        : <span role="status">该原件暂不可用，请打开报价单查看文件</span>)}
    </div>
  );
}
