import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Icon } from '../Icon';
import { Button } from './Button';

interface DrawerProps {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

export function Drawer({
  open,
  title,
  description,
  onClose,
  children,
  footer
}: DrawerProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Native close restores focus; commit controller state now, not in a queued
  // close event which may arrive after the user has reopened the drawer.
  const dismiss = (): void => { dialogRef.current?.close(); onClose(); };

  return (
    <dialog
      ref={dialogRef}
      className="drawer"
      aria-labelledby={titleId}
      aria-describedby={description ? titleId + '-desc' : undefined}
      onCancel={event => { event.preventDefault(); dismiss(); }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          const r=event.currentTarget.getBoundingClientRect();
          if(event.clientX<r.left||event.clientX>=r.right||event.clientY<r.top||event.clientY>=r.bottom) dismiss();
        }
      }}
    >
      <div className="drawer-header">
        <div>
          <h2 id={titleId} className="modal-title">
            {title}
          </h2>
          {description ? <p id={titleId + '-desc'} className="modal-description">{description}</p> : null}
        </div>
        <Button
          variant="ghost"
          size="sm"
          aria-label="关闭抽屉"
          icon={<Icon name="close" size={16} />}
          onClick={dismiss}
        />
      </div>
      <div className="drawer-body">{children}</div>
      {footer ? <div className="drawer-footer">{footer}</div> : null}
    </dialog>
  );
}
