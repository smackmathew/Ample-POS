import { ActionForm } from "@/components/action-form";
import { api } from "@/lib/api";
import {
  can,
  type CurrentTenant,
  type ModuleSummary,
  type Role,
} from "@/lib/types";
import {
  createRole,
  deleteRole,
  renameRole,
  saveRolePermissions,
} from "../actions";

const PLATFORM_GROUP = {
  name: "Business",
  enabled: true,
  permissions: [
    { key: "tenant.manage", description: "Edit business details" },
    { key: "locations.manage", description: "Create and edit locations" },
    { key: "members.read", description: "View team members" },
    {
      key: "members.manage",
      description: "Change member roles and suspend members",
    },
    { key: "roles.manage", description: "Create and edit roles" },
    { key: "devices.manage", description: "Register and revoke devices" },
    { key: "modules.manage", description: "Turn modules on and off" },
    { key: "audit.read", description: "View the audit log" },
    {
      key: "billing.manage",
      description: "Manage the subscription and payment method",
    },
    {
      key: "api.manage",
      description: "Create API keys and webhooks for other apps",
    },
    {
      key: "data.manage",
      description:
        "Import data from another system and export the business’s data",
    },
  ],
};

/**
 * Roles as a grid: permissions down the side, roles across the top. One Save covers every role.
 * You can only hand out permissions you hold, and only change roles that hold nothing beyond
 * yours; the server enforces both, and the grid locks those boxes so nothing is a surprise.
 */
export default async function RolesPage({
  params,
}: {
  params: Promise<{ tenantId: string }>;
}) {
  const { tenantId } = await params;
  const [roles, modules, current] = await Promise.all([
    api<Role[]>("/roles", { tenantId }),
    api<ModuleSummary[]>("/modules", { tenantId }),
    api<CurrentTenant>("/tenant", { tenantId }),
  ]);
  const mine = current.membership.permissions;
  const mayManage = can(mine, "roles.manage");
  const groups = [
    PLATFORM_GROUP,
    ...modules
      .filter((m) => m.permissions.length)
      .map((m) => ({
        name: m.name,
        enabled: m.enabled,
        permissions: m.permissions,
      })),
  ];
  const shown = new Set(groups.flatMap((g) => g.permissions.map((p) => p.key)));
  const isOwner = (r: Role) => r.key === "owner";
  // A role you may change: not the owner's, and holding nothing you don't hold yourself.
  const editable = (r: Role) =>
    mayManage && !isOwner(r) && r.permissions.every((p) => can(mine, p));
  const editableIds = roles.filter(editable).map((r) => r.id);
  const lockedNote = mayManage
    ? "This role has permissions you don’t, so you can’t change it."
    : "You can’t change roles.";

  return (
    <div className="max-w-6xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Roles</h1>
        <p className="mt-1 text-sm text-stone-600">
          Tick what each role can do. The Owner role always has every
          permission.
        </p>
      </div>

      <ActionForm
        action={saveRolePermissions.bind(null, tenantId, editableIds)}
        className="card space-y-4"
      >
        <div className="max-h-[70vh] overflow-auto">
          <table className="w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                <th className="sticky top-0 left-0 z-20 min-w-64 border-b border-stone-200 bg-white pr-4 pb-2 text-left font-medium text-stone-500">
                  Permission
                </th>
                {roles.map((r) => (
                  <th
                    key={r.id}
                    scope="col"
                    title={!editable(r) && !isOwner(r) ? lockedNote : undefined}
                    className="sticky top-0 z-10 min-w-24 border-b border-stone-200 bg-white px-2 pb-2 text-center align-bottom font-medium"
                  >
                    <div>{r.name}</div>
                    <div className="text-xs font-normal text-stone-400">
                      {isOwner(r)
                        ? "Everything"
                        : !editable(r)
                          ? "Locked"
                          : r.isSystem
                            ? "Built-in"
                            : "Custom"}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            {groups.map((g) => (
              <tbody key={g.name}>
                <tr>
                  <th
                    colSpan={roles.length + 1}
                    scope="colgroup"
                    className="sticky left-0 bg-stone-50 px-2 pt-3 pb-1 text-left text-xs font-semibold tracking-wide text-stone-500 uppercase"
                  >
                    {g.name}
                    {!g.enabled && (
                      <span className="ml-2 font-normal tracking-normal normal-case">
                        (module off)
                      </span>
                    )}
                  </th>
                </tr>
                {g.permissions.map((p) => (
                  <tr key={p.key} className="hover:bg-stone-50">
                    <th
                      scope="row"
                      className="sticky left-0 border-b border-stone-100 bg-white py-1.5 pr-4 text-left font-normal"
                    >
                      {p.description}
                    </th>
                    {roles.map((r) => {
                      const on = isOwner(r) || r.permissions.includes(p.key);
                      const open = editable(r) && can(mine, p.key);
                      return (
                        <td
                          key={r.id}
                          className="border-b border-stone-100 px-2 py-1.5 text-center"
                        >
                          <input
                            type="checkbox"
                            name={open ? `role:${r.id}` : undefined}
                            value={p.key}
                            defaultChecked={on}
                            disabled={!open}
                            aria-label={`${r.name}: ${p.description}`}
                            className="h-4 w-4 accent-brand disabled:opacity-40"
                          />
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
        {/* Permissions a role holds that the grid doesn't list (say, from a module no longer offered) are kept as they are. */}
        {roles
          .filter(editable)
          .flatMap((r) =>
            r.permissions
              .filter((p) => !shown.has(p))
              .map((p) => (
                <input
                  key={`${r.id}:${p}`}
                  type="hidden"
                  name={`role:${r.id}`}
                  value={p}
                />
              )),
          )}
        {mayManage && (
          <div className="flex flex-wrap items-center gap-3">
            <button className="btn">Save changes</button>
            <span className="text-xs text-stone-500">
              Saves every role at once. Greyed-out boxes are ones you can’t
              change.
            </span>
          </div>
        )}
      </ActionForm>

      {mayManage && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="card space-y-3">
            <h2 className="font-medium">Role names</h2>
            {roles
              .filter((r) => !isOwner(r))
              .map((r) => (
                <div key={r.id} className="flex flex-wrap items-center gap-2">
                  <ActionForm
                    action={renameRole.bind(null, tenantId, r.id)}
                    className="flex flex-1 items-center gap-2"
                  >
                    <input
                      name="name"
                      defaultValue={r.name}
                      required
                      maxLength={60}
                      aria-label={`Name of ${r.name}`}
                      disabled={!editable(r)}
                      className="input flex-1"
                    />
                    {editable(r) && (
                      <button className="btn-secondary text-sm">Rename</button>
                    )}
                  </ActionForm>
                  {!r.isSystem && editable(r) && (
                    <ActionForm action={deleteRole.bind(null, tenantId, r.id)}>
                      <button className="text-sm text-red-700 hover:underline">
                        Delete
                      </button>
                    </ActionForm>
                  )}
                </div>
              ))}
            <p className="text-xs text-stone-500">
              Built-in roles can be renamed but not deleted. A custom role can
              be deleted once nobody has it.
            </p>
          </div>
          <ActionForm
            action={createRole.bind(
              null,
              tenantId,
              Object.fromEntries(
                roles.filter(editable).map((r) => [r.id, r.permissions]),
              ),
            )}
            className="card space-y-3"
          >
            <h2 className="font-medium">New role</h2>
            <input
              name="name"
              placeholder="Role name, e.g. Shift lead"
              required
              maxLength={60}
              className="input"
            />
            <label className="block text-sm">
              Start with the permissions of
              <select name="copyFrom" defaultValue="" className="input mt-1">
                <option value="">Nothing (tick them in the grid)</option>
                {roles.filter(editable).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn">Create role</button>
          </ActionForm>
        </div>
      )}
    </div>
  );
}
