import test from 'node:test';
import assert from 'node:assert/strict';
import type { QuoteLineDto } from '../../shared/api.interface';
import {
  explainPrice,
  summarizeLinePricing,
  summarizeQuoteAddons,
} from '../../client/src/pages/workbench/quote-origin';

const row = (id: string, amount: string, parent?: string) => ({
  id, supplierLineTotalMinor: amount, supplierItemName: id, itemLinks: [],
  pricingRole: parent ? 'separate_fee' : 'single_item', responseType: 'offered',
  feeBindingMode: parent ? 'mandatory' : null, requiredWithQuoteLineId: parent,
} as unknown as QuoteLineDto);

test('主机和费用共用同一组价，其他组的费用不计入', () => {
  const host = row('浓缩机','30000000');
  host.itemLinks = [{itemCode:'QY-WJF-NMJ-C1'}] as QuoteLineDto['itemLinks'];
  const fee = row('钢槽体','37800000',host.id);
  const lines = [host, fee, row('另一组','11800000','另一个主机')];
  const price = explainPrice(fee, lines, undefined, String);
  assert.equal(price.label, '随 C1 计价');
  assert.match(price.detail ?? '', /= 67800000/);
  assert.equal(price.groupTotal, null);
  assert.equal(explainPrice(host,lines,undefined,String).groupTotal, '67800000');
  assert.equal(price.detail, explainPrice(host, lines, undefined, String).detail);
});
test('原报未能对号时只说明对应关系，不作降档结论', () => {
  const orphan = row('搅拌槽','10500000');
  const status = explainPrice(orphan,[orphan],undefined,String);
  assert.equal(status.unresolved, true);
  assert.equal(status.label, '对应待核');
});
test('未挂我方编号也可以按原报组价，不能把厂家规格当编号', () => {
  const host = row('主机','84200000');
  const lines = [host, row('槽','276000000',host.id), row('加药','22400000',host.id)];
  assert.match(explainPrice(host,lines,undefined,String).detail ?? '', /= 382600000/);
  assert.equal(explainPrice(host,lines,undefined,String).unresolved,true);
});
test('我方核对保留空号、错号与所选设备的区别', () => {
  const line = row('加温前浓缩机','30000000');
  line.itemLinks = [{itemCode:'QY-WJF-NMJ-C1'}] as QuoteLineDto['itemLinks'];
  const origin = {order:1,kind:'reviewed' as const,code:null,originalMinor:'30000000',note:'核对用途及型号',
    review:{code:'QY-WJF-NMJ-C1',sentRevisionId:'a',currentRevisionId:'b',basis:'用途',distinction:'型号',pins:[]}};
  assert.equal(explainPrice(line,[line],origin,String).label,'原单未填号 · 我方核对');
  assert.equal(explainPrice(line,[line],{...origin,code:'错号'},String).label,'原报 错号 · 我方核对');
});

test('计价说明与核对依据分行且不变更原报总额', () => {
  const host = row('主机','11500000');
  const part = row('支腿','11800000',host.id);
  const price = explainPrice(host,[host,part],{order:3,code:null,kind:'reviewed',originalMinor:'11500000',note:'按用途区分同型号工位。'},String);
  assert.equal(price.note,'按用途区分同型号工位。');
  assert.ok(price.pricing?.includes('23300000'));
  assert.ok(!price.pricing?.includes('工位'));
  assert.equal(price.groupTotal,'23300000');
});

test('summarizeLinePricing 与 summarizeQuoteAddons 准确拆出主项、分解、配套与另列配套', () => {
  const hostW3 = {
    ...row('细粒深锥浓缩机', '84200000'),
    lineNo: 7,
    itemLinks: [{ itemCode: 'QY-WKCL-NMJ-W3' }],
  } as unknown as QuoteLineDto;
  const tankW3 = {
    ...row('钢槽体及钢支腿', '276000000', hostW3.id),
    lineNo: 8,
    parentLineNo: 7,
    partKind: 'split',
    costMode: 'additional',
  } as unknown as QuoteLineDto;
  const dosingW3 = {
    ...row('絮凝剂自动制备添加装置', '22400000'),
    lineNo: 9,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: null,
    parentLineNo: 7,
    partKind: 'accessory',
    costMode: 'additional',
  } as unknown as QuoteLineDto;

  const hostC1 = {
    ...row('加温前浓缩机', '30000000'),
    lineNo: 1,
    itemLinks: [{ itemCode: 'QY-WJF-NMJ-C1' }],
  } as unknown as QuoteLineDto;
  const tankC1 = {
    ...row('钢槽体及钢支腿', '37800000', hostC1.id),
    lineNo: 2,
    parentLineNo: 1,
    partKind: 'split',
    costMode: 'additional',
  } as unknown as QuoteLineDto;

  const allLines = [hostC1, tankC1, hostW3, tankW3, dosingW3];

  // W3 同时有厂家分解 + 厂家配套：主项 84.2万 + 分解/配套 298.4万 = 合计 382.6万
  const w3 = summarizeLinePricing(hostW3, allLines, undefined, '382600000', 'QY-WKCL-NMJ-W3');
  assert.equal(w3.hostMinor, '84200000');
  assert.equal(w3.splitMinor, '276000000');
  assert.equal(w3.accessoryMinor, '22400000');
  assert.equal(w3.addonMinor, '298400000');
  assert.equal(w3.addonLabel, '分解/配套');
  assert.equal(w3.totalMinor, '382600000');
  assert.equal(w3.mandatoryItems.length, 2);

  // C1 只有厂家分解：主项 30万 + 分解 37.8万 = 合计 67.8万
  const c1 = summarizeLinePricing(hostC1, allLines, undefined, '67800000', 'QY-WJF-NMJ-C1');
  assert.equal(c1.hostMinor, '30000000');
  assert.equal(c1.addonMinor, '37800000');
  assert.equal(c1.addonLabel, '分解');
  assert.equal(c1.totalMinor, '67800000');

  // 整单口径汇总：主项 114.2万 + 分解/配套 336.2万
  const whole = summarizeQuoteAddons(allLines);
  assert.equal(whole.hasAddons, true);
  assert.equal(whole.hostMinor, '114200000');
  assert.equal(whole.addonMinor, '336200000');
  assert.equal(whole.addonLabel, '分解/配套');

  // 独立另列厂家配套（通过 accessoryParentCode 归属、未并入主项总价）
  const flotation = {
    ...row('浮选机', '5000000'),
    lineNo: 1,
    itemLinks: [{ itemCode: 'QY-XCF8' }],
  } as unknown as QuoteLineDto;
  const tailBox = {
    ...row('中尾矿箱（液位自控系统）', '5500000'),
    lineNo: 2,
    pricingRole: 'single_item',
    feeBindingMode: 'independent',
    partKind: 'accessory',
    accessoryParentCode: 'QY-XCF8',
  } as unknown as QuoteLineDto;
  const fl = summarizeLinePricing(flotation, [flotation, tailBox], undefined, null, 'QY-XCF8');
  assert.equal(fl.addonMinor, null);
  assert.equal(fl.optionalItems.length, 1);
  assert.equal(fl.optionalMinor, '5500000');
});
