const formatShanghaiParts = (
  date: Date,
): { y: string; m: string; d: string; hh: string; mm: string } => {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value;
    const y = get('year');
    const m = get('month');
    const d = get('day');
    const rawH = get('hour');
    const mm = get('minute');
    if (y && m && d && rawH && mm) {
      return { y, m, d, hh: rawH === '24' ? '00' : rawH, mm };
    }
  } catch {
    // Fallback to fixed UTC+8 offset if ICU timeZone data is unavailable
  }
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const iso = shifted.toISOString();
  return {
    y: iso.slice(0, 4),
    m: iso.slice(5, 7),
    d: iso.slice(8, 10),
    hh: iso.slice(11, 13),
    mm: iso.slice(14, 16),
  };
};

const toValidDate = (input?: Date | string | null): Date => {
  if (input instanceof Date && !Number.isNaN(input.getTime())) return input;
  if (typeof input === 'string' && input.trim()) {
    const parsed = new Date(input);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
};

/**
 * 统一东八区（Asia/Shanghai）日期 YYYY-MM-DD 格式化，前后端与 Excel 导出共用唯一真源，
 * 避免北京时间 00:00–08:00 使用 toISOString().slice(0, 10)（UTC）导致日期相差一天。
 */
export const formatShanghaiDate = (input: Date | string | null = new Date()): string => {
  const { y, m, d } = formatShanghaiParts(toValidDate(input));
  return `${y}-${m}-${d}`;
};

/**
 * 统一东八区（Asia/Shanghai）日期时间 YYYY-MM-DD HH:mm 格式化，供冻结快照与 Excel 制表时间戳共用。
 */
export const formatShanghaiDateTime = (input: Date | string | null = new Date()): string => {
  const { y, m, d, hh, mm } = formatShanghaiParts(toValidDate(input));
  return `${y}-${m}-${d} ${hh}:${mm}`;
};
