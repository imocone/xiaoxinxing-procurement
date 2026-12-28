import React, { useMemo, useState } from 'react';
import { CalendarIcon, X } from 'lucide-react';
import { Button } from '@client/src/components/ui/button';
import { Calendar } from '@client/src/components/ui/calendar';
import { Popover, PopoverContent, PopoverTrigger } from '@client/src/components/ui/popover';
import { cn } from '@client/src/lib/utils';

interface DatePickerFieldProps {
  value: string;
  onChange: (nextValue: string) => void;
  placeholder?: string;
  disabled?: boolean;
  clearable?: boolean;
  className?: string;
}

const parseYmdToLocalDate = (ymd: string): Date | undefined => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const dt = new Date(year, month, day);
  if (dt.getFullYear() !== year || dt.getMonth() !== month || dt.getDate() !== day) {
    return undefined;
  }
  return dt;
};

const formatLocalDateToYmd = (date: Date): string => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

/**
 * 统一日期选择控件（基于 shadcn Calendar + Popover，替代原生 <input type="date" />，100% 符合妙搭规范）
 */
export const DatePickerField: React.FC<DatePickerFieldProps> = ({
  value,
  onChange,
  placeholder = '选择日期',
  disabled = false,
  clearable = true,
  className,
}) => {
  const [open, setOpen] = useState<boolean>(false);
  const selectedDate = useMemo(() => parseYmdToLocalDate(value), [value]);

  return (
    <div className="relative flex items-center">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            className={cn(
              'w-full justify-start text-left font-normal h-8 px-2.5 text-xs bg-white border-zinc-200 tabular-nums',
              !value && 'text-zinc-500',
              clearable && value && 'pr-7',
              className,
            )}
          >
            <CalendarIcon className="h-3.5 w-3.5 mr-1.5 text-zinc-500 shrink-0" />
            <span className="truncate">{value || placeholder}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0 bg-white border-zinc-200" align="start">
          <Calendar
            mode="single"
            selected={selectedDate}
            defaultMonth={selectedDate}
            onSelect={(day: Date | undefined) => {
              if (day) {
                onChange(formatLocalDateToYmd(day));
              }
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>

      {clearable && value && !disabled && (
        <button
          type="button"
          aria-label="清空日期"
          onClick={() => onChange('')}
          className="absolute right-2 text-zinc-500 hover:text-zinc-700 transition-colors"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  );
};
