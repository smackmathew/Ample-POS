"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

interface Target {
  href: string;
  exact?: boolean;
  also?: string[];
}

/** Whether a menu item is the page you're on (or one below it, unless `exact`), or one of its `also` pages. */
function isActive(path: string, { href, exact, also }: Target): boolean {
  const under = (h: string) => path === h || path.startsWith(`${h}/`);
  return (exact ? path === href : under(href)) || (also ?? []).some(under);
}

/** A sidebar link: navy on pale navy when it's the page you're on. */
export function NavLink({
  children,
  ...target
}: Target & { children: ReactNode }) {
  const active = isActive(usePathname(), target);
  return (
    <Link
      href={target.href}
      aria-current={active ? "page" : undefined}
      className={`block rounded-lg px-3 py-1.5 text-sm transition ${active ? "bg-navy-tint font-medium text-navy" : "text-stone-600 hover:bg-stone-100 hover:text-stone-900"}`}
    >
      {children}
    </Link>
  );
}

/** A titled menu group in a thin box: green, or navy when it holds the page you're on. */
export function NavGroup({
  title,
  items,
  children,
}: {
  title: string;
  items: Target[];
  children: ReactNode;
}) {
  const path = usePathname();
  const holdsActive = items.some((item) => isActive(path, item));
  return (
    <div
      className={`overflow-hidden rounded-xl border ${holdsActive ? "border-navy" : "border-brand"}`}
    >
      <p className="bg-brand-soft px-4 py-1.5 text-[11px] font-semibold tracking-wider text-brand uppercase">
        {title}
      </p>
      {children}
    </div>
  );
}
