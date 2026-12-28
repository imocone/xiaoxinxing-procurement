import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesName } from '../../client/src/utils/name-search';

test('单字母按名称开头搜索，带编号也能找设备', () => {
  assert.ok(matchesName('q', '青峰矿装'));
  assert.ok(!matchesName('q', '北方橡胶机械'));
  assert.ok(matchesName('E', 'QY-PSYX-ESJ-P2 颚式破碎机'));
  assert.ok(matchesName('华', '华宇科技'));
});
test('首字母、全拼、中文关键词和全角输入均可搜索', () => {
  for (const key of ['ＨＹＫＪ', 'hYkJ', 'huayu keji', '华宇', 'hyk'])
    assert.ok(matchesName(key, '华宇科技股份有限公司'), key);
  assert.ok(matchesName('qfkz', '青峰矿装'));
  assert.ok(matchesName('ESPSJ', '颚式破碎机 粗碎'));
  assert.ok(!matchesName('qfkz', '华宇科技'));
});
test('设备编号、厂家编号和混合型号可搜索，空项不误命中', () => {
  assert.ok(matchesName('qypsyxesjp2', 'QY-PSYX-ESJ-P2'));
  assert.ok(matchesName('sup0019', undefined, 'SUP-0019'));
  assert.ok(matchesName('mqy3245', 'MQY 3245'));
  assert.ok(!matchesName('b', '', null));
  assert.ok(matchesName(' '));
});
