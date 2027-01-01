# AI Stack for SAIL

[English](README.md) | [简体中文](README.zh-CN.md)

AI Stack for SAIL 是 SAIL 基础设施、训练、推理、工作负载蓝图和运维指南的社区主页。中英文双语网站是本项目的主要文档入口。

## 仓库结构

- [`website/`](website/) 包含英文和简体中文 Docusaurus 网站及其部署配置。
- [`infra/`](infra/) 包含辅助 Go 工具 `sail-infra-stack`，用于打包和验证 SAIL Infra Stack 部署包。

本仓库还收录 flytiger-eco 相关项目和部分外部生态项目的索引，但不会将这些项目的源代码复制到本仓库。

## 文档

访问 [AI Stack for SAIL 文档](https://flytiger-eco.github.io/ai-stack-for-sail/)，通过导航栏中的语言下拉框切换英文和简体中文。该地址是中英文文档的唯一公共入口。

在本地构建并启动中英文双语网站：

```sh
cd website
npm ci
npm run start
```

打开 Docusaurus 显示的本地入口，通过语言下拉框切换英文和简体中文。该命令会构建两种语言并启动生成的网站，同时提供中英文搜索索引。

如需在单一语言下进行热更新开发，请使用 `npm run start:en` 或 `npm run start:zh-CN`。

检查翻译一致性并创建生产构建：

```sh
cd website
npm ci
npm run check:i18n
npm run build
```

## SAIL Infra Stack 工具

`sail-infra-stack` CLI 是 `infra/` 目录下的独立 Go 模块：

```sh
cd infra
go run ./cmd/sail-infra-stack --help
```

有关清单格式、部署包构建命令、部署输出、冒烟检查和 Go 测试，请参阅 [Infra Stack README](infra/README.md)。

## 许可证

本项目采用 Apache License 2.0。请参阅 [LICENSE](LICENSE)。
