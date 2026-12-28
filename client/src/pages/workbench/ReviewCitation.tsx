import type { DocumentDto } from '@shared/api.interface';
import type { ReviewPin } from '@shared/review';
import { pinLabel, pinTitle } from './review-citations';
import './review-citation.css';

export function ReviewCitation({ pin, doc, label, onView }: {
  pin: ReviewPin;
  doc?: DocumentDto;
  label: string;
  onView: (pin: ReviewPin) => void;
}) {
  const title = pinTitle(pin, doc);
  return (
    <button type="button" className="review-citation" title={title}
      aria-label={label + ' · ' + title} onClick={() => onView(pin)}>
      {pinLabel(pin, doc)}
    </button>
  );
}
