import { frameworkVersion } from './release.ts'
import { trustedMarkup } from '@faifoapp/ketjs-view'
import { definePage, island } from '@faifoapp/ketjs-view-tools'
import { ActionGroup, Badge, Button, ContentCard, Icon, LinkButton, Text } from 'faifo-design'
import controls from './controls.tsx'
import documentation from './documentation.tsx'
import learn from './learn.tsx'
import playground from './playground.tsx'
import { BlogArticle, BlogIndex } from './blog.tsx'
import { BrandMark } from './logo.tsx'
import type { ContentPage, HomeData } from './model.ts'

import { pageHead } from './seo.ts'
const Prose = ({ page }: { page: ContentPage }) => <div class="prose">{trustedMarkup(page.html)}</div>

const Footer = () => (
  <footer class="site-footer">
    <div class="footer-brand">
      <a class="brand" href="/">
        <BrandMark />
        <Text variant="headingLg">ketjs</Text>
      </a>
      <p>One framework for your entire stack.</p>
      <p class="metadata">MIT licensed. Built with ketjs-view.</p>
      <p class="metadata">
        APIs may change before 1.0. This release is intended for evaluation, not production workloads.
      </p>
    </div>
    <nav aria-label="Resources">
      <strong>Resources</strong>
      <a href="/docs/">Documentation</a>
      <a href="/spec/">Spec API reference</a>
      <a href="/learn/">Learn ketjs</a>
      <a href="/playground/">Playground</a>
    </nav>
    <nav aria-label="Project">
      <strong>Project</strong>
      <a href="/blog/">Blog</a>
      <a href="https://github.com/faifoapp/ketjs">GitHub</a>
      <a href="https://github.com/faifoapp/ketjs/releases">Releases</a>
    </nav>
    <div class="footer-note">
      Explicit contracts.
      <br />
      Composable applications.
      <br />
      <span class="metadata">© 2026 KETVIET JSC</span>
    </div>
  </footer>
)

function FeatureVisual({ kind }: { kind: string }) {
  if (kind === 'islands')
    return (
      <div class="feature-visual islands-visual" aria-hidden="true">
        <div class="mock-page">
          <span />
          <span />
          <span class="interactive">
            Filter tasks <b>⌄</b>
          </span>
          <span />
        </div>
        <span class="visual-caption">Server-rendered page with an interactive filter</span>
      </div>
    )
  if (kind === 'database')
    return (
      <div class="feature-visual module-visual" aria-hidden="true">
        <span>SQLite</span>
        <span class="join-symbol">or</span>
        <span>PostgreSQL</span>
      </div>
    )
  if (kind === 'api')
    return (
      <div class="feature-visual manifest-visual" aria-hidden="true">
        <span class="manifest-core">
          <BrandMark />
          HTTP routes
        </span>
        <div>
          <span>JSON</span>
          <span>OpenAPI</span>
          <span>WebSockets</span>
        </div>
      </div>
    )
  if (kind === 'forms')
    return (
      <div class="feature-visual code-visual" aria-hidden="true">
        <pre>
          <code>
            POST /tasks{'\n'}
            <span class="code-key">↳ Enter a task title</span>
          </code>
        </pre>
      </div>
    )
  if (kind === 'jobs')
    return (
      <div class="feature-visual jobs-visual" aria-hidden="true">
        <span>Save</span>
        <span>→</span>
        <span>Queue</span>
        <span>→</span>
        <span class="done-job">Run</span>
      </div>
    )
  if (kind === 'static')
    return (
      <div class="feature-visual module-visual" aria-hidden="true">
        <span>HTML</span>
        <span class="join-symbol">+</span>
        <span>CSS</span>
        <span class="join-symbol">+</span>
        <span>JavaScript</span>
      </div>
    )
  return null
}

function Home({ page, content }: { page: ContentPage; content: ContentPage[] }) {
  const data = page.metadata as unknown as HomeData
  return (
    <main id="main-content" class="home-main">
      <section class="hero">
        <div class="hero-grid" aria-hidden="true" />
        <div class="hero-content">
          <p class="eyebrow">{data.eyebrow}</p>
          <h1>
            {data.headline}
            <br />
            <span>{data.accent}</span>
          </h1>
          <p class="hero-description">{page.text}</p>
          <div class="hero-actions">
            <ActionGroup
              actions={[
                <LinkButton
                  href="/docs/quick-start/"
                  label="Get started"
                  variant="primary"
                  icon="chevron-right"
                />,
                <LinkButton href="/docs/" label="Explore the docs" variant="secondary" />,
              ]}
            />
          </div>
          <div class="install-command">
            <span class="terminal-prefix" aria-hidden="true">
              $
            </span>
            <code>{data.command}</code>
            <Button id="copy-command" label="Copy" size="compact" />
          </div>
          <p class="hero-meta">
            Node.js 24.24.0+ or 26.15.0+ <span>·</span> MIT licensed <span>·</span>{' '}
            <Badge label={frameworkVersion} tone="info" />
          </p>
          <p class="metadata">APIs may change before 1.0.</p>
        </div>
        <div class="hero-foundation">
          <span>APIs and data</span>
          <span>Web interfaces</span>
          <span>Background jobs</span>
        </div>
      </section>
      <section class="marketing-section">
        <div class="section-intro">
          <p class="eyebrow">WHAT YOU CAN BUILD</p>
          <h2>From database to browser.</h2>
        </div>
        <div class="feature-grid">
          {data.features.map((feature) => (
            <ContentCard
              title={feature.title}
              summary={feature.description}
              href={feature.href}
              media={<FeatureVisual kind={feature.visual} />}
            />
          ))}
        </div>
      </section>
      <section class="architecture-section marketing-section">
        <div class="section-intro">
          <p class="eyebrow">FRONTEND AND BACKEND TOGETHER</p>
          <h2>From a task form to a saved record.</h2>
          <p>
            A user submits a task from the browser. The server checks permissions, validates the form, and
            saves the task. The page shows the updated list or tells the user which fields to fix.
          </p>
          <a class="back-link" href="/learn/capstone/">
            Explore the task app project →
          </a>
        </div>
        <div
          class="architecture-map"
          role="img"
          aria-label="The browser submits a task form. ketjs checks permissions and validates input, then returns field errors or saves the task and shows the updated list."
        >
          <div class="map-inputs">
            <span>Submit a task form</span>
          </div>
          <div class="map-connector" />
          <div class="map-core">
            <BrandMark />
            <strong>Check permissions and validate</strong>
          </div>
          <div class="map-connector" />
          <div class="map-outputs">
            <span>Show field errors</span>
            <span>Save task and update list</span>
          </div>
        </div>
      </section>
      <section class="marketing-section choice-section">
        <div class="section-intro">
          <p class="eyebrow">WHY CHOOSE ketjs?</p>
          <h2>{data.choiceTitle}</h2>
          <p>{data.choiceIntro}</p>
        </div>
        <div class="choice-grid">
          {data.reasons.map((reason) => (
            <div class="choice-reason">
              <Text as="h3" variant="headingLg">
                {reason.title}
              </Text>
              <p>{reason.description}</p>
              <a class="back-link" href={reason.href}>
                {reason.link} →
              </a>
            </div>
          ))}
        </div>
        <div class="choice-fit">
          <Text as="h3" variant="headingLg">
            {data.fitTitle}
          </Text>
          <p>{data.fitDescription}</p>
          <p>{data.fitLimit}</p>
          <a class="back-link" href="/docs/benchmarks/">
            See measured performance and its limits →
          </a>
        </div>
      </section>
      <section class="marketing-section starter-section">
        <div class="section-intro">
          <p class="eyebrow">START WITH SOMETHING REAL</p>
          <h2>Run an example locally.</h2>
          <p>Start with a SQLite-backed notes app or a static site with interactive islands.</p>
        </div>
        <div class="starter-grid">
          {content
            .filter((p) => p.kind === 'examples' && p.slug !== 'index')
            .map((p) => (
              <ContentCard
                title={p.title}
                summary={p.description}
                href={p.route}
                leading={<Icon name="package" />}
                eyebrow="Runnable example"
              />
            ))}
        </div>
      </section>
      <section class="closing-section">
        <p class="eyebrow">BUILD YOUR NEXT APPLICATION</p>
        <h2>Start your first ketjs app.</h2>
        <p>Scaffold a project with SQLite, then add the pages, APIs, and jobs your app needs.</p>
        <LinkButton
          href="/docs/quick-start/"
          label="Build with ketjs"
          variant="primary"
          icon="chevron-right"
        />
        <p class="metadata">APIs may change before 1.0.</p>
      </section>
    </main>
  )
}

function Collection({ page, content }: { page: ContentPage; content: ContentPage[] }) {
  const children = content.filter((p) => p.kind === page.kind && p.slug !== 'index')
  return (
    <main id="main-content" class="editorial-main">
      <header class="editorial-header">
        <p class="eyebrow">{page.kind.toUpperCase()}</p>
        <h1>{page.title}</h1>
        <p>{page.description}</p>
      </header>
      <Prose page={page} />
      {children.length > 0 && (
        <section class="collection-section">
          <Text as="h2" variant="headingLg">
            {page.kind === 'learn'
              ? 'Learning guides'
              : page.kind === 'blog'
                ? 'Project notes'
                : 'Runnable examples'}
          </Text>
          <div class="collection-grid">
            {children.map((child) => (
              <ContentCard
                title={child.title}
                summary={child.description}
                href={child.route}
                eyebrow={child.date ?? (page.kind === 'examples' ? 'Runnable example' : 'ketjs')}
              />
            ))}
          </div>
        </section>
      )}
      {page.kind === 'learn' && (
        <div class="editorial-cta">
          <LinkButton href="/docs/quick-start/" label="Create your first application" variant="primary" />
        </div>
      )}
    </main>
  )
}

function Editorial({ page }: { page: ContentPage }) {
  return (
    <main id="main-content" class="editorial-main">
      <a class="back-link" href={page.kind === 'spec' ? '/docs/openapi/' : `/${page.kind}/`}>
        {page.kind === 'spec' ? '← HTTP contracts and OpenAPI' : `← All ${page.kind}`}
      </a>
      <header class="editorial-header">
        <p class="eyebrow">
          {page.kind.toUpperCase()}
          {page.date ? ` / ${page.date}` : ''}
        </p>
        <h1>{page.title}</h1>
        <p>{page.description}</p>
      </header>
      <article>
        <Prose page={page} />
      </article>
    </main>
  )
}

function Search({ content }: { content: ContentPage[] }) {
  return (
    <main id="main-content" class="editorial-main search-page">
      <header class="editorial-header">
        <p class="eyebrow">FIND YOUR WAY</p>
        <h1>Search ketjs</h1>
        <p>Browse guides and examples, or use the search button to find a topic.</p>
      </header>
      <div class="search-directory">
        {content
          .filter((p) => p.kind !== 'home')
          .map((page) => (
            <a class="directory-entry" href={page.route}>
              <strong>{page.title}</strong>
              <p>{page.description}</p>
              <span>{page.kind}</span>
            </a>
          ))}
      </div>
    </main>
  )
}

export function createPage(route: string, content: ContentPage[]) {
  const page =
    content.find((item) => item.route === route) ??
    (route === '/playground/'
      ? {
          kind: 'playground',
          slug: 'index',
          route,
          title: 'ketjs-view playground',
          description:
            'Edit and run ketjs TSX examples in your browser. Practice signals, keyed lists, shared form validation and pure views with the real ketjs-view runtime.',
          group: '',
          order: 0,
          date: null,
          html: '',
          text: '',
          metadata: {},
          toc: [],
        }
      : undefined)
  return definePage({
    path: route,
    head: pageHead(route, page),
    view: () => (
      <div data-faifo-design="" class="site">
        <a class="skip-link" href="#main-content">
          Skip to content
        </a>
        {island('controls', controls, { active: route }, { key: [] })}
        <noscript>
          <div class="no-script">
            <a href="/search/">Browse the documentation index</a>
          </div>
        </noscript>
        {route === '/playground/' ? (
          <>
            {island('playground', playground, {}, { key: [] })}
            {/* Outside the island: with scripting on, a browser parses noscript content as raw
                text, so hydration markers inside it never match. */}
            <noscript>
              <div class="no-script">
                The interactive editor needs JavaScript. Every lesson also includes a local project you can
                run with Node.js 24.24.0+ or 26.15.0+.
              </div>
            </noscript>
          </>
        ) : route === '/search/' ? (
          <Search content={content} />
        ) : !page ? (
          <main id="main-content" class="editorial-main">
            <p class="eyebrow">404</p>
            <h1>This page has not been composed.</h1>
            <p>Try the documentation or return to the homepage.</p>
            <LinkButton href="/docs/" label="Explore the docs" variant="primary" />
          </main>
        ) : page.kind === 'home' ? (
          <Home page={page} content={content} />
        ) : page.kind === 'docs' ? (
          island(
            'documentation',
            documentation,
            {
              page,
              content: content
                .filter((p) => p.kind === 'docs')
                .map(({ kind, slug, route, title, group }) => ({ kind, slug, route, title, group })),
            },
            { key: [] },
          )
        ) : page.kind === 'learn' ? (
          island(
            'learn',
            learn,
            {
              page,
              lessons: content
                .filter((p) => p.kind === 'learn' && p.slug !== 'index')
                .map(({ slug, route, title, description, order, metadata }) => ({
                  slug,
                  route,
                  title,
                  description,
                  order,
                  metadata,
                })),
              index: content.find((p) => p.kind === 'learn' && p.slug === 'index')!,
            },
            { key: [] },
          )
        ) : page.kind === 'blog' ? (
          page.slug === 'index' ? (
            <BlogIndex page={page} content={content} />
          ) : (
            <BlogArticle page={page} content={content} />
          )
        ) : page.kind === 'spec' ? (
          <Editorial page={page} />
        ) : page.slug === 'index' ? (
          <Collection page={page} content={content} />
        ) : (
          <Editorial page={page} />
        )}
        <Footer />
      </div>
    ),
  })
}
