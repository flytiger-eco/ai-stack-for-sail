# AI Stack for SAIL website

This directory contains the primary documentation website for AI Stack for
SAIL. The site uses Docusaurus and is published to GitHub Pages.

## Local development

Use Node.js 22 or later.

To build and launch the bilingual website locally:

```sh
npm ci
npm run start
```

The command builds both locales and serves the generated website. Open the
local entry point shown by Docusaurus and use the language dropdown to switch
languages. Localized search indexes are available in this preview.

For hot-reload development in one language, use `npm run start:en` or
`npm run start:zh-CN`.

Check translation consistency and create a production build with:

```sh
npm ci
npm run check:i18n
npm run build
```

The build treats broken document links as errors.

## Content organization

- `docs/infra/`: platform components and infrastructure capabilities.
- `docs/blueprints/`: scenario-oriented deployment patterns.
- `docs/guidance/`: operational and performance guidance.
- `src/pages/`: the website landing page.
- `static/`: public static assets.

Each sidebar is generated from its corresponding documentation directory.
Use `_category_.json` for category labels and ordering, and keep category
landing pages in `index.md`.

## Language policy

English is the default language and the source language for documentation.
The [public documentation entry point](https://flytiger-eco.github.io/ai-stack-for-sail/)
is the same for both languages. Visitors use the navbar language dropdown to
switch languages. Docusaurus routes simplified Chinese content through
`/zh-CN/` after selection.

- Keep English source documents in `docs/`.
- Keep Chinese documents in
  `i18n/zh-CN/docusaurus-plugin-content-docs/current/` with the same relative
  paths as their English sources.
- Translate prose, headings, descriptions, navigation, and category labels.
- Keep commands, YAML, API fields, resource names, model IDs, inline code, and
  link destinations identical between languages.
- Keep localized homepage text in `i18n/zh-CN/code.json`, navigation text in
  `docusaurus-theme-classic/navbar.json`, footer text in
  `docusaurus-theme-classic/footer.json`, and sidebar category text in
  `docusaurus-plugin-content-docs/current.json`.

Use **预填充** for Prefill, **解码** for Decode, **PD 分离** for PD
disaggregation, and **冒烟测试** for smoke test. Keep product and project names
in their original form.

Run `npm run check:i18n` after editing either language. The check compares the
English and Chinese file sets, code blocks, inline code, link destinations,
heading structure, and sidebar category labels. The production build also
checks localized links.

Pages marked **Planned** describe documentation scope only. They must not
claim that an implementation or validation already exists.
