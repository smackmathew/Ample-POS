import { describe, expect, it } from 'vitest';
import {
  INCLUDED_TOOLS,
  PLANS,
  MODULES,
  billableModules,
  PLATFORM_PERMISSIONS,
  SYSTEM_ROLES,
  enabledDependents,
  hasPermission,
  knownPermissionKeys,
  missingDependencies,
  type ModuleId,
} from './index';

describe('module registry', () => {
  it('prices every module in whole cents, and only bills paid ones', () => {
    for (const m of MODULES) expect(Number.isInteger(m.monthlyPriceMinor) && m.monthlyPriceMinor >= 0).toBe(true);
    expect(billableModules(['catalog', 'pos', 'reporting', 'inventory']).map((m) => m.id)).toEqual(['inventory']);
  });

  it('includes the point of sale, reports, customers and loyalty in every plan', () => {
    for (const id of INCLUDED_TOOLS) expect(MODULES.find((m) => m.id === id)!.monthlyPriceMinor).toBe(0);
    expect(PLANS.map((p) => [p.id, p.baseMinor, p.extraLocationMinor, p.registersPerLocation])).toEqual([
      ['starter', 3900, 1900, 1],
      ['growth', 5900, 2900, 5],
      ['pro', 7900, 3900, 10],
    ]);
  });

  it('has unique module ids and permission keys', () => {
    expect(new Set(MODULES.map((m) => m.id)).size).toBe(MODULES.length);
    const keys = [...PLATFORM_PERMISSIONS, ...MODULES.flatMap((m) => m.permissions)].map((p) => p.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('only depends on registered modules, without cycles', () => {
    const ids = new Set(MODULES.map((m) => m.id));
    const visit = (id: ModuleId, path: ModuleId[]): void => {
      expect(path).not.toContain(id);
      const mod = MODULES.find((m) => m.id === id)!;
      for (const dep of mod.dependsOn) {
        expect(ids.has(dep)).toBe(true);
        visit(dep, [...path, id]);
      }
    };
    MODULES.forEach((m) => visit(m.id, []));
  });

  it('nav items reference permissions the module declares', () => {
    for (const mod of MODULES) {
      const own = new Set(mod.permissions.map((p) => p.key));
      for (const item of mod.nav) {
        if (item.permission) expect(own.has(item.permission)).toBe(true);
        for (const p of item.anyOf ?? []) expect(own.has(p)).toBe(true);
      }
    }
  });

  it('reports missing dependencies and enabled dependents', () => {
    expect(missingDependencies('inventory', new Set())).toEqual(['catalog']);
    expect(missingDependencies('inventory', new Set(['catalog']))).toEqual([]);
    expect(enabledDependents('catalog', new Set(['catalog', 'inventory', 'pos']))).toEqual(['inventory', 'pos']);
    expect(enabledDependents('catalog', new Set(['catalog', 'time-clock']))).toEqual([]);
  });
});

describe('permissions', () => {
  it('owner wildcard grants everything', () => {
    expect(hasPermission(['*'], 'pos.refund')).toBe(true);
    expect(hasPermission(['pos.sell'], 'pos.refund')).toBe(false);
  });

  it('system roles only use known permissions', () => {
    const known = knownPermissionKeys();
    for (const role of SYSTEM_ROLES.filter((r) => r.key !== 'owner')) {
      for (const p of role.permissions) expect(known.has(p)).toBe(true);
    }
  });
});
