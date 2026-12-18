import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Icon } from '../Icon';
import { Button } from './Button';

const tabTargets = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex],[contenteditable=true],[contenteditable=plaintext-only]';

function wrapTab(event: KeyboardEvent<HTMLDialogElement>): void {
  if (event.key !== 'Tab' || event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  const dialog = event.currentTarget;
  const active = document.activeElement;
  if (active?.closest('dialog[open]') !== dialog) return;
  const eligible = Array.from(dialog.querySelectorAll<HTMLElement>(tabTargets)).filter((node) => {
    if (node.tabIndex < 0 || node.matches(':disabled') || node.closest('[hidden],[inert]') ||
        !node.getClientRects().length || getComputedStyle(node).visibility !== 'visible') return false;
    for (let parent = node.parentElement; parent && parent !== dialog; parent = parent.parentElement) {
      if (parent.matches('details:not([open])') && !parent.querySelector(':scope > summary')?.contains(node)) return false;
    }
    return true;
  });
  const stops = eligible.filter((node) => {
    if (!(node instanceof HTMLInputElement) || node.type !== 'radio' || !node.name) return true;
    const group = eligible.filter((x): x is HTMLInputElement =>
      x instanceof HTMLInputElement && x.type === 'radio' && x.form === node.form && x.name === node.name
    );
    return node === (group.find(x => x.checked) ?? group[event.shiftKey ? group.length - 1 : 0]) ||
      active === node;
  }).sort((a, b) => (a.tabIndex || Number.MAX_SAFE_INTEGER) - (b.tabIndex || Number.MAX_SAFE_INTEGER));
  const first = stops[0], last = stops.at(-1);
  if (!first || !last || active === dialog || (event.shiftKey ? active === first : active === last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

interface ModalProps {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  onBack?: (() => void) | undefined;
  children: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
}

export function Modal({
  open,
  title,
  description,
  onClose,
  onBack,
  children,
  footer,
  busy = false
}: ModalProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (open && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus({ preventScroll: true });
      dialog.querySelector('.modal-body')?.scrollTo(0, 0);
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Native dialog.close() returns focus immediately, but its close event is
  // queued. Commit the controlled state in this event too, so a fast keyboard
  // reopen cannot be lost before that later event or undone by a stale one.
  const dismiss = (): void => {
    if (busy) return;
    dialogRef.current?.close();
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal"
      aria-labelledby={titleId}
      aria-describedby={description ? titleId + '-desc' : undefined}
      aria-busy={busy}
      onKeyDown={wrapTab}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy && onBack) onBack();
        else dismiss();
      }}
      onClick={(event) => {
        if (!busy && event.target === dialogRef.current) {
          const r=event.currentTarget.getBoundingClientRect();
          if(event.clientX<r.left||event.clientX>=r.right||event.clientY<r.top||event.clientY>=r.bottom) dismiss();
        }
      }}
    >
      <div className="modal-header">
        <div>
          <h2 id={titleId} className="modal-title">
            {title}
          </h2>
          {description ? <p id={titleId + '-desc'} className="modal-description">{description}</p> : null}
        </div>
        <Button
          variant="ghost"
          size="sm"
          aria-label="关闭弹窗"
          disabled={busy}
          icon={<Icon name="close" size={16} />}
          onClick={dismiss}
        />
      </div>
      <div className="modal-body">{children}</div>
      {footer ? <div className="modal-footer">{footer}</div> : null}
    </dialog>
  );
}
