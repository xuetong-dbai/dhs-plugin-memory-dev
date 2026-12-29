# KiroCrew 记忆插件（dsh-kirocrew-memory）README

> 适用版本：v1.1.0（2026-12-30）。相关文档：[设计文档](KiroCrew记忆插件-设计文档.md) · [记忆机制分析](KiroCrew记忆插件-记忆机制分析.md) · [特性介绍](KiroCrew记忆插件-特性介绍.md) · [dsh-mnemon 对比分析](KiroCrew记忆插件-vs-dsh-mnemon对比分析.md)

---

一个把 **KiroCrew 0.19.0 的六层持久记忆体系**完整移植到 DeepSeek Harness 的插件。移植基于对 KiroCrew 源码的逐模块研读：所有算法、常量、阈值与提示词模板都标注了源码出处；每处平台适配在代码中带 `ADAPTED` 注释。

## 关键事实

| 项 | 值 |
|---|---|
| 包名 / 版本 | `dsh-kirocrew-memory` v1.1.0 |
| 运行位置 | DSH 宿主进程（Host 插件）+ 浏览器管理面板（Client） |
| 运行时依赖 | 无硬依赖（llama.cpp 运行时按部署可选） |
| 数据目录 | `~/.dsh/kirocrew-memory/`（memory.db + markdown 文件） |
| 部署形态 | **完整版** = 插件包 + Qwen3-Embedding-0.6B 模型文件 + llama.cpp 运行时；**轻量版** = 仅插件包（词法向量） |
| 验证状态 | 29/29 单元测试；8 工具端到端 11/11 PASS；跨语言召回实测通过（中文查英文余弦 0.796） |
| 许可 | Apache-2.0（KiroCrew 设计出处见 NOTICE.md） |

## 六层记忆（对标 KiroCrew）

| 层 | 机制 |
|---|---|
| Preferences / Projects | markdown 文档，整合器整体替换 + 基线 CAS 写入 |
| Recent History | 每日 `YYYY-MM-DD.md`，14/60/180 天三档渲染衰减，365 天磁盘清除 |
| Semantic | SQLite 键值事实：混合检索 `0.6·cosine + 0.4·keyword`、0.8 置信度门控、精确 0.1 差值冲突阶梯、用户显式写入永远胜 |
| Episodic | 两阶段余弦闸（0.55/0.42）→ 衰减公式 `cosine×(0.7+0.3·importance)·e^(−0.03·days)` → MMR（λ=0.6）重排；0.88 去重；10,000 容量 |
| Lessons | `lesson.<md5>` 行、substring/topic≥0.5/cosine>0.85 三级去重、always/on_topic 层级、来源门控 |
| Pinned | 30,000 字符预算、starter pin 优先、supersession 跟随、人授教训自动固定 |

## 部署

**完整版**（语义召回 + 跨语言）：

```
<插件目录>/
├── <插件本体>
├── models/Qwen3-Embedding-0.6B-Q8_0.gguf      # 609MB，多语言，dim 1024
└── runtime/node_modules/                       # node-llama-cpp@3.22.5 + win-x64 绑定
```

**轻量版**：仅插件包本体，自动工作在词法模式，其余层行为完全相同。

本机已按完整版部署（模型与运行时位于插件目录），语义召回已实测生效。

## 文档导航

- [设计文档](KiroCrew记忆插件-设计文档.md) — 架构、模块职责、DSH 集成点、数据布局、安全设计
- [记忆机制分析](KiroCrew记忆插件-记忆机制分析.md) — KiroCrew 记忆体系机制拆解与对等性结论
- [特性介绍](KiroCrew记忆插件-特性介绍.md) — 面向使用的特性清单：工具、面板、注入、配置
