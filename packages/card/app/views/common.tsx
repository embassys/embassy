import type { ComponentChildren } from "preact";
import { Icon, type IconName } from "../ui/icons.tsx";

// A view's title, with the kind of record in a neutral tile, as the apps draw a connector.
export function Heading({title, count, icon, children}: {title: string; count?: number; icon?: IconName; children?: ComponentChildren}) {
  return <div class={icon ? "view-heading with-tile" : "view-heading"}>
    {icon && <span class="kind-tile" aria-hidden="true"><Icon name={icon} size={17} /></span>}
    <div class="view-heading-text">
      <h2>{title}{count !== undefined && <span class="count">{count}</span>}</h2>
      {children && <p class="muted">{children}</p>}
    </div>
  </div>;
}

export function Empty({title, message, icon = "mail"}: {title: string; message: string; icon?: IconName}) {
  return <div class="empty-state"><Icon name={icon} size={24} /><h3>{title}</h3><p>{message}</p></div>;
}

export function Row({icon, label, value}: {icon: IconName; label: string; value?: string | number | null}) {
  if (value === undefined || value === null || value === '') return null;
  return <div class="detail-row"><Icon name={icon} /><div><span class="eyebrow">{label}</span><p>{String(value)}</p></div></div>;
}

export function BackButton({label, onClick}: {label: string; onClick: () => void}) {
  return <button type="button" class="quiet back-button" onClick={onClick}><Icon name="left" />{label}</button>;
}

// Arrow, Home and End move through a list and select, like a native listbox.
export function listKeys(buttons: (HTMLButtonElement | null)[], index: number, size?: number) {
  return (event: KeyboardEvent) => {
    const count = size ?? buttons.length;
    let next: number | undefined;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (index + 1) % count;
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (index + count - 1) % count;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = count - 1;
    if (next !== undefined) { event.preventDefault(); buttons[next]?.focus(); buttons[next]?.click(); }
  };
}

export const narrow = () => matchMedia('(max-width: 600px)').matches;
