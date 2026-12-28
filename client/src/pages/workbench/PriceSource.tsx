import { useState } from 'react';
import type { DocumentDto } from '@shared/api.interface';
import { sourceLabel, sourceLocation } from '../../features/documents/source-location';
import { ReviewSource } from './ReviewSource';
import './review-citation.css';

export function PriceSource({ doc, reference }: { doc?: DocumentDto; reference?: string | null }) {
  const [open, setOpen] = useState(false);
  if (!doc) return reference ? <span className="text-xs text-zinc-500" title="未关联对应原件">{reference}</span> : null;
  const location = sourceLocation(doc, reference);
  const label = sourceLabel(doc, reference);
  return <>
    <button type="button" className="review-citation price-source no-print"
      aria-label={'查看价格出处 · ' + label + ' · ' + doc.fileName}
      title={[doc.fileName, reference].filter(Boolean).join(' · ')}
      onClick={e => { e.stopPropagation(); setOpen(true); }}>{label}</button>
    {open && <ReviewSource projectId={doc.projectId ?? ''} docs={[doc]} location={location}
      initial={location.page ? {documentId: doc.id, page: location.page} : undefined}
      onClose={() => setOpen(false)} />}
  </>;
}
