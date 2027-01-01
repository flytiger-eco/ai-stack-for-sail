---
title: Project Overview
description: Scope and ecosystem map for AI Stack for SAIL.
---

# AI Stack for SAIL

AI Stack for SAIL is the community documentation hub for infrastructure,
training, inference, workload blueprints, and operational guidance.
The website is the primary focus of this repository. The
`sail-infra-stack` CLI is a secondary infrastructure tool maintained in the
`infra/` module.

## Documentation sections

| Section | Purpose |
| --- | --- |
| [Infrastructure](./infra/index.md) | Platform components, runtimes, and infrastructure capabilities. |
| [Blueprints](./blueprints/index.md) | Scenario-oriented deployment patterns and recipe entry points. |
| [Guidance](./guidance/index.md) | Performance, observability, networking, and operational practices. |

## Content status

- **Existing Repository** identifies a project that exists in the
  flytiger-eco organization. It does not imply that every documented workflow
  has been validated by this website.
- **External Ecosystem** identifies an upstream community project that is
  referenced but not owned by flytiger-eco.
- **Planned** reserves a documentation category for future content. It does
  not claim an implementation or support commitment.

## flytiger-eco ecosystem map

The initial catalog covers 23 public repositories.

| Area | Repositories |
| --- | --- |
| Core infrastructure | [ai-stack-for-sail](https://github.com/flytiger-eco/ai-stack-for-sail), [device-plugin-for-sail](https://github.com/flytiger-eco/device-plugin-for-sail), [node-problem-detector-for-sail](https://github.com/flytiger-eco/node-problem-detector-for-sail), [device-exporter-for-sail](https://github.com/flytiger-eco/device-exporter-for-sail), [scheduler-for-sail](https://github.com/flytiger-eco/scheduler-for-sail), [go-hgml](https://github.com/flytiger-eco/go-hgml) |
| Training | [pytorch-for-sail](https://github.com/flytiger-eco/pytorch-for-sail), [Megatron-LM-for-sail](https://github.com/flytiger-eco/Megatron-LM-for-sail), [TransformerEngine-for-sail](https://github.com/flytiger-eco/TransformerEngine-for-sail), [DeepSpeed-for-sail](https://github.com/flytiger-eco/DeepSpeed-for-sail), [tensorflow-for-sail](https://github.com/flytiger-eco/tensorflow-for-sail), [verl-for-sail](https://github.com/flytiger-eco/verl-for-sail), [slime-for-sail](https://github.com/flytiger-eco/slime-for-sail), [miles-for-sail](https://github.com/flytiger-eco/miles-for-sail), [sail-train-recipes](https://github.com/flytiger-eco/sail-train-recipes) |
| Inference | [sglang-for-sail](https://github.com/flytiger-eco/sglang-for-sail), [vllm-for-sail](https://github.com/flytiger-eco/vllm-for-sail), [flashinfer-for-sail](https://github.com/flytiger-eco/flashinfer-for-sail) |
| Common operators and runtimes | [cudafy-for-sail](https://github.com/flytiger-eco/cudafy-for-sail), [xformers-for-sail](https://github.com/flytiger-eco/xformers-for-sail), [tilelang-wrapper-for-sail](https://github.com/flytiger-eco/tilelang-wrapper-for-sail) |
| Organization | [.github](https://github.com/flytiger-eco/.github), [shared-workflows](https://github.com/flytiger-eco/shared-workflows) |

## External ecosystem

[SGLang RoleBasedGroup (RBG)](https://github.com/sgl-project/rbg) is included
as an external inference orchestration project. It is documented under
[Inference Infrastructure](./infra/inference/rbg.md) and referenced from the
[RBG and SGLang blueprint](./blueprints/inference/rbg-sglang.md). RBG is not
part of the `sail-infra-stack` deployment manifest.

## Documentation languages

English is the default documentation language. Use the language dropdown in
the navigation bar to switch between English and simplified Chinese from the
same documentation entry point. Both versions include localized navigation,
theme text, deployment guides, and operational guidance.
