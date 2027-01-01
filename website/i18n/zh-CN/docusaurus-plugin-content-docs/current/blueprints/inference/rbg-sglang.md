---
sidebar_position: 2
title: RBG 和 SGLang
description: 聚合和 PD 分离 SGLang 推理的外部 RBG 示例。
---

# RBG 和 SGLang

**状态：外部社区示例——未在本地验证**

[SGLang RBG 仓库](https://github.com/sgl-project/rbg)提供了使用 RoleBasedGroup 编排聚合服务和预填充/解码分离服务的推理示例。这些链接指向上游示例，不代表它们已经通过 AI Stack for SAIL 蓝图验证。

## 聚合推理

| 模式 | 上游示例 |
| --- | --- |
| Standalone（独立部署） | [agg-standalone.yaml](https://github.com/sgl-project/rbg/blob/main/examples/inference/agg-standalone.yaml) |
| Leader/Worker | [agg-leader-worker.yaml](https://github.com/sgl-project/rbg/blob/main/examples/inference/agg-leader-worker.yaml) |

## 预填充/解码分离

| 模式 | 上游示例 |
| --- | --- |
| Standalone（独立部署） | [pd-disagg-standalone.yaml](https://github.com/sgl-project/rbg/blob/main/examples/inference/pd-disagg-standalone.yaml) |
| Leader/Worker | [pd-disagg-leader-worker.yaml](https://github.com/sgl-project/rbg/blob/main/examples/inference/pd-disagg-leader-worker.yaml) |

## 部署前检查

使用 [RBG 安装指南](https://github.com/sgl-project/rbg/blob/main/doc/install.md)和 [RBG 文档](https://rolebasedgroup.github.io)确认 API 版本、Kubernetes 前置条件、运行时兼容性和迁移要求。将上游清单应用到集群前，请检查其中的镜像、资源和存储设置。

有关编排概念和项目边界，请参阅 [RoleBasedGroup 基础设施](../../infra/inference/rbg.md)。
