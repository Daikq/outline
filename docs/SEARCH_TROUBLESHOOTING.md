# Outline 搜索排障手册（Postgres / Meilisearch）

本文面向运维与管理员，记录在自托管 Outline 中排查“搜索无结果 / 结果异常 / Meilisearch 报错”的常用步骤与结论，便于复用。

---

## 1. 先确认 Outline 使用的搜索后端

在 Outline 容器内查看环境变量：

```bash
docker exec -it outline sh -lc 'echo "SEARCH_PROVIDER=$SEARCH_PROVIDER"; echo "SEARCH_PROVIDER_FALLBACK=$SEARCH_PROVIDER_FALLBACK"'
```

- `SEARCH_PROVIDER=postgres`：使用 PostgreSQL tsvector 全文检索（不依赖外部索引服务）。
- `SEARCH_PROVIDER=meilisearch`：使用 Meilisearch 插件。
- `SEARCH_PROVIDER_FALLBACK`（可选）：主后端失败时回退到另一个后端（例如 `postgres`）。

---

## 2. Meilisearch 报错：`updatedAt is not sortable`

现象：

- API 报错 `invalid_search_sort`，提示 `updatedAt` 不可排序。

原因：

- Meilisearch 索引的 `sortableAttributes` 未配置成功（常见于 settings 更新失败但程序继续运行）。

处理：

- 确保索引 settings 中包含 `sortableAttributes`，并重启 Outline 让初始化逻辑执行一次。
- 如仍不一致，执行一次全量 reindex（见第 6 节）。

---

## 3. 同一条请求“有时返回字段多、有时字段少”

快速结论：

- 这通常不是“算法随机”，而是 **你打到了不同的 Meilisearch 实例**，或索引 settings 不一致。

验证（连续多次确认版本是否稳定）：

```bash
docker exec -it outline sh -lc 'for i in 1 2 3 4 5; do wget -qO- --header="Authorization: Bearer <MEILI_MASTER_KEY>" http://meilisearch:7700/version; echo; done'
```

若版本在多个值之间跳动（例如 `1.3.5` 与 `1.42.1`），说明 `meilisearch` 这个地址后面存在多个节点/残留旧容器/DNS 轮询/Service 多副本。

同时检查索引 settings（返回字段由 `displayedAttributes` 控制）：

```bash
docker exec -it outline sh -lc 'wget --header="Authorization: Bearer <MEILI_MASTER_KEY>" -qO- http://meilisearch:7700/indexes/documents/settings/displayed-attributes && echo'
docker exec -it outline sh -lc 'wget --header="Authorization: Bearer <MEILI_MASTER_KEY>" -qO- http://meilisearch:7700/indexes/documents/settings/searchable-attributes && echo'
```

常见情况：

- `["*"]`：返回所有字段（调试时常见）。
- `["id","title","teamId","collectionId"]`：仅返回最小集合（Outline 插件初始化后的常见配置，不影响 Outline UI 搜索）。

---

## 4. Meilisearch settings “设置了但不生效”

原因通常是：

- 使用了 `POST`（`--post-data`）而不是 `PATCH`；或
- settings 更新是异步任务，未等待 task 完成。

推荐写法（明确 `PATCH`）：

```bash
docker exec -it outline sh -lc '
wget --method=PATCH \
  --header="Authorization: Bearer <MEILI_MASTER_KEY>" \
  --header="Content-Type: application/json" \
  --body-data="{\"displayedAttributes\":[\"*\"]}" \
  -qO- http://meilisearch:7700/indexes/documents/settings
echo
'
```

如返回 `taskUid`，需等待该任务 `succeeded` 后再查询：

```bash
docker exec -it outline sh -lc 'wget --header="Authorization: Bearer <MEILI_MASTER_KEY>" -qO- http://meilisearch:7700/tasks/<TASK_UID> && echo'
```

注意：

- Outline 启动时可能会重新写入索引 settings（初始化逻辑覆盖手工设置）。如需长期保留手工 settings，请将其固化到初始化代码或运维脚本。

---

## 5. “Meili 有 hits，但 Outline UI/接口返回 total=0”

判断方法：

1) 先确认 Outline API 的真实返回：

```bash
docker exec -it outline sh -lc '
BODY='\''{"query":"<YOUR_QUERY>","statusFilter":["published","draft"],"limit":26}'\'';
wget --header="Authorization: Bearer <OUTLINE_API_KEY>" \
  --header="Content-Type: application/json" \
  --post-data="$BODY" \
  -qO- http://localhost:3000/api/documents.search
echo
'
```

2) 若 Outline 返回 `total:0`，说明 Outline 实际对 Meili 的查询结果也为空或被过滤。常见根因：

- **过滤条件不一致**：你手工调用 Meili 没有传 `filter`，但 Outline 会加上 `teamId`、`deletedAt IS NULL`、`publishedAt/archivedAt` 等过滤。
- **相关度阈值过滤**：启用了 `MEILISEARCH_MIN_RANKING_SCORE`，会把 `_rankingScore` 低于阈值的 hits 全部丢弃（见第 5.1 节）。

### 5.1 `MEILISEARCH_MIN_RANKING_SCORE` 过滤导致 0 结果

现象：

- Meili 直查能命中；
- Outline 搜索结果为 0；
- 环境变量中设置了较高阈值（例如 `0.8`）。

验证阈值：

```bash
docker exec -it outline sh -lc 'echo "MEILISEARCH_MIN_RANKING_SCORE=$MEILISEARCH_MIN_RANKING_SCORE"'
```

查看 `_rankingScore` 分布（与 Outline 行为一致，需 `showRankingScore: true`）：

```bash
docker exec -it outline sh -lc '
BODY='\''{
  "q":"<YOUR_QUERY>",
  "limit":10,
  "matchingStrategy":"all",
  "showRankingScore": true,
  "filter":[
    "teamId = \"<TEAM_ID>\"",
    "deletedAt IS NULL"
  ]
}'\'';
wget --header="Authorization: Bearer <MEILI_MASTER_KEY>" \
  --header="Content-Type: application/json" \
  --method=POST \
  --body-data="$BODY" \
  -qO- http://meilisearch:7700/indexes/documents/search
echo
'
```

阈值建议：

- 中文/混合符号查询下 `_rankingScore` 往往在 `0.5~0.75` 波动，`0.8` 很容易误杀。
- 建议先从 `0.5~0.6` 起步，或先不设置阈值，待体验稳定后再逐步上调。

---

## 6. 何时需要 reindex

通常需要全量 reindex 的场景：

- Meilisearch 切换到新的空数据目录/新实例；
- 索引 settings 重大变更且无法平滑更新；
- 发现索引字段（如 `publishedAt/archivedAt/deletedAt/text`）与数据库实际状态明显不一致。

Outline（Meilisearch 插件）相关环境变量：

- `MEILISEARCH_REINDEX_ON_STARTUP=true`：启动后执行一次 reindex（建议临时打开，完成后关闭）。
- `MEILISEARCH_RECREATE_INDEXES_ON_STARTUP=true`：删除并重建索引（更激进，生产慎用）。

---

## 7. Meilisearch 版本选择（自托管）

经验建议：

- 避免长期使用过旧版本（例如 `1.3.x`），优先选择较新的 `1.4x` 系列，并在预发环境做索引重建与检索回归测试。
- 大版本跨度升级不建议直接复用旧 `data.ms` 目录，优先采用“新实例 + 全量 reindex”的迁移方式。

---

## 8. 常用检查命令汇总

### 8.1 版本与状态

```bash
docker exec -it outline sh -lc 'wget --header="Authorization: Bearer <MEILI_MASTER_KEY>" -qO- http://meilisearch:7700/version && echo'
docker exec -it outline sh -lc 'wget --header="Authorization: Bearer <MEILI_MASTER_KEY>" -qO- http://meilisearch:7700/health && echo'
docker exec -it outline sh -lc 'wget --header="Authorization: Bearer <MEILI_MASTER_KEY>" -qO- http://meilisearch:7700/stats && echo'
```

### 8.2 索引设置

```bash
docker exec -it outline sh -lc 'wget --header="Authorization: Bearer <MEILI_MASTER_KEY>" -qO- http://meilisearch:7700/indexes/documents/settings && echo'
```

### 8.3 单文档检查（确认索引元数据是否同步）

```bash
docker exec -it outline sh -lc 'wget --header="Authorization: Bearer <MEILI_MASTER_KEY>" -qO- http://meilisearch:7700/indexes/documents/documents/<DOC_ID> && echo'
```

