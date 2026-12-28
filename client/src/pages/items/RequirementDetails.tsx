import React from 'react';
import {
  REQUIREMENT_SECTION_LABELS,
  SPEC_SOURCE_TYPE_LABELS,
  type ItemRequirementRevisionDto,
  type ItemSpecParam,
} from '@shared/api.interface';
import { sectionOf, sections } from '@shared/requirements-grid';
import { RequirementRead } from './RequirementBlocks';
import { splitSourceNote } from './item-helpers';

function Entries({ entries, provenance }: { entries: ItemSpecParam[]; provenance?: boolean }) {
  if (!provenance) return <RequirementRead entries={entries} />;
  return entries.map((entry, index) => (
    <div key={index} className="space-y-1">
      <RequirementRead entries={[entry]} />
      <p className="text-xs text-zinc-500">
        {[SPEC_SOURCE_TYPE_LABELS[entry.sourceType] ?? entry.sourceType, entry.sourceRef].filter(Boolean).join(' · ')}
      </p>
    </div>
  ));
}

export function RequirementDetails({ revision, model, provenance }: {
  revision: ItemRequirementRevisionDto;
  model?: string | null;
  provenance?: boolean;
}) {
  const note = splitSourceNote(revision.sourceNote);
  const base = revision.specs.filter(spec => sectionOf(spec) === null);
  return (
    <>
      {(model || base.length > 0) && (
        <section>
          <h3>{model ? '初选规格与功率' : '基础参数'}</h3>
          {model && <p>{model}</p>}
          <Entries provenance={provenance} entries={base} />
        </section>
      )}
      {sections.map(section => {
        const entries = revision.specs.filter(spec => sectionOf(spec) === section);
        const conditions = section === '工况' && revision.operatingConditions;
        if (!conditions && !entries.length) return null;
        return (
          <section key={section}>
            <h3>{REQUIREMENT_SECTION_LABELS[section]}</h3>
            {conditions && <p>{conditions}</p>}
            <Entries provenance={provenance} entries={entries} />
          </section>
        );
      })}
      {note.remark && <section><h3>备注</h3><p>{note.remark}</p></section>}
      {note.origin && <section><h3>清单来源</h3><p>{note.origin}</p></section>}
      {!revision.specs.length && !revision.operatingConditions && !note.remark && !model && (
        <p className="py-5 text-zinc-500">本版清单未填写其他设备要求。</p>
      )}
    </>
  );
}
