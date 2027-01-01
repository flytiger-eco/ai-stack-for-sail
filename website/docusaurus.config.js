// @ts-check

const lightCodeTheme = require('prism-react-renderer').themes.github;
const darkCodeTheme = require('prism-react-renderer').themes.dracula;

/** @type {import('@docusaurus/types').Config} */
const config = {
  title: 'AI Stack for SAIL',
  tagline: 'Infrastructure, blueprints, and guidance for AI workloads on SAIL',
  url: 'https://flytiger-eco.github.io',
  baseUrl: '/ai-stack-for-sail/',
  trailingSlash: false,
  onBrokenLinks: 'throw',
  organizationName: 'flytiger-eco',
  projectName: 'ai-stack-for-sail',

  i18n: {
    defaultLocale: 'en',
    locales: ['en', 'zh-CN'],
    localeConfigs: {
      en: {
        label: 'English',
        htmlLang: 'en-US',
      },
      'zh-CN': {
        label: '简体中文',
        htmlLang: 'zh-CN',
      },
    },
  },

  presets: [
    [
      'classic',
      /** @type {import('@docusaurus/preset-classic').Options} */
      ({
        docs: {
          sidebarPath: require.resolve('./sidebars.js'),
          editUrl: ({locale, docPath}) => {
            const contentPath =
              locale === 'zh-CN'
                ? 'i18n/zh-CN/docusaurus-plugin-content-docs/current'
                : 'docs';
            return `https://github.com/flytiger-eco/ai-stack-for-sail/blob/main/website/${contentPath}/${docPath}`;
          },
        },
        blog: false,
        theme: {
          customCss: require.resolve('./src/css/custom.css'),
        },
      }),
    ],
  ],

  themes: ['@docusaurus/theme-mermaid'],
  plugins: [
    [
      require.resolve('docusaurus-lunr-search'),
      {languages: ['en', 'zh']},
    ],
  ],

  markdown: {
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: 'throw',
    },
  },

  themeConfig:
    /** @type {import('@docusaurus/preset-classic').ThemeConfig} */
    ({
      navbar: {
        title: 'AI Stack for SAIL',
        items: [
          {
            type: 'doc',
            docId: 'infra/index',
            position: 'left',
            label: 'Infrastructure',
          },
          {
            type: 'doc',
            docId: 'blueprints/index',
            position: 'left',
            label: 'Blueprints',
          },
          {
            type: 'doc',
            docId: 'guidance/index',
            position: 'left',
            label: 'Guidance',
          },
          {
            href: 'https://github.com/flytiger-eco',
            label: 'GitHub',
            position: 'right',
          },
          {
            type: 'localeDropdown',
            position: 'right',
          },
        ],
      },
      colorMode: {
        defaultMode: 'light',
        disableSwitch: false,
        respectPrefersColorScheme: true,
      },
      docs: {
        sidebar: {
          hideable: true,
          autoCollapseCategories: true,
        },
      },
      footer: {
        style: 'dark',
        links: [
          {
            title: 'Documentation',
            items: [
              {label: 'Infrastructure', to: '/docs/infra'},
              {label: 'Blueprints', to: '/docs/blueprints'},
              {label: 'Guidance', to: '/docs/guidance'},
            ],
          },
          {
            title: 'Community',
            items: [
              {
                label: 'flytiger-eco',
                href: 'https://github.com/flytiger-eco',
              },
              {
                label: 'Project repository',
                href: 'https://github.com/flytiger-eco/ai-stack-for-sail',
              },
            ],
          },
        ],
        copyright: `Copyright © ${new Date().getFullYear()} flytiger-eco. Built with Docusaurus.`,
      },
      prism: {
        theme: lightCodeTheme,
        darkTheme: darkCodeTheme,
        additionalLanguages: ['bash', 'yaml', 'json', 'python', 'go'],
      },
    }),
};

module.exports = config;
