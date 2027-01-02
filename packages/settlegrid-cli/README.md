# settlegrid

**Monetize any MCP server, LangChain tool, or REST API with one command.**

`settlegrid add` detects the repo shape, wraps its handlers with
[SettleGrid](https://settlegrid.ai) per-call billing, and optionally opens a
pull request with the changes. Supports local paths and GitHub repos, runs
without writing files if you pass `--dry-run`, and degrades gracefully to a patch file when no
GitHub token is available.

---

## Install

```bash
# One-off run — no install needed
npx settlegrid add <source>

# Or install globally
npm install -g settlegrid
settlegrid add <source>
```

Requires Node 20+.

## Usage

```bash
settlegrid add <source> [options]
```

`<source>` is either:

- **A GitHub URL** — `https://github.com/acme/mcp-server` or
  `github:acme/mcp-server` or `git@github.com:acme/mcp-server.git`.
  Fetched via giget into a tmpdir.
- **A local path** — an absolute or relative path to a directory
  containing the MCP repo. The CLI operates on the path directly
  (respecting `--dry-run`).

### Flags

| Flag | Description |
|---|---|
| `--github <url>` | GitHub repo URL (alternative to positional `<source>`) |
| `--path <dir>` | Local directory (alternative to positional `<source>`) |
| `--dry-run` | Print intended changes without writing files. Never touches the GitHub API. |
| `--no-pr` | Skip the pull-request step after applying the codemod |
| `--out-branch <name>` | Branch name for the generated PR (default `settlegrid/monetize`) |
| `--force` | Proceed even if the repo type can't be confidently detected |
| `--token <t>` | GitHub token for PR creation (falls back to `GITHUB_TOKEN`) |
| `--json` | Emit a single machine-readable JSON line instead of human-readable prompts |
| `-v, --version` | Print the CLI version and exit |
| `-h, --help` | Show help text |

### Example — dry-run against a real MCP server

```bash
settlegrid add github:modelcontextprotocol/servers/src/everything --dry-run
```

Prints a detection + transform summary, a preview of the first changed
file, and `dry-run complete — re-run without --dry-run to write changes
and update package.json.`

### Example output

A dry-run against a local MCP fixture:

```
$ settlegrid add --path ./fixtures/mcp-sample --dry-run

┌  settlegrid add
│
◇  detection + parsed options
│
│  source:       (none)
│  resolved dir: /path/to/fixtures/mcp-sample
│  type:         mcp-server
│  confidence:   0.95
│  language:     ts
│  entry points: src/index.ts
│  reasons:
│                   - package.json dependencies declare @modelcontextprotocol/sdk
│
│  --github:     (unset)
│  --path:       /path/to/fixtures/mcp-sample
│  --dry-run:    yes
│  --no-pr:      no (PR will be opened)
│  --out-branch: (unset)
│  --force:      no
│  --token:      (unset)
│
◇  transform summary
│
│  mode:          dry-run (no files written)
│  changed files:
│                   - src/index.ts
│  skipped files:  (none)
│  deps to add:   @settlegrid/mcp@^0.5.0
│  env required:  (none)
│
◇  preview: src/index.ts
│
│  import { Server } from '@modelcontextprotocol/sdk/server/index.js'
│  import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
│
│  import { settlegrid } from '@settlegrid/mcp'
│  …
│
└  dry-run complete — re-run without --dry-run to write changes and update package.json.
```

With `--json`, the same run emits a single line to stdout for scripting:

```
$ settlegrid add --path ./fixtures/mcp-sample --dry-run --json
{"status":"dry-run-complete","mode":"dry-run","resolvedDir":"/path/to/fixtures/mcp-sample","detect":{"type":"mcp-server","confidence":0.95,"language":"ts","entryPoints":["src/index.ts"],"reasons":["package.json dependencies declare @modelcontextprotocol/sdk"]},"transform":{"changedFiles":[…],"skipped":[],"addedDependencies":{"@settlegrid/mcp":"^0.5.0"},"envVarsRequired":[]},"pr":null,"patchFile":null,"error":null}
```

`detect` and `transform` match the shapes returned by `detectRepoType()`
and `runTransform()` inside the CLI; `status` is one of
`dry-run-complete` / `applied` / `no-changes` / `skipped-pr` /
`pr-opened` / `patch-file-written` / `pr-failed` / `unknown-type` /
`error`. Suitable for piping into `jq` or a test runner.

### Example — apply + open a PR

```bash
export GITHUB_TOKEN=ghp_…
settlegrid add https://github.com/acme/mcp-server --out-branch monetize/v1
```

Runs the codemod on a freshly-cloned copy, pushes the changes to the
branch, and opens a PR against `main` with a summary body (changed
files, added dep, how billing works, how-to-remove instructions). Forks
the upstream automatically if the token lacks push access.

### Example — local repo, no token

```bash
cd /path/to/my-mcp-server
settlegrid add --path .
```

Without `GITHUB_TOKEN`, the CLI applies the codemod in place and also
writes `settlegrid-add.patch` to the current directory. Review with
your editor and apply with `git apply` (or `git apply --check` to
preview).

### Example — machine-readable output

```bash
settlegrid add --path ./my-repo --dry-run --no-pr --json
```

Emits a single JSON line with `detect`, `transform`, `status`, and
`mode` fields. Used by the smoke-test runner (see below) but handy
for any script that wants to drive `settlegrid add` programmatically.

## Supported repo shapes

| Detected type | Pattern | Transformation |
|---|---|---|
| `mcp-server` | `@modelcontextprotocol/sdk` in `package.json.dependencies` OR an `import` of it in source | Bills each tool call: the handlers of `server.tool()` and `server.registerTool()`, if the file shows that `server` is an `McpServer` (by how it is created or by its type), and the handler for the `CallToolRequestSchema` of the MCP SDK. Clients send their SettleGrid API key as `settlegrid-api-key` in `_meta`, or in the `x-api-key` header over HTTP; the server needs version 1.11 or later of the MCP SDK for the first, and 1.14 for the second. Listing tools stays free, and so does a call whose handler throws, returns `isError: true`, or is still running when the client's cancellation reaches it (a stateless HTTP server doesn't pass one on). A result that the MCP SDK rejects after the handler is done, such as one that doesn't fit the tool's `outputSchema`, has been charged by then. If the handler for all calls runs a tool from another file with the `extra` it was given, or with its `signal`, and the same key or none, the two are charged once, as `call-tool`. A request of its own, such as one through an MCP client, needs a key and is charged as well. What looks like a tool but isn't converted, such as `registerToolTask()`, `server.tool()` on an untyped parameter or class field, or a new handler for a registered tool, is listed under "skipped files" for you to change by hand. So is an `update()` that gives a registered tool another name: its calls stay billed under the first one. Check that no tool is missing: one that is registered indirectly can be left out of the list |
| `langchain-tool` | `@langchain/core` / `langchain` dep AND a class extending `StructuredTool` / `DynamicStructuredTool` / `Tool` | Bills the `_call` method of each class that extends one of LangChain's tool classes, or `invoke` if it has no `_call`. Callers pass their SettleGrid API key with the call: `tool.invoke(input, { configurable: { settlegridKey: () => key } })`. It is a function because LangChain copies text in `configurable` into the metadata of a run, which its tracers and callbacks receive. A tool that calls another one has to pass its config on. A call whose `_call` or `invoke` throws is not charged. One that returns is, also if LangChain then rejects its result or the caller has given up. Tools made with `tool()` or `new DynamicStructuredTool()`, a new `_call` that is set later, classes that run themselves again (such as `super.invoke()`) or pass `this` on, and classes that override each other's or have a method whose name is only known at run time are listed under "skipped files" for you to change by hand. Check that no tool is missing there, such as a ready-made one or one that extends a class from another file |
| `rest-api` | `express` / `fastify` / `hono` / `koa` / `@hono/node-server` in deps | Bills every `app.<verb>(path, …, handler)` (including `app.route(path).<verb>(handler)` chains) except `options`, if the file shows that `app` is a router: by how it is created (`express()`, `new Hono()`) or by its type (`app: Express`). Other calls with a path like `'/x'` and a function, for example on an untyped parameter or class field, on a variable that is also given something else, or on an import from another file, are listed under "skipped files" for you to change by hand. So are Fastify and Koa routes, Express routes that end with an error handler (four parameters), and routes on a router whose handler is a list. An error handler that is imported from another file can't be told from a handler: that route isn't billed, and the app says so when it starts, so change it by hand. If a list is imported, its last handler that is not an error handler is billed; the ones before it run without a charge. A list without such a handler is like an imported error handler. Routes made in another way, such as with `app.on()` in Hono or `app.route({ … })` in Fastify, are neither converted nor listed. Callers send their SettleGrid API key in the `x-api-key` header; a call without a valid key gets a 401, one without enough credit a 402 (if middleware already sent the headers, the reply is cut off instead). A call that the handler answers is charged, unless the answer has an error status (400 or above) or the handler passed the request on with `next()` first. In Hono, the handler's own answer counts, even if middleware replaces it after the handler is done. Remove `billed()` from routes that should stay free, such as a health check. In TypeScript, a Hono handler that uses types from its path or a validator may need them written out |
| `unknown` | No match on the above | Exits 1 unless `--force` is passed |

Detection is bounded (500 files, 5 MB per file, 10 s total) and never
executes any repo code — everything is done via regex + AST parsing.

## Smoke test

A 3-repo end-to-end smoke test lives at `scripts/smoke.ts` and is
wired into the `smoke` npm script. It fetches three pinned,
permissively-licensed MCP server repos via giget, runs the CLI with
`--dry-run --no-pr --json` against each, and asserts the detection +
transformation match expectations in `scripts/smoke-targets.json`.

```bash
# Run the smoke suite (network-bound; ~3 seconds)
npm run smoke

# Or: build the binary first, then run
npm run test:smoke
```

The smoke suite is NOT part of the default `npm test` pipeline because
it's network-bound. Invoke it on demand from the package directory,
or wire it into a separate CI job that can reach GitHub.

Current targets:

- `modelcontextprotocol/servers#src/everything`
- `modelcontextprotocol/servers#src/filesystem`
- `modelcontextprotocol/servers#src/memory`

All three are pinned to a specific commit SHA in `smoke-targets.json`
so the suite is reproducible even as upstream evolves.

## Development

```bash
# From repo root (npm workspaces)
npm install
npm --workspace settlegrid run build
npm --workspace settlegrid test
npm --workspace settlegrid run typecheck
```

## License

MIT © Alerterra, LLC. See [LICENSE](./LICENSE).
