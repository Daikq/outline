# 搜索配置说明（Postgres / Meilisearch / 主备双引擎）

> Fork 全部定制索引见 [FORK_CUSTOMIZATIONS.md](./FORK_CUSTOMIZATIONS.md)。

本文面向运维与管理员，说明 Outline 搜索后端的部署与环境变量配置方式，包含**单引擎**与**主备双引擎**两种模式的可直接复制模板。

> 约定：下文中的 “引擎/后端 id” 指 `SEARCH_PROVIDER`（以及 `SEARCH_PROVIDER_FALLBACK`）填写的值，需要与已启用的搜索插件 id 匹配（例如 `postgres`、`meilisearch`）。

---

## 1. 模式总览

### 1.1 单引擎（默认）

- 只配置 `SEARCH_PROVIDER`
- 搜索只走一个后端

### 1.2 主备双引擎（可选）

- 配置 `SEARCH_PROVIDER` + `SEARCH_PROVIDER_FALLBACK`
- **搜索读**：先主后端；若主后端请求抛错，再用备用后端重试并返回结果（不做结果合并）
- **索引写**：`index/remove/updateMetadata` 会分别调用主、备（Postgres 后端多数为 no-op，因为依赖 DB trigger）

---

## 2. PostgreSQL 搜索（`SEARCH_PROVIDER=postgres`）

### 2.1 机制说明

- Postgres 搜索使用数据库的 tsvector/trigger（典型字段为 `documents.searchVector`）。
- Outline 本身不会因为启用双引擎而“新加向量字段”；字段/trigger 的存在由数据库 migration 决定。
- 如你是从很老版本升级，需确保已运行 DB migrations（例如 `yarn db:migrate`）。

### 2.2 推荐配置（仅 Postgres）

```env
SEARCH_PROVIDER=postgres
```

---

## 3. Meilisearch 搜索（`SEARCH_PROVIDER=meilisearch`）

### 3.1 必备变量

```env
SEARCH_PROVIDER=meilisearch
MEILISEARCH_HOST=http://meilisearch:7700
MEILISEARCH_API_KEY=master_key_123456
```

### 3.2 可选增强变量（推荐按需调整）

```env
# 一次性全量重建索引（部署/升级后建议临时打开，完成后关闭）
MEILISEARCH_REINDEX_ON_STARTUP=true

# 可选：客户端基于 _rankingScore 的命中过滤阈值（中文/技术文档建议从 0.4~0.6 试）
MEILISEARCH_MIN_RANKING_SCORE=0.4

# 可选：为了做 rankingScore 过滤，先从 Meili 拉更大的候选窗口
MEILISEARCH_RANKING_CANDIDATE_MULTIPLIER=25
MEILISEARCH_RANKING_CANDIDATE_MAX=5000

# 可选：Meilisearch tokenizer 的 non-separator tokens（一般不建议包含 '.' '_'，避免技术 token 更难拆分）
MEILISEARCH_NON_SEPARATOR_TOKENS={,},#

# 可选：删除并重建 indexes（更激进，生产慎用；通常只在 tokenizer 相关改动时临时打开）
MEILISEARCH_RECREATE_INDEXES_ON_STARTUP=false
```

### 3.3 何时需要 reindex

通常需要全量 reindex 的场景：

- 新增/调整索引字段（例如新增 `textNormalized`）
- 切换到新的 Meilisearch 实例或空数据目录
- 大版本升级且不确定 `data.ms` 兼容性（建议“新实例 + reindex”）

---

## 4. 主备双引擎配置模板

### 4.1 主 Meilisearch、备 Postgres（推荐）

适用场景：

- 日常追求更好的搜索体验与速度（Meili）
- Meili 故障时仍希望搜索可用（Postgres 兜底）

```env
SEARCH_PROVIDER=meilisearch
SEARCH_PROVIDER_FALLBACK=postgres

MEILISEARCH_HOST=http://meilisearch:7700
MEILISEARCH_API_KEY=master_key_123456

# 部署后建议仅开启一次，跑完关闭
MEILISEARCH_REINDEX_ON_STARTUP=true

# 阈值建议从 0.4~0.6 试；过高会误杀 AND/中文查询
MEILISEARCH_MIN_RANKING_SCORE=0.4
MEILISEARCH_RANKING_CANDIDATE_MULTIPLIER=25
MEILISEARCH_RANKING_CANDIDATE_MAX=5000
MEILISEARCH_NON_SEPARATOR_TOKENS={,},#
```

### 4.2 主 Postgres、备 Meilisearch（一般不推荐）

适用场景：

- 你主要依赖数据库搜索，Meili 只作为应急/实验
- 或你暂不愿承担 Meili 的运维成本

```env
SEARCH_PROVIDER=postgres
SEARCH_PROVIDER_FALLBACK=meilisearch

MEILISEARCH_HOST=http://meilisearch:7700
MEILISEARCH_API_KEY=master_key_123456

# 若希望备用 Meili 数据保持新鲜，需要让索引事件持续写入
MEILISEARCH_MIN_RANKING_SCORE=0.4
MEILISEARCH_RANKING_CANDIDATE_MULTIPLIER=25
MEILISEARCH_RANKING_CANDIDATE_MAX=5000
MEILISEARCH_NON_SEPARATOR_TOKENS={,},#
```

---

## 5. 说明与注意事项

### 5.1 双引擎不会“合并结果”

主备模式是“失败回退”，不是“同时查询 + 合并去重”。如果你需要“合并结果”，那是另一种产品设计（通常要做多源排序/分页一致性），不建议在生产中轻易实现。

### 5.2 `MEILISEARCH_MIN_RANKING_SCORE` 需要按数据校准

若发现：

- Meili 直查有 hits
- Outline UI 或 `/api/documents.search` 返回 `total: 0`

优先检查是否因阈值误杀（建议先降低或暂时取消阈值，再逐步上调）。

### 5.3 技术字符串（含 `.` / `_`）的 AND 体验

为改善 `beaver_datanode AND OOM` 这类查询，索引中会额外维护 `textNormalized`（把 `.`、`_`、常见标点替换为空格）。该字段生效通常需要一次全量 reindex。

