import { MeiliSearch } from "meilisearch";
import type {
  SearchOptions,
  SearchResponse,
} from "@server/utils/BaseSearchProvider";
import { BaseSearchProvider } from "@server/utils/BaseSearchProvider";
import type { SearchableModel } from "@shared/types";
import { DirectionFilter, SortFilter, StatusFilter } from "@shared/types";
import type Comment from "@server/models/Comment";
import Team from "@server/models/Team";
import User from "@server/models/User";
import { Collection, Document } from "@server/models";
import { DocumentHelper } from "@server/models/helpers/DocumentHelper";
import Logger from "@server/logging/Logger";
import { buildSearchResultContext } from "@server/utils/SearchResultContext";

export default class MeilisearchProvider extends BaseSearchProvider {
  id = "meilisearch";

  private client: MeiliSearch;
  private documentsIndex: string = "documents";
  private collectionsIndex: string = "collections";
  private initialization: Promise<void>;

  /**
   * Normalize plaintext content for better technical-token search (e.g. `foo.bar`, `foo_bar`).
   *
   * We keep the original `text` field intact, but index a secondary `textNormalized` field
   * where common separator characters are replaced with spaces. This improves `matchingStrategy: "all"`
   * behavior for queries like `beaver_datanode AND OOM` when the content contains `beaver_datanode.flags`.
   *
   * @param text - document plaintext.
   * @returns normalized plaintext suitable for full-text search.
   */
  private static normalizeTextForSearch(text: string): string {
    return text
      .replace(/[._]/g, " ")
      .replace(/[，。！？!?…'"“”‘’\n\r\t]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Comma-separated list of non-separator tokens to configure for Meilisearch.
   * Example: `{,},#,.,_`
   */
  private static nonSeparatorTokens: string[] | undefined = (() => {
    const raw = process.env.MEILISEARCH_NON_SEPARATOR_TOKENS;
    if (!raw) {
      return undefined;
    }

    const tokens = raw
      .split(",")
      .map((t: string) => t.trim())
      .filter(Boolean);

    return tokens.length ? tokens : undefined;
  })();

  /**
   * Whether to delete and recreate indexes on startup.
   *
   * This is useful when changing tokenizer-related settings like `nonSeparatorTokens`,
   * which typically require a full reindex to take effect.
   */
  private static recreateIndexesOnStartup: boolean =
    process.env.MEILISEARCH_RECREATE_INDEXES_ON_STARTUP === "true";

  /**
   * Optional minimum `_rankingScore` for Meilisearch hits.
   *
   * This is applied client-side after retrieving a larger candidate window, which
   * trades some extra work for better precision without changing Meilisearch index settings.
   */
  private static minRankingScore: number | undefined = (() => {
    const raw = process.env.MEILISEARCH_MIN_RANKING_SCORE;
    if (!raw) {
      return undefined;
    }

    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      return undefined;
    }

    return parsed;
  })();

  /**
   * Multiplier applied to `(limit + offset)` when expanding the Meilisearch candidate window
   * for ranking-score filtering.
   */
  private static rankingCandidateMultiplier: number = (() => {
    const raw = process.env.MEILISEARCH_RANKING_CANDIDATE_MULTIPLIER;
    if (!raw) {
      return 25;
    }

    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return 25;
    }

    return parsed;
  })();

  /**
   * Maximum Meilisearch `limit` used when expanding the candidate window for ranking-score filtering.
   */
  private static rankingCandidateMax: number = (() => {
    const raw = process.env.MEILISEARCH_RANKING_CANDIDATE_MAX;
    if (!raw) {
      return 5000;
    }

    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return 5000;
    }

    return Math.floor(parsed);
  })();

  /**
   * The maximum length of a search query.
   */
  private static maxQueryLength = 1000;

  /**
   * Compute how many hits to request from Meilisearch before applying optional ranking filters.
   *
   * @param limit - requested page size.
   * @param offset - requested page offset.
   * @returns the Meilisearch `limit` parameter to use for the initial retrieval.
   */
  private static getMeilisearchCandidateLimit(limit: number, offset: number): number {
    const base = Math.max(limit + offset, limit);
    if (MeilisearchProvider.minRankingScore === undefined) {
      return Math.min(1000, base);
    }

    const expanded = Math.ceil(base * MeilisearchProvider.rankingCandidateMultiplier);
    return Math.min(MeilisearchProvider.rankingCandidateMax, Math.max(expanded, base));
  }

  /**
   * Filter Meilisearch hits using `_rankingScore` when configured.
   *
   * @param hits - raw hits from Meilisearch.
   * @returns filtered hits.
   */
  private static filterHitsByMinRankingScore(hits: any[]): any[] {
    const threshold = MeilisearchProvider.minRankingScore;
    if (threshold === undefined) {
      return hits;
    }

    return hits.filter((hit) => {
      const score = hit?._rankingScore;
      if (typeof score !== "number" || !Number.isFinite(score)) {
        // If scores are missing, do not filter (avoid accidental empty results).
        return true;
      }

      return score >= threshold;
    });
  }

  /**
   * Split a query on top-level `OR` tokens (case-insensitive), respecting double quotes.
   *
   * @param query - the raw user query.
   * @returns an array of OR branches.
   */
  private static splitTopLevelOrBranches(query: string): string[] {
    const branches: string[] = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < query.length; i++) {
      const ch = query[i];

      if (ch === '"') {
        inQuotes = !inQuotes;
        current += ch;
        continue;
      }

      if (!inQuotes && query.slice(i, i + 2).toUpperCase() === "OR") {
        const before = query[i - 1];
        const after = query[i + 2];
        const isBoundaryBefore = i === 0 || /\s/.test(before ?? "");
        const isBoundaryAfter = i + 2 >= query.length || /\s/.test(after ?? "");

        if (isBoundaryBefore && isBoundaryAfter) {
          const part = current.trim();
          if (part.length > 0) {
            branches.push(part);
          }
          current = "";
          i += 1; // skip 'R' of OR
          continue;
        }
      }

      current += ch;
    }

    const last = current.trim();
    if (last.length > 0) {
      branches.push(last);
    }

    return branches.length > 0 ? branches : [query.trim()];
  }

  /**
   * Convert an `AND`-joined query segment into a Meilisearch query string.
   *
   * Meilisearch does not support boolean `AND` operators in `q`; we emulate `AND`
   * by joining operands with spaces and using `matchingStrategy: "all"`.
   *
   * @param segment - a query segment without top-level `OR`.
   * @returns a Meilisearch-compatible `q` string.
   */
  private static buildMeilisearchAndQuery(segment: string): string {
    const trimmed = segment.trim();
    if (!trimmed) {
      return "";
    }

    // If the whole segment is quoted, treat it as a phrase query.
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
      return trimmed;
    }

    const parts: string[] = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];

      if (ch === '"') {
        inQuotes = !inQuotes;
        current += ch;
        continue;
      }

      if (!inQuotes && trimmed.slice(i, i + 3).toUpperCase() === "AND") {
        const before = trimmed[i - 1];
        const after = trimmed[i + 3];
        const isBoundaryBefore = i === 0 || /\s/.test(before ?? "");
        const isBoundaryAfter =
          i + 3 >= trimmed.length || /\s/.test(after ?? "");

        if (isBoundaryBefore && isBoundaryAfter) {
          const part = current.trim();
          if (part.length > 0) {
            parts.push(part);
          }
          current = "";
          i += 2; // skip 'N' and 'D' of AND
          continue;
        }
      }

      current += ch;
    }

    const last = current.trim();
    if (last.length > 0) {
      parts.push(last);
    }

    if (parts.length <= 1) {
      return trimmed;
    }

    return parts.join(" ");
  }

  /**
   * Normalize a user query for Meilisearch `q`, including support for top-level `OR`.
   *
   * @param query - the raw user query.
   * @returns one or more Meilisearch `q` strings (OR branches).
   */
  private static normalizeMeilisearchQueries(query?: string): string[] {
    if (!query) {
      return [""];
    }

    const limited = query.slice(0, MeilisearchProvider.maxQueryLength).trim();
    if (!limited) {
      return [""];
    }

    const branches = MeilisearchProvider.splitTopLevelOrBranches(limited);
    return branches.map((branch) => MeilisearchProvider.buildMeilisearchAndQuery(branch));
  }

  /**
   * Execute a document search against Meilisearch, supporting top-level `OR` by merging branches.
   *
   * @param params - search parameters.
   * @returns merged Meilisearch search response fields used by Outline.
   */
  private async searchDocumentsWithOptionalOr(params: {
    queries: string[];
    filter?: string[] | string;
    sort?: string[];
    limit: number;
    offset: number;
    cropLength: number;
  }): Promise<{
    hits: any[];
    estimatedTotalHits: number;
  }> {
    const { queries, filter, sort, limit, offset, cropLength } = params;

    const baseSearchParams = {
      filter,
      sort,
      matchingStrategy: "all" as const,
      attributesToSearchOn: ["title", "textNormalized", "text"],
      attributesToCrop: ["text"],
      cropLength,
      attributesToHighlight: ["text", "title"],
      highlightPreTag: "<b>",
      highlightPostTag: "</b>",
      ...(MeilisearchProvider.minRankingScore === undefined
        ? {}
        : { showRankingScore: true as const }),
    };

    const fetchWindow = MeilisearchProvider.getMeilisearchCandidateLimit(limit, offset);

    if (queries.length === 1) {
      const results = await this.client.index(this.documentsIndex).search(queries[0] || "", {
        ...baseSearchParams,
        limit: fetchWindow,
        offset: 0,
      } as any);

      const filtered = MeilisearchProvider.filterHitsByMinRankingScore(
        results.hits as any[]
      );
      const hits = filtered.slice(offset, offset + limit);

      const estimatedTotalHits =
        filtered.length < fetchWindow
          ? filtered.length
          : results.estimatedTotalHits || 0;

      return {
        hits,
        estimatedTotalHits,
      };
    }

    if (typeof this.client.multiSearch === "function") {
      const response = await this.client.multiSearch({
        queries: queries.map((q) => ({
          indexUid: this.documentsIndex,
          q: q || "",
          ...baseSearchParams,
          limit: fetchWindow,
          offset: 0,
        })),
      });

      const merged = new Map<string, any>();
      let total = 0;

      for (const res of response.results as any[]) {
        total += res.estimatedTotalHits || 0;
        for (const hit of res.hits as any[]) {
          const existing = merged.get(hit.id);
          if (!existing || (hit._rankingScore || 0) > (existing._rankingScore || 0)) {
            merged.set(hit.id, hit);
          }
        }
      }

      const hits = MeilisearchProvider.filterHitsByMinRankingScore(
        Array.from(merged.values()).sort((a, b) => {
          return (b._rankingScore || 0) - (a._rankingScore || 0);
        })
      );

      const estimatedTotalHits =
        hits.length < fetchWindow * queries.length ? hits.length : total;

      return {
        hits: hits.slice(offset, offset + limit),
        estimatedTotalHits,
      };
    }

    const responses = await Promise.all(
      queries.map((q) =>
        this.client.index(this.documentsIndex).search(q || "", {
          ...baseSearchParams,
          limit: fetchWindow,
          offset: 0,
        } as any)
      )
    );

    const merged = new Map<string, any>();
    let total = 0;

    for (const results of responses) {
      total += results.estimatedTotalHits || 0;
      for (const hit of results.hits as any[]) {
        const existing = merged.get(hit.id);
        if (!existing || (hit._rankingScore || 0) > (existing._rankingScore || 0)) {
          merged.set(hit.id, hit);
        }
      }
    }

    const hits = MeilisearchProvider.filterHitsByMinRankingScore(
      Array.from(merged.values()).sort((a, b) => {
        return (b._rankingScore || 0) - (a._rankingScore || 0);
      })
    );

    const estimatedTotalHits =
      hits.length < fetchWindow * queries.length ? hits.length : total;

    return {
      hits: hits.slice(offset, offset + limit),
      estimatedTotalHits,
    };
  }

  /**
   * Search a single Meilisearch index with optional top-level `OR` merging.
   *
   * @param params - search parameters.
   * @returns merged hits and an estimated total hits count.
   */
  private async searchIndexWithOptionalOr(params: {
    indexUid: string;
    queries: string[];
    filter?: string[] | string;
    limit: number;
    offset: number;
    extra?: Record<string, unknown>;
  }): Promise<{
    hits: any[];
    estimatedTotalHits: number;
  }> {
    const { indexUid, queries, filter, limit, offset, extra } = params;

    const baseSearchParams = {
      filter,
      matchingStrategy: "all" as const,
      ...(MeilisearchProvider.minRankingScore === undefined
        ? {}
        : { showRankingScore: true as const }),
      ...(extra ?? {}),
    };

    const fetchWindow = MeilisearchProvider.getMeilisearchCandidateLimit(limit, offset);

    if (queries.length === 1) {
      const results = await this.client.index(indexUid).search(queries[0] || "", {
        ...baseSearchParams,
        limit: fetchWindow,
        offset: 0,
      } as any);

      const filtered = MeilisearchProvider.filterHitsByMinRankingScore(
        results.hits as any[]
      );
      const hits = filtered.slice(offset, offset + limit);

      const estimatedTotalHits =
        filtered.length < fetchWindow
          ? filtered.length
          : results.estimatedTotalHits || 0;

      return {
        hits,
        estimatedTotalHits,
      };
    }

    if (typeof this.client.multiSearch === "function") {
      const response = await this.client.multiSearch({
        queries: queries.map((q) => ({
          indexUid,
          q: q || "",
          ...baseSearchParams,
          limit: fetchWindow,
          offset: 0,
        })),
      });

      const merged = new Map<string, any>();
      let total = 0;

      for (const res of response.results as any[]) {
        total += res.estimatedTotalHits || 0;
        for (const hit of res.hits as any[]) {
          const existing = merged.get(hit.id);
          if (!existing || (hit._rankingScore || 0) > (existing._rankingScore || 0)) {
            merged.set(hit.id, hit);
          }
        }
      }

      const hits = MeilisearchProvider.filterHitsByMinRankingScore(
        Array.from(merged.values()).sort((a, b) => {
          return (b._rankingScore || 0) - (a._rankingScore || 0);
        })
      );

      const estimatedTotalHits =
        hits.length < fetchWindow * queries.length ? hits.length : total;

      return {
        hits: hits.slice(offset, offset + limit),
        estimatedTotalHits,
      };
    }

    const responses = await Promise.all(
      queries.map((q) =>
        this.client.index(indexUid).search(q || "", {
          ...baseSearchParams,
          limit: fetchWindow,
          offset: 0,
        } as any)
      )
    );

    const merged = new Map<string, any>();
    let total = 0;

    for (const results of responses) {
      total += results.estimatedTotalHits || 0;
      for (const hit of results.hits as any[]) {
        const existing = merged.get(hit.id);
        if (!existing || (hit._rankingScore || 0) > (existing._rankingScore || 0)) {
          merged.set(hit.id, hit);
        }
      }
    }

    const hits = MeilisearchProvider.filterHitsByMinRankingScore(
      Array.from(merged.values()).sort((a, b) => {
        return (b._rankingScore || 0) - (a._rankingScore || 0);
      })
    );

    const estimatedTotalHits =
      hits.length < fetchWindow * queries.length ? hits.length : total;

    return {
      hits: hits.slice(offset, offset + limit),
      estimatedTotalHits,
    };
  }

  constructor() {
    super();
    const host = process.env.MEILISEARCH_HOST || "http://localhost:7700";
    const apiKey = process.env.MEILISEARCH_API_KEY || "";

    this.client = new MeiliSearch({ host, apiKey });
    this.initialization = this.initializeIndexes();
  }

  /**
   * Wait until Meilisearch indexes have been created and configured.
   *
   * @returns a promise that resolves once indexes are ready.
   */
  public async waitUntilReady(): Promise<void> {
    await this.initialization;
  }

  private async initializeIndexes(): Promise<void> {
    try {
      const waitOptions = {
        timeOutMs: 120_000,
        intervalMs: 250,
      };

      const waitFor = async (taskUid?: number) => {
        if (!taskUid) {
          return;
        }
        await this.client.waitForTask(taskUid, waitOptions);
      };

      if (MeilisearchProvider.recreateIndexesOnStartup) {
        const deleteDocuments = await this.client
          .deleteIndex(this.documentsIndex)
          .catch(() => undefined);
        await waitFor(deleteDocuments?.taskUid);

        const deleteCollections = await this.client
          .deleteIndex(this.collectionsIndex)
          .catch(() => undefined);
        await waitFor(deleteCollections?.taskUid);
      }

      // Ensure indexes exist with an explicit primary key, otherwise Meilisearch
      // may fail to infer it (e.g. `id` and `teamId` both match the heuristic).
      const createDocuments = await this.client
        .createIndex(this.documentsIndex, { primaryKey: "id" })
        .catch(() => undefined);
      await waitFor(createDocuments?.taskUid);

      const createCollections = await this.client
        .createIndex(this.collectionsIndex, { primaryKey: "id" })
        .catch(() => undefined);
      await waitFor(createCollections?.taskUid);

      // Always configure filterable attributes first. If the subsequent settings update
      // fails due to version-specific tokenizer options, Outline searches will still work.
      const updateDocumentsFilterable = await this.client
        .index(this.documentsIndex)
        .updateSettings({
          filterableAttributes: [
            "teamId",
            "deletedAt",
            "collectionId",
            "createdById",
            "publishedAt",
            "archivedAt",
          ],
          // Apply with filterables so sort works even if the later settings block
          // fails (e.g. unsupported nonSeparatorTokens on some Meilisearch builds).
          sortableAttributes: ["updatedAt", "createdAt", "title"],
        });
      await waitFor(updateDocumentsFilterable?.taskUid);

      const updateCollectionsFilterable = await this.client
        .index(this.collectionsIndex)
        .updateSettings({
          filterableAttributes: ["teamId"],
          sortableAttributes: ["name", "createdAt"],
        });
      await waitFor(updateCollectionsFilterable?.taskUid);

      // Create or update documents index (best-effort: if it fails, keep filterableAttributes).
      try {
        const updateDocumentsSettings = await this.client
          .index(this.documentsIndex)
          .updateSettings({
            searchableAttributes: ["title", "textNormalized", "text"],
            displayedAttributes: ["id", "title", "teamId", "collectionId"],
            ...(MeilisearchProvider.nonSeparatorTokens
              ? { nonSeparatorTokens: MeilisearchProvider.nonSeparatorTokens }
              : {}),
          });
        await waitFor(updateDocumentsSettings?.taskUid);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        Logger.warn(
          "Meilisearch documents index settings update failed, continuing with filterableAttributes only",
          {
            pluginId: "search-meilisearch",
            error: error.message,
            stack: error.stack,
          }
        );
      }

      // Create or update collections index (best-effort).
      try {
        const updateCollectionsSettings = await this.client
          .index(this.collectionsIndex)
          .updateSettings({
            searchableAttributes: ["name", "description"],
            displayedAttributes: ["id", "name", "teamId"],
            ...(MeilisearchProvider.nonSeparatorTokens
              ? { nonSeparatorTokens: MeilisearchProvider.nonSeparatorTokens }
              : {}),
          });
        await waitFor(updateCollectionsSettings?.taskUid);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        Logger.warn(
          "Meilisearch collections index settings update failed, continuing with filterableAttributes only",
          {
            pluginId: "search-meilisearch",
            error: error.message,
            stack: error.stack,
          }
        );
      }

      Logger.debug("plugins", "Meilisearch indexes initialized successfully", {
        pluginId: "search-meilisearch",
      });
    } catch (err) {
      Logger.error(
        "Failed to initialize Meilisearch indexes",
        err instanceof Error ? err : new Error(String(err)),
        {
          pluginId: "search-meilisearch",
        }
      );
    }
  }

  async searchForUser(
    user: User,
    options: SearchOptions = {}
  ): Promise<SearchResponse> {
    const { limit = 15, offset = 0, query } = options;

    try {
      const filters = this.buildFilters(user, options, "user");
      const cropLength = Math.max(80, (options.snippetMaxWords ?? 30) * 8);
      const queries = MeilisearchProvider.normalizeMeilisearchQueries(query);
      const results = await this.searchDocumentsWithOptionalOr({
        queries,
        filter: filters.length > 0 ? filters : undefined,
        sort: this.buildSort(options),
        limit,
        offset,
        cropLength,
      });

      const ids = (results.hits as any[]).map((hit: any) => hit.id);
      const documents = await Document.findByIds(ids, {
        userId: user.id,
      });

      const documentsById = new Map<string, Document>();
      for (const document of documents) {
        documentsById.set(document.id, document);
      }

      return {
        results: (results.hits as any[])
          .map((hit: any) => {
            const document = documentsById.get(hit.id);
            if (!document) {
              return undefined;
            }

            return {
              ranking: hit._rankingScore || 0,
              context: buildSearchResultContext(document, query),
              document,
            };
          })
          .filter(Boolean) as SearchResponse["results"],
        total: results.estimatedTotalHits || 0,
      };
    } catch (err) {
      Logger.error(
        "Meilisearch search failed",
        err instanceof Error ? err : new Error(String(err)),
        {
          pluginId: "search-meilisearch",
        }
      );
      throw err;
    }
  }

  async searchForTeam(
    team: Team,
    options: SearchOptions = {}
  ): Promise<SearchResponse> {
    const { limit = 15, offset = 0, query } = options;

    try {
      const filters = this.buildFilters(team, options, "team");
      const cropLength = Math.max(80, (options.snippetMaxWords ?? 30) * 8);
      const queries = MeilisearchProvider.normalizeMeilisearchQueries(query);
      const results = await this.searchDocumentsWithOptionalOr({
        queries,
        filter: [...filters, "publishedAt IS NOT NULL AND archivedAt IS NULL"],
        sort: this.buildSort(options),
        limit,
        offset,
        cropLength,
      });

      const ids = (results.hits as any[]).map((hit: any) => hit.id);
      const documents = await Document.findByIds(ids, {});

      const documentsById = new Map<string, Document>();
      for (const document of documents) {
        documentsById.set(document.id, document);
      }

      return {
        results: (results.hits as any[])
          .map((hit: any) => {
            const document = documentsById.get(hit.id);
            if (!document) {
              return undefined;
            }

            return {
              ranking: hit._rankingScore || 0,
              context: buildSearchResultContext(document, query),
              document,
            };
          })
          .filter(Boolean) as SearchResponse["results"],
        total: results.estimatedTotalHits || 0,
      };
    } catch (err) {
      Logger.error(
        "Meilisearch team search failed",
        err instanceof Error ? err : new Error(String(err)),
        {
          pluginId: "search-meilisearch",
        }
      );
      throw err;
    }
  }

  async searchTitlesForUser(
    user: User,
    options: SearchOptions = {}
  ): Promise<Document[]> {
    try {
      const queries = MeilisearchProvider.normalizeMeilisearchQueries(options.query);
      const results = await this.searchIndexWithOptionalOr({
        indexUid: this.documentsIndex,
        queries,
        filter: [`teamId = "${user.teamId}"`],
        limit: options.limit || 15,
        offset: options.offset || 0,
        extra: {
          attributesToSearchOn: ["title"],
        },
      });

      const ids = (results.hits as any[]).map((hit: any) => hit.id);
      return Document.findByIds(ids, {
        userId: user.id,
        includeViews: false,
      });
    } catch (err) {
      Logger.error(
        "Meilisearch title search failed",
        err instanceof Error ? err : new Error(String(err)),
        {
          pluginId: "search-meilisearch",
        }
      );
      return [];
    }
  }

  async searchCollectionsForUser(
    user: User,
    options: SearchOptions = {}
  ): Promise<Collection[]> {
    try {
      const queries = MeilisearchProvider.normalizeMeilisearchQueries(options.query);
      const results = await this.searchIndexWithOptionalOr({
        indexUid: this.collectionsIndex,
        queries,
        filter: [`teamId = "${user.teamId}"`],
        limit: options.limit || 15,
        offset: options.offset || 0,
        extra: {
          attributesToSearchOn: ["name", "description"],
        },
      });

      const ids = (results.hits as any[]).map((hit: any) => hit.id);
      const collections = await Promise.all(
        ids.map((id) => Collection.findByPk(id, { userId: user.id }))
      );
      return collections.filter((collection): collection is Collection =>
        Boolean(collection)
      );
    } catch (err) {
      Logger.error(
        "Meilisearch collection search failed",
        err instanceof Error ? err : new Error(String(err)),
        {
          pluginId: "search-meilisearch",
        }
      );
      return [];
    }
  }

  async index(
    _model: SearchableModel,
    item: Document | Collection | Comment
  ): Promise<void> {
    try {
      if (item instanceof Document) {
        const doc = item as Document;
        const plainText = DocumentHelper.toPlainText(doc);
        await this.client.index(this.documentsIndex).updateDocuments(
          [
            {
              id: doc.id,
              title: doc.title,
              text: plainText,
              textNormalized: MeilisearchProvider.normalizeTextForSearch(plainText),
              teamId: doc.teamId,
              collectionId: doc.collectionId,
              createdById: doc.createdById,
              publishedAt: doc.publishedAt ? doc.publishedAt.toISOString() : null,
              archivedAt: doc.archivedAt ? doc.archivedAt.toISOString() : null,
              deletedAt: doc.deletedAt ? doc.deletedAt.toISOString() : null,
              updatedAt: doc.updatedAt?.toISOString(),
              createdAt: doc.createdAt?.toISOString(),
            },
          ] as any,
          { primaryKey: "id" } as any
        );
      } else if (item instanceof Collection) {
        const col = item as Collection;
        await this.client.index(this.collectionsIndex).updateDocuments(
          [
            {
              id: col.id,
              name: col.name,
              description: col.description,
              teamId: col.teamId,
            },
          ] as any,
          { primaryKey: "id" } as any
        );
      }
    } catch (err) {
      Logger.error(
        "Meilisearch indexing failed",
        err instanceof Error ? err : new Error(String(err)),
        {
          pluginId: "search-meilisearch",
        }
      );
    }
  }

  async remove(
    _model: SearchableModel,
    id: string,
    _teamId: string
  ): Promise<void> {
    try {
      // Try to remove from both indexes
      await Promise.all([
        this.client
          .index(this.documentsIndex)
          .deleteDocument(id)
          .catch(() => { }),
        this.client
          .index(this.collectionsIndex)
          .deleteDocument(id)
          .catch(() => { }),
      ]);
    } catch (err) {
      Logger.error(
        "Meilisearch document removal failed",
        err instanceof Error ? err : new Error(String(err)),
        {
          pluginId: "search-meilisearch",
        }
      );
    }
  }

  async updateMetadata(
    _model: SearchableModel,
    id: string,
    metadata: Record<string, unknown>
  ): Promise<void> {
    try {
      await this.client.index(this.documentsIndex).updateDocuments(
        [
          {
            id,
            ...metadata,
          },
        ] as any,
        { primaryKey: "id" } as any
      );
    } catch (err) {
      Logger.error(
        "Meilisearch metadata update failed",
        err instanceof Error ? err : new Error(String(err)),
        {
          pluginId: "search-meilisearch",
        }
      );
    }
  }

  private buildFilters(
    user: User | Team,
    options: SearchOptions,
    scope: "user" | "team"
  ): string[] {
    const filters: string[] = [];
    const teamId = user instanceof Team ? user.id : user.teamId;

    filters.push(`teamId = "${teamId}"`);
    filters.push("deletedAt IS NULL");

    if (options.collectionId) {
      filters.push(`collectionId = "${options.collectionId}"`);
    }

    if (options.statusFilter) {
      const statusConditions = [];
      if (options.statusFilter.includes(StatusFilter.Published)) {
        statusConditions.push("publishedAt IS NOT NULL AND archivedAt IS NULL");
      }
      if (options.statusFilter.includes(StatusFilter.Draft)) {
        statusConditions.push("publishedAt IS NULL AND archivedAt IS NULL");
      }
      if (options.statusFilter.includes(StatusFilter.Archived)) {
        statusConditions.push("archivedAt IS NOT NULL");
      }
      if (statusConditions.length > 0) {
        filters.push(`(${statusConditions.join(' OR ')})`);
      }
    }

    return filters;
  }

  private buildSort(options: SearchOptions): string[] {
    const sort: string[] = [];

    if (options.sort === SortFilter.Title) {
      sort.push(
        `title:${options.direction === DirectionFilter.ASC ? 'asc' : 'desc'}`
      );
    } else {
      sort.push(
        `updatedAt:${options.direction === DirectionFilter.ASC ? 'asc' : 'desc'}`
      );
    }

    return sort;
  }

}
