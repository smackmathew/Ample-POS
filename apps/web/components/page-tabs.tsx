import Link from 'next/link';

/** Tabs across the top of a page whose parts live at their own addresses, e.g. Business details and its Locations & taxes. */
export function PageTabs({ label, tabs, current }: { label: string; tabs: { href: string; label: string }[]; current: string }) {
  return (
    <nav className="flex gap-1 border-b border-stone-200" aria-label={label}>
      {tabs.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          aria-current={t.href === current ? 'page' : undefined}
          className={`-mb-px border-b-2 px-3 py-2 text-sm ${t.href === current ? 'border-brand font-medium text-brand' : 'border-transparent text-stone-600 hover:text-stone-900'}`}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

export const businessTabs = (tenantId: string) => [
  { href: `/b/${tenantId}/business`, label: 'Details' },
  { href: `/b/${tenantId}/locations`, label: 'Locations & taxes' },
];

/** Today is for doing tasks; Checklists, for whoever may build them. */
export const taskTabs = (tenantId: string, canManage: boolean) => [
  { href: `/b/${tenantId}/tasks`, label: 'Today' },
  ...(canManage ? [{ href: `/b/${tenantId}/tasks/manage`, label: 'Checklists' }] : []),
];
