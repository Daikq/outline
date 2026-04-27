import "./bootstrap";
import { SearchableModel } from "@shared/types";
import { Collection, Document } from "@server/models";
import SearchProviderManager from "@server/utils/SearchProviderManager";

const limit = 200;

export default async function main(exit = false) {
  const provider = SearchProviderManager.getProvider();

  if (provider.id !== "meilisearch") {
    throw new Error(
      `Expected meilisearch provider, got "${provider.id}". Set SEARCH_PROVIDER=meilisearch.`
    );
  }

  let documentsIndexed = 0;
  let collectionsIndexed = 0;

  const indexDocuments = async (page: number): Promise<void> => {
    const documents = await Document.unscoped().findAll({
      limit,
      offset: page * limit,
      order: [["createdAt", "ASC"]],
      paranoid: false,
    });

    for (const document of documents) {
      await provider.index(SearchableModel.Document, document);
      documentsIndexed++;
    }

    if (documents.length === limit) {
      await indexDocuments(page + 1);
    }
  };

  const indexCollections = async (page: number): Promise<void> => {
    const collections = await Collection.unscoped().findAll({
      limit,
      offset: page * limit,
      order: [["createdAt", "ASC"]],
      paranoid: false,
    });

    for (const collection of collections) {
      await provider.index(SearchableModel.Collection, collection);
      collectionsIndexed++;
    }

    if (collections.length === limit) {
      await indexCollections(page + 1);
    }
  };

  console.log("Reindexing Meilisearch…");
  await indexDocuments(0);
  await indexCollections(0);
  console.log(
    `Reindex complete. documents=${documentsIndexed} collections=${collectionsIndexed}`
  );

  if (exit) {
    process.exit(0);
  }
}

if (process.env.NODE_ENV !== "test") {
  void main(true);
}

