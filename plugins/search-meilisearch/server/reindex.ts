import { SearchableModel } from "@shared/types";
import Logger from "@server/logging/Logger";
import { Collection, Document } from "@server/models";
import { MutexLock } from "@server/utils/MutexLock";
import type MeilisearchProvider from "./MeilisearchProvider";

type Options = {
  /** Batch size for DB pagination. */
  limit?: number;
};

/**
 * Reindex all documents and collections into Meilisearch.
 *
 * This is intended for initial migrations (switching `SEARCH_PROVIDER` to
 * `meilisearch`) or when changing indexed fields.
 *
 * @param provider - the active Meilisearch provider instance.
 * @param options - optional tuning parameters.
 */
export async function reindexMeilisearch(
  provider: MeilisearchProvider,
  options: Options = {}
): Promise<void> {
  const limit = options.limit ?? 200;

  Logger.info("plugins", "Starting Meilisearch reindex", {
    pluginId: "search-meilisearch",
    limit,
  });

  let documentsIndexed = 0;
  let collectionsIndexed = 0;

  await MutexLock.using("meilisearch:reindex", 60_000, async (signal) => {
    const indexDocuments = async (page: number): Promise<void> => {
      if (signal.aborted) {
        return;
      }

      const documents = await Document.unscoped().findAll({
        limit,
        offset: page * limit,
        order: [["createdAt", "ASC"]],
        paranoid: false,
      });

      for (const document of documents) {
        if (signal.aborted) {
          return;
        }
        await provider.index(SearchableModel.Document, document);
        documentsIndexed++;
      }

      if (documents.length === limit) {
        await indexDocuments(page + 1);
      }
    };

    const indexCollections = async (page: number): Promise<void> => {
      if (signal.aborted) {
        return;
      }

      const collections = await Collection.unscoped().findAll({
        limit,
        offset: page * limit,
        order: [["createdAt", "ASC"]],
        paranoid: false,
      });

      for (const collection of collections) {
        if (signal.aborted) {
          return;
        }
        await provider.index(SearchableModel.Collection, collection);
        collectionsIndexed++;
      }

      if (collections.length === limit) {
        await indexCollections(page + 1);
      }
    };

    await indexDocuments(0);
    await indexCollections(0);
  });

  Logger.info("plugins", "Meilisearch reindex complete", {
    pluginId: "search-meilisearch",
    documentsIndexed,
    collectionsIndexed,
  });
}

