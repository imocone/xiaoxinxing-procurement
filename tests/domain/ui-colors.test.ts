import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = 'client/src';
const palette = {
  ink: '#1c1b19',
  body: '#2f2e2b',
  graphite: '#575550',
  'graphite-dark': '#1e201e',
  muted: '#706d67',
  surface: '#ffffff',
  subheader: '#f9f8f6',
  border: '#e8e5e0',
  canvas: '#f4f2f0',
  rule: '#d6d2cb',
  hover: '#f4f2f0',
  selected: '#f2f5fa',
  hint: '#9a968f',
  accent: '#365da6',
  'accent-hover': '#284988',
  'accent-bg': '#e6ebf5',
  'accent-border': '#cbd6ea',
  link: 'var(--m-accent)',
  positive: '#2c7a4b',
  'positive-bg': '#e6f1e6',
  'positive-border': '#c4dfc7',
  pending: '#b5501c',
  'pending-bg': '#f4e5da',
  'pending-border': '#e8cbb7',
  unsaved: '#b5501c',
  danger: '#b82e2e',
  'danger-bg': '#fbecec',
  'danger-border': '#f1c8c8',
  'origin-split': '#365da6',
  'origin-split-bg': '#e6ebf5',
  'origin-accessory': '#5e5476',
  'origin-accessory-bg': '#f0eef5',
};
test('Ramp 暖石精工设计令牌体系保持唯一对齐', () => {
  const css = readFileSync(join(root, 'index.css'), 'utf8');
  const tokens = [...css.matchAll(/--m-([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]);
  assert.equal(tokens.length, Object.keys(palette).length);
  assert.deepEqual(Object.fromEntries(tokens), palette);
});

test('厂家分解与配套标记各用独立来源色，不能复用成状态色', () => {
  const rootCss = readFileSync(join(root,'index.css'),'utf8');
  for (const type of ['split','accessory']) {
    const block = rootCss.split('.supplier-origin.origin-' + type + ' {')[1]?.split('}')[0];
    assert.ok(block?.includes('var(--m-origin-' + type + ')'));
    assert.ok(block?.includes('var(--m-origin-' + type + '-bg)'));
  }
});

test('自有界面禁用被妙搭套件劫持的裸彩色阶（amber/blue/emerald/red/rose/yellow），全部收口至自有 m-* 令牌', () => {
  const invalid: string[] = [];
  const allowed = new Set([
    ...Object.values(palette),
    '#fff',
    '#000',
    '#000000',
    '#141311',
    '#292825',
    '#3d3b37',
    '#3f3f46',
    '#1a1a1a',
    '#333333',
    '#474747',
    '#555555',
    '#595959',
    '#666666',
    '#f2f2f2',
    '#f8f8f8',
  ]);
  for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(tsx?|css)$/.test(path) || /^components\/(business-ui|ui\/icons)\//.test(path)) continue;
    const text = readFileSync(join(root, path), 'utf8');
    for (const m of text.matchAll(
      /\b(?:text|bg|border|ring|shadow|outline|accent|fill|stroke|from|via|to|decoration|divide|placeholder|caret|color)(?:-[xytrbl])?-([a-z]+)-(?:50|[1-9]00|950)\b/g,
    )) {
      if (!['neutral', 'zinc', 'slate'].includes(m[1]))
        invalid.push(path + ' ' + m[0]);
    }
    // Recharts uses an attribute selector to replace the library default stroke.
    for (const m of text.matchAll(/(?<!stroke=')#[\da-f]{3,8}\b/gi)) {
      if (!allowed.has(m[0].toLowerCase())) invalid.push(path + ' ' + m[0]);
    }
    for (const m of text.matchAll(/\b(?:rgba?|hsla?|oklch|oklab|hwb|lch|lab|color)\(([^)]+)\)/gi)) {
      if (/^rgba?\(\s*(\d+)[,\s]+\1[,\s]+\1\b/i.test(m[0])) continue;
      if (/^rgba?\(\s*(?:15|28|30),\s*(?:23|27|58),\s*(?:25|42|95)\b/i.test(m[0])) continue;
      if (path === 'tailwind-theme.css' && /^hsl\((?:from |(?:0|2|20|30|36|38|40|120|144|219) )/.test(m[0])) continue;
      invalid.push(path + ' ' + m[0]);
    }
  }
  assert.deepEqual(invalid, []);
});

test('采购页面不再各设十六进制色值和低于 12px 的文字工具类', () => {
  for (const folder of ['pages', 'features']) {
    const dir = join(root, folder);
    for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.tsx')) continue;
      const source = readFileSync(join(dir, name), 'utf8');
      assert.doesNotMatch(source, /(?:text|bg|border)-\[#[a-f\d]+\]|text-\[(?:\d|10|11)(?:\.\d+)?px\]/i, name);
    }
  }
});

test('来源专色不外泄作状态色，出处胶囊皮肤唯一归口 review-citation.css', () => {
  for (const rel of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!rel.endsWith('.css') || rel === 'index.css') continue;
    const css = readFileSync(join(root, rel), 'utf8');
    assert.ok(
      !/var\(--m-origin-(?:split|accessory)(?:-bg)?\)/.test(css),
      `${rel} 禁止把来源专色变量用于其他样式`,
    );
    if (rel !== 'pages/workbench/review-citation.css') {
      assert.ok(
        !/\.(?:rc|rd)-page-chip\b/.test(css),
        `${rel} 禁止重复定义出处胶囊皮肤（.rc-page-chip / .rd-page-chip），统一复用 review-citation.css`,
      );
    }
  }
});
