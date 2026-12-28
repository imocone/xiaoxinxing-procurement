import React from 'react';
import { Maximize2, X } from 'lucide-react';
import {
  EXPANDED_PANE_BLOCKING_SELECTOR,
  createExpandedPaneLockManager,
  shouldExpandedPaneHandleEscape,
} from './pane-controls-helpers';

const expandedPaneLocks = createExpandedPaneLockManager<HTMLElement>();

export interface ExpandedPaneRef {
  (node: HTMLElement | null): void;
  current: HTMLElement | null;
}

// Keep the actual scroll container and editor mounted when changing the pane size.
export function useExpandedPane(
  expanded: boolean,
  setExpanded: (value: boolean) => void,
): ExpandedPaneRef {
  const [frame, setFrame] = React.useState<HTMLElement | null>(null);
  const onCloseRef = React.useRef(setExpanded);
  onCloseRef.current = setExpanded;

  const paneRef = React.useMemo<ExpandedPaneRef>(() => {
    const callback = ((node: HTMLElement | null) => {
      callback.current = node;
      setFrame((prev) => (prev === node ? prev : node));
    }) as ExpandedPaneRef;
    callback.current = null;
    return callback;
  }, []);

  React.useLayoutEffect(() => {
    if (!expanded || !frame) return;
    const previousFocus = document.activeElement;
    const lockId = expandedPaneLocks.acquire(
      frame,
      document.body,
      (el): el is HTMLElement => el instanceof HTMLElement,
    );
    frame.setAttribute('data-expanded-pane', 'true');
    frame.querySelector<HTMLElement>('[data-restore]')?.focus({ preventScroll: true });

    const handleEscape = (e: KeyboardEvent) => {
      const shouldClose = shouldExpandedPaneHandleEscape({
        key: e.key,
        isComposing: e.isComposing,
        defaultPrevented: e.defaultPrevented,
        isTopmost: expandedPaneLocks.isTopmost(lockId),
        hasBlockingOverlay: Boolean(document.querySelector(EXPANDED_PANE_BLOCKING_SELECTOR)),
      });
      if (!shouldClose) return;
      e.preventDefault();
      onCloseRef.current(false);
    };

    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('keydown', handleEscape);
      frame.removeAttribute('data-expanded-pane');
      expandedPaneLocks.release(lockId);
      const canRestorePrevious =
        previousFocus instanceof HTMLElement &&
        previousFocus !== document.body &&
        previousFocus !== document.documentElement &&
        previousFocus.isConnected &&
        !previousFocus.closest('[inert]');
      if (canRestorePrevious) {
        previousFocus.focus({ preventScroll: true });
      }
      if (!canRestorePrevious || document.activeElement !== previousFocus) {
        const isFocusableVisible = (el: HTMLElement) =>
          !el.closest('[inert]') && el.getClientRects().length > 0;
        const localTrigger = frame.isConnected
          ? frame.querySelector<HTMLElement>('[data-expand-trigger]')
          : null;
        const visibleLocalTrigger =
          localTrigger && isFocusableVisible(localTrigger) ? localTrigger : null;
        const fallbackTrigger =
          visibleLocalTrigger ??
          Array.from(document.querySelectorAll<HTMLElement>('[data-expand-trigger]')).find(
            isFocusableVisible,
          ) ??
          (frame.isConnected
            ? Array.from(frame.querySelectorAll<HTMLElement>('[data-expand-fallback]')).find(
                isFocusableVisible,
              )
            : undefined) ??
          Array.from(document.querySelectorAll<HTMLElement>('[data-expand-fallback]')).find(
            isFocusableVisible,
          ) ??
          null;
        fallbackTrigger?.focus({ preventScroll: true });
      }
    };
  }, [expanded, frame]);

  return paneRef;
}

export function PaneControls({ expanded, change, name }: {
  expanded: boolean;
  change: (value: boolean) => void;
  name: string;
}) {
  const action = expanded ? '关闭浮窗' : '最大化' + name;
  return (
    <div className="pane-controls no-print">
      <button
        type="button"
        title={expanded ? '关闭浮窗 (Esc)' : action}
        aria-label={action}
        data-restore={expanded ? '' : undefined}
        data-expand-trigger={!expanded ? '' : undefined}
        onClick={() => change(!expanded)}
      >
        {expanded ? <X size={18} /> : <Maximize2 size={16} />}
      </button>
    </div>
  );
}
