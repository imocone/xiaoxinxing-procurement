export interface InertElementLike {
  inert: boolean;
  parentElement: InertContainerLike | null;
}

export interface InertContainerLike extends InertElementLike {
  children: Iterable<unknown>;
}

export interface BodyOverflowLike {
  style: { overflow: string };
}

export interface EscapeDecisionInput {
  key: string;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  isTopmost: boolean;
  hasBlockingOverlay: boolean;
}

/**
 * Selector matching interactive overlays that sit above an in-place expanded pane
 * (Radix Dialog / AlertDialog / Sheet / Popper / custom floating desks like ReviewDesk & Revision).
 */
export const EXPANDED_PANE_BLOCKING_SELECTOR = [
  '[data-slot="dialog-content"][data-state="open"]',
  '[data-slot="alert-dialog-content"][data-state="open"]',
  '[data-slot="sheet-content"][data-state="open"]',
  '[data-radix-popper-content-wrapper]',
  '[data-floating-overlay="open"]',
].join(',');

export function shouldExpandedPaneHandleEscape(input: EscapeDecisionInput): boolean {
  if (input.key !== 'Escape') return false;
  if (input.isComposing) return false;
  if (input.defaultPrevented) return false;
  if (!input.isTopmost) return false;
  if (input.hasBlockingOverlay) return false;
  return true;
}

/**
 * Compute exact signed scroll delta needed to restore an anchored row back to
 * its saved visual offset relative to the sticky table header bottom.
 * Supports negative offsets (when the user has scrolled deeply into a tall row).
 */
export function computeScrollAnchorDelta(
  savedOffsetFromHeader: number,
  currentAnchorRectTop: number,
  currentHeaderBottom: number,
): number {
  return currentAnchorRectTop - currentHeaderBottom - savedOffsetFromHeader;
}

/**
 * Remove only the collapsed ancestor IDs needed to reveal `targetItemId`,
 * preserving every other collapsed parent's fold state (cycle-safe).
 */
export function expandAncestorsForTarget(
  collapsedIds: readonly string[],
  targetItemId: string,
  rows: ReadonlyArray<{ projectItemId: string; parentId?: string | null }>,
): string[] {
  if (collapsedIds.length === 0) return [];
  const parentMap = new Map<string, string | null>();
  for (const row of rows) {
    parentMap.set(row.projectItemId, row.parentId ?? null);
  }
  const ancestors = new Set<string>();
  const seen = new Set<string>([targetItemId]);
  let cursor = parentMap.get(targetItemId) ?? null;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    ancestors.add(cursor);
    cursor = parentMap.get(cursor) ?? null;
  }
  if (ancestors.size === 0) return [...collapsedIds];
  return collapsedIds.filter((id) => !ancestors.has(id));
}

interface ActiveLockRecord<T extends InertElementLike> {
  id: number;
  frame: T;
  body: BodyOverflowLike | null;
  isElement: (candidate: unknown) => candidate is T;
}

function collectAncestorSiblings<T extends InertElementLike>(
  frame: T,
  body: BodyOverflowLike | null,
  isElement: (candidate: unknown) => candidate is T,
): Set<T> {
  const siblings = new Set<T>();
  for (
    let node: InertElementLike | null = frame;
    node && node.parentElement && node.parentElement !== (body as unknown);
    node = node.parentElement
  ) {
    for (const sibling of node.parentElement.children) {
      if (isElement(sibling) && sibling !== node) {
        siblings.add(sibling);
      }
    }
  }
  return siblings;
}

/**
 * Stack-aware background lock manager for in-place expanded panes.
 * Always computes `inert` relative to the topmost active pane so:
 * - The topmost pane and its ancestor chain are ALWAYS interactive (even for sibling panes).
 * - Out-of-order teardown never prematurely unlocks background or body.overflow.
 * - Elements that were already `inert` before locking are never modified.
 */
export function createExpandedPaneLockManager<T extends InertElementLike = HTMLElement>() {
  let nextId = 1;
  let savedBodyOverflow: string | null = null;
  let activeBody: BodyOverflowLike | null = null;
  const activeStack: ActiveLockRecord<T>[] = [];
  const managedInert = new Set<T>();

  function syncInertState(): void {
    if (activeStack.length === 0) {
      for (const el of managedInert) {
        el.inert = false;
      }
      managedInert.clear();
      return;
    }

    const top = activeStack[activeStack.length - 1];
    const desired = collectAncestorSiblings(top.frame, top.body, top.isElement);

    // First release any previously managed element that is no longer outside the topmost pane
    // (for example, when a sibling pane becomes the new topmost expanded pane).
    for (const el of Array.from(managedInert)) {
      if (!desired.has(el)) {
        el.inert = false;
        managedInert.delete(el);
      }
    }

    // Then lock newly outside siblings, preserving any element that was already inert externally.
    for (const el of desired) {
      if (!managedInert.has(el) && !el.inert) {
        el.inert = true;
        managedInert.add(el);
      }
    }
  }

  function acquire(
    frame: T,
    body: BodyOverflowLike | null,
    isElement: (candidate: unknown) => candidate is T,
  ): number {
    const id = nextId++;
    if (activeStack.length === 0 && body) {
      savedBodyOverflow = body.style.overflow;
      activeBody = body;
      body.style.overflow = 'hidden';
    }
    activeStack.push({ id, frame, body, isElement });
    syncInertState();
    return id;
  }

  function release(id: number): void {
    const idx = activeStack.findIndex((entry) => entry.id === id);
    if (idx === -1) return;
    const [record] = activeStack.splice(idx, 1);
    syncInertState();

    if (activeStack.length === 0) {
      const targetBody = activeBody ?? record.body;
      if (targetBody && savedBodyOverflow !== null) {
        targetBody.style.overflow = savedBodyOverflow;
      }
      savedBodyOverflow = null;
      activeBody = null;
    }
  }

  function isTopmost(id: number): boolean {
    return activeStack.length > 0 && activeStack[activeStack.length - 1].id === id;
  }

  function getActiveCount(): number {
    return activeStack.length;
  }

  return { acquire, release, isTopmost, getActiveCount };
}
