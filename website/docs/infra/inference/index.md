---
title: Inference Infrastructure
description: Inference engines and orchestration projects for SAIL.
---

# Inference Infrastructure

Inference infrastructure includes engines, operators, and orchestration
layers used to serve AI workloads.

| Project | Status | Role |
| --- | --- | --- |
| [sglang-for-sail](https://github.com/flytiger-eco/sglang-for-sail) | Existing Repository | SGLang inference runtime adaptation |
| [vllm-for-sail](https://github.com/flytiger-eco/vllm-for-sail) | Existing Repository | vLLM inference runtime adaptation |
| [flashinfer-for-sail](https://github.com/flytiger-eco/flashinfer-for-sail) | Existing Repository | FlashInfer operator library adaptation |
| [RoleBasedGroup](./rbg.md) | External Ecosystem | Kubernetes orchestration for distributed, stateful inference |

## Model deployment guides

Each model has its own deployment guide.

| Model | Guide |
| --- | --- |
| DeepSeek V4 Flash | [Deploy DeepSeek V4 Flash on PPU](./deepseek-v4-flash.md) |
| DeepSeek V4 Pro | [Deploy DeepSeek V4 Pro on PPU](./deepseek-v4-pro.md) |
| DeepSeek V4.1 Flash | [Deploy DeepSeek V4.1 Flash on PPU](./deepseek-v4.1-flash.md) |
| DeepSeek V4.1 Flash 1017 | [Deploy DeepSeek V4.1 Flash 1017 on PPU](./deepseek-v4.1-flash-1017.md) |
| GLM 5.3 | [Deploy GLM 5.3 on PPU](./glm-5.3.md) |
| GLM 5.2 | [Deploy GLM 5.2 on PPU](./glm-5.2.md) |
| Qwen3.8-2.4T-A95B | [Deploy Qwen3.8-2.4T-A95B on PPU](./qwen3.8-2.4t-a95b.md) |
| Qwen4-35B-A3B | [Deploy Qwen4-35B-A3B on PPU](./qwen4-35b-a3b.md) |

Scenario-oriented entry points are maintained separately under
[Inference Blueprints](../../blueprints/inference/index.md).
