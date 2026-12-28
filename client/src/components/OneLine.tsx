import React from 'react';
import { singleLineExcerpt } from '../pages/items/technical-summary';

export function OneLine({
  text,
  more = false,
  children,
  renderText,
  detail = false,
}: {
  text: string;
  more?: boolean;
  detail?: boolean;
  children?: React.ReactNode;
  renderText?: (value: string) => React.ReactNode;
}) {
  const id = React.useId();
  const measure = React.useRef<HTMLSpanElement>(null);
  const [open, setOpen] = React.useState(false);
  const [overflow, setOverflow] = React.useState(false);
  React.useLayoutEffect(() => {
    const el = measure.current;
    if (!el) return;
    const check = () => setOverflow(el.scrollWidth > el.clientWidth);
    const observer = new ResizeObserver(check);
    observer.observe(el);
    check();
    return () => observer.disconnect();
  }, [text]);
  const expandable = more || overflow || text.includes('\n');
  const expanded = expandable && open;
  const excerpt = singleLineExcerpt(text, overflow, more);
  const content = (value: string) => renderText ? renderText(value) : value;
  return (
    <div className="eq-single" data-expanded={expanded} data-more={expandable}>
      <span ref={measure} aria-hidden="true" className="eq-measure">
        {text}
      </span>
      <div id={id}>{expanded ? (children ?? content(text)) : content(excerpt)}</div>
      {expandable && <div className="full-print">{children ?? text}</div>}
      {expandable && (
        <button
          type="button"
          className="eq-read-one no-print"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setOpen(!expanded)}
        >
          {expanded ? '收起' : '展开'}{detail && '详情'}
        </button>
      )}
    </div>
  );
}
