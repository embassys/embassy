/**
 * What every section of the server's admin pages shares (D40): the page's
 * data, its admin actions, and the copy box, confirmation and section they
 * are drawn with. Every call goes to `/v1/admin`, which checks the admin role
 * itself.
 */
import type { AdminData, AdminResult } from '@embassys/contracts';
import { useRef, type ReactNode } from 'react';
import { useAction } from '../../app/data';
import { useSession } from '../../app/session';
import { copyText, Dialog, FormError, useToast } from '../../app/ui/bits';
import type { Load } from '../context';
import { read, send } from '../signin';

export const adminQuery: Load<AdminData> = {
  queryKey: ['admin'],
  queryFn: () => read<AdminData>('/v1/admin'),
};

/** A day as `26 Oct`, the same on the server and in every browser. */
export function day(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

/**
 * Posts an admin action (`useAction`): its notice as a toast, then the admin
 * pages' data again, and the app's configuration, which lists the services
 * people can add. `then` sees what it answered; `onError` its refusal. A
 * page's one Save posts each of its parts in turn (`[path, body]` steps) and
 * says "Saved." once.
 */
export function useAdminAction({
  then,
  onError,
}: { then?: (result: AdminResult) => void; onError?: (error: unknown) => void } = {}) {
  const { reload } = useSession();
  const toast = useToast();
  return useAction(
    async (path: string | [string, object][], body: object = {}) => {
      const steps = typeof path === 'string' ? [[path, body] as [string, object]] : path;
      let result: AdminResult = {};
      for (const [to, sent] of steps) result = await send<AdminResult>(to, sent);
      // Off to central, to connect this server there (D165).
      if (result.go) {
        location.assign(result.go);
        return;
      }
      // A new address: the session lives there now.
      if (result.address) {
        location.assign(`${result.address}${location.pathname}`);
        return;
      }
      const notice = steps.length > 1 ? 'Saved.' : result.notice;
      if (notice) toast(notice);
      then?.(result);
      await reload();
    },
    { invalidates: [['admin']], ...(onError ? { onError } : {}) },
  );
}

/** A form field's value by name. */
export function field(form: HTMLFormElement, name: string): string {
  const input = form.elements.namedItem(name);
  return input instanceof HTMLInputElement || input instanceof HTMLSelectElement ? input.value : '';
}

/** A value to hand over or paste, with a Copy button. */
export function Copyable({ value, label = 'Copy' }: { value: string; label?: string }) {
  const toast = useToast();
  const box = useRef<HTMLElement>(null);
  return (
    <div className="addr">
      <code ref={box}>{value}</code>
      <button
        type="button"
        className="b sm"
        onClick={async () =>
          toast(
            (await copyText(value, box.current))
              ? 'Copied.'
              : 'Selected. Copy it with your keyboard.',
          )
        }
      >
        {label}
      </button>
    </div>
  );
}

/** Asks before an admin action that cannot be undone, and posts it. */
export function Confirm({
  title,
  text,
  action,
  path,
  onClose,
}: {
  title: string;
  text: string;
  action: string;
  /** The admin action to post. */
  path: string;
  onClose: () => void;
}) {
  const call = useAdminAction();
  return (
    <Dialog title={title} open onClose={onClose}>
      <p>{text}</p>
      <FormError error={call.error} />
      <div className="acts-row">
        <button
          type="button"
          className="b danger"
          disabled={call.busy}
          onClick={async () => {
            if (await call.run(path)) onClose();
          }}
        >
          {action}
        </button>
        <button type="button" className="b" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}

export function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="ygroup" id={id} aria-labelledby={`g-${id}`}>
      <div className="gh">
        <h2 id={`g-${id}`}>{title}</h2>
      </div>
      {children}
    </section>
  );
}

/** A setting that is on or off, changed as soon as it is switched. */
export function Switch({
  label,
  on,
  disabled = false,
  onChange,
}: {
  label: string;
  on: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="switch">
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={on}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <span className="sw-ui" aria-hidden="true" />
    </label>
  );
}
