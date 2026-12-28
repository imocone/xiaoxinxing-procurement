import React, { useId, useState, useRef } from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from './ui/popover';
import { matchesName } from '../utils/name-search';
import './search-choice.css';

export interface Choice {
  value: string;
  label: string;
  detail?: string;
  keywords?: string[];
  disabled?: boolean;
  icon?: React.ReactNode;
}

type ChoiceProps = {
  options: Choice[];
  label: string;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  empty?: string;
  explicitChoice?: boolean;
  onPick?: (value: string) => void;
} & (
  | { multiple: true; value: string[]; onValueChange: (values: string[]) => void }
  | {
      multiple?: false;
      value?: string;
      onValueChange: (value: string) => void;
      input?: React.InputHTMLAttributes<HTMLInputElement> & { 'data-cell'?: string };
    }
);

export function SearchChoice(props: ChoiceProps) {
  const { options, label, placeholder, className, disabled, empty } = props;
  const input = props.multiple === true ? undefined : props.input;
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const initialCursor = props.explicitChoice ? -1 : 0;
  const [cursor, setCursor] = useState(initialCursor);
  const original = useRef('');
  const [pickedOnly, setPickedOnly] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const current = props.multiple === true ? props.value : props.value === undefined ? [] : [props.value];
  const picked = new Set(current);
  const byId = new Map(options.map((o) => [o.value, o]));
  const active = byId.get(current[0]);
  const filtered = open
    ? options.filter(
        (o) =>
          (!pickedOnly || picked.has(o.value)) &&
          (props.multiple && /^[a-z]$/i.test(query.trim())
            ? matchesName(query, o.label)
            : matchesName(query, o.label, o.detail, ...(o.keywords ?? []))),
      )
    : [];
  const enabled = filtered.filter((o) => !o.disabled);
  const focused = enabled[Math.min(cursor, enabled.length - 1)];
  const selectedId = focused ? id + '-' + filtered.indexOf(focused) : undefined;
  const toggle = (next: boolean, term = '') => {
    setQuery(term);
    setCursor(initialCursor);
    setPickedOnly(false);
    setOpen(next && (!input || options.length > 0));
  };
  const choose = (value: string) => {
    if (props.multiple === true) {
      props.onValueChange(picked.has(value) ? current.filter((v) => v !== value) : [...current, value]);
      if (!pickedOnly) setQuery('');
      setCursor(0);
      searchRef.current?.focus();
    } else {
      (props.onPick ?? props.onValueChange)(value);
      toggle(false);
    }
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      if (!open) {
        toggle(true);
        if (props.explicitChoice) setCursor(e.key === 'ArrowDown' ? 0 : options.length - 1);
      } else if (cursor < 0) setCursor(e.key === 'ArrowDown' ? 0 : enabled.length - 1);
      else if (enabled.length)
        setCursor(
          (Math.min(cursor, enabled.length - 1) + (e.key === 'ArrowDown' ? 1 : -1) + enabled.length) %
            enabled.length,
        );
    } else if (open && e.key === 'Enter' && focused) {
      e.preventDefault();
      e.stopPropagation();
      choose(focused.value);
    } else if (props.explicitChoice && input && props.multiple !== true && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      props.onValueChange(original.current);
      toggle(false);
    } else if (props.explicitChoice && open && (e.key === 'Tab' || e.key === 'Enter')) {
      toggle(false);
    } else if (open && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      toggle(false);
    } else if (
      !open &&
      !input &&
      e.key.length === 1 &&
      e.key !== ' ' &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey
    ) {
      e.preventDefault();
      toggle(true, e.key);
    }
  };
  React.useEffect(() => {
    if (open && selectedId) {
      const option = document.getElementById(selectedId);
      const list = option?.parentElement;
      if (option && list) {
        const top = option.getBoundingClientRect().top - list.getBoundingClientRect().top;
        if (top < 0) list.scrollTop += top;
        else if (top + option.offsetHeight > list.clientHeight)
          list.scrollTop += top + option.offsetHeight - list.clientHeight;
      }
    }
  }, [open, selectedId, query]);
  const combo = {
    'aria-expanded': open,
    'aria-controls': open ? id : undefined,
    'aria-activedescendant': selectedId,
    role: 'combobox',
    autoComplete: 'off',
    onKeyDown: onKey,
  };
  const description =
    props.multiple === true
      ? current.map((v) => byId.get(v)?.label || '已停用厂家').join('、')
      : active?.label;
  return (
    <Popover open={open} onOpenChange={toggle}>
      {input ? (
        <PopoverAnchor asChild>
          <input
            {...input}
            {...combo}
            onFocus={(e) => {
              original.current = e.currentTarget.value;
              input.onFocus?.(e);
            }}
            onKeyDown={(e) => {
              onKey(e);
              if (!e.defaultPrevented) input.onKeyDown?.(e);
            }}
            value={current[0] ?? ''}
            disabled={disabled}
            aria-label={label}
            onClick={() => {
              if (!open) toggle(true);
            }}
            onChange={(e) => {
              if (props.multiple !== true) props.onValueChange(e.target.value);
              toggle(true, e.target.value);
            }}
          />
        </PopoverAnchor>
      ) : (
        <PopoverTrigger asChild>
          <button
            type="button"
            title={description || placeholder || label}
            aria-label={label + (description ? '，' + description : '')}
            disabled={disabled}
            className={'search-choice ' + (className ?? '')}
            onKeyDown={onKey}
          >
            {!props.multiple && active?.icon}
            <span>{description || placeholder || label}</span>
            <ChevronDown size={15} aria-hidden="true" />
          </button>
        </PopoverTrigger>
      )}
      {open && (
        <PopoverContent
          className="choice-panel"
          align="start"
          collisionPadding={10}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            if (!input) searchRef.current?.focus();
          }}
          onCloseAutoFocus={input ? (e) => e.preventDefault() : undefined}
          onInteractOutside={(e) => {
            if (input && e.target instanceof HTMLElement && e.target.getAttribute('aria-controls') === id)
              e.preventDefault();
          }}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {!input && (
            <div className="choice-search">
              <Search size={15} />
              <input
                ref={searchRef}
                {...combo}
                aria-label={'搜索' + label}
                value={query}
                placeholder="搜名称、拼音首字母或编号"
                onChange={(e) => {
                  setQuery(e.target.value);
                  setCursor(0);
                }}
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    setQuery('');
                    setCursor(0);
                    searchRef.current?.focus();
                  }}
                >
                  <X size={15} />
                </button>
              )}
            </div>
          )}
          {props.multiple && (
            <div className="choice-actions">
              <button
                type="button"
                aria-pressed={pickedOnly}
                onClick={() => {
                  setPickedOnly(!pickedOnly);
                  setCursor(0);
                  setQuery('');
                  searchRef.current?.focus();
                }}
              >
                {pickedOnly ? '显示全部' : '仅看已选'} · {current.length}
              </button>
              <button type="button" onClick={() => toggle(false)}>
                完成
              </button>
            </div>
          )}
          <div
            id={id}
            role="listbox"
            aria-label={label}
            aria-multiselectable={props.multiple}
            className="choice-options"
          >
            {filtered.map((o, index) => (
              <div
                key={o.value}
                id={id + '-' + index}
                role="option"
                aria-selected={picked.has(o.value)}
                aria-disabled={o.disabled}
                data-focus={focused === o}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (!o.disabled) choose(o.value);
                }}
              >
                <span className={props.multiple ? 'choice-tick' : ''}>
                  {picked.has(o.value) && <Check size={14} />}
                </span>
                {o.icon}
                <div>
                  {o.label}
                  {o.detail && <small>{o.detail}</small>}
                </div>
              </div>
            ))}
            {!filtered.length && (
              <div className="p-3 text-zinc-500" role="status">
                {!options.length
                  ? empty || '暂无可选项'
                  : pickedOnly && !current.length
                    ? '尚未选择'
                    : input
                      ? '没有匹配项，可继续手填'
                      : '没有匹配项'}
              </div>
            )}
          </div>
        </PopoverContent>
      )}
    </Popover>
  );
}

type SingleProps = {
  children: React.ReactNode;
  value?: string;
  onValueChange: (s: string) => void;
  'aria-label': string;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
};
export function SearchSelect({ children, 'aria-label': label, ...props }: SingleProps) {
  const options = React.Children.toArray(children).flatMap((node) => {
    if (!React.isValidElement<React.OptionHTMLAttributes<HTMLOptionElement>>(node)) return [];
    const text = React.Children.toArray(node.props.children).join('').trim();
    return [{ value: String(node.props.value ?? text), label: text, disabled: node.props.disabled }];
  });
  return <SearchChoice {...props} label={label} options={options} />;
}
