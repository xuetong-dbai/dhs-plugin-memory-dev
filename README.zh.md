# dsh-kirocrew-memory

[English](README.md) | 中文

DeepSeek Harness 插件：完整复现 **KiroCrew 0.19.0 的六层持久记忆体系**（[kirodotdev/KiroCrew](https://github.com/kirodotdev/KiroCrew)）。移植基于逐模块源码研读：所有算法、常量、阈值与提示词模板均标注源码出处，每处平台适配在代码中带 `ADAPTED` 注释。设计出处与免责声明见 [NOTICE.md](NOTICE.md)，逐文件转录规格见 [docs/research/](docs/research)。

```
dsh-kirocrew-memory/
├── package.json / cordis.patch.yml   # bundle 清单（宿主 + client）
├── locale/en.json, zh.json           # 插件管理器展示元数据
├── icon.svg                          # 六层记忆堆叠图标
├── docs/DETAIL.md                    # 插件详情页文档
├── docs/DEPLOY.md                    # 嵌入模型部署指南
├── docs/research/                    # KiroCrew 转录规格（带行号引用）
├── src/                              # 宿主侧 17 个模块
│   ├── index.js                      # 插件入口：工具 + prompt 段 + pre-step + 定时器
│   ├── constants.js                  # 全部移植常量（带 KiroCrew 出处）
│   ├── text.js                       # 分词/词干/关键词/MMR/注入筛查
│   ├── embedding.js                  # 两态嵌入：semantic（Qwen3 GGUF）/ lexical
│   ├── db.js                         # SQLite schema（V1 谱系逐字转录）
│   ├── semantic.js                   # 语义事实：校验、冲突阶梯、混合检索
│   ├── episodic.js                   # 情景：去重、两阶段闸、衰减评分、MMR、容量
│   ├── lessons.js                    # 教训：写管线、去重、层级、来源门控
│   ├── files.js                      # preferences/projects.md + 每日历史 + 修剪
│   ├── consolidation.js              # 双路径整合器（提示词、门控、offset）
│   ├── recall.js                     # 六模式召回
│   ├── context.js                    # 会话启动组装 + 每消息注入
│   ├── pinned.js                     # 固定记忆（30,000 字符预算）
│   ├── manage.js / api.js            # 管理面 facade + /memory-api 路由
│   └── tools.js                      # 8 个 Agent 工具
├── client.js                         # 侧边栏面板 + 管理页（浏览器侧）
└── test/                             # 29 项引擎测试 + 部署冒烟检查
```

## 六层记忆（复现对照）

| 层 | KiroCrew 源 | 本移植 |
|---|---|---|
| Preferences | `preferences.md`，整合器整体替换，4,250+ 字符上限 | `files.js` + `context.js` |
| Projects | `projects.md`，同生命周期 | `files.js` |
| Recent History | `history/YYYY-MM-DD.md`，14/60/180 天三档渲染，365 天修剪 | `files.js` |
| Semantic | `semantic_memory` 表，`0.6·cosine + 0.4·keyword` 混合，0.8 置信度门控，0.1 差值冲突阶梯 | `semantic.js`、`db.js` |
| Episodic | 两阶段余弦闸（0.55/0.42）→ `cosine×(0.7+0.3·importance)·e^(−0.03·days)` → MMR（λ=0.6），0.88 去重，10,000 容量 | `episodic.js` |
| Lessons | `lesson.<md5[:12]>` 行，substring/topic(0.5)/cosine(0.85) 去重，层级，来源门控，双层注入（37,000 + 1,650 字符） | `lessons.js` |

横切机制同样移植：提示注入筛查（零宽字符解码）、记忆文本框架中和、软删除墓碑、supersession 附带情景退役（≤3 条/写）、审计流水（`memory_events`）、固定记忆（30,000 字符预算 + starter pin 优先）、整合双路径状态机（30 条消息 prefs offset vs 持久 history marker + 5 次尝试退避 + span 放弃）。

## 语义嵌入：一个模型文件，两种部署形态

插件绑死**一个**模型——多语言 **Qwen3-Embedding-0.6B** GGUF（dim 1024，与 KiroCrew 内置相同），模式由该文件是否存在唯一决定：

- **完整部署** = 插件包 + 模型文件（放 `<插件目录>/models/`、存储目录 `models/`，或经 `embedModelPath` 指定）：llama.cpp 进程内运行——`meaning` 召回、跨语言查询、语义去重，文本不出本机
- **轻量部署** = 仅插件包：确定性哈希词法向量，零依赖零网络；`meaning`/跨语言退化，其余行为完全一致

无提供方切换、无下载：部署即放置一个文件（见 [docs/DEPLOY.md](docs/DEPLOY.md)）。模型身份（sha256）变化会一次性清空存量向量并节流后台全量重嵌。

## Agent 工具（8 个）

`memory_recall`（auto/words/meaning/exact/latest/browse 六模式）、`memory_list`、`memory_get`、`memory_write`（用户显式）、`memory_forget`（软删除）、`learn_add`（教训）、`pinned_memory`（含 worker 会话固定）、`memory_stats`。

## 管理面板

侧边栏面板列表中的**记忆**入口（与插件、任务面板同构），主列管理页含 8 个标签：概览 / 事实 / 教训 / 情景 / 文档 / 历史 / 固定 / 审计。读写走 `/memory-api`，与 `/api` 桥同等信任门（未认证 401、跨域 403）。

## 安装

**插件 → 添加插件** 选择本目录，或 `plugin_manager install_bundle target="<本目录>"`。

数据落在 `~/.dsh/kirocrew-memory/`（`memory.db`、`memory/preferences.md`、`memory/projects.md`、`memory/history/`）。插件不声明任何 `@deepseek-ai/*` 包依赖——宿主交互全部走核心服务（`tools`、`systemPrompt`、`llm`、`timer`、`webServer`、`connection`），可安装于任何带标准 web 组合的 DSH 版本。

## 配置（cordis.patch.yml）

```yaml
- insert:
    - id: kirocrew-memory
      name: dsh-kirocrew-memory
      config:
        embeddingProvider: builtin      # 模型文件存在→语义；否则词法
        embedModelPath: ''              # GGUF 绝对路径（默认找 <插件目录>/models/）
        historyIdleHours: 3
        extractionInstructions: ''      # 整合抽取指引
        factOriginGate: enforce
        lessonOriginGate: enforce
        kindRouting: enforce            # project.* 瞬态状态过滤
        injectLessonsPerTurn: off       # 每条消息追加匹配教训
        deferUnattendedConsolidation: false
        injectMemory: true
        injectLessons: true
        injectActivity: true
```

整合的模型调用默认使用调用方 agent 的 provider/model，可用 `consolidationProvider`/`consolidationModel` 固定。

- `persistenceEnabled: false` 停止采集对话、保存会话模型和自动归纳。手动写入仍可用。已有数据保留，重新开启后可继续整理。
- `writesEnabled: false` 还会禁用工具和管理面板的写操作、向量补齐及历史清理。两个开关默认开启。
- 重启后，空闲扫描会重新检查 SQLite 中待归纳的会话。优先使用同时配置的归纳提供商和模型，否则使用该会话记录的提供商和模型。旧会话缺少模型信息时，等待该会话再次活动或配置固定模型。
- `memory_recall` 的五种显式模式接受整数 `topK`（1–100，默认 8），结果仍受 16 KiB 限制。自动模式按查询词匹配教训，可传 `repoScope` 加入指定项目的教训。未用预算依次留给事实和情景记忆。

## 有意不移植的部分

- **Crew/member 多成员库**（每成员 SQLite silo、`memory_items` 统一表、V2 评审提案）——保留承载全部衰减/去重行为的 V1 谱系
- **Dashboard 记忆 UI**（图谱/重复失败/dream）——由集成的侧边栏面板替代；审计流水为 `memory_events` 表
- **本地 GGUF 自动下载**——部署确定性优先：模型文件按 DEPLOY.md 手工放置

## 验证

- `node --test test/regression.test.mjs` — 使用临时数据库和模拟宿主验证归纳、重启、写入开关与召回。
- `node test/engine.test.mjs` — 29 项测试覆盖移植算法（公式/门控/去重/衰减/offset/预算），全部通过
- 部署诊断：`node test/semantic.smoke.mjs` — 验证模型文件与运行时的语义嵌入端到端
- 实机：`plugin_manager` 报告 `application: applied`；8 工具经 `Tool.listTools` 确认；语义召回实测跨语言余弦 0.796

## 许可

[Apache-2.0](LICENSE)。KiroCrew 设计出处见 [NOTICE.md](NOTICE.md)；本实现为面向 DeepSeek Harness 插件 API 的原创代码，与 kirodotdev 无关联。
