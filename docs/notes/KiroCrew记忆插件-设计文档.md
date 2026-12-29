# KiroCrew 记忆插件 — 设计文档

> 同步自仓库：`F:\code\kirocrew\dsh-kirocrew-memory`（commit `fd40162`，2026-12-30）。
> **以仓库版本为准**，这里是副本。源码内所有常量均标注 KiroCrew 出处（文件:行号）；转录规格见仓库 `docs/research/`。
> 相关笔记：[[KiroCrew记忆插件-README]] · [[KiroCrew记忆插件-记忆机制分析]] · [[KiroCrew记忆插件-特性介绍]]

---

## 1. 总体架构

插件分三块，均在同一个包内：

```
dsh-kirocrew-memory/
├── src/            # 宿主侧（17 个模块，ESM，零 @deepseek-ai 硬依赖）
├── client.js       # 浏览器侧：侧边栏面板 + 记忆管理页
└── cordis.patch.yml / package.json / locale/ / icon.svg
```

数据流：

```
Agent 会话 ──session/event──▶ 整合缓冲（consolidation_messages）
   │                              │
   │ user/message                 ├─ 30 条消息 → prefs 整合路径（独立 offset）
   │ assistant/message(+tools)    └─ 3h 空闲/会话结束 → history 整合路径（持久 marker）
   ▼
memory.db (SQLite) ◀── 六层存储 ──▶ memory/preferences.md, projects.md, history/*.md
   ▲
   ├── /memory-api（GET 读 + POST 写，与 /api 同等认证门）
   │        ▲
   │        └── 侧边栏「记忆」面板（main + sidebar.panellist 两个 slot）
   └── 8 个 Agent 工具（ctx.tools.register）——与页面共用同一批层方法
```

## 2. 宿主模块职责（src/）

| 模块 | 职责 | 对应 KiroCrew 源 |
|---|---|---|
| `constants.js` | 全部移植常量（每条带源码出处） | 分散于 vector_memory*.py 等 |
| `text.js` | 分词/词干/关键词/MMR/注入筛查 | text_scoring.py, memory_lesson_words.py |
| `embedding.js` | 两态嵌入：semantic（Qwen3 GGUF + llama.cpp）/ lexical（哈希词法） | embedding.py, embeddings_settings.py |
| `db.js` | SQLite schema（V1 谱系逐字转录）+ memory_meta + 审计 | vector_memory_lifecycle.py |
| `semantic.js` | 语义事实：校验、冲突阶梯、混合检索、prefs 块 | semantic.py, semantic_insert.py |
| `episodic.js` | 情景：写入去重、两阶段闸、衰减评分、MMR、容量淘汰 | episodic_search/write.py |
| `lessons.js` | 教训：写管线、三级去重、层级、来源门控、双层注入块 | lesson_write.py, lessons.py |
| `files.js` | preferences/projects.md + 每日历史三档渲染 + 修剪 | memory.py, memory_files.py |
| `consolidation.js` | 双路径整合状态机 + 提示词模板 + kind routing | history_consolidation*.py |
| `recall.js` | 六模式召回（words/meaning/exact/latest/browse/auto） | memory_recall_tools.py |
| `context.js` | 会话启动块组装 + 每消息注入块 | context_assembly/session_start.py |
| `pinned.js` | 固定记忆（30K 预算、starter 优先、supersession 跟随） | pinned_memory.py |
| `manage.js` | 管理面 facade（页面与工具共用） | dashboard/handlers/memory.py |
| `api.js` | /memory-api 路由（/api 同款认证门） | —（DSH 适配） |
| `tools.js` | 8 个 Agent 工具定义 | mcp_tools/learn.py 等 |
| `index.js` | apply()：工具注册、prompt 段、pre-step、session/event、定时器 | — |

## 3. DSH 集成点

| 机制 | 用法 |
|---|---|
| `ctx.tools.register` | 8 个工具：memory_recall / memory_list / memory_get / memory_write / memory_forget / learn_add / pinned_memory / memory_stats |
| `ctx.systemPrompt.section` | 会话启动记忆块（同步返回缓存快照，后台定时重建；写入后置 dirty） |
| `ctx.on('agent/pre-step')` | 每消息注入（episodic 每会话一次、per-turn lessons 默认 off、pinned 首步），追加 sourced user message |
| `ctx.on('session/event')` | user/assistant 消息（含 tool-call 块名）进整合缓冲；user 消息驱动 30 条阈值检查 |
| `ctx.timer` | 3h 空闲整合扫描（5min 周期）、启动块刷新（30s）、历史修剪（1h）、嵌入回填（30s） |
| `ctx.llm.stream` | 整合与 kind-routing 标注调用；模型取自捕获的 agent modelSelection，可配置覆盖 |
| `ctx.webServer.register` | GET `/memory-api`（resource）+ POST `/memory-api/mutate`（handler） |
| `ctx.connection.requestRejection` | 记忆 API 与 /api 同款信任门：Host/Origin 围栏 + 浏览器 Peer 认证（未认证 401） |

浏览器侧（client.js）注册 `main`（key `kirocrew-memory`）与 `sidebar.panellist` 两个 slot——与内置 Plugins/Tasks 面板完全同构，点击侧边栏图标自动 `layout.selectPanel` 打开主列页面。

## 4. 数据布局

**SQLite**（`memory.db`，KiroCrew V1 谱系 schema 逐字转录）：
`semantic_memory`（key 主键、软删除墓碑、float32 blob 向量）、`episodic_memories`、`memory_events`（审计，永不删除）、`memory_meta`（整合 offset、向量空间身份）、`memory_revisions`（修订历史）、`pinned_memories`、`memory_fts`（FTS5）。

**Markdown**（`memory/` 子目录）：`preferences.md`、`projects.md`（整合器整体替换 + CAS）、`history/YYYY-MM-DD.md`（`#### HH:MM TZ` 条目，365 天后物理删除）。

## 5. 两态嵌入

模式由**模型文件是否存在**唯一决定（无提供方切换、无下载）：

1. 完整部署：`<插件目录>/models/Qwen3-Embedding-0.6B-Q8_0.gguf`（609MB，多语言，dim 1024）+ `node-llama-cpp` 运行时（`<插件目录>/runtime/node_modules/`）→ 进程内语义嵌入
2. 轻量部署：无模型文件 → 确定性哈希词法向量（唯一妥协：meaning 模式与跨语言召回退化，其余层行为不变）

模型 sha256 = 向量空间身份；换模型 → 清空存量向量 → 节流后台全量重嵌（对齐 KiroCrew `reconcile_embedding_space` + `backfill_missing_embeddings`）。空闲卸载 auto（≤16GiB 600s / 否则 3600s）。

## 6. 安全设计

- 记忆 API 复用 `/api` 桥的信任门（`connection.requestRejection`）：未认证 401、跨域 403
- 所有写入经提示注入筛查（模式表 + 零宽字符解码 + tag 字符还原，移植自 KiroCrew）
- 记忆文本进 prompt 前过框架中和（防止伪造 `[End of …]` 块结构）
- 整合写入门控：未见过的 key 不得删除；无人类 turn 的 span 不写 pref.*/user.*、教训降级 on_topic；project.* 过 kind-routing 状态过滤

## 7. 关键取舍（有意不做）

- 不做 crew/member 多成员库（单全局 store；V1 谱系承载全部衰减/去重行为）
- 不做自动模型下载（部署确定性优先：放文件即启用）
- 不做 Dashboard 图谱/repeat-failures/dream pass（审计表 + 管理面板已覆盖主要运维面）
