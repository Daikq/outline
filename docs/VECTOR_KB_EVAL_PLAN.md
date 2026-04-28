# 外部向量知识库（Dify + Meilisearch）测试方案

本文面向运维与研发，提供一个可执行的测试/迭代方案，用于评估并调优“Dify 外部知识库 + Meilisearch 向量/混合检索”的**召回**与**答案质量**。目标是用最小代价形成一套稳定的默认配置，并用数据驱动后续调整。

---

## 1. 目标与范围

### 1.1 目标

- 为指定文档集（Collections）构建外部知识库检索接口，供 Dify 调用
- 找到一组“默认不差”的参数：chunk 切分、hybrid 比例、topK、过滤策略
- 建立最小评测集，能量化对比不同参数组合

### 1.2 不在本阶段范围（可后续迭代）

- 按用户权限做细粒度 ACL 过滤（本阶段仅允许查询指定文档集）
- 多路检索结果融合/跨后端合并（本阶段只用一个检索后端）
- 多模态图片检索（先做文本与技术文档）

---

## 2. 架构建议（POC 级）

### 2.1 组件

- **Outline**：内容源（指定文档集）
- **同步服务（自建）**：拉取文档、切分 chunk、生成 embeddings、写入 Meilisearch
- **Meilisearch（v1.42.1）**：存储 chunks + `_vectors`，提供 hybrid/vector search
- **Dify（社区版）**：调用“外部知识库检索 API”，将返回 chunks 作为上下文

### 2.2 索引建议

为向量 KB 单独建立索引，例如 `kb_chunks`，每条记录为一个 chunk：

- `id`（chunkId，主键）
- `teamId`
- `collectionId`
- `documentId`
- `title`
- `url`
- `text`（chunk 正文）
- `updatedAt`
- `_vectors.kb`（embedding 向量）

索引 settings 建议：

- `filterableAttributes`: `["teamId","collectionId","documentId"]`
- `searchableAttributes`: `["title","text"]`（供 hybrid 的关键词部分）
- `embedders`: `{"kb":{"source":"userProvided","dimensions": <DIM>}}`

---

## 3. 默认基线参数（先从这里开始）

### 3.1 Chunk 切分（对技术文档更稳）

- **chunk 长度**：中文 600–900 字（建议先用 800 字）
- **overlap**：80–120 字（建议先用 100 字）
- **标题上下文**：每个 chunk 开头附加 `文档标题 / 小标题路径`（提升召回）
- **切分规则**：优先按段落/标题；不足再按长度硬切

### 3.2 检索（hybrid）

- `topK`: 10（先多召回，再由 Dify 侧/LLM 缩减）
- `semanticRatio`: 0.8（偏语义但保留关键词约束）
- 过滤：强制 `collectionId IN <允许的集合列表>`

---

## 4. 评测方法：20 个真实问题的小评测

### 4.1 评测集格式（最小可用）

建立一个 `eval_set.jsonl`（或任意表格）记录 20 个真实问题，每条包含：

- `id`: 递增编号
- `query`: 用户真实提问
- `expected`: 期望命中的文档/关键段落（1–3 个）
- `notes`: 说明（为什么期望命中、关键术语）

### 4.2 指标（不需要复杂工具也能跑起来）

- **Recall@K（召回）**：期望命中的文档是否出现在 topK 里
- **Noise@K（噪声）**：topK 中明显无关结果占比（人工快速打分即可）
- **Answer pass rate（答案通过率）**：Dify 生成答案是否“可用”（人工二分类：通过/不通过）

---

## 5. 调参顺序（避免拍脑袋）

建议严格按顺序调，避免变量太多：

1) **先调 chunk（不换模型）**
- 漏召回：通常 chunk 太短/没标题上下文/overlap 太小
- 噪声大：通常 chunk 太长/过滤不够

2) **再调 `semanticRatio`（0.6–0.9）**
- 问法与原文差异大 → 往 0.9 调
- 术语明确但乱命中 → 往 0.6–0.7 调

3) **最后才换 embedding 模型**
- 若小模型效果差，再升级模型通常最有效

---

## 6. 验收标准（建议）

POC 阶段建议设一个“够用即可”的门槛：

- Recall@10 ≥ 80%（20 个问题里至少 16 个能召回期望文档）
- Answer pass rate ≥ 70%（20 个问题里至少 14 个答案可用）
- 过滤生效：只能检索到指定文档集（collectionId 白名单）

---

## 7. 任务拆解（Project 看板用）

### 7.1 P0（先跑通）

- 同步服务：拉取指定文档集 → chunk → embedding → 写入 `kb_chunks`
- 检索 API：`POST /external-kb/search`（query → vector → Meili search → results）
- Dify：配置外部知识库，接入该 API
- 评测集：整理 20 个真实问题

### 7.2 P1（调优）

- chunk 策略微调（标题上下文/overlap）
- `semanticRatio` 与 topK 调优
- 失败案例归因（漏召回/噪声/答案不稳）

### 7.3 P2（可选增强）

- rerank（对 topK 做二次排序/过滤）
- 增量同步（按 updatedAt 游标）
- 权限细分（按用户/组过滤）

