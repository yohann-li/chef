# Repository Guidelines

## Project Structure & Module Organization

- Chef uses npm workspaces: `packages/chef-core` (headless core library) and `web` (reference Web workbench consuming `chef-core`).
- `packages/chef-core/src/index.ts` owns the local preview proxy, HMR forwarding, structured element annotations, and zero-dependency Shadow DOM overlay (`src/overlay-source.ts`). Keep Web UI, AI chat, Git operations, requirements management, and delivery outside `chef-core`.
- Do not implement a task DSL in Chef. Forward chat and annotation text to the selected agent without parsing, validating, scheduling or executing task definitions.
- The Web server entry is `web/server/server-main.ts`. It owns the local HTTP API, SSE stream (`web/server/http/chef-events.ts`), and ACP sessions (`web/server/chat/`).
- Keep React code in `web/client/src/features/workspace` and HTTP types in `web/client/src/api`.
- Do not edit generated output in `packages/chef-core/dist`, `web/dist`, or `web/dist-server`.

## Build, Test, and Development Commands

Run Chef commands from the repository root (or matching scripts inside `web/`).

```powershell
npm install                       # install workspace dependencies
npm run start -- C:\work\shop 5173  # build and attach to the running local dev server
npm run build:core                # build chef-core (tsc + minified overlay)
npm run test:core                 # build and test chef-core + packed tarball check
npm run typecheck                 # check chef-core, server, and client TypeScript
npm test                          # run chef-core and web test suites
npm run build                     # build chef-core, client, and server output
npm run test:browser              # run Playwright regression (after build and Chromium install)
```

## Coding Style & Naming Conventions

TypeScript is strict. Follow the existing two-space indentation, single quotes, and semicolon-free style. Name React components and files in `PascalCase`, functions and variables in `camelCase`, and colocated tests `*.test.ts`. No repository-wide formatter or linter is configured, so match neighboring code and keep diffs focused.

Keep Node, Git, and filesystem access on the server. Browser code accesses Chef operations through the same-origin HTTP API and SSE stream.

## Testing Guidelines

Add regression coverage for behavior changes. Vitest includes `packages/chef-core/src/**/*.test.ts` and `web/server/**/*.test.ts`. Keep `chef-core` package/tarball integration checks in `packages/chef-core/test/core.test.mjs` and Playwright browser regressions in `web/client/chef-web.test.mjs`. Run type checking and the relevant suite before submitting.

## Commit & Pull Request Guidelines

History follows Conventional Commit prefixes such as `feat:` and `fix:` with short imperative summaries. Keep commits scoped to one concern. Pull requests should explain the user-visible effect, list validation commands, link the relevant issue or requirement, and include screenshots for UI changes. Call out deployment, runtime, security, or configuration impacts explicitly.
