---
title: 推理基础设施
description: 面向 SAIL 的推理引擎和编排项目。
---

# 推理基础设施

推理基础设施包括用于承载 AI 推理工作负载的引擎、算子和编排层。

| 项目 | 状态 | 作用 |
| --- | --- | --- |
| [sglang-for-sail](https://github.com/flytiger-eco/sglang-for-sail) | 已有仓库 | SGLang 推理运行时适配 |
| [vllm-for-sail](https://github.com/flytiger-eco/vllm-for-sail) | 已有仓库 | vLLM 推理运行时适配 |
| [flashinfer-for-sail](https://github.com/flytiger-eco/flashinfer-for-sail) | 已有仓库 | FlashInfer 算子库适配 |
| [RoleBasedGroup](./rbg.md) | 外部生态 | 面向分布式、有状态推理的 Kubernetes 编排 |

## 模型部署指南

每个模型都有独立的部署指南。

| 模型 | 指南 |
| --- | --- |
| DeepSeek V4 Flash | [在 PPU 上部署 DeepSeek V4 Flash](./deepseek-v4-flash.md) |
| DeepSeek V4 Pro | [在 PPU 上部署 DeepSeek V4 Pro](./deepseek-v4-pro.md) |
| DeepSeek V4.1 Flash | [在 PPU 上部署 DeepSeek V4.1 Flash](./deepseek-v4.1-flash.md) |
| DeepSeek V4.1 Flash 1017 | [在 PPU 上部署 DeepSeek V4.1 Flash 1017](./deepseek-v4.1-flash-1017.md) |
| GLM 5.3 | [在 PPU 上部署 GLM 5.3](./glm-5.3.md) |
| GLM 5.2 | [在 PPU 上部署 GLM 5.2](./glm-5.2.md) |
| Qwen3.8-2.4T-A95B | [在 PPU 上部署 Qwen3.8-2.4T-A95B](./qwen3.8-2.4t-a95b.md) |
| Qwen4-35B-A3B | [在 PPU 上部署 Qwen4-35B-A3B](./qwen4-35b-a3b.md) |

面向场景的入口单独维护在[推理蓝图](../../blueprints/inference/index.md)中。
