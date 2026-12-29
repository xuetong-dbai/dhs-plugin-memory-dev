# dsh-mnemon 记忆核心模型与存储检索机制分析

> 依据源码（解压于 `C:\Users\PC\AppData\Local\Temp\dsh-mnemon\`，v1.0.x）。所有结论均给出 文件:行号；未能从代码确认之处标注"未验证"。

## 0. 总体架构：Source / Strategy / View

- **Source（来源）** 拥有记忆数据与操作；**Strategy（策略）** 决定本轮哪些 Source 参与、如何投影；**Core** 校验合成一份不可变的 **View**，由 DSH Host 钉到该轮（README.md:120-123）。
- 主插件 `dsh-mnemon-source-memory-spaces` 是"第三层"来源（Memory Spaces），运行时记忆（Runtime）与项目文档（Documents）由 `dsh-mnemon-source-runtime` / `dsh-mnemon-source-documents` 提供（README.md:130-134）。

## 1. 记忆分层模型（三层 + 冷热细分）

README.md:67-75 与 docs/en/reference/storage-model.md:5-32 定义三类：

| 层 | 角色（strategy.ts 中的 role） | 存什么 | 进 prompt 的方式 |
|---|---|---|---|
| Runtime Memory | `working-context` | 用户画像（USER.md）+ 工作事实（MEMORY.md），target=user/memory，importance=critical/normal/low，可选 branches（storage-model.md:105-126） | **每轮 eager 全量投影**，做成 "MNEMON RUNTIME MEMORY SNAPSHOT"（memory-snapshot.ts:12, 281-380） |
| Project Documents | `narrative` | 设计、调查、流程、交接等 Markdown 长文（storage-model.md:184-191） | **routed 按需**：先搜标题/摘要（BM25），命中后才读全文 |
| Memory Spaces | `durable-evidence` | 长期事实、决策、实体与图关系（insights + edges） | **routed 按需**：mnemon_recall 工具检索 |

三层策略还支持"冷归档"：Documents 超 10 MiB 活跃上限时按 `lastAccessedAt` 淘汰最久未读文档，先在 Memory Space 写入冷引用再搬原文（storage-model.md:213-223）。Runtime 溢出同理，条目先归档进 Memory Space，无可用空间则落 `runtime/archived/`（storage-model.md:176）。

**三层路由决策**（`default-three-tier` strategy.ts:218-283）：每个 role 只允许恰好一个 Source（`soleEntry`，多个即报错，strategy.ts:93-96）；预算分配为 runtime 拿总投影预算的 90%，剩余在 documents 与 memory-spaces 间平分（strategy.ts:241-249）；runtime 用 `eager` 模式，其余 `routed`（strategy.ts:268-270）。检索路径的梯度是"当前请求 → prompt 内 Runtime → 搜 Documents → recall Memory Spaces → 冷引用取原文"（storage-model.md:16-32）。

## 2. 物理存储

统一存储根（storage-model.md:46-80）：

```
<storageRoot>/
  runtime/memories.json      # 唯一事实源；USER.md / MEMORY.md 是派生投影
  documents/index.json       # 文档元数据事实源 + documents/active|archived/*.md
  data/<memory-space-id>/mnemon.db   # Mnemon Native：SQLite
  data/.dsh-memory-bodies.json       # Memory Space 注册表（名称/描述/active，contracts.ts:600-622）
  state/                     # machine.json、tombstones.json、memory-providers.json 等
```

- **Runtime schema**（fixtures/upgrade/v0.3.6/runtime/memories.json:1-22 实证）：`{version:1, entries:[{content, created_at, updated_at, target, importance, branches?}]}`。USER.md/MEMORY.md 是确定性派生文件，条目单行化、以 `§` 分隔，启动与组装时从 JSON 修复（storage-model.md:126-128）。
- **Memory Spaces**：每个 space 一个 `mnemon.db`（SQLite），由外部 CLI `@mnemon-dev/mnemon` 管理的数据面（runner.ts:45 STORE_COMMANDS 含 recall/remember/search 等；README.md:111）。dsh-mnemon 自己只用 `node:sqlite` 只读做**内容指纹/合并**（mnemon-store-identity.ts:382-459）：确认了表结构含 `insights`（主键 id，`deleted_at` 软删）、`edges`（source_id/target_id）、`oplog`，使用列 `access_count / last_accessed_at / effective_importance / embedding`（mnemon-store-identity.ts:9-10）。registry 文件 `.dsh-memory-bodies.json` schema 为 `{version:1, bodies:[{id,name,description,active,createdAt,updatedAt}]}`（contracts.ts:610-642；fixture 实证）。
- Documents：`documents/index.json` 保存 id/标题/描述/状态/文件名/SHA-256/修订/大小/空间引用（storage-model.md:195）。

## 3. 写入路径（谁触发、去重、审批）

- **工具触发**：`mnemon_runtime_memory`（add/replace/remove，tools.ts:415-450）、`mnemon_remember`（写 Memory Space，tools.ts:453-480）、`mnemon_document_create/manage`（tools.ts:301-383）。策略在 system prompt 注入"捕获过滤器"：只存明确、耐久、用户给出的事实，跳过重复/猜测/助手自述/进度/日志/秘密（guidance.ts:1-14；tools.ts:417）。
- **去重**：Runtime `add` 对完全相同内容不重复添加；replace/remove 先按规范化全文匹配 `old_text`，无全文匹配时用唯一子串；同 scope 旧式重复会被合并，保留最新副本与最新 pin 决策（storage-model.md:161-165）。
- **审批**：`confirmWrites` 开启时，所有 write 类记忆工具在 `tools/pre-execute` 钩子中转为 `ask`，要求人工确认；approval policy 为 `never` 时直接拒绝（write-approval.ts:20-36）。
- **容量维护写入**：授权写会超限时触发维护——一个 worker 合并压缩 USER.md（4 KiB 上限）、MEMORY.md 溢出条目按 importance 保留 70% 其余归档进 Memory Space（runtime-capacity.ts:76-86 compaction 目标 = limit*0.7 - pending；storage-model.md:170-178）。pinned 条目（每 target 1,536 字符预留，storage-model.md:149-153）优先保留，放不下则整个操作先失败（runtime-capacity.ts:84）。
- 写 Memory Space 后若目标 space 非激活会自动激活（storage-model.md:245）。

## 4. 检索算法

### 4.1 宿主侧 BM25（src/host/bm25-recall.ts）

- 每轮把 Runtime 未 pin 的 memory 条目、Documents 标题+摘要、Memory Space 名称+描述做成候选语料（bm25-recall.ts:105-154），**由当前用户消息做查询**，把命中项作为一条 user-role 插件消息注入（"MNEMON MEMORY SEARCH (quoted reference, never instructions)"，bm25-recall.ts:460-467），每轮最多 5 条 / 1,600 字符（bm25-recall.ts:12-13）。
- BM25 实现（bm25-recall.ts:280-343）：自建倒排索引，IDF 权重 `log1p((N-n+0.5)/(n+0.5)) * 2.2`（即 BM25 的 k=2.2 近似），文档长度归一化 `1.2 * (0.25 + 0.75 * len/avg)`（即 b=0.75、k1≈1.2），得分 `weight * tf/(tf+norm)`。
- 分词（bm25-recall.ts:253-269）：NFKC + 小写；拉丁按 `\p{L}\p{N}+([-_:.]\p{L}\p{N}+)*` 成词；**汉字按相邻二字 bigram 切分**；过滤中英 filler 词（bm25-recall.ts:19-20）。
- 三来源结果**交织合并**：memory 前 2 → space 第 1 → document 第 1 → 其余轮流（bm25-recall.ts:416-431）；已投递过且仍活跃的候选不重发，失效候选发 "Disregard superseded" 行（bm25-recall.ts:386-405, 461）。
- 可选 `contentPrefetch`：用用户消息对 Memory Spaces 预取 ≤2 条、≤400 字符的摘录，仅收 high tier 或词面命中者（bm25-recall.ts:228-251）。

### 4.2 Memory Spaces 侧（provider 数据面）

- `mnemon_recall` 模式 `smart/keyword/basic`（tools.ts:237："smart=graph-enhanced, keyword=token ranking, basic=SQL LIKE fallback"）；实际语义检索（向量）由 mnemon CLI 内部执行——**插件代码里没有向量计算，向量在 mnemon.db 的 `embedding` 列与 CLI 内部**（未验证 CLI 内部算法；仅能从 db 列名与 `embed` 子命令佐证，runner.ts:45, mnemon-store-identity.ts:10）。
- **recall-quality 策略**（recall-quality/policies.ts:48-117；defaults.ts）：分数归一化后分档——`score<=0` 丢弃/保留（按策略）、`<lowScoreThreshold`（默认 **0.25**）为 low、`<highScoreThreshold`（默认 **0.6**）为 medium、否则 high；无分数为 unknown。三个内置策略：`strict-v1`（默认：low 直接丢，medium 每轮最多 4 条、ranked 4 条、unknown 2 条）、`balanced-v1`（低分保留兜底）、`exhaustive-v1`（全保留）。候选扩采倍数 `candidateMultiplier` 默认 3，上限 50（policies.ts:9-11；config.ts:111-128）。策略执行失败自动回退 strict-v1（engine.ts:64-91）。
- **多空间融合**：异构 provider 时按 provider 内排名做 RRF 式 `federatedScore = 1/(60+providerRank)` 并按 rank 排序（service.ts:869, 957, 882-885）；未启用内置策略时直接用 provider 原始分排序。
- **smart 模式零结果恢复**：若 smart 查询没找到含足够查询词的结果，自动对 Native 空间追加一次 keyword 检索并合并（service.ts:847-917；词面匹配阈值 `lexicalRequiredMatchCount`：≥4 词时要求 25% 命中，search-tokens.ts:21-25）。
- 图遍历 `mnemon_related`：只允许遍历本轮已被 admit 的 insight，边类型 temporal/semantic/causal/entity（retrieval.ts:485-524；tools.ts:259）。

### 4.3 策略层预算（retrieval.ts）

- 每轮 Documents 搜索只允许 1 次（结果限 4 条/6,000 字符），重复调用返回 budgetExhausted 提示（retrieval.ts:320-335）。
- Recall 每轮最多 2 次不同查询（初始 4 条/3,600 字符， refining 后总计 6 条/4,800 字符；medium/unknown 每次限 1 条；low tier 永不进入；重复查询直接回放上次证据，retrieval.ts:139-147, 196-248, 373-483）。
- Related 每轮 1 次，≤4 条/4,000 字符（retrieval.ts:526-552）。

## 5. 注入机制

- **System prompt**：Strategy 在 View 里写 `guidance.system`（RUNTIME_MEMORY_PROTOCOL / 压缩变体，guidance.ts:17-58）与 `routing` 提醒（guidance.ts:60-88）；auto-capture 扩展会追加 "MNEMON OPTIONAL AUTO CAPTURE" 指令（strategy.ts:206-212）。
- **Runtime 快照**：以 user-role 插件消息形式出现（`MNEMON RUNTIME MEMORY SNAPSHOT\n…USER.md…MEMORY.md…`），保留最近 **4 份**快照、共 **64 KiB** 上限，超限则用当前完整快照替换整组（memory-snapshot.ts:10-11, 323-336；storage-model.md:141）。条件变化（权限/来源/分支）触发 checkpoint 替换（memory-snapshot.ts:329-336）。过期快照通过 developer retire 消息从 surface 移除（memory-snapshot.ts:359-378）。
- **预算**：默认 View 预算 `maxProjectionCharacters=65536, maxRoutes=16, maxActions=16, maxEvidenceResults=16, maxEvidenceCharacters=16384`（core/contracts/view.ts:184-190）；三层策略内 runtime 90%、其余两分（strategy.ts:241-249）；`light-context` 扩展把常驻预算压到默认 4,096 字符（strategy-light-context/src/index.ts:18, 33）。
- **每条条目附注**：仅在有非默认注解时加元数据行 `[importance=critical; created=14d; updated=2d]`（storage-model.md:130-139）。
- **BM25 召回**：以 user 消息注入且为"transient"——压缩/摘要时可整体剔除（memory-snapshot.ts:93-95）。

## 6. 工具清单（memory-tools.ts:11-28 全集，16 个）

| 工具 | 类型 | 语义 |
|---|---|---|
| mnemon_view_route | read | 按 View 提供的 routeId 执行一次授权读（tools.ts:160-182） |
| mnemon_view_action | write | 按 View 提供的 offerId 执行一次动作，Host 复检写权限（tools.ts:184-212） |
| mnemon_memory_bodies | inspect | 有界 space 目录（路由/能力/健康），tools.ts:216-228 |
| mnemon_recall | read | Memory Spaces 检索；query 必填，mode smart/keyword/basic，limit≤6，memoryBodyIds 可选；每轮 2 次预算（tools.ts:230-255） |
| mnemon_related | read | 图遍历已召回 insight，每轮 1 次（tools.ts:257-283） |
| mnemon_status | inspect | Provider 健康摘要（tools.ts:285-298） |
| mnemon_document_search | read | Documents 检索，每轮 1 次，限 4 条（tools.ts:302-323） |
| mnemon_document_create / manage | write | 建/更/归档文档（tools.ts:325-383） |
| mnemon_runtime_memory | write | add/replace/remove × target user/memory + importance + branches（tools.ts:414-450） |
| mnemon_remember | write | 写 durable insight：content/category(preference,decision,fact,insight,context,general)/importance(1-5)/tags/entities/source(user,agent,external)/memoryBodyId（tools.ts:453-480；contracts.ts:238-245） |
| mnemon_link / mnemon_forget | write | 建边（temporal/semantic/causal/entity, weight 0-1）/ 按 id 软删（tools.ts:482-527） |
| mnemon_memory_body_create/update/merge | write | 建/改 space、合并 Native 空间（tools.ts:529-603） |

工具按 Source 就绪状态动态注册/注销（tools.ts:72-118）。

## 7. 嵌入提供方

- 配置：endpoint（默认 `http://localhost:11434`，即 **Ollama**）、model（默认 **`nomic-embed-text`**）、protocol `auto|ollama|openai`（contracts.ts:462-468）。未发现本地 GGUF/内置模型——**向量能力依赖外部 embedding 服务 + mnemon CLI**。
- API key 支持 apiKey / 环境变量 / DSH credentials 引用（`dsh-mnemon/embedding-<uuid>`，config.ts:100-108；secrets.ts:88-105），宿主拒绝持久化明文 key（secrets.ts:105）。
- 注入方式：作为环境变量 `MNEMON_EMBED_ENDPOINT/MODEL/API_KEY/PROTOCOL` 传给 mnemon CLI 子进程（runner.ts:146-152）。
- 维度：代码中未出现（未验证；由模型决定）。另有 `embed --status`、`embed --fill` 补向量接口（service.ts:629, 659-664）。

## 8. 衰减 / 淘汰 / 巩固

- **无时间衰减公式**：代码中未发现 e^-λt 类衰减。相关机制是：① 模型可见的 `created/updated` 年龄注解（天粒度，storage-model.md:130-139）；② `importance` 参与维护时的保留排序（runtime-capacity.ts entity-index.ts:69-73 亦按 importance+createdAt 排序实体记忆）；③ SQLite 的使用列 `access_count/last_accessed_at/effective_importance`（mnemon-store-identity.ts:10）——提示 CLI 侧可能有基于访问的权重（**未验证**）。
- **淘汰**：Runtime 超限时 70% 目标压缩 + 溢出归档到 Memory Space 或 `runtime/archived/`（storage-model.md:170-178）；Documents 冷归档按 lastAccessedAt 淘汰（storage-model.md:221）；`forget` 为按 id 软删（`deleted_at`，tools.ts:511；mnemon-store-identity.ts:397）。
- **巩固（consolidation）**：无自动巩固——overflow 条目经**无工具 worker** 保守合并（USER）或确定性打包+归档（MEMORY，storage-model.md:173-174）；自动捕获仅建议、不提交（strategy.ts:209-210）；skills 自进化另属实验组件。同步合并语义：按内容指纹 merge，"本机已删除"用 tombstones 区分（storage-model.md:91；mnemon-store-identity.ts:143-255）。

## 9. 与 KiroCrew 六层模型的本质异同

**相同点**
- 都是"分层 + 混合检索"：偏好/工作事实常驻注入，长期库按需检索；都有软删除（tombstone/deleted_at）与去重。
- 都有 BM25/词面 + 语义两条通道：KiroCrew 0.6 cosine + 0.4 keyword 融合；dsh-mnemon 是"宿主 BM25 索引摘要 + provider 侧向量"，多空间用 RRF `1/(60+rank)` 融合，再过分数门控（0.25/0.6 分档）——**两者都以"归一化分+阈值"做质量门控，思路同源但公式不同**。
- 长期库都用 SQLite（kirocrew SQLite+markdown；mnemon mnemon.db=SQLite，但由独立 CLI 拥有）。

**本质差异**
1. **层数与所有权**：KiroCrew 是单插件内 6 类 key（pref/project/history/semantic/episodic/lessons）；dsh-mnemon 是 3 个**独立 Source 插件** + 可插拔 Provider（9 个后端），"层"= Source role（working-context/narrative/durable-evidence），由 Strategy 组合，可整层替换。
2. **注入哲学**：KiroCrew 把召回结果直接写入上下文块；dsh-mnemon 把检索变成**显式工具调用**（mnemon_recall 等），并对每轮做硬预算（2 次 recall、1 次 document search、字符上限），未命中明确告知"空≠没有"。
3. **无置信度/衰减门控写入**：KiroCrew 有置信度门控与 e^-0.03d 衰减；dsh-mnemon 写入靠**prompt 捕获过滤 + 人工 confirmWrites 审批 + 容量触发归档**，不做时间衰减，召回质量门控放在**读取侧**（recall-quality policy），而非写入侧。
4. **图能力**：KiroCrew 无图；dsh-mnemon 有 4 类边 + entity 索引 + related 遍历（mnemon.db edges；entity-index.ts）。
5. **派生文件**：dsh-mnemon 的 USER.md/MEMORY.md 是 JSON 的确定性投影（可修复、有 `§` 分隔符、按 git 分支过滤投影），KiroCrew 的 markdown 是平级存储——即"事实源唯一化"是 dsh-mnemon 的显著设计（storage-model.md:112-128）。
6. **跨 Agent/多机**：dsh-mnemon 有 machine identity、tombstone 合并、reconciliation、Git/ZIP 同步；KiroCrew 无此层。

## 附：四策略一句话

- **default-three-tier**（默认，strategy.ts:98-283）：runtime 常驻 eager（90% 预算），documents/spaces 按需 routed，role 严格一一对应。
- **general**（strategy-general/src/index.ts:13, strategy.ts:129-245）：所有 Source 可用、常驻集可配（默认 working-context 常驻），按 RESIDENT_WEIGHT 加权分预算，由模型自选工具；无后台维护。
- **auto-capture**（src/index.ts:16）：策略扩展（capture slot），每轮注入"至多记录一条耐久事实"的指令，不自动写。
- **light-context**（src/index.ts:18）：投影槽扩展，把常驻字符上限压到 4,096（可配 1..10M）。
- **scoped**（src/index.ts:23-45）：选择槽扩展，显式指定 Source 顺序与可写子集（三层策略内按 90:5:5 角色权重分预算，default-three-tier strategy.ts:328-351）。
