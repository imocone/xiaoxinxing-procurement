import React, { useState } from 'react';
import { DropdownMenuContent } from './ui/dropdown-menu';
import { matchesName } from '../utils/name-search';

type MenuProps = {
  align: 'start' | 'end';
  className: string;
  placeholder: string;
  children: (matches: (...names: string[]) => boolean) => React.ReactNode;
};

function focusSearch(input: HTMLInputElement | null) {
  if (input)
    requestAnimationFrame(() => {
      if (input.isConnected) input.focus({ preventScroll: true });
    });
}

// Keep actions and grouped scope choices in the same keyboard-accessible menu.
export function SearchMenuContent({ children, placeholder, ...props }: MenuProps) {
  const [term, setTerm] = useState('');

  return (
    <DropdownMenuContent
      {...props}
      className={props.className + ' group/menu'}
      onCloseAutoFocus={() => setTerm('')}
    >
      <div className="sticky top-0 z-10 bg-white pb-1">
        <input
          className="w-full px-2 h-8 rounded border text-xs"
          aria-label={placeholder}
          placeholder={placeholder}
          ref={focusSearch}
          autoComplete="off"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') return;
            e.stopPropagation();
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'ArrowDown' || e.key === 'Enter') {
              e.preventDefault();
              const first = e.currentTarget
                .closest('[role=menu]')
                ?.querySelector<HTMLElement>('[role=menuitem]:not([data-disabled])');
              if (e.key === 'Enter') first?.click();
              else first?.focus();
            }
          }}
        />
      </div>
      {children((...names) => matchesName(term, ...names))}
      <div
        className="hidden p-2 text-xs text-zinc-500 group-[:not(:has([role=menuitem]))]/menu:block"
        role="status"
      >
        没有匹配项
      </div>
    </DropdownMenuContent>
  );
}
