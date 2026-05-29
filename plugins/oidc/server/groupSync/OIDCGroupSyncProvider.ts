import type { AuthenticationProviderSettings } from "@shared/types";
import { InternalError } from "@server/errors";
import type {
  ExternalGroupData,
  GroupSyncProvider,
} from "@server/utils/GroupSyncProvider";
import { request } from "@server/utils/passport";
import env from "../env";
import { parseGroupsFromProfile } from "./parseGroupsFromClaim";

/** OIDC providers that require POST for the userinfo endpoint. */
const postUserInfoEndpoints = [
  "https://api.dropboxapi.com/2/openid/userinfo",
];

/**
 * Group sync provider for OIDC authentication. Reads group membership from
 * the configured claim in the userinfo response.
 */
export const oidcGroupSyncProvider: GroupSyncProvider = {
  useGroupClaim: true,

  /**
   * Fetches the user's groups from the OIDC userinfo endpoint.
   *
   * @param accessToken the user's OAuth access token.
   * @param settings provider-specific settings from AuthenticationProvider.settings.
   * @returns array of external groups the user is a member of.
   */
  async fetchUserGroups(
    accessToken: string,
    settings: AuthenticationProviderSettings
  ): Promise<ExternalGroupData[]> {
    if (!env.OIDC_USERINFO_URI) {
      throw InternalError("OIDC userinfo endpoint is not configured");
    }

    const method = postUserInfoEndpoints.includes(env.OIDC_USERINFO_URI)
      ? "POST"
      : "GET";
    const profile = await request(method, env.OIDC_USERINFO_URI, accessToken);
    const claimPath = settings.groupClaim ?? "groups";

    return parseGroupsFromProfile(profile, claimPath);
  },
};
