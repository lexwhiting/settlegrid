# Contributing to SettleGrid

Thanks for your interest in SettleGrid. This guide covers how to report issues, set up the
monorepo locally, run the checks, and open a pull request.

## Reporting issues

- Search the existing issues first; add details to a matching one rather than opening a duplicate.
- For a bug, include what you ran, what you expected, what happened, and your Node.js and npm
  versions. Remove API keys, tokens and personal data from any logs you paste.
- **Do not report security issues in a public issue or pull request.** Follow the contact details
  in [`apps/web/public/.well-known/security.txt`](apps/web/public/.well-known/security.txt).

## Repository layout

SettleGrid is an npm workspaces + Turborepo monorepo.

| Path | What it is |
|---|---|
| `apps/web/` | The web app and API (Next.js, TypeScript, Vitest) |
| `packages/` | SDKs, CLI, scaffolder and framework integrations |
| `open-source-servers/` | `settlegrid-<slug>` template directories |
| `examples/` | Example apps |
| `docs/` | Engineering docs |

## Local setup

The repo uses **npm** (see `packageManager` in the root `package.json`) with a pinned
`package-lock.json`. Please do not use pnpm or yarn.

```bash
# From the repository root
npm ci

# Build the workspace packages the web app imports
npx turbo run build --filter=@settlegrid/web^...

# Generate the route types the typecheck needs
(cd apps/web && npx next typegen)
```

To run the web app locally, copy `apps/web/.env.example` to `apps/web/.env.local`, fill in
values for your own development services, then:

```bash
cd apps/web
npm run dev        # next dev on http://localhost:3005
```

Never commit `.env*` files or real credentials.

## Running checks

From the repository root, Turborepo runs the scripts across all workspaces:

```bash
npm run build      # turbo build
npm run lint       # turbo lint
npm test           # turbo test
```

For the web app, run the checks one at a time, in this order:

```bash
cd apps/web
npx tsc --noEmit   # typecheck
npm run lint       # next lint
npx vitest run     # full test suite
```

For a single package with a test script (most use `vitest run`):

```bash
npm test -w <package-name>
```

Some tests skip when optional local-only files are absent; that is expected.

## Pull requests

- Keep each pull request small and focused on one change.
- Use a conventional commit style for the title, for example `fix(cli): handle empty config`.
- Describe what changed and why, and how you tested it.
- Add or update tests for behaviour changes. New tests should fail without your change and pass
  with it.
- Make sure the typecheck, lint and full test suite pass locally. CI runs the same checks on
  every pull request.
- Do not edit `.github/`, `AGENTS.md` or database migrations in `apps/web/drizzle/`; these are
  maintainer-owned.
- A maintainer reviews and merges pull requests.

## Public wording

Docs, READMEs and site copy follow the wording rules in the "Honest claims" section of
[`AGENTS.md`](AGENTS.md). If your change touches public copy, read that section first.
