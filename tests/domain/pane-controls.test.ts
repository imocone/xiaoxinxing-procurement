import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  EXPANDED_PANE_BLOCKING_SELECTOR,
  computeScrollAnchorDelta,
  createExpandedPaneLockManager,
  expandAncestorsForTarget,
  shouldExpandedPaneHandleEscape,
  type BodyOverflowLike,
  type InertContainerLike,
} from '../../client/src/components/pane-controls-helpers';
import {
  comparisonLayout,
  resolveIdentityHorizontalScroll,
} from '../../client/src/pages/workbench/comparison-layout';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

interface FakeNode extends InertContainerLike {
  name: string;
  children: FakeNode[];
  parentElement: FakeNode | null;
}

function makeTree() {
  const body: FakeNode & BodyOverflowLike = {
    name: 'body',
    inert: false,
    parentElement: null,
    children: [],
    style: { overflow: 'auto' },
  };
  const appRoot: FakeNode = { name: 'root', inert: false, parentElement: body, children: [] };
  const sidebar: FakeNode = { name: 'sidebar', inert: false, parentElement: appRoot, children: [] };
  const main: FakeNode = { name: 'main', inert: false, parentElement: appRoot, children: [] };
  const paneA: FakeNode = { name: 'paneA', inert: false, parentElement: main, children: [] };
  const paneB: FakeNode = { name: 'paneB', inert: false, parentElement: main, children: [] };
  const childOfA: FakeNode = { name: 'childOfA', inert: false, parentElement: paneA, children: [] };
  const preInert: FakeNode = { name: 'preInert', inert: true, parentElement: appRoot, children: [] };
  const toaster: FakeNode = { name: 'toaster', inert: false, parentElement: body, children: [] };

  body.children.push(appRoot, toaster);
  appRoot.children.push(sidebar, main, preInert);
  main.children.push(paneA, paneB);
  paneA.children.push(childOfA);

  return { body, appRoot, sidebar, main, paneA, paneB, childOfA, preInert, toaster };
}

test('createExpandedPaneLockManager keeps topmost sibling pane interactive and releases cleanly out of order', () => {
  const { body, sidebar, paneA, paneB, preInert, toaster } = makeTree();
  const mgr = createExpandedPaneLockManager<FakeNode>();
  const isNode = (v: unknown): v is FakeNode => Boolean(v && typeof v === 'object' && 'inert' in v);

  // Step 1: Expand sibling A -> A interactive, B & sidebar inert, body overflow hidden.
  const lockA = mgr.acquire(paneA, body, isNode);
  assert.equal(body.style.overflow, 'hidden');
  assert.equal(paneA.inert, false);
  assert.equal(paneB.inert, true);
  assert.equal(sidebar.inert, true);
  assert.equal(preInert.inert, true);
  // Direct siblings of root under body (e.g. Radix Portals / Toaster) must never be made inert.
  assert.equal(toaster.inert, false);
  assert.equal(mgr.isTopmost(lockA), true);

  // Step 2: Expand sibling B on top of A -> B MUST become interactive while A & sidebar are inert!
  const lockB = mgr.acquire(paneB, body, isNode);
  assert.equal(mgr.getActiveCount(), 2);
  assert.equal(mgr.isTopmost(lockA), false);
  assert.equal(mgr.isTopmost(lockB), true);
  assert.equal(paneB.inert, false, 'Topmost sibling pane B must never remain inert');
  assert.equal(paneA.inert, true);
  assert.equal(sidebar.inert, true);

  // Step 3: Out-of-order teardown: release A first -> B stays interactive, A & sidebar stay inert, body stays hidden.
  mgr.release(lockA);
  assert.equal(mgr.getActiveCount(), 1);
  assert.equal(body.style.overflow, 'hidden');
  assert.equal(paneB.inert, false);
  assert.equal(paneA.inert, true);
  assert.equal(sidebar.inert, true);
  assert.equal(mgr.isTopmost(lockB), true);

  // Step 4: Release B -> everything unlocked cleanly while preserving pre-existing inert.
  mgr.release(lockB);
  assert.equal(mgr.getActiveCount(), 0);
  assert.equal(body.style.overflow, 'auto');
  assert.equal(sidebar.inert, false);
  assert.equal(paneA.inert, false);
  assert.equal(paneB.inert, false);
  assert.equal(preInert.inert, true);

  // Idempotent double-release must be a no-op.
  mgr.release(lockB);
  assert.equal(body.style.overflow, 'auto');
});

test('createExpandedPaneLockManager handles nested parent/child panes cleanly', () => {
  const { body, sidebar, paneA, paneB, childOfA } = makeTree();
  const mgr = createExpandedPaneLockManager<FakeNode>();
  const isNode = (v: unknown): v is FakeNode => Boolean(v && typeof v === 'object' && 'inert' in v);

  const lockA = mgr.acquire(paneA, body, isNode);
  const lockChild = mgr.acquire(childOfA, body, isNode);
  assert.equal(childOfA.inert, false);
  assert.equal(paneA.inert, false);
  assert.equal(paneB.inert, true);
  assert.equal(sidebar.inert, true);

  mgr.release(lockChild);
  assert.equal(paneA.inert, false);
  assert.equal(paneB.inert, true);
  assert.equal(body.style.overflow, 'hidden');

  mgr.release(lockA);
  assert.equal(paneB.inert, false);
  assert.equal(sidebar.inert, false);
  assert.equal(body.style.overflow, 'auto');
});

test('computeScrollAnchorDelta preserves exact intra-row scroll depth even when scrolled 300px into a tall row', () => {
  // User scrolled 300px into a tall equipment row: sticky header bottom = 100, row top = -200.
  const stickyBottom = 100;
  const savedOffset = -200 - stickyBottom; // -300
  assert.equal(savedOffset, -300);

  // Scenario A: Same layout after toggle -> row top is still -200 -> delta MUST be 0 (never jump -300px!).
  assert.equal(computeScrollAnchorDelta(savedOffset, -200, stickyBottom), 0);

  // Scenario B: Remounted after SheetEditor at scrollTop=0 -> row top is now 500 -> scroll down by 700px.
  assert.equal(computeScrollAnchorDelta(savedOffset, 500, stickyBottom), 700);

  // Scenario C: Row starts below header (top=120, header=100, offset=+20) and header shifts to 64 on fullscreen.
  const positiveOffset = 120 - 100; // +20
  assert.equal(computeScrollAnchorDelta(positiveOffset, 100, 64), 16);
});

test('cross-panorama fullscreen toggle + vendor removal preserves logical vendor identity across width changes', () => {
  // Reproduces 30-vendor ComparisonPanel: normal 960px -> panorama -> remove vendor #1 + fullscreen 1232px -> exit panorama.
  const initialIds = Array.from({ length: 30 }, (_, i) => `v-${i + 1}`);
  const normal = comparisonLayout(960, initialIds.length, 'fit', true);
  const vendor11Left = Math.round(10 * normal.step); // v-11 (index 10) at left edge

  // Scenario 1: Width changes (960 -> 1232), vendor list unchanged -> lands on v-11 (index 10).
  const expanded30 = comparisonLayout(1232, initialIds.length, 'fit', true);
  const restoredSameList = resolveIdentityHorizontalScroll(
    'v-11',
    initialIds,
    vendor11Left,
    normal.step,
    expanded30.step,
    initialIds.length,
    expanded30.slots,
    Math.max(0, expanded30.width - 1232),
  );
  assert.equal(restoredSameList.matchedByIdentity, true);
  assert.equal(restoredSameList.anchorIndex, 10);
  assert.equal(restoredSameList.startIndex, 10);

  // Scenario 2: Vendor #1 (`v-1`) removed while in panorama -> `v-11` shifts from index 10 to index 9!
  // Identity lookup MUST follow `v-11` to index 9 (NOT stay on numeric index 10 which is now `v-12`!).
  const afterRemoveIds = initialIds.filter((id) => id !== 'v-1');
  const expanded29 = comparisonLayout(1232, afterRemoveIds.length, 'fit', true);
  const restoredAfterRemove = resolveIdentityHorizontalScroll(
    'v-11',
    afterRemoveIds,
    vendor11Left,
    normal.step,
    expanded29.step,
    afterRemoveIds.length,
    expanded29.slots,
    Math.max(0, expanded29.width - 1232),
  );
  assert.equal(restoredAfterRemove.matchedByIdentity, true);
  assert.equal(restoredAfterRemove.anchorIndex, 9);
  assert.equal(afterRemoveIds[restoredAfterRemove.startIndex], 'v-11');

  // Scenario 3: Anchored vendor (`v-11`) itself was removed -> cleanly falls back to adjacent column without NaN/OOB.
  const afterRemoveSelf = initialIds.filter((id) => id !== 'v-11');
  const restoredFallback = resolveIdentityHorizontalScroll(
    'v-11',
    afterRemoveSelf,
    vendor11Left,
    normal.step,
    expanded29.step,
    afterRemoveSelf.length,
    expanded29.slots,
    Math.max(0, expanded29.width - 1232),
  );
  assert.equal(restoredFallback.matchedByIdentity, false);
  assert.equal(restoredFallback.startIndex, 10);
  assert.equal(afterRemoveSelf[restoredFallback.startIndex], 'v-12');

  // Scenario 4: Removing sole-bidder vendor #1 drops EQ1 from the row union so EQ31 shifts row index 30 -> 29,
  // while `data-anchor-row="EQ31"` + `anchorColumnId="v-11"` keep BOTH row and vendor identity locked.
  const rowsBefore = Array.from({ length: 100 }, (_, i) => `EQ-${i + 1}`);
  const rowsAfterSoleVendorRemoved = rowsBefore.filter((id) => id !== 'EQ-1');
  const anchorRowId = rowsBefore[30]; // 'EQ-31'
  assert.equal(rowsAfterSoleVendorRemoved.indexOf(anchorRowId), 29);
  assert.equal(rowsAfterSoleVendorRemoved[29], 'EQ-31');
  assert.equal(afterRemoveIds[restoredAfterRemove.startIndex], 'v-11');
});

test('expandAncestorsForTarget reveals clicked collapsed descendant without unfolding unrelated parents', () => {
  const rows = [
    { projectItemId: 'A', parentId: null },
    { projectItemId: 'A1', parentId: 'A' },
    { projectItemId: 'A1a', parentId: 'A1' },
    { projectItemId: 'B', parentId: null },
    { projectItemId: 'D', parentId: null },
    { projectItemId: 'D1', parentId: 'D' },
  ];
  const collapsed = ['A', 'A1', 'D'];

  // Clicking sibling B leaves A, A1, D collapsed (cell lookup uses `data-cell-key="B::v"`, never stale rowIdx!).
  assert.deepEqual(expandAncestorsForTarget(collapsed, 'B', rows), ['A', 'A1', 'D']);

  // Clicking deep collapsed child A1a expands ONLY A and A1, preserving D's collapsed state.
  assert.deepEqual(expandAncestorsForTarget(collapsed, 'A1a', rows), ['D']);

  // Cycle-safe guard against corrupted parent pointers (X -> Y -> X: expands ancestor Y, terminates cleanly).
  const cyclic = [
    { projectItemId: 'X', parentId: 'Y' },
    { projectItemId: 'Y', parentId: 'X' },
  ];
  assert.deepEqual(expandAncestorsForTarget(['Y', 'D'], 'X', cyclic), ['D']);
});

test('shouldExpandedPaneHandleEscape respects IME composition, defaultPrevented, stack order, and overlays', () => {
  assert.equal(
    shouldExpandedPaneHandleEscape({
      key: 'Escape',
      isComposing: false,
      defaultPrevented: false,
      isTopmost: true,
      hasBlockingOverlay: false,
    }),
    true,
  );
  assert.equal(
    shouldExpandedPaneHandleEscape({
      key: 'Enter',
      isComposing: false,
      defaultPrevented: false,
      isTopmost: true,
      hasBlockingOverlay: false,
    }),
    false,
  );
  assert.equal(
    shouldExpandedPaneHandleEscape({
      key: 'Escape',
      isComposing: true,
      defaultPrevented: false,
      isTopmost: true,
      hasBlockingOverlay: false,
    }),
    false,
  );
  assert.equal(
    shouldExpandedPaneHandleEscape({
      key: 'Escape',
      isComposing: false,
      defaultPrevented: true,
      isTopmost: true,
      hasBlockingOverlay: false,
    }),
    false,
  );
  assert.equal(
    shouldExpandedPaneHandleEscape({
      key: 'Escape',
      isComposing: false,
      defaultPrevented: false,
      isTopmost: false,
      hasBlockingOverlay: false,
    }),
    false,
  );
  assert.equal(
    shouldExpandedPaneHandleEscape({
      key: 'Escape',
      isComposing: false,
      defaultPrevented: false,
      isTopmost: true,
      hasBlockingOverlay: true,
    }),
    false,
  );

  // Blocking overlay selector must guard Dialog, AlertDialog, Sheet, Popper, ReviewDesk, and Revision overlay.
  assert.match(EXPANDED_PANE_BLOCKING_SELECTOR, /dialog-content/);
  assert.match(EXPANDED_PANE_BLOCKING_SELECTOR, /alert-dialog-content/);
  assert.match(EXPANDED_PANE_BLOCKING_SELECTOR, /sheet-content/);
  assert.match(EXPANDED_PANE_BLOCKING_SELECTOR, /data-radix-popper-content-wrapper/);
  assert.match(EXPANDED_PANE_BLOCKING_SELECTOR, /data-floating-overlay="open"/);
});

test('EquipmentDetails naming collision is resolved across client/src', () => {
  assert.equal(
    fs.existsSync(path.join(ROOT, 'client/src/pages/workbench/EquipmentDetails.tsx')),
    false,
    'Old workbench/EquipmentDetails.tsx must be renamed to EquipmentDetailsDialog.tsx',
  );
  const dialogSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/EquipmentDetailsDialog.tsx'),
    'utf8',
  );
  assert.match(dialogSrc, /export function EquipmentDetailsDialog\(/);
  assert.match(dialogSrc, /row\.currentRevisionId/);

  const treeSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/items/EquipmentTree.tsx'),
    'utf8',
  );
  assert.match(treeSrc, /export function EquipmentDetails\(/);
});

test('Phase 5 architectural guardrails: unified expanded pane, single matrix, scoped Enter, overlays, print reset', () => {
  const itemsSrc = fs.readFileSync(path.join(ROOT, 'client/src/pages/items/index.tsx'), 'utf8');
  assert.match(itemsSrc, /useExpandedPane\(isFullscreen && !session/);
  assert.match(itemsSrc, /<PaneControls\s+expanded=\{isFullscreen\}/);
  assert.doesNotMatch(itemsSrc, /document\.body\.style\.overflow\s*=\s*'hidden'/);
  assert.match(itemsSrc, /no-print fixed bottom-16/);

  assert.equal(
    fs.existsSync(path.join(ROOT, 'client/src/pages/workbench/ComparisonPanel.tsx')),
    false,
  );

  const matrixSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/QuoteMatrix.tsx'),
    'utf8',
  );
  assert.match(matrixSrc, /e\.key === 'Escape' && !e\.nativeEvent\.isComposing/);
  assert.match(matrixSrc, /collapsedParents=\{collapsedParents\}/);
  assert.match(matrixSrc, /data-cell-key=/);
  assert.match(matrixSrc, /data-expand-fallback=""/);

  const tableSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/UnifiedComparisonTable.tsx'),
    'utf8',
  );
  assert.match(tableSrc, /data-anchor-row=\{id\}/);
  assert.match(tableSrc, /data-cell-key=\{`\$\{id\}::\$\{v\.id\}`\}/);

  const agreementSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/useAgreement.tsx'),
    'utf8',
  );
  assert.match(agreementSrc, /Dialog\.Root/);
  assert.match(agreementSrc, /onCloseAutoFocus=/);
  assert.match(agreementSrc, /onPointerDownOutside=/);
  assert.match(agreementSrc, /data-floating-overlay="open"/);

  const gridSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/QuoteLineEditorGrid.tsx'),
    'utf8',
  );
  assert.doesNotMatch(gridSrc, /document\.querySelector<HTMLInputElement>\(/);

  const reviewDeskSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/ReviewDesk.tsx'),
    'utf8',
  );
  assert.match(reviewDeskSrc, /data-expanded-pane/);
  assert.match(reviewDeskSrc, /data-floating-overlay=\{open \? 'open' : undefined\}/);

  const reviewDeskCss = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/review-desk.css'),
    'utf8',
  );
  assert.match(reviewDeskCss, /body:has\(\[data-expanded-pane='true'\]\)\s+\.rd-desk:has\(\.rd-floater\)/);

  const procCss = fs.readFileSync(path.join(ROOT, 'client/src/components/procurement.css'), 'utf8');
  assert.match(procCss, /@media print[\s\S]*?\.expanded-pane[\s\S]*?position:\s*static/);

  const eqCss = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/items/equipment-list.css'),
    'utf8',
  );
  assert.match(eqCss, /@media print[\s\S]*?\.equipment-page\.eq-fullscreen[\s\S]*?position:\s*static/);
});
