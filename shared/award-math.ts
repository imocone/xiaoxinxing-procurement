import { multiplyDecimalToMinor } from './money';

function decimal(x: string) {
  if (!/^\d+(\.\d+)?$/.test(x)) throw Error('数量或单价格式不正确');
  return { v: BigInt(x.replace('.', '')), scale: x.split('.')[1]?.length ?? 0 };
}

function print(v: bigint, scale: number) {
  const raw = v.toString().padStart(scale + 1, '0');
  return scale ? (raw.slice(0, -scale) + '.' + raw.slice(-scale)).replace(/\.?0+$/, '') : raw;
}

export function productMinor(price: string, qty: string, unit: number) {
  if (!/^\d+(\.\d+)?$/.test(price) || !/^\d+(\.\d+)?$/.test(qty)) {
    throw Error('数量或单价格式不正确');
  }
  return multiplyDecimalToMinor(price, qty, unit)!.toString();
}

export function remaining(total: string, used: string[]) {
  const [d, ...rest] = [total, ...used].map(decimal);
  const scale = Math.max(d.scale, ...rest.map((x) => x.scale));
  const scaled = (a: typeof d) => a.v * 10n ** BigInt(scale - a.scale);
  const v = rest.reduce((n, x) => n - scaled(x), scaled(d));
  return v > 0n ? print(v, scale) : '0';
}

// A full row switches suppliers. Reduce the first supplier's quantity to split a row.
export function chooseOffer<T extends { itemId: string; versionId: string; qty: string }>(
  selected: T[],
  offer: T,
  balance: string,
) {
  const others = selected.filter((p) => p.itemId !== offer.itemId || p.versionId !== offer.versionId);
  const row = others.filter((p) => p.itemId === offer.itemId);
  const available = remaining(
    balance,
    row.map((p) => p.qty),
  );
  if (available === '0') return [...others.filter((p) => p.itemId !== offer.itemId), offer];
  const qty = remaining(offer.qty, [available]) === '0' ? offer.qty : available;
  return [...others, { ...offer, qty }];
}
