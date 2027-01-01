import React from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';
import Translate, {translate} from '@docusaurus/Translate';

import styles from './index.module.css';

const sections = [
  {
    title: translate({
      id: 'homepage.infrastructure.title',
      message: 'Infrastructure',
    }),
    description: translate({
      id: 'homepage.infrastructure.description',
      message:
        'Explore the SAIL Infra Stack, core platform components, training and inference runtimes, and shared platform projects.',
    }),
    to: '/docs/infra',
    linkLabel: translate({
      id: 'homepage.infrastructure.link',
      message: 'Explore infrastructure',
    }),
  },
  {
    title: translate({
      id: 'homepage.blueprints.title',
      message: 'Blueprints',
    }),
    description: translate({
      id: 'homepage.blueprints.description',
      message:
        'Find scenario-oriented entry points for training recipes, SGLang and vLLM inference, and RBG orchestration.',
    }),
    to: '/docs/blueprints',
    linkLabel: translate({
      id: 'homepage.blueprints.link',
      message: 'Browse blueprints',
    }),
  },
  {
    title: translate({
      id: 'homepage.guidance.title',
      message: 'Guidance',
    }),
    description: translate({
      id: 'homepage.guidance.description',
      message:
        'Learn about benchmarking, observability, networking, startup performance, dynamic resource allocation, and troubleshooting.',
    }),
    to: '/docs/guidance',
    linkLabel: translate({
      id: 'homepage.guidance.link',
      message: 'Read guidance',
    }),
  },
];

function SectionCard({title, description, to, linkLabel}) {
  return (
    <article className={styles.card}>
      <h2>{title}</h2>
      <p>{description}</p>
      <Link className={styles.cardLink} to={to}>
        {linkLabel} →
      </Link>
    </article>
  );
}

export default function Home() {
  return (
    <Layout
      description={translate({
        id: 'homepage.metaDescription',
        message: 'Documentation for the AI Stack for SAIL community',
        description: 'The homepage meta description',
      })}>
      <header className={styles.hero}>
        <div className="container">
          <p className={styles.eyebrow}>
            <Translate id="homepage.community">
              flytiger-eco community
            </Translate>
          </p>
          <h1>AI Stack for SAIL</h1>
          <p className={styles.heroSubtitle}>
            <Translate id="homepage.subtitle">
              One documentation hub for infrastructure, AI workload blueprints,
              and operational guidance across the SAIL ecosystem.
            </Translate>
          </p>
          <div className={styles.heroActions}>
            <Link className={styles.primaryButton} to="/docs/infra">
              <Translate id="homepage.getStarted">Get started</Translate>
            </Link>
            <Link className={styles.secondaryButton} to="/docs/intro">
              <Translate id="homepage.projectOverview">
                Project overview
              </Translate>
            </Link>
          </div>
        </div>
      </header>

      <main>
        <section className={styles.section}>
          <div className="container">
            <div className={styles.cardGrid}>
              {sections.map((section) => (
                <SectionCard key={section.to} {...section} />
              ))}
            </div>
          </div>
        </section>

        <section className={styles.ecosystem}>
          <div className="container">
            <p className={styles.eyebrow}>
              <Translate id="homepage.ecosystem.eyebrow">
                A stack broader than infrastructure
              </Translate>
            </p>
            <h2>
              <Translate id="homepage.ecosystem.title">
                Documentation for the whole ecosystem
              </Translate>
            </h2>
            <p>
              <Translate
                id="homepage.ecosystem.description"
                values={{tool: <code>sail-infra-stack</code>}}>
                {
                  'The site indexes 23 public flytiger-eco repositories, including the secondary {tool} tool, and tracks selected external projects such as SGLang RoleBasedGroup (RBG). Planned categories remain visible without implying that an implementation is already available.'
                }
              </Translate>
            </p>
            <Link className={styles.cardLink} to="/docs/intro">
              <Translate id="homepage.ecosystem.link">
                See the ecosystem map
              </Translate>{' '}
              →
            </Link>
          </div>
        </section>
      </main>
    </Layout>
  );
}
