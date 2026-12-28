import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'client/src';

function listOwnedFiles(ext: '.css' | '.tsx'): string[] {
  return readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter(
    (rel) =>
      rel.endsWith(ext) &&
      !/^components\/(business-ui|ui\/icons)\//.test(rel),
  );
}

test('根目录 DESIGN.md 存在且包含完整 8 个标准章节', () => {
  assert.equal(existsSync('DESIGN.md'), true, '项目根目录必须存在 DESIGN.md');
  const doc = readFileSync('DESIGN.md', 'utf8');
  for (const heading of [
    '## 1. Overview',
    '## 2. Colors',
    '## 3. Typography',
    '## 4. Layout & Spacing',
    '## 5. Elevation and Depth',
    '## 6. Shapes',
    '## 7. Components',
    '## 8. Do\'s and Don\'ts',
  ]) {
    assert.ok(doc.includes(heading), `DESIGN.md 缺少标准章节：${heading}`);
  }
});

test('全站自有 CSS 与 TSX 严禁出现任何小于 12px 的字号', () => {
  const hits: string[] = [];

  for (const rel of listOwnedFiles('.css')) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split('\n');
    lines.forEach((line, idx) => {
      for (const m of line.matchAll(/font-size\s*:\s*([0-9]+(?:\.[0-9]+)?)px\b/gi)) {
        if (Number(m[1]) < 12) {
          hits.push(`${rel}:${idx + 1} (${m[0]})`);
        }
      }
    });
  }

  for (const rel of listOwnedFiles('.tsx')) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split('\n');
    lines.forEach((line, idx) => {
      for (const m of line.matchAll(/\btext-\[([0-9]+(?:\.[0-9]+)?)px\]/g)) {
        if (Number(m[1]) < 12) {
          hits.push(`${rel}:${idx + 1} (${m[0]})`);
        }
      }
    });
  }

  assert.deepEqual(hits, [], `禁止小于 12px 的字号残留：${hits.join(', ')}`);
});

test('非色彩设计令牌棘轮护栏：圆角、半像素字号、z-index 与 !important 只许减不许增', () => {
  const radii = new Set<string>();
  const zIndexes = new Set<string>();
  let importantCount = 0;
  let halfPxCount = 0;

  for (const rel of listOwnedFiles('.css')) {
    const css = readFileSync(join(ROOT, rel), 'utf8');
    importantCount += (css.match(/!important/g) ?? []).length;
    for (const m of css.matchAll(/border-radius\s*:\s*([^;{}]+);/g)) {
      radii.add(m[1].trim());
    }
    for (const m of css.matchAll(/z-index\s*:\s*([^;{}]+);/g)) {
      zIndexes.add(m[1].trim());
    }
    for (const m of css.matchAll(/font-size\s*:\s*([0-9]+\.[0-9]+)px\b/gi)) {
      if (!Number.isInteger(Number(m[1]))) halfPxCount += 1;
    }
  }

  for (const rel of listOwnedFiles('.tsx')) {
    const tsx = readFileSync(join(ROOT, rel), 'utf8');
    for (const m of tsx.matchAll(/\btext-\[([0-9]+\.[0-9]+)px\]/g)) {
      if (!Number.isInteger(Number(m[1]))) halfPxCount += 1;
    }
  }

  // 棘轮上限锁定彻底扫清后的全新极净基线，后续迭代只能继续收敛、禁止反弹
  assert.equal(halfPxCount, 0, `全站禁止半像素字号（如 12.5px / 13.5px），发现 ${halfPxCount} 处`);
  assert.ok(radii.size <= 15, `CSS 圆角离散值数量反弹：${radii.size} > 15`);
  assert.ok(zIndexes.size <= 20, `CSS z-index 离散值数量反弹：${zIndexes.size} > 20`);
  assert.ok(importantCount <= 38, `CSS !important 数量反弹：${importantCount} > 38`);
});
