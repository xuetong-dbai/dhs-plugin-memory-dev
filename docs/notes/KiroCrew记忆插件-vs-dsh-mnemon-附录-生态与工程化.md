# dsh-mnemon 生态分析：提供方抽象、子插件与工程化程度

> 源码：`C:\Users\PC\AppData\Local\Temp\dsh-mnemon\`（monorepo，根包 `dsh-mnemon@1.0.10`，`package.json:2-3`）。
> 以下结论均来自代码/文档原文，附 `文件:行号`；仅读源码，未 npm install。

## 1. 项目定位与设计理念

README 自述：**"Composable, view-based context for DeepSeek Harness. Pluggable sources and strategies, with layered memory and self-evolving skills out of the box."**（`README.md:15-16`）。核心主张（`README.md:33-41`）：

- 分层记忆：每轮用"对的记忆"——偏好/工作事实常驻，文档与长期证据按需检索；
- 可见性：每轮回复下有 turn memory bar 显示该轮读/写了什么；
- 一键保存、技能随使用进化、在 Plugins 页自由组合、数据本地优先；
- 可扩展：Sources/Strategies 就是基于公共 SDK 的普通 DSH 插件（`README.md:41,147`）。

三类记忆（`README.md:67-75`）：**Runtime memory**（USER.md/MEMORY.md 每轮注入）、**Project Documents**（先搜后读）、**Memory Spaces**（按需从 Provider 召回的长期证据）。

架构三概念（`docs/en/development/architecture.md:5`）：**Source** 拥有记忆及其操作；**Strategy** 纯函数式提出 `(request + facts + slot contributions) → ViewSpec`；**Core** 校验成每轮一份不可变 **View**，Host 负责执行与权限（`architecture.md:22-37,69-105`）。设计上强调 Spring-Boot-starter 式默认组合：用户只装 `dsh-mnemon`，Starter 固定安装全部官方包，但替代主策略/增强件都是显式选择（`architecture.md:26`）。

## 2. 提供方抽象（Provider SDK）

**接口形状**（`plugins/dsh-mnemon-source-memory-spaces/src/provider-sdk.ts`）：

- 驱动接口 `MemoryProviderAdapter`（`src/providers/adapter.ts:70-88`）：必选 `id / status / search / graph / list / remember`；可选 `discover / invalidateStatus / metadataSample / entityIndex / rememberMany / get / related / link / forget / dispose / scoreSemantics`。能力声明式：`MemoryProviderCapabilities` = `search/browse/graph/entities/related/remember/link/forget` + `writeMode: 'exact'|'async-extracting'` + `deletionMode: 'soft'|'hard'|'unsupported'`（`src/contracts.ts:103-114`）。
- 作者入口 `defineMemorySpaceProvider`，API 版本常量 `MEMORY_SPACE_PROVIDER_API_VERSION = 'dsh-mnemon.memory-space-provider/v1'`（`src/providers/definitions.ts:12`）；manifest 含 `typeId/origin: 'native'|'third-party'/locality/capabilities/fields/secrets/scoreSemantics`（`definitions.ts:19-36`）。Provider 以"私有子 Fiber"挂在 Memory Spaces Source 内，作者只拿到 `host.install` 一个能力，看不到父实现（测试断言 `tests/provider-sdk.spec.ts:31-49`）。能力与声明不符会直接抛错（`provider-sdk.spec.ts:82-92`，`declares search`）。

**内置 Provider（9 个官方包）**（`architecture.md:65`，版本见 `package.json:224-232`）：`dsh-mnemon-provider-{mnemon-native, openviking, honcho, mem0, hindsight, holographic, retaindb, byterover, supermemory}`。能力矩阵见 `docs/en/guides/memory-providers.md:15-25`：只有 Mnemon Native（本地 `mnemon.db` + 官方 CLI）与 Holographic（本地原子 JSON 结构化事实）是全能力（含实体/图/软删或硬删）；ByteRover 是查询型（无 browse、无删除）；Mem0/Supermemory/Hindsight 为异步抽取写。

**provider-lab（本地实验台）**：`provider-lab/docker-compose.yml` 用 Docker 在 `127.0.0.1` 上跑 6 个外部记忆后端——OpenViking（`ghcr.io/volcengine/openviking`，目录型分层记忆）、Honcho（源码构建 + Postgres + Redis，peer 结论/用户建模）、Mem0（自托管 server + pgvector，语义事实）、Hindsight（`ghcr.io/vectorize-io/hindsight`，时序/实体/知识图）、RetainDB（本地构建）、Supermemory（官方签名二进制包装）——LLM/embedding 统一走宿主 Ollama `qwen2.5:3b` + `nomic-embed-text`(768 维)（`docker-compose.yml:39-48,111-114,153-158,206-212`）。`scripts/seed-provider-lab.mjs:20-80` 为 9 个 Provider 各建一个 Memory Space，中文描述各自定位（如 OpenViking"目录型共享记忆"、Hindsight"时序、实体与知识图"、ByteRover"查询型而非全量列表心智"）。lab 验证点包括：只有 Mnemon Native/Hindsight/Holographic 提供实体索引（`provider-lab/README.md:72-73`）。

**切换成本**：低。Provider 是独立 npm 包、声明式 manifest；在 Memory Spaces 页保存服务级配置即完成"authoritative discovery"并自动同步命名空间，之后启动/Rediscover 被动发现新命名空间（`memory-providers.md:48-57`）；Host 只暴露 adapter 声明的能力，UI 不伪造缺的能力（`memory-providers.md:27`）。换 Provider 不迁移数据——"关闭组件不删数据，换存储位置不移数据"（`README.md:154`）。

## 3. skills / mneko 子系统与记忆的关系

**Skills（`dsh-mnemon-source-skills`，v0.6.5）**：管理 DSH `SKILL.md` 技能（`<project>/.dsh/skills`、`.agents/skills`、`~/.dsh/skills`、`~/.agents/skills`），与记忆的关系是**平行的自我进化子系统，不进记忆 View**："The Source never calls a model and never joins a model View; skills reach the model through DSH's own `skill` tool"（`plugins/dsh-mnemon-source-skills/README.md:11`，`architecture.md:60` 也标 None: management-only）。流水线：

- **auto-adoption**：`skills.autoAdopt` 默认关闭；只排队"新 idle-review 建议"，要求成对完整 backtest 无 per-case/per-check 回归，最多重写 2 次，Source 锁内执行采纳（README.md:68）；
- **evolution**：会话结束后台 review（Host 侧 `src/host/skill-evolution.ts`：review/draft/executor/judge 四种 persona+schema，`ACTIVITY_REVIEWS=50`，失败 3 次熔断，草稿 15 分钟超时，`skill-evolution.ts:50-55,77`）；建议引用其依赖的步骤，任务 Agent 起草新 `SKILL.md` 并先 backtest（executor 模拟执行 + judge 评分，README.md:8）；
- **market**：skills.sh 开放索引、任意 GitHub 仓库、`/.well-known/agent-skills/` discovery 站点、`market/official.json` 与自定义 catalog JSON（README.md:9,28-48）；
- 数据在 `skills/`（`ledger.json`/`evals.json`/`trajectories/`/`versions/`/`market/`/`trash/`），不属于 Mnemon Pack（README.md:52）。

**Mneko（`dsh-mnemon-source-mneko`，v0.1.2）**："experimental cross-session manager for 80+ agents. It uses sessions you authorize as memory"（`plugins/dsh-mnemon-source-mneko/README.md:3`）——把已授权的跨 Agent 会话当记忆，可在任意连接窗口续聊。Source 只管面板，经本地 `dsh-mneko` bridge 的 loopback `/mneko-rpc` 通道通信（`start/topics/status/check-app-update/use-deepseek/install-app` 等 RPC，`src/client.tsx:327-609`）；**贡献零上下文片段/路由/动作/工具**，管理端点只返回 `{ localOnly: true }`（README.md:13，`architecture.md:61`）。Source 与 bridge 默认全平台关闭。

## 4. Git/GitHub 同步机制

`src/host/git-sync.ts`（约 1500+ 行，类 `MnemonGitSync`，`git-sync.ts:532`）：

- **同步什么**：把与备份相同的 **Mnemon Pack** 载荷（runtime、documents、memory-spaces 三类组件的可读文件）发布到用户自己的仓库（`README.md:156`；Pack 文件名来自各 Source 的 `./contracts`，`architecture.md:45-51`）。
- **到哪**：用户仓库的 `branch + subdir`，本地维护一个 git mirror，要求 git ≥ 2.20、超时 120s（`git-sync.ts:34-35`）；凭据走 **GitHub OAuth Device Flow**（scope `repo`，`github-auth.ts:5-10`），token 存 Host 凭据槽 `dsh-mnemon/github`，绝不导出（`README.md:157`）。
- **冲突处理**：push 前先拉远端并与"已同意基线"（agreed commit，用 `merge-base --is-ancestor` 校验祖先关系，`git-sync.ts:801-864`）比对；push 被拒时最多重试 `PUSH_ATTEMPTS` 次（`git-sync.ts:655-668`）。两台机器对同一 subject 写了不同措辞时，用 bigram 相似度配对出 `MnemonSyncDiffConflict` 列表（`conflictsOf`，`git-sync.ts:363-440`），**两份措辞都保留**，生成"Memory reconciliation"计划等用户接受并应用（`README.md:156`；`docs/en/guides/operations.md:173`：Reconcile 复用既有 review ledger）。另有 `Check remote`（只读）、`Sync now`、Automatic sync、`e2e:sync`（`scripts/verify-sync-git.mjs`）与目录锁（`withDirectoryLock`，`git-sync.ts:1525`）。

## 5. 审查/巩固机制

- **Idle review（记忆巩固）**：Layered strategy 声明的 workflow；"score-based, dirty-admitted"（`configuration.md:142-144`），会话空闲后由静默子代理（`Mnemon · Idle review`，`compatibility.md:75`）回顾已完成的对话并落盘。预算/限流齐全：`maxConcurrent/globalMaxPerHour/globalMaxPerDay/maxSteps(12)/timeoutMs(180s)`（`configuration.md:156-162`），watermark 可按"存储根+父会话 ID"持久化（`configuration.md:581`）。安全围栏：review **不能调 `mnemon_forget`**、Documents 只有 create 工具、每轮只写一层（`architecture.md:158-159`）；自动 importance 只能保持或提升（`configuration.md:286`）。
- **写审批（supervised write）**：所有模型写经 View 固定的权限执行并产生 receipt（`architecture.md:82,113`）；委派子代理首行带 `[dsh-mnemon:delegated <operation>]` 标记（`workflows.md:49`），子代理只见记忆工具+结果工具（`compatibility.md:131`）。
- **Review ledger**：`state/review-ledger.json`，最多 200 条，状态 `pending/accepted/rejected`，含 operations/opinions/appliedOperations（`src/host/review-ledger.ts:8-13,67-92`），是 Memory reconciliation（Git 同步冲突）与只读审查视图（`interfaces.md:275`）的统一账本。
- **Skills 侧审查**：独立 ledger + 证据（脱敏步骤）、eval cases、backtest；`idleReview` 与 skills 的 review 是两套（`skill-evolution.ts` vs `idle-review-*`）。

## 6. 测试规模与工程化程度

- **158 个 `*.spec.*` 测试文件**（glob 统计，18 个插件包 + 根 `tests/` + `scripts/fixtures/plugin-consumer`），vitest；另有非 spec 的 `.mjs` 测试（如 `tests/bundle-activation.spec.mjs`）与 fixture 脚本 30+ 个。
- **e2e / 实机**：`scripts/serve-e2e.mjs`（真实 WebUI + 可选 `--live-model` 用真实 `DEEPSEEK_API_KEY`，`README.md:170`）；`test:installed-dsh`（对真实安装的 DSH 跑 `dsh-host-compatibility.spec.ts`，`package.json:204`）；`e2e:sync`（git 同步端到端）；`verify-headless`/`verify-web-profile`。
- **benchmark**：`bench:algorithms` 配置 + `plugins/dsh-mnemon-source-memory-spaces/tests/algorithm-performance.spec.ts`。
- **CI**：`.github/workflows/ci.yml`（245 行）：Windows 矩阵（Node 22.19/24，含 DSH 0.4 预览版安装验证、junction/路径边界、只读 git mirror 恢复）+ ubuntu verify-source；`publish.yml`（226 行）手工触发、冻结 revision、跑完整 `pnpm verify` 再发 npm；changesets + `verify-deterministic-build` + `publint/attw` + `verify-docs`。约 90 份 release notes（v0.5.0 → v1.0.10）。
- 文档体系庞大（en/zh-CN 双语 guides/reference/development），且有 `docs/en/development/compatibility-register.md` 这种跨版本兼容登记表。**总体工程化程度：非常高**（对个人/小团队项目而言异常严格）。

## 7. 发布形态

- 根包 **`dsh-mnemon`**（npm，v1.0.10，MIT，`package.json:2-3,45`）；`exports` 含 `.`、`/core`、`/client`、`/contracts`、`/extension-sdk`、`/testing`、`/starter`、`/bundle`、`/compaction`（`package.json:68-107`）；`files` 打包 `lib`、`locale`（8 语言）、`cordis.patch.yml`（Starter 自动装载的补丁）、`bin/repair-legacy-session.mjs`（bin 名 `dsh-mnemon-repair-session`，`package.json:108-119,326-328`）。
- **18 个独立版本号的插件包**（`architecture.md:26`）：4 source + 2 source-实验（skills/mneko）+ 5 strategy + 9 provider，经 Starter 以精确版本 pin 进根 `dependencies`（`package.json:223-242`）。Provider 包 0.5.8–0.5.15，source 0.5.32–0.6.14，strategy 0.5.9–0.5.23（各 `plugins/*/package.json:2-3`）。
- `engines.dsh` 声明支持 DSH 0.2.0-rc.2 → 0.4.0-rc.2（`package.json:50-53`）；同一包服务 WebUI 插件页 / CLI `dsh plugin add` / Headless（`README.md:114`）。

## 8. 部署要求

- **核心零网络依赖**：Runtime memory 与 Project Documents 是本地文件，Mnemon Native 本地（`README.md:153`）；无需 API key（模型调用复用 DSH 会话自身的 provider）。
- **Mnemon Native 需要官方 CLI**：`npm install --global @mnemon-dev/mnemon`（`README.md:111`）；CLI 缺失时其他已配置 Provider 可接管 Memory Spaces（`memory-providers.md:7`）。**不捆绑任何外部后端或 CLI**（`memory-providers.md:11`）。
- **外部 Provider 按需**：9 个包随 Starter 安装但默认关闭直到配置；自托管用 provider-lab 需 Docker + 宿主 Ollama（qwen2.5:3b + nomic-embed-text，768 维）。第三方云 Provider（Mem0 平台等）需各自的 endpoint/API key，secrets 存 `<storageRoot>/state/memory-providers.json` mode 0600（`memory-providers.md:48`）。
- **可选项**：Git 同步需要 GitHub 账号（Device Flow）；Skills 自进化默认关闭；Mneko 默认关闭、需本地 `dsh-mneko` runtime（可一键下载，`mneko/README.md:10`）。`DEEPSEEK_API_KEY` 仅文档 demo 的 live model 需要（`README.md:170`）。
- 无本地 embedding 模型要求（不同于 kirocrew 的 Qwen GGUF 方案）；向量检索由所选 Provider（如 lab 里的 Ollama embedding、Mnemon Native 的 smart 召回有界重排，`memory-providers.md:76`）承担。

## 未验证 / 跳读说明

- `git-sync.ts`（约 70KB）与 `client.tsx`（45KB）按结构跳读，仅核对关键函数与 RPC 名；全部推送/冲突分支未逐行验证。
- 测试数 158 仅统计 `*.spec.*` 文件名，未统计用例数。
- provider-lab 实际 Docker 运行、OpenViking/Hindsight 上游镜像可用性未验证。
- 各 Provider README 的云服务行为（Mem0 平台版、Supermemory 云）仅有文档描述，未实测。
