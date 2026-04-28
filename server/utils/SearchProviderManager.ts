import env from "@server/env";
import Logger from "@server/logging/Logger";
import type { BaseSearchProvider } from "./BaseSearchProvider";
import { FallbackSearchProvider } from "./FallbackSearchProvider";
import { Hook, PluginManager } from "./PluginManager";

/**
 * Manages selection and caching of the active search provider based on the
 * `SEARCH_PROVIDER` environment variable, with optional `SEARCH_PROVIDER_FALLBACK`.
 */
export default class SearchProviderManager {
  private static cachedProvider: BaseSearchProvider | undefined;

  /**
   * Resolves a registered search provider by id.
   *
   * @param plugins - registered search provider hooks.
   * @param providerId - provider id to match.
   * @returns the provider instance or undefined.
   */
  private static resolveSearchProvider(
    plugins: { value: BaseSearchProvider }[],
    providerId: string
  ): BaseSearchProvider | undefined {
    for (const plugin of plugins) {
      if (plugin.value.id === providerId) {
        return plugin.value;
      }
    }
    return undefined;
  }

  /**
   * Returns the active search provider. The provider is determined by matching
   * `SEARCH_PROVIDER` env var against registered `Hook.SearchProvider` plugins.
   * When `SEARCH_PROVIDER_FALLBACK` is set to another registered id, a composite
   * provider retries searches on failure and runs indexing on both.
   *
   * @returns the active search provider instance.
   * @throws if no matching provider is found.
   */
  public static getProvider(): BaseSearchProvider {
    if (this.cachedProvider) {
      return this.cachedProvider;
    }

    const providerId = env.SEARCH_PROVIDER;
    const fallbackId = env.SEARCH_PROVIDER_FALLBACK;
    const plugins = PluginManager.getHooks(Hook.SearchProvider);

    const primary = SearchProviderManager.resolveSearchProvider(
      plugins,
      providerId
    );
    if (!primary) {
      throw new Error(
        `Search provider "${providerId}" not found. Available providers: ${plugins
          .map((p) => p.value.id)
          .join(", ")}`
      );
    }

    if (
      fallbackId &&
      fallbackId !== providerId &&
      fallbackId.trim().length > 0
    ) {
      const secondary = SearchProviderManager.resolveSearchProvider(
        plugins,
        fallbackId
      );
      if (!secondary) {
        throw new Error(
          `Fallback search provider "${fallbackId}" not found. Available providers: ${plugins
            .map((p) => p.value.id)
            .join(", ")}`
        );
      }

      this.cachedProvider = new FallbackSearchProvider(primary, secondary);
      Logger.debug("plugins", "Using search provider with fallback", {
        primary: primary.id,
        fallback: secondary.id,
      });
      return this.cachedProvider;
    }

    this.cachedProvider = primary;
    Logger.debug("plugins", `Using search provider: ${primary.id}`);
    return this.cachedProvider;
  }

  /**
   * Reset the cached provider. Useful for testing.
   */
  public static reset(): void {
    this.cachedProvider = undefined;
  }
}
