---
sidebar_position: 2
title: RoleBasedGroup (RBG)
description: 面向分布式 AI 推理的外部 Kubernetes 编排。
---

# RoleBasedGroup (RBG)

**状态：外部社区项目**

[SGLang RoleBasedGroup](https://github.com/sgl-project/rbg) 是一个 Kubernetes API，用于编排分布式、有状态的 AI 推理工作负载，并提供多角色协作和内置服务发现能力。RBG 是外部社区项目，不属于 flytiger-eco 仓库。

## 核心概念

| 概念 | 用途 |
| --- | --- |
| Role | 具有独立规格和生命周期策略的调度与发布单元。 |
| RoleBasedGroup | 共同组成一个逻辑推理服务的一组角色。 |
| RoleInstance | 一组生命周期协调一致的 Pod。 |
| CoordinatedPolicy | 用于跨角色协调更新和扩缩容的策略。 |

```mermaid
flowchart LR
  Group[RoleBasedGroup] --> Router[Role: Router]
  Group --> Prefill[Role: Prefill]
  Group --> Decode[Role: Decode]
```

图中的角色仅作示例。RBG 还支持上游项目介绍的其他角色拓扑和部署模式。

## 与 AI Stack for SAIL 的关系

RBG 属于推理编排层，与 SGLang 和 vLLM 等推理引擎互补，而非替代这些引擎。本站提供 RBG 概念和示例索引，但未将 RBG 纳入 `sail-infra-stack` 部署清单。

请参阅 [RBG 和 SGLang 蓝图](../../blueprints/inference/rbg-sglang.md)，获取聚合及预填充/解码分离示例的链接。有关安装、API 版本和迁移说明，请以[上游文档](https://rolebasedgroup.github.io)为准。
