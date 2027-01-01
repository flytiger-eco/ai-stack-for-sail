---
title: 可观测性
---

# 可观测性

可观测性文档将 SAIL 设备遥测与节点、服务和工作负载监控关联起来。

## 已有组件

[device-exporter-for-sail](../../infra/base/device-exporter-for-sail.md) 是面向 SAIL 加速器遥测数据的主要 Prometheus Exporter 项目。该项目提供设备、内存、互联、性能分析和 MIG 指标，并支持将指标关联到 Pod。

## 规划中的指南

- 指标收集和抓取配置。
- 仪表盘组织。
- 设备与 Pod 关联。
- 推理服务指标和链路追踪。
- 告警设计和诊断流程。

有关当前指标名称和标签，请查阅 Exporter 仓库。上述规划主题不表示本站已经提供现成的仪表盘或告警规则。
