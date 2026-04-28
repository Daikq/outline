import type { SearchableModel } from "@shared/types";
import type Collection from "@server/models/Collection";
import type Comment from "@server/models/Comment";
import type Document from "@server/models/Document";
import type Team from "@server/models/Team";
import type User from "@server/models/User";
import Logger from "@server/logging/Logger";
import {
  BaseSearchProvider,
  type SearchOptions,
  type SearchResponse,
} from "./BaseSearchProvider";

/**
 * Delegates search and indexing to a primary provider, and on search failures
 * retries with a secondary provider. Indexing and metadata updates are applied
 * to both so external indexes stay consistent when the primary is not Postgres.
 */
export class FallbackSearchProvider extends BaseSearchProvider {
  /**
   * Identifier of the primary provider (same as {@link FallbackSearchProvider.primary}).
   */
  readonly id: string;

  /**
   * @param primary - preferred provider for reads and first indexing attempt.
   * @param secondary - provider used when primary search throws.
   */
  constructor(
    public readonly primary: BaseSearchProvider,
    public readonly secondary: BaseSearchProvider
  ) {
    super();
    this.id = primary.id;
  }

  /**
   * Run user search on the primary provider; on failure log and use secondary.
   *
   * @param user - the user performing the search.
   * @param options - search options.
   * @returns search results from whichever provider succeeded first.
   */
  async searchForUser(
    user: User,
    options?: SearchOptions
  ): Promise<SearchResponse> {
    try {
      return await this.primary.searchForUser(user, options);
    } catch (err) {
      Logger.warn(
        "Primary search provider failed; retrying with fallback",
        err instanceof Error ? err : new Error(String(err)),
        {
          primary: this.primary.id,
          fallback: this.secondary.id,
        }
      );
      return await this.secondary.searchForUser(user, options);
    }
  }

  /**
   * Run team-scoped search on the primary provider; on failure log and use secondary.
   *
   * @param team - the team to search within.
   * @param options - search options.
   * @returns search results from whichever provider succeeded first.
   */
  async searchForTeam(
    team: Team,
    options?: SearchOptions
  ): Promise<SearchResponse> {
    try {
      return await this.primary.searchForTeam(team, options);
    } catch (err) {
      Logger.warn(
        "Primary search provider failed; retrying with fallback",
        err instanceof Error ? err : new Error(String(err)),
        {
          primary: this.primary.id,
          fallback: this.secondary.id,
        }
      );
      return await this.secondary.searchForTeam(team, options);
    }
  }

  /**
   * Run title search on the primary provider; on failure log and use secondary.
   *
   * @param user - the user performing the search.
   * @param options - search options.
   * @returns documents from whichever provider succeeded first.
   */
  async searchTitlesForUser(
    user: User,
    options?: SearchOptions
  ): Promise<Document[]> {
    try {
      return await this.primary.searchTitlesForUser(user, options);
    } catch (err) {
      Logger.warn(
        "Primary search provider failed; retrying with fallback",
        err instanceof Error ? err : new Error(String(err)),
        {
          primary: this.primary.id,
          fallback: this.secondary.id,
        }
      );
      return await this.secondary.searchTitlesForUser(user, options);
    }
  }

  /**
   * Run collection search on the primary provider; on failure log and use secondary.
   *
   * @param user - the user performing the search.
   * @param options - search options.
   * @returns collections from whichever provider succeeded first.
   */
  async searchCollectionsForUser(
    user: User,
    options?: SearchOptions
  ): Promise<Collection[]> {
    try {
      return await this.primary.searchCollectionsForUser(user, options);
    } catch (err) {
      Logger.warn(
        "Primary search provider failed; retrying with fallback",
        err instanceof Error ? err : new Error(String(err)),
        {
          primary: this.primary.id,
          fallback: this.secondary.id,
        }
      );
      return await this.secondary.searchCollectionsForUser(user, options);
    }
  }

  /**
   * Index on both providers so external indexes remain aligned.
   *
   * @param model - the type of model being indexed.
   * @param item - the model instance to index.
   */
  async index(
    model: SearchableModel,
    item: Document | Collection | Comment
  ): Promise<void> {
    await this.runBoth((p) => p.index(model, item));
  }

  /**
   * Remove from both providers.
   *
   * @param model - the type of model being removed.
   * @param id - the id of the item to remove.
   * @param teamId - the team id the item belongs to.
   */
  async remove(
    model: SearchableModel,
    id: string,
    teamId: string
  ): Promise<void> {
    await this.runBoth((p) => p.remove(model, id, teamId));
  }

  /**
   * Update metadata on both providers.
   *
   * @param model - the type of model being updated.
   * @param id - the id of the item to update.
   * @param metadata - the metadata fields to update.
   */
  async updateMetadata(
    model: SearchableModel,
    id: string,
    metadata: Record<string, unknown>
  ): Promise<void> {
    await this.runBoth((p) => p.updateMetadata(model, id, metadata));
  }

  /**
   * Invoke an operation on primary then secondary, logging secondary failures.
   *
   * @param fn - async operation on a provider.
   */
  private async runBoth(
    fn: (provider: BaseSearchProvider) => Promise<void>
  ): Promise<void> {
    await fn(this.primary).catch((err) => {
      Logger.warn(
        "Search provider operation failed (primary)",
        err instanceof Error ? err : new Error(String(err)),
        { providerId: this.primary.id }
      );
    });
    await fn(this.secondary).catch((err) => {
      Logger.warn(
        "Search provider operation failed (fallback)",
        err instanceof Error ? err : new Error(String(err)),
        { providerId: this.secondary.id }
      );
    });
  }
}
