import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BASE_LEFT_BY_SLOTS,
  anchorHorizontalScroll,
  clampSlots,
  magnetizeSlots,
  nextZoomStop,
  comparisonLayout,
  maxReadableSlots,
  sliderValueToSlots,
  slotsToSliderValue,
  stepVendorScroll,
  visibleVendorRange,
} from '../../client/src/pages/workbench/comparison-layout';

test('1232px 桌面下 1–5 家适屏依次铺满，基准列按 188/188/168/152/140 递减且第 5 档 >= 210px', () => {
  for (let n = 1; n <= 5; n++) {
    const layout = comparisonLayout(1232, n, 'fit', false);
    assert.equal(layout.slots, n);
    assert.equal(layout.maxSlots, 5);
    assert.equal(layout.fitSlots, n);
    assert.equal(layout.isFit, true);
    assert.equal(layout.left, BASE_LEFT_BY_SLOTS[n - 1]);
    assert.equal(layout.width, 1232);
    assert.equal(layout.scale, 1);
    assert.equal(layout.overflow, false);
    assert.ok(layout.vendor >= 210, `第 ${n} 档单家列宽应 >= 210px，实际 ${layout.vendor}`);
  }
  // 1272px 视口扣除页面内边距和边线后仍可放下五家。
  assert.equal(maxReadableSlots(1222, 5), 5);
  // 兼容只读调用方（如 UnifiedComparisonTable 传入 100 表示适屏）
  const legacyFit = comparisonLayout(1232, 5, 100, false);
  assert.equal(legacyFit.slots, 5);
  assert.equal(legacyFit.left, 140);
  assert.equal(legacyFit.width, 1232);
});

test('选 6 家以上明细至多 5 家，显示 1–5 / 6，按整家右移一步显示 2–6 / 6', () => {
  const layout = comparisonLayout(1232, 6, 'fit', false);
  assert.equal(layout.slots, 5);
  assert.equal(layout.maxSlots, 5);
  assert.equal(layout.overflow, true);
  assert.ok(layout.width > 1232);

  const maxScrollLeft = layout.width - 1232;
  const initial = visibleVendorRange(0, layout.step, 6, layout.slots, maxScrollLeft);
  assert.equal(initial.label, '1–5 / 6');

  const movedRight = stepVendorScroll(0, layout.step, 6, layout.slots, 1, maxScrollLeft);
  assert.equal(movedRight.targetIndex, 1);
  const afterRight = visibleVendorRange(
    movedRight.left,
    layout.step,
    6,
    layout.slots,
    maxScrollLeft,
  );
  assert.equal(afterRight.label, '2–6 / 6');

  // 已经在最右侧再右移保持不动
  const clampedRight = stepVendorScroll(
    movedRight.left,
    layout.step,
    6,
    layout.slots,
    1,
    maxScrollLeft,
  );
  assert.equal(clampedRight.targetIndex, 1);

  // 向左移回第一家
  const movedLeft = stepVendorScroll(
    movedRight.left,
    layout.step,
    6,
    layout.slots,
    -1,
    maxScrollLeft,
  );
  assert.equal(movedLeft.targetIndex, 0);
  assert.equal(
    visibleVendorRange(movedLeft.left, layout.step, 6, layout.slots, maxScrollLeft).label,
    '1–5 / 6',
  );
});

test('滑块方向为左缩右放（1 对应最多家数，maxSlots 对应 1 家）且双向可逆', () => {
  for (let max = 1; max <= 5; max++) {
    assert.equal(slotsToSliderValue(max, max), 1);
    assert.equal(slotsToSliderValue(1, max), max);
    for (let s = 1; s <= max; s++) {
      const slider = slotsToSliderValue(s, max);
      assert.equal(sliderValueToSlots(slider, max), s);
    }
  }
  assert.equal(clampSlots(0, 5), 1);
  assert.equal(clampSlots(9, 5), 5);
});

test('手动列宽独立于选择数量，少选保留空位，多选整列横移', () => {
  // 5 家手动放大到 2 家
  const manual2 = comparisonLayout(1232, 5, { mode: 'manual', slots: 2 }, false);
  assert.equal(manual2.slots, 2);
  assert.equal(manual2.isFit, false);
  assert.equal(manual2.left, 188);
  assert.equal(manual2.overflow, true);

  // 减到一家时仍按四列宽度靠左显示
  const shrunkCount = comparisonLayout(1232, 1, { mode: 'manual', slots: 4 }, false);
  assert.equal(shrunkCount.slots, 4);
  assert.equal(shrunkCount.width, shrunkCount.left + shrunkCount.step);
  assert.equal(shrunkCount.choose, true);
  assert.equal(shrunkCount.overflow, false);

  // 厂家加回 5 家时，手动模式保留 4 家密度，而非覆盖回 5 家
  const restoredManual = comparisonLayout(1232, 5, { mode: 'manual', slots: 4 }, false);
  assert.equal(restoredManual.slots, 4);
  assert.equal(restoredManual.isFit, false);

  // 无厂家时保持安全几何
  const empty = comparisonLayout(1232, 0, 'fit', false);
  assert.equal(empty.width, 1232);
  assert.equal(empty.overflow, false);
  assert.equal(empty.slots, 1);
});

test('窄屏、大屏与已选版本 4 小列表按可读宽度自动限幅', () => {
  // 820px 平板：选 5 家自动限幅为 3 家，每家仍 >= 210px
  assert.equal(maxReadableSlots(820, 5, false), 3);
  const tablet = comparisonLayout(820, 5, 'fit', false);
  assert.equal(tablet.slots, 3);
  assert.ok(tablet.vendor >= 210);

  // 375px 手机：固定左侧基准，单家翻看
  assert.equal(maxReadableSlots(375, 5, false), 1);
  const phone = comparisonLayout(375, 5, 'fit', false);
  assert.equal(phone.slots, 1);
  assert.ok(phone.left >= 114);
  assert.ok(phone.vendor >= 210);

  // 已选版本 4 小列表 (sheet = true)：1232px 下 3 家可读，1920px 大屏可排 5 家
  const sheetDesktop = comparisonLayout(1232, 5, 'fit', true);
  assert.equal(sheetDesktop.slots, 3);
  assert.ok(sheetDesktop.vendor >= 320);
  const sumCols =
    sheetDesktop.sheetCols.model +
    sheetDesktop.sheetCols.qty +
    sheetDesktop.sheetCols.up +
    sheetDesktop.sheetCols.tot;
  assert.equal(sumCols, Math.round(sheetDesktop.vendor));

  const sheetWide = comparisonLayout(1920, 5, 'fit', true);
  assert.equal(sheetWide.slots, 5);
  assert.equal(sheetWide.width, 1920);
  assert.equal(sheetWide.overflow, false);
});

test('切换密度时水平锚定首个完整厂家，末尾允许往前补齐避免右侧留空', () => {
  const oneCol = comparisonLayout(1232, 6, { mode: 'manual', slots: 1 }, false);
  const fiveCols = comparisonLayout(1232, 6, { mode: 'manual', slots: 5 }, false);
  const twoCols = comparisonLayout(1232, 6, { mode: 'manual', slots: 2 }, false);
  const threeCols = comparisonLayout(1232, 6, { mode: 'manual', slots: 3 }, false);

  // 场景 1：单家停在第 6 家（索引 5），切回每屏 5 家 -> 自动往前补齐到第 2–6 家（索引 1）
  const fromLast = anchorHorizontalScroll(
    5 * oneCol.step,
    oneCol.step,
    fiveCols.step,
    6,
    5,
    fiveCols.width - 1232,
  );
  assert.equal(fromLast.anchorIndex, 5);
  assert.equal(fromLast.startIndex, 1);
  assert.equal(
    visibleVendorRange(fromLast.left, fiveCols.step, 6, 5, fiveCols.width - 1232).label,
    '2–6 / 6',
  );

  // 场景 2：2 家停在 3–4 / 6（索引 2），切到每屏 3 家 -> 锚定第 3 家，显示 3–5 / 6
  const fromMid = anchorHorizontalScroll(
    2 * twoCols.step,
    twoCols.step,
    threeCols.step,
    6,
    3,
    threeCols.width - 1232,
  );
  assert.equal(fromMid.anchorIndex, 2);
  assert.equal(fromMid.startIndex, 2);
  assert.equal(
    visibleVendorRange(fromMid.left, threeCols.step, 6, 3, threeCols.width - 1232).label,
    '3–5 / 6',
  );

  // 场景 3：第 1 家滚出半截，首个完整可见厂家是第 2 家（索引 1）
  const partial = anchorHorizontalScroll(
    Math.round(twoCols.step * 0.4),
    twoCols.step,
    threeCols.step,
    6,
    3,
    threeCols.width - 1232,
  );
  assert.equal(partial.anchorIndex, 1);
  assert.equal(partial.startIndex, 1);
});

test('选一家可缩到五列，追加供应商不改变列宽，适屏才按数量铺满', () => {
  for (const viewport of [1222, 1232, 1870]) {
    for (let count = 1; count <= 5; count++) {
      const auto = comparisonLayout(viewport, count, 'fit');
      assert.equal(auto.slots, count);
      assert.equal(auto.maxSlots, 5);
      assert.equal(auto.spare, 0);
      assert.equal(auto.choose, false);
      const manual = comparisonLayout(viewport, count, {mode:'manual', slots:5});
      assert.equal(manual.slots, 5);
      assert.equal(manual.fitSlots, count);
      assert.equal(manual.isFit, false);
      assert.equal(manual.vendor, comparisonLayout(viewport, 5, 'fit').vendor);
      assert.equal(manual.choose, count < 5);
      assert.ok(Math.abs(manual.spare - (5-count)*manual.step) < 1);
    }
  }
  for (const sheet of [false, true]) {
    const narrow = comparisonLayout(820, 1, {mode:'manual',slots:5},sheet);
    assert.equal(narrow.slots, comparisonLayout(820,5,'fit',sheet).slots);
    assert.equal(narrow.fitSlots, 1);
  }
});

test('连续拖动可以停在分数列，靠近整列有吸附，离开吸附区没有宽度跳变', () => {
  for (const n of [1,2,3,4,5]) {
    for (const delta of [-0.06, 0, 0.06]) assert.equal(magnetizeSlots(n + delta), n);
  }
  for (const n of [1.5, 2.35, 3.5, 4.6]) {
    const mapped = sliderValueToSlots(slotsToSliderValue(n, 5), 5);
    assert.ok(Math.abs(mapped - n) < 1e-8);
    assert.equal(magnetizeSlots(n), n);
    assert.equal(nextZoomStop(n, -1), Math.floor(n));
    assert.equal(nextZoomStop(n, 1), Math.ceil(n));
  }
  for (const sheet of [false, true]) {
    let prior = comparisonLayout(1920, 1, 1, sheet);
    for (let tick = 1001; tick <= 5000; tick++) {
      const current = comparisonLayout(1920, 1, magnetizeSlots(tick / 1000), sheet);
      assert.ok(current.vendor <= prior.vendor && prior.vendor - current.vendor < 3);
      assert.ok(Math.abs(prior.left - current.left) < 0.05);
      assert.ok(!current.choose || current.spare >= 148 + current.gap);
      prior = current;
    }
  }
});

test('分数列不产生小数厂家编号，末尾的部分列可以横移看到完整报价', () => {
  const view = comparisonLayout(1232, 4, {mode:'manual',slots:2.5});
  const max = view.width - 1232;
  assert.equal(view.slots, 2.5);
  assert.equal(view.left, 178);
  assert.equal(visibleVendorRange(0, view.step, 4, view.slots, max).label,'1–2 / 4');
  const end = stepVendorScroll(view.step,view.step,4,2.5,1,max);
  assert.equal(end.left,max);
  assert.equal(visibleVendorRange(max,view.step,4,2.5,max).label,'3–4 / 4');
  assert.equal(stepVendorScroll(max,view.step,4,2.5,-1,max).left,Math.round(view.step));
  const partial = comparisonLayout(1232,2,{mode:'manual',slots:2.1});
  assert.equal(partial.choose,false);
  assert.equal(comparisonLayout(1232,2,2.5).choose,true);
});
