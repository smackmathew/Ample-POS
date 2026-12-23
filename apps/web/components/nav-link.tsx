'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

/** A sidebar link that shows when you're on its page (or one below it, unless `exact`), or on one of `also`. */
export function NavLink({ href, exact, also, children }: { href: string; exact?: boolean; also?: string[]; children: ReactNode }) {
  const path = usePathname();
  const under = (h: string) => path === h || path.startsWith(`${h}/`);
  const active = (exact ? path === href : under(href)) || (also ?? []).some(under);
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={`block rounded-lg px-3 py-1.5 text-sm transition ${active ? 'bg-brand-soft font-medium text-brand' : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'}`}
    >
      {children}
    </Link>
  );
}
