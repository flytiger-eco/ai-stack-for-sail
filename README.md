# AI Stack for SAIL

[English](README.md) | [简体中文](README.zh-CN.md)

AI Stack for SAIL is the community home for SAIL infrastructure, training,
inference, blueprints, and operational guidance. The bilingual documentation
website is the primary entry point for the project.

## Repository layout

- [`website/`](website/) contains the English and simplified Chinese
  Docusaurus website and its deployment configuration.
- [`infra/`](infra/) contains `sail-infra-stack`, the secondary Go tool that
  packages and validates the SAIL Infra Stack deployment bundle.

The repository also indexes related flytiger-eco projects and selected
external ecosystem projects without pulling their source code into this
repository.

## Documentation

Visit the [AI Stack for SAIL documentation](https://flytiger-eco.github.io/ai-stack-for-sail/).
Use the language dropdown in the navigation bar to switch between English and
simplified Chinese. This is the single public entry point for both languages.

To build and launch the bilingual website locally:

```sh
cd website
npm ci
npm run start
```

Open the local entry point shown by Docusaurus and use the language dropdown to
switch between English and simplified Chinese. This command builds both locales
and serves the generated website, including localized search indexes.

For hot-reload development in one language, use `npm run start:en` or
`npm run start:zh-CN`.

To check translation consistency and create a production build:

```sh
cd website
npm ci
npm run check:i18n
npm run build
```

## SAIL Infra Stack tool

The `sail-infra-stack` CLI is maintained as an independent Go module under
`infra/`:

```sh
cd infra
go run ./cmd/sail-infra-stack --help
```

See the [Infra Stack README](infra/README.md) for the manifest format, bundle
build commands, deployment output, smoke checks, and Go tests.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).
