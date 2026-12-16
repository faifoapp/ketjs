---
title: ketjs — Full-stack TypeScript framework
description: Build APIs, work with SQLite, PostgreSQL or MySQL, and create interactive web interfaces with ketjs. Use the full TypeScript stack or just the layer you need.
eyebrow: FULL-STACK TYPESCRIPT
headline: One framework
accent: for your entire stack.
command: npx -y @faifoapp/ketjs@{{VERSION}} new my_app
choiceTitle: Use the whole stack or start with one layer.
choiceIntro: Build one application with ketjs on both sides, or add it to a project without replacing the frontend or backend you already have.
reasons:
  - title: Build frontend and backend together
    description: Create pages, APIs, and server-side operations in the same project. Share form validation rules while keeping permission checks on the server.
    href: /learn/connect-ui/
    link: Connect a page to an API
  - title: Keep your existing frontend
    description: Use ketjs for data, permissions, APIs, and workers. Your web or mobile client can call the API without using ketjs-view.
    href: /learn/http-api/
    link: Build an HTTP API
  - title: Keep your existing backend
    description: Use ketjs-view for TSX components, server rendering, or browser UI without installing the ketjs server framework.
    href: /docs/rendering/
    link: Explore ketjs-view
  - title: Grow the app one feature at a time
    description: Keep the data, routes, and jobs for a feature in one module. Reuse that module when another application needs the same workflow.
    href: /docs/modules/
    link: See how modules work
fitTitle: Where to start
fitDescription: Try a customer portal, an internal dashboard, or a workflow app that needs both screens and server-side rules. For a frontend-only example, this site is built with ketjs-view and served as static files.
fitLimit: This is a release candidate for 1.1.0. Stable 1.x releases follow Semantic Versioning. Production deployments run on Linux with Node.js 24 or 26. Check the support policy for databases and experimental APIs before you commit.
features:
  - title: Interactive web pages
    description: Render TSX to HTML on the server. Add interactive filters, forms, and controls with signals and islands, without hydrating the whole page.
    href: /docs/rendering/
    visual: islands
  - title: APIs for web and mobile
    description: Serve JSON, describe endpoints with OpenAPI, and add WebSocket routes for live updates.
    href: /docs/http/
    visual: api
  - title: Data you can query and migrate
    description: Define typed models, migrate your schema, and update records in transactions. Start with SQLite, or use the PostgreSQL or MySQL 8.4 adapter.
    href: /docs/models/
    visual: database
  - title: Forms that preserve drafts
    description: Share validation rules between browser and server. Show errors next to the right field and keep the draft when a save is rejected.
    href: /docs/view-forms/
    visual: forms
  - title: Background work without Redis
    description: Queue imports, reports, and notifications alongside database writes. Workers pick up durable jobs and retry failures.
    href: /docs/jobs/
    visual: jobs
  - title: Static sites with interactive parts
    description: Generate HTML, CSS, and JavaScript at build time. Add interactive islands and host the result without a Node.js server.
    href: /docs/view-static-sites/
    visual: static
---
Build APIs, database-backed workflows, and interactive web interfaces in TypeScript. Ship the backend and frontend together, or use either layer on its own.
