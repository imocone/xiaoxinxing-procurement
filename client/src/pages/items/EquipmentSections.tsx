import { OneLine } from '../../components/OneLine';
import React from 'react';
import type { ItemSpecParam } from '@shared/api.interface';
import { block, sectionOf, sections } from '@shared/requirements-grid';
import { technicalSummary, toggleReading, type EquipmentReading } from './technical-summary';
import { RequirementRead } from './RequirementBlocks';
import {
  EquipmentBranch,
  EquipmentBranchList,
  EquipmentDisclosure,
  equipmentRowProps,
} from './EquipmentTree';
import './equipment-list.css';

export { EquipmentDisclosure, equipmentRowProps };

export function equipmentLines(specs: ItemSpecParam[] = [], operatingConditions?: string | null) {
  return sections
    .map((label) => {
      const entries = specs.filter((s) => sectionOf(s) === label);
      if (label === '工况' && operatingConditions) entries.unshift(block(label, 'text', operatingConditions));
      return { label, entries, preview: entries.length ? technicalSummary(entries) : null };
    })
    .filter((x) => x.entries.length);
}

export function EquipmentSections({
  code,
  visible,
  reading,
  changeOpen,
  search = '',
  singleLine = false,
  showFull = false,
  before,
  after,
}: {
  code: string;
  visible: ReturnType<typeof equipmentLines>;
  reading: EquipmentReading;
  changeOpen: (state: EquipmentReading) => void;
  search?: string;
  singleLine?: boolean;
  showFull?: boolean;
  before?: React.ReactNode;
  after?: React.ReactNode;
}) {
  const uid = React.useId();
  return (
    <EquipmentBranchList>
      {before}
      {visible.map(({ label, entries, preview }) => {
        const expanded = showFull || (!!preview?.more && reading.full.includes(label));
        const detailId = uid + '-' + label;
        return (
          <EquipmentBranch key={label} term={label} expanded={expanded}>
            {!showFull && singleLine && preview ? (
              <OneLine detail text={preview.text} more={preview.more}>
                <RequirementRead entries={entries} search={search} />
              </OneLine>
            ) : (
              <div className="eq-content">
                <div id={detailId} className="eq-text">
                  {expanded || !preview?.more ? (
                    <RequirementRead entries={entries} search={search} />
                  ) : (
                    <span className="eq-excerpt">{preview.text}</span>
                  )}
                </div>
                {!showFull && preview?.more && (
                  <button
                    type="button"
                    className="eq-read-one"
                    aria-expanded={expanded}
                    aria-controls={detailId}
                    aria-label={(expanded ? '收起详情' : '展开详情') + ' · ' + label + ' ' + code}
                    onClick={() => changeOpen(toggleReading(reading, label))}
                  >
                    {!expanded && <span aria-hidden="true">…</span>}
                    {expanded ? '收起详情' : '展开详情'}
                  </button>
                )}
              </div>
            )}
          </EquipmentBranch>
        );
      })}
      {after}
    </EquipmentBranchList>
  );
}

export function EquipmentSummary({
  showFull = false,
  before,
  after,
  specs,
  conditions,
  code,
}: {
  before?: React.ReactNode;
  after?: React.ReactNode;
  showFull?: boolean;
  specs?: ItemSpecParam[];
  conditions?: string | null;
  code: string;
}) {
  const [reading, setReading] = React.useState<EquipmentReading>({ shown: true, full: [] });
  const visible = equipmentLines(specs, conditions);
  return visible.length || before || after ? (
    <EquipmentSections
      before={before}
      after={after}
      singleLine
      showFull={showFull}
      visible={visible}
      code={code}
      reading={reading}
      changeOpen={setReading}
    />
  ) : null;
}
