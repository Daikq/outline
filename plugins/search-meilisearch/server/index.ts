import { PluginManager, Hook } from "@server/utils/PluginManager";
import Logger from "@server/logging/Logger";
import config from "../plugin.json";
import MeilisearchProvider from "./MeilisearchProvider";
import { reindexMeilisearch } from "./reindex";

const provider = new MeilisearchProvider();

PluginManager.add([
  {
    ...config,
    type: Hook.SearchProvider,
    value: provider,
  },
]);

if (
  process.env.SEARCH_PROVIDER === "meilisearch" &&
  process.env.MEILISEARCH_REINDEX_ON_STARTUP === "true"
) {
  void provider
    .waitUntilReady()
    .then(() => reindexMeilisearch(provider))
    .catch((err) => {
      Logger.error(
        "Meilisearch reindex on startup failed",
        err instanceof Error ? err : new Error(String(err)),
        {
          pluginId: "search-meilisearch",
        }
      );
    });
}
