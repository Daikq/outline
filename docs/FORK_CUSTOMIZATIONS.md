# Fork 定制说明（my_outline）

本文记录 **本仓库相对 [outline/outline](https://github.com/outline/outline) 官方 main** 的全部定制，供合并上游、部署现网、排查问题时查阅。

- **Fork 远程**：`my_outline` → `https://github.com/Daikq/my_outline.git`
- **上游远程**：`upstream` → `https://github.com/outline/outline.git`
- **部署分支**：`main`（现网镜像 `outline:local` 由此构建）
- **集成分支**：`integrate/upstream`（合并上游、解冲突用）

> 合并上游前先看本文「合并上游」一节；搜索/OIDC 运维细节见文末相关文档。

---

## 1. 定制总览

| 类别             | 摘要                                                            | 主要路径                                                             |
| -------------- | ------------------------------------------------------------- | ---------------------------------------------------------------- |
| Meilisearch 搜索 | 新增搜索插件，支持技术 token 归一化、排序分过滤、启动全量重建                            | `plugins/search-meilisearch/`                                    |
| 主备双引擎          | `SEARCH_PROVIDER` + `SEARCH_PROVIDER_FALLBACK`，读 failover、写双写 | `server/utils/FallbackSearchProvider.ts` 等                       |
| Postgres 搜索增强  | snippet 安全、共享上下文高亮                                            | `plugins/search-postgres/`、`server/utils/SearchResultContext.ts` |
| OIDC 组同步       | 从 userinfo claim 同步用户组（Authentik 等）                           | `plugins/oidc/server/groupSync/`                                 |
| Mermaid 编辑器    | 图表尺寸与预览布局                                                     | `shared/editor/extensions/Mermaid.ts`                            |
| 灾备同步           | 109 → 221 standby：Postgres / Authentik / MinIO                | `scripts/outline-dr-sync.sh`                                     |
| 上游合并脚本         | fetch + merge 到 integrate 分支                                  | `scripts/merge-upstream.sh`                                      |
| 构建             | Yarn 4.11、skip-build 安装流程                                     | `Dockerfile.base`                                                |

**相对 upstream 纯新增**（整文件/整目录，合并时一般不会丢）：

```
plugins/search-meilisearch/
plugins/oidc/server/groupSync/
server/utils/FallbackSearchProvider.ts
server/utils/SearchResultContext.ts
server/scripts/20260427000000-reindex-meilisearch.ts
scripts/outline-dr-sync.sh
scripts/merge-upstream.sh
docs/SEARCH_*.md
docs/VECTOR_KB_EVAL_PLAN.md
docs/FORK_CUSTOMIZATIONS.md   ← 本文
```

---

## 2. 功能说明

### 2.1 Meilisearch 搜索插件

**路径**：`plugins/search-meilisearch/`

- 插件 id：`meilisearch`（与 `SEARCH_PROVIDER=meilisearch` 对应）
- 索引文档/集合/评论等，对技术文档 token 做归一化索引
- 支持按 `_rankingScore` 过滤低质量命中
- 可选启动时全量重建索引

**常用环境变量**（完整列表见 [SEARCH_CONFIG.md](./SEARCH_CONFIG.md)）：

```env
SEARCH_PROVIDER=meilisearch
MEILISEARCH_HOST=http://meilisearch:7700
MEILISEARCH_API_KEY=...

# 部署/升级后临时打开，完成后关闭
MEILISEARCH_REINDEX_ON_STARTUP=true

# 可选调优
MEILISEARCH_MIN_RANKING_SCORE=0.4
MEILISEARCH_RANKING_CANDIDATE_MULTIPLIER=25
MEILISEARCH_NON_SEPARATOR_TOKENS=...
MEILISEARCH_RECREATE_INDEXES_ON_STARTUP=true
```

**依赖**：`package.json` 增加 `meilisearch` npm 包。

**运维脚本**：`server/scripts/20260427000000-reindex-meilisearch.ts`（CLI 全量重建）。

---

### 2.2 主备双搜索引擎

**路径**：

- `server/utils/FallbackSearchProvider.ts` — 复合 provider
- `server/utils/SearchProviderManager.ts` — 注册与调度
- `server/queues/processors/SearchIndexProcessor.ts` — 索引双写
- `server/env.ts` — `SEARCH_PROVIDER_FALLBACK`

**行为**：

- **搜索读**：先主引擎；主引擎抛错时自动用备用引擎重试（不合并两路结果）
- **索引写**：对主、备分别调用 index/remove/updateMetadata（Postgres 侧多为 no-op，依赖 DB trigger）

**示例**（Postgres 主 + Meili 备）：

```env
SEARCH_PROVIDER=postgres
SEARCH_PROVIDER_FALLBACK=meilisearch
MEILISEARCH_HOST=http://meilisearch:7700
MEILISEARCH_API_KEY=...
```

现网 109 若仅配 `SEARCH_PROVIDER=meilisearch` 则为单引擎模式。

---

### 2.3 Postgres 搜索增强

**路径**：

- `plugins/search-postgres/server/PostgresSearchProvider.ts`
- `server/utils/SearchResultContext.ts`

改动：snippet 生成更安全；搜索结果上下文片段与 Meili 路径共享逻辑。

---

### 2.4 OIDC 组同步

**路径**：

- `plugins/oidc/server/groupSync/OIDCGroupSyncProvider.ts`
- `plugins/oidc/server/groupSync/parseGroupsFromClaim.ts`（+ 单测）
- `plugins/oidc/server/auth/oidcRouter.ts` — 登录时追加 groups scope
- `plugins/oidc/server/index.ts` — 注册 `groupSyncProvider`

**行为**：OIDC 登录后从 userinfo 指定 claim（默认 `groups`）解析组 membership，写入 Outline 组同步流程。

**`.env.sample` 默认值**（相对 upstream 变更）：

```env
OIDC_SCOPES=openid profile email offline_access groups
```

需在 IdP（如 Authentik）侧开启 group claim，并在 Outline 认证 Provider 设置中启用 group sync。

---

### 2.5 Mermaid 编辑器

**路径**：`shared/editor/extensions/Mermaid.ts`、`shared/editor/components/Styles.ts`

图表渲染尺寸与预览区布局优化（fork 自有 UX 调整）。

---

### 2.6 灾备同步脚本

**路径**：`scripts/outline-dr-sync.sh`

在 **standby 宿主机**（脚本内默认 `192.168.13.221`）运行，通过 SSH + `docker exec` 从 **主库**（默认 `192.168.41.109`）同步：

- Outline Postgres
- Authentik Postgres（可选，可保留 standby 本地 Provider URL）
- MinIO `outline` bucket

**不修改** compose / `.env`；同步前后自动 stop/start outline 容器。

```bash
./scripts/outline-dr-sync.sh              # 执行同步
./scripts/outline-dr-sync.sh --dry-run    # 只检查
./scripts/outline-dr-sync.sh --backup-only
```

脚本内 `PRIMARY_HOST` / `STANDBY_HOST` 等需按环境修改。

---

### 2.7 Docker 构建

**路径**：`Dockerfile.base`

相对 upstream：

- 固定 `yarn@4.11.0`
- `yarn install --mode=skip-build`（COPY 源码前后各一次）
- 现网 `outline:local` 镜像由此构建

---

## 3. Fork 提交历史（非 merge commit）

按时间从新到旧，便于对照 `git log upstream/main..HEAD --no-merges`：

| Commit | 说明 |
|--------|------|
| `06700c61d` | DR sync：standby 恢复与 outline 生命周期加固 |
| `55d0e8a35` | 添加上游合并脚本 `merge-upstream.sh` |
| `ecf489398` | Mermaid 尺寸与预览布局 |
| `9ca4567c1` | OIDC userinfo groups 组同步 |
| `2942848dc` | 灾备同步脚本 `outline-dr-sync.sh` |
| `dbf123da2` | Postgres search 清理无用 import |
| `fe2beb0ab` | 文档：Dify + Meilisearch 向量 KB 评估 |
| `33d1083de` | 文档：搜索配置 |
| `bce527df8` | Meili：技术 token 归一化索引 |
| `ea0455120` | 文档：Meilisearch 排障 |
| `debe7ccd9` | `SEARCH_PROVIDER_FALLBACK` 主备双引擎 |
| `9aa5e8263` | Postgres snippet 安全 + 用户搜索指南 |
| `7546e49b7` | Meili 可排序索引 + 启动 reindex |
| `74cc6cba6` | 初始 Meilisearch 搜索插件 |

---

## 4. 合并上游

### 4.1 推荐流程

```bash
# Linux / Git Bash / WSL
./scripts/merge-upstream.sh --dry-run   # 查看落后/领先提交数
./scripts/merge-upstream.sh             # merge 到 integrate/upstream

# 无冲突则：
yarn install
# 冒烟：SSO、Meilisearch 搜索、OIDC group sync、Mermaid

git checkout main
git merge integrate/upstream
git push my_outline main
git push my_outline integrate/upstream   # 可选备份
```

Windows PowerShell 无 bash 时，可手动执行脚本内等价 git 步骤（fetch → checkout integrate/upstream → merge main → merge upstream/main → checkout main → merge integrate/upstream）。

### 4.2 易冲突文件

合并 upstream 时优先检查：

| 文件 | 原因 |
|------|------|
| `package.json` | fork 多了 `meilisearch` 依赖 |
| `yarn.lock` | 同上 |
| `plugins/search-postgres/server/PostgresSearchProvider.ts` | fork 与 upstream 均可能改搜索 |
| `plugins/oidc/server/auth/oidcRouter.ts` | fork 加了 group scope |
| `shared/editor/extensions/Mermaid.ts` | fork UX 改动 vs upstream 编辑器演进 |
| `server/env.ts` | fork 多了 `SEARCH_PROVIDER_FALLBACK` |
| `.env.sample` | OIDC_SCOPES 默认值 |
| `Dockerfile.base` | 构建流程差异 |

冲突解决原则：**保留 fork 定制逻辑**，同时接纳 upstream 的结构/安全/功能修复。

### 4.3 合并后部署检查（109 现网）

1. 拉最新 `main`，rebuild `outline:local`
2. 滚动重启 outline 容器
3. 跑 DB migration（upstream 新版本可能带新 migration）
4. isearch：若升级后索引异常，临时 `MEILISEARCH_REINDEX_ON_STARTUP=true` 重启一次
5. 冒烟：登录（OIDC）、搜索、组权限、Mermaid 文档

---

## 5. 相关文档

| 文档 | 用途 |
|------|------|
| [SEARCH_CONFIG.md](./SEARCH_CONFIG.md) | 搜索引擎 env 与单/双引擎模板 |
| [SEARCH_TROUBLESHOOTING.md](./SEARCH_TROUBLESHOOTING.md) | Meili / Postgres 排障 |
| [SEARCH_USER_GUIDE.md](./SEARCH_USER_GUIDE.md) | 终端用户搜索说明 |
| [VECTOR_KB_EVAL_PLAN.md](./VECTOR_KB_EVAL_PLAN.md) | Dify + Meilisearch 向量 KB 评估（规划） |
| `scripts/merge-upstream.sh` | 上游合并脚本（含注释流程） |
| `scripts/outline-dr-sync.sh` | 灾备同步（含 `--help`） |

---

## 6. 维护说明

- **每次合并 upstream 后**：更新本文 §3 表格（若有新 fork commit），并在 PR/部署记录里注明 upstream 目标版本。
- **新增 fork 定制时**：在 §1 总览表与 §2 功能说明中补条目，并提交到 `main`。
- **查看当前差异**：`git diff upstream/main..HEAD --stat`

**当前基线**（文档编写时）：基于 upstream **v1.8.1**，fork 领先 upstream **19** 个提交（含 merge commit）。
