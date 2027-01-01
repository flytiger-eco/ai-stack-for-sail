---
title: 项目概述
description: AI Stack for SAIL 的项目范围和生态全景。
---

# AI Stack for SAIL

AI Stack for SAIL 是面向基础设施、训练、推理、工作负载蓝图和运维指南的社区文档中心。本仓库以文档网站为主要内容，同时在 `infra/` 模块中维护辅助基础设施工具 `sail-infra-stack` CLI。

## 文档章节

| 章节 | 用途 |
| --- | --- |
| [基础设施](./infra/index.md) | 平台组件、运行时和基础设施能力。 |
| [蓝图](./blueprints/index.md) | 面向场景的部署模式和训练配方入口。 |
| [指南](./guidance/index.md) | 性能、可观测性、网络和运维实践。 |

## 内容状态

- **已有仓库**表示该项目存在于 flytiger-eco 组织中，不代表本站已验证其全部工作流程。
- **外部生态**表示本站引用的上游社区项目，该项目不由 flytiger-eco 所有。
- **规划中**用于预留后续文档分类，不代表已有实现，也不构成支持承诺。

## flytiger-eco 生态全景

初始目录共收录 23 个公共仓库。

| 领域 | 仓库 |
| --- | --- |
| 核心基础设施 | [ai-stack-for-sail](https://github.com/flytiger-eco/ai-stack-for-sail), [device-plugin-for-sail](https://github.com/flytiger-eco/device-plugin-for-sail), [node-problem-detector-for-sail](https://github.com/flytiger-eco/node-problem-detector-for-sail), [device-exporter-for-sail](https://github.com/flytiger-eco/device-exporter-for-sail), [scheduler-for-sail](https://github.com/flytiger-eco/scheduler-for-sail), [go-hgml](https://github.com/flytiger-eco/go-hgml) |
| 训练 | [pytorch-for-sail](https://github.com/flytiger-eco/pytorch-for-sail), [Megatron-LM-for-sail](https://github.com/flytiger-eco/Megatron-LM-for-sail), [TransformerEngine-for-sail](https://github.com/flytiger-eco/TransformerEngine-for-sail), [DeepSpeed-for-sail](https://github.com/flytiger-eco/DeepSpeed-for-sail), [tensorflow-for-sail](https://github.com/flytiger-eco/tensorflow-for-sail), [verl-for-sail](https://github.com/flytiger-eco/verl-for-sail), [slime-for-sail](https://github.com/flytiger-eco/slime-for-sail), [miles-for-sail](https://github.com/flytiger-eco/miles-for-sail), [sail-train-recipes](https://github.com/flytiger-eco/sail-train-recipes) |
| 推理 | [sglang-for-sail](https://github.com/flytiger-eco/sglang-for-sail), [vllm-for-sail](https://github.com/flytiger-eco/vllm-for-sail), [flashinfer-for-sail](https://github.com/flytiger-eco/flashinfer-for-sail) |
| 通用算子和运行时 | [cudafy-for-sail](https://github.com/flytiger-eco/cudafy-for-sail), [xformers-for-sail](https://github.com/flytiger-eco/xformers-for-sail), [tilelang-wrapper-for-sail](https://github.com/flytiger-eco/tilelang-wrapper-for-sail) |
| 组织 | [.github](https://github.com/flytiger-eco/.github), [shared-workflows](https://github.com/flytiger-eco/shared-workflows) |

## 外部生态

本站收录了外部推理编排项目 [SGLang RoleBasedGroup (RBG)](https://github.com/sgl-project/rbg)。有关介绍请参阅[推理基础设施](./infra/inference/rbg.md)，相关示例请参阅 [RBG 和 SGLang 蓝图](./blueprints/inference/rbg-sglang.md)。RBG 未包含在 `sail-infra-stack` 部署清单中。

## 文档语言

英文是默认文档语言。你可以通过语言选择器切换到简体中文，也可以访问 `/zh-CN/` 路径。两种语言版本均包含本地化导航、界面文字、部署指南和运维指南。
