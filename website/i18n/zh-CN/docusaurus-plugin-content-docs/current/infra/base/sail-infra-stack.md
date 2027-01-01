---
sidebar_position: 2
title: sail-infra-stack
---

# sail-infra-stack

**状态：已有仓库**

`sail-infra-stack` 是 [AI Stack for SAIL](https://github.com/flytiger-eco/ai-stack-for-sail) 中的基础设施打包和验证 CLI。它生成带版本号的部署包，其中包含经过验证的 Chart、渲染后的配置值、Helmfile 和备用部署脚本。

## 仓库边界

该 CLI 是 `infra/` 目录下的独立 Go 模块。仓库根目录和 `website/` 目录承载整个 AI Stack for SAIL 项目及其文档，不只包含这个基础设施工具。

## 构建部署包

从 `infra/` 目录运行命令：

```bash
go run ./cmd/sail-infra-stack pack \
  --manifest stack-manifest.yaml \
  --charts-dir ./charts \
  --version v0.1.0 \
  --output dist/
```

输出文件名为 `sail-infra-stack-v0.1.0.tgz`。写入归档文件前，CLI 会根据清单验证 Chart 内容。

## 冒烟检查

```bash
go run ./cmd/sail-infra-stack smoke
```

当前 smoke 命令仅为设备插件注册、加速器资源可分配量、节点问题检测器健康状态和 Exporter 指标抓取提供日志占位。不要将这些占位检查视为真实集群验证。

有关完整的清单和部署参考，请参阅 [Infra Stack README](https://github.com/flytiger-eco/ai-stack-for-sail/blob/main/infra/README.md)。
