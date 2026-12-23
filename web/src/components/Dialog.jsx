import { useEffect, useId, useRef } from 'react';

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])', 'select:not([disabled])', 'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * The one shell of every dialog: a backdrop and a panel with role="dialog", aria-modal, named by its
 * title. On opening, focus goes to `initialFocus` (a ref), else stays on the field that took it with
 * autoFocus, else goes to the panel; Tab and Shift+Tab stay inside; Escape and a tap on the backdrop
 * call `onClose`, also when focus has left the panel for the page behind (the top-most dialog only);
 * on closing, focus goes back to what had it before, or to `main` when that is gone. `actions` sit
 * in the header between the title and the close button.
 */
export default function Dialog({ title, onClose, className = '', children, initialFocus, actions }) {
  const titleId = useId();
  const panel = useRef(null);
  const latestClose = useRef(onClose);
  useEffect(() => { latestClose.current = onClose; });
  useEffect(() => {
    const before = document.activeElement;
    const node = panel.current;
    if (initialFocus?.current) initialFocus.current.focus();
    else if (!node.contains(document.activeElement)) node.focus();
    // The page behind is not inert: focus can leave the panel (a click on the page, a screen reader).
    // From there Escape still closes the top-most dialog, and Tab comes back to its first control.
    const outside = (e) => {
      const open = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (open[open.length - 1] !== node || node.contains(document.activeElement)) return;
      if (e.key === 'Escape') latestClose.current();
      if (e.key !== 'Tab') return;
      e.preventDefault();
      (node.querySelector(FOCUSABLE) ?? node).focus();
    };
    document.addEventListener('keydown', outside);
    return () => {
      document.removeEventListener('keydown', outside);
      // What opened it may be gone (a row deleted from its form): focus goes to the main region.
      if (before?.isConnected) before.focus();
      else document.querySelector('main')?.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on opening and closing: later renders keep the focus where the owner put it
  }, []);
  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const controls = [...panel.current.querySelectorAll(FOCUSABLE)];
    const first = controls[0];
    const last = controls[controls.length - 1];
    const at = document.activeElement;
    if (e.shiftKey && (at === first || at === panel.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && at === last) {
      e.preventDefault();
      first.focus();
    }
  };
  const close = <button className="icon-btn" aria-label="Close dialog" onClick={onClose}>✕</button>;
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()} onKeyDown={onKeyDown}>
      <div className={`modal ${className}`.trim()} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={panel}>
        <div className="modal-header">
          <h2 id={titleId}>{title}</h2>
          {actions ? <div className="header-actions">{actions}{close}</div> : close}
        </div>
        {children}
      </div>
    </div>
  );
}
