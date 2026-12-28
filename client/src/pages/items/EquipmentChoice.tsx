import React from 'react';

export function EquipmentChoice({ code, name, model, parent }: {
  parent?: string | null;
  code: string;
  name?: string | null;
  model?: string | null;
}) {
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs [overflow-wrap:anywhere]">
      {parent && <span className="ml-3 text-zinc-500" title={'所属设备 '+parent}>└ {parent.split('-').at(-1)} 下</span>}
      <span className="font-mono text-zinc-600">{code}</span>
      <strong className="font-semibold">{name}</strong>
      {model && <span className="text-zinc-600">{model}</span>}
    </span>
  );
}
