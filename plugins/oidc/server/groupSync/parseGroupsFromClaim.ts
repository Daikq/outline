import { get } from "es-toolkit/compat";
import type { ExternalGroupData } from "@server/utils/GroupSyncProvider";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Converts a single group value from an OIDC claim into external group data.
 *
 * @param value a group name string or object from the claim.
 * @returns parsed group data, or null if the value is not usable.
 */
function externalGroupFromValue(value: unknown): ExternalGroupData | null {
  if (typeof value === "string") {
    const name = value.trim();
    if (!name) {
      return null;
    }
    return { id: name, name };
  }

  if (!isRecord(value)) {
    return null;
  }

  const name =
    typeof value.name === "string"
      ? value.name
      : typeof value.displayName === "string"
        ? value.displayName
        : undefined;
  const id =
    typeof value.id === "string"
      ? value.id
      : typeof value.sub === "string"
        ? value.sub
        : name;

  if (!id) {
    return null;
  }

  return { id, name: name ?? id };
}

/**
 * Parses group membership data from an OIDC claim value.
 *
 * @param value the raw claim value (string, array, or object).
 * @returns normalized external group data.
 */
export function parseGroupsFromClaimValue(
  value: unknown
): ExternalGroupData[] {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    return value
      .split(",")
      .map((group) => group.trim())
      .filter(Boolean)
      .map((name) => ({ id: name, name }));
  }

  if (Array.isArray(value)) {
    const groups: ExternalGroupData[] = [];

    for (const item of value) {
      const group = externalGroupFromValue(item);
      if (group) {
        groups.push(group);
      }
    }

    return groups;
  }

  const group = externalGroupFromValue(value);
  return group ? [group] : [];
}

/**
 * Extracts group membership from an OIDC userinfo or id_token payload.
 *
 * @param profile the OIDC profile object.
 * @param claimPath dot-notation path to the groups claim.
 * @returns normalized external group data.
 */
export function parseGroupsFromProfile(
  profile: Record<string, unknown>,
  claimPath: string
): ExternalGroupData[] {
  return parseGroupsFromClaimValue(get(profile, claimPath));
}
