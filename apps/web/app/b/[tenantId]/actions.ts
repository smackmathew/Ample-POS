"use server";

import { revalidatePath } from "next/cache";
import QRCode from "qrcode";
import { api, attempt, PUBLIC_API_URL, type ActionState } from "@/lib/api";
import { parsePercentToBps } from "@/lib/pricing";

const str = (form: FormData, key: string) => {
  const v = form.get(key);
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

export async function toggleModule(
  tenantId: string,
  moduleId: string,
  enabled: boolean,
  _: ActionState,
): Promise<ActionState> {
  return attempt(async () => {
    await api(`/modules/${moduleId}`, {
      tenantId,
      method: "PUT",
      body: { enabled },
    });
    revalidatePath(`/b/${tenantId}`, "layout");
  });
}

/** The address fields of a form, or null when they were left blank. */
function addressFrom(form: FormData) {
  const field = (k: string) => String(form.get(k) ?? "").trim();
  const address = {
    line1: field("line1"),
    line2: field("line2"),
    city: field("city"),
    state: field("state"),
    postalCode: field("postalCode"),
    country: field("country") || "US",
  };
  return address.line1 || address.city || address.postalCode ? address : null;
}

export async function createLocation(
  tenantId: string,
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  const taxRateBps = parsePercentToBps(str(form, "taxRate") ?? "0");
  if (taxRateBps === null)
    return { error: "Sales tax must be a percentage like 8.25" };
  return attempt(async () => {
    await api("/locations", {
      tenantId,
      method: "POST",
      body: {
        name: str(form, "name"),
        kind: str(form, "kind"),
        timezone: str(form, "timezone"),
        taxRateBps,
        address: addressFrom(form),
      },
    });
    revalidatePath(`/b/${tenantId}/locations`);
    return { ok: "Location added" };
  });
}

export async function setLocationAddress(
  tenantId: string,
  id: string,
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  return attempt(async () => {
    await api(`/locations/${id}`, {
      tenantId,
      method: "PATCH",
      body: { address: addressFrom(form) },
    });
    revalidatePath(`/b/${tenantId}/locations`);
    return { ok: "Address saved" };
  });
}

export async function setLocationArchived(
  tenantId: string,
  id: string,
  archived: boolean,
) {
  await api(`/locations/${id}`, {
    tenantId,
    method: "PATCH",
    body: { archived },
  });
  revalidatePath(`/b/${tenantId}/locations`);
}

export async function registerDevice(
  tenantId: string,
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  return attempt(async () => {
    const { credential } = await api<{ credential: string }>("/devices", {
      tenantId,
      method: "POST",
      body: {
        locationId: str(form, "locationId"),
        name: str(form, "name"),
        kind: str(form, "kind"),
      },
    });
    revalidatePath(`/b/${tenantId}/devices`);
    // Scanned by the mobile app to pair: where the API is, which business, and the credential.
    const pairing = JSON.stringify({
      v: 1,
      api: PUBLIC_API_URL,
      tenantId,
      credential,
    });
    const qrSvg = await QRCode.toString(pairing, {
      type: "svg",
      margin: 1,
      errorCorrectionLevel: "M",
    });
    return { secret: credential, qrSvg };
  });
}

export async function revokeDevice(tenantId: string, id: string) {
  await api(`/devices/${id}/revoke`, { tenantId, method: "POST" });
  revalidatePath(`/b/${tenantId}/devices`);
}

/** A one-time link a team member can use to choose a new password (valid 24 hours). */
export async function memberResetLink(
  tenantId: string,
  membershipId: string,
): Promise<ActionState> {
  return attempt(async () => {
    const { link } = await api<{ link: string }>(
      `/members/${membershipId}/password-reset`,
      { tenantId, method: "POST" },
    );
    return { ok: "Reset link created", secret: link };
  });
}

export async function inviteMember(
  tenantId: string,
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  return attempt(async () => {
    const { code } = await api<{ code: string }>("/invitations", {
      tenantId,
      method: "POST",
      body: { roleId: str(form, "roleId"), email: str(form, "email") },
    });
    return { secret: code };
  });
}

export async function updateMember(
  tenantId: string,
  id: string,
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  return attempt(async () => {
    await api(`/members/${id}`, {
      tenantId,
      method: "PATCH",
      body: { roleId: str(form, "roleId"), status: str(form, "status") },
    });
    revalidatePath(`/b/${tenantId}/team`);
  });
}

/** Saves the permission grid: each listed role gets exactly the boxes ticked in its column. */
export async function saveRolePermissions(
  tenantId: string,
  roleIds: string[],
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  return attempt(async () => {
    const roles = roleIds.map((id) => ({
      id,
      permissions: form.getAll(`role:${id}`).map(String),
    }));
    const { updated } = await api<{ updated: number }>("/roles/permissions", {
      tenantId,
      method: "PUT",
      body: { roles },
    });
    revalidatePath(`/b/${tenantId}/roles`);
    return {
      ok:
        updated === 0
          ? "No changes to save"
          : updated === 1
            ? "Saved 1 role"
            : `Saved ${updated} roles`,
    };
  });
}

export async function renameRole(
  tenantId: string,
  roleId: string,
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  return attempt(async () => {
    await api(`/roles/${roleId}`, {
      tenantId,
      method: "PATCH",
      body: { name: str(form, "name") },
    });
    revalidatePath(`/b/${tenantId}/roles`);
    return { ok: "Renamed" };
  });
}

/** A new role, empty or starting from a copy of another role's permissions. */
export async function createRole(
  tenantId: string,
  templates: Record<string, string[]>,
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  return attempt(async () => {
    const from = str(form, "copyFrom");
    await api("/roles", {
      tenantId,
      method: "POST",
      body: {
        name: str(form, "name"),
        permissions: (from && templates[from]) || [],
      },
    });
    revalidatePath(`/b/${tenantId}/roles`);
    return { ok: "Role created: tick its permissions in the grid" };
  });
}

export async function deleteRole(
  tenantId: string,
  roleId: string,
): Promise<ActionState> {
  return attempt(async () => {
    await api(`/roles/${roleId}`, { tenantId, method: "DELETE" });
    revalidatePath(`/b/${tenantId}/roles`);
  });
}

const LOGO_MAX_BYTES = 1024 * 1024;

/** Uploads the business logo (PNG, JPEG or WebP, at most 1 MB). The API checks the file's bytes too. */
export async function uploadLogo(
  tenantId: string,
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  const file = form.get("logo");
  if (!(file instanceof File) || file.size === 0)
    return { error: "Choose an image file" };
  if (file.size > LOGO_MAX_BYTES)
    return { error: "The logo must be 1 MB or smaller" };
  const data = Buffer.from(await file.arrayBuffer()).toString("base64");
  return attempt(async () => {
    await api("/tenant/logo", { tenantId, method: "PUT", body: { data } });
    revalidatePath(`/b/${tenantId}`, "layout");
    return { ok: "Logo saved" };
  });
}

export async function removeLogo(
  tenantId: string,
  _: ActionState,
): Promise<ActionState> {
  return attempt(async () => {
    await api("/tenant/logo", { tenantId, method: "DELETE" });
    revalidatePath(`/b/${tenantId}`, "layout");
    return { ok: "Logo removed" };
  });
}

export async function renameBusiness(
  tenantId: string,
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  const name = str(form, "name");
  if (!name) return { error: "Enter the business name" };
  return attempt(async () => {
    await api("/tenant", { tenantId, method: "PATCH", body: { name } });
    revalidatePath(`/b/${tenantId}`, "layout");
    return { ok: "Business name saved" };
  });
}
