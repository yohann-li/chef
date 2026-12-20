# Chef

**English** | [简体中文](README.zh-CN.md)

Chef turns a running frontend dev server into an interactive prototype workbench. The repository is organized as npm workspaces:

- `packages/chef-core` (MIT): A framework-agnostic, headless core library providing a local preview proxy, HMR forwarding, structured annotation events, live non-invasive page region highlights, and a built-in zero-dependency Shadow DOM overlay.
- `web` (MIT): A reference Web workbench that consumes `chef-core` and adds Codex / Claude Code chat with one-time permission approvals.

## Using `chef-core` in Another System

Build and pack a local tarball from the repository root (without building or starting the Web app):

```powershell
npm install
npm run build:core
npm pack ./packages/chef-core
```

Install the generated `.tgz` file in your host project with `npm install <path-to-tgz>`. The package is named `chef-core`, ships with TypeScript declarations, has a single runtime dependency (`httpxy`), and bundles a zero-dependency built-in overlay.

```ts
import { createWorkbench } from 'chef-core'

const workbench = await createWorkbench({
  targetPort: 5173,
  // targetHost: '::1',         // Optional, defaults to '127.0.0.1'
  // host: '127.0.0.1',         // Optional, defaults to '127.0.0.1'
  // port: 0,                   // Optional, defaults to 0 (random ephemeral port)
  // allowedHosts: ['preview.internal.test'],
  // allowedOrigins: ['https://app.internal.test'],
  // onError: (scope, error) => logger.error({ scope, error }),
  async onAnnotation(annotation) {
    // annotation: { comment, pageUrl, element?, elementPath?, selectedText?, boundingBox?, prompt?, metadata? }
    await requirementService.addComment(requirementId, annotation)
  },
  // Optional: non-invasive page region highlights (usable even without onAnnotation)
  highlights: [
    { id: 'req-2', selector: '#refund-btn', label: 'REQ-002', color: '#e11d48', pageUrl: '/orders' },
  ],
})

console.log(workbench.port, workbench.previewUrl)

// Push live highlight updates over SSE without reloading the page
workbench.setHighlights([{ id: 'req-1', selector: '.filter-bar', label: 'REQ-001' }])
workbench.clearHighlights()

// Close the preview proxy when tearing down the workspace
await workbench.close()
```

### API & Proxy Behavior

- **Plain preview**: Call `createWorkbench({ targetPort: 5173 })` without `onAnnotation` or `highlights`. No script is injected and the upstream page CSP is preserved.
- **Built-in overlay**: Passing `onAnnotation` or `highlights` (including an empty array `[]`) injects the lightweight Shadow DOM overlay at `/__chef/overlay.js` with `ETag` caching and `X-Content-Type-Options: nosniff`. In highlights-only mode, the `Annotate` toggle button stays hidden.
- **Live highlight sync**: The overlay subscribes to same-origin `GET /__chef/events` (SSE) for `{ annotate, highlights }` updates, and `GET /__chef/state` exposes the current state snapshot.
- **Non-invasive highlighting**: `workbench.setHighlights()`, `clearHighlights()`, and `getHighlights()` validate and clone `id`, `selector`, and safe CSS `color` values without modifying your target project's source files.
- **Custom overlay**: Pass `overlayScript` to replace the built-in overlay. Custom scripts submit JSON to same-origin `POST /__chef/annotate` containing `comment` (or legacy `prompt`) and optional `pageUrl`, `element`, `elementPath`, `selectedText`, `boundingBox`, and `metadata`. The endpoint returns `200` after the handler resolves, `500` on handler error, and `413` if the body exceeds 1 MB.
- **Proxy hardening**: Strips `X-Frame-Options` on HTML responses so previews can render in iframes, rewrites `3xx Location` redirects pointing to the target origin, and skips injection for HTMX (`HX-Request: true`) and non-document `Sec-Fetch-Dest` responses.
- **Safe HTML injection**: Lexical scanning ignores `</body>` literals inside `<!-- ... -->`, `<script>`, and `<style>` blocks.
- **Clear boundaries**: Git integration, requirements management, permissions, and deployment isolation belong to the host application. `chef-core` does not read project directories, persist conversations, or launch agents.

## Reference Web App

Requires Node.js 22.13+ and npm. Start your frontend project's dev server as usual (for example, `C:\work\shop` on port `5173`), then run from the repository root:

```powershell
npm install
npm start -- "C:\work\shop" 5173
```

An optional third argument sets the workbench port (default `7788`). Open [Chef](http://127.0.0.1:7788). After the first build, use `npm run start:built -- "C:\work\shop" 5173` to skip rebuilding. Press `Ctrl+C` to stop Chef; your target dev server keeps running.

### Usage

1. Verify that the project name in the header matches the previewed page. Hover over it to see the agent working directory.
2. Click `Annotate` in the bottom-right corner of the preview, select an element, enter feedback, and submit. The structured annotation is appended to the draft box via SSE.
3. Choose a locally authenticated Codex or Claude Code agent, review the draft, and send. `POST /api/send` immediately returns `202` and progress streams over SSE. Approve or reject tool permissions when prompted.
4. Inspect changes in the preview, toggle the `390 px` mobile viewport width, or open the preview in a new tab.
5. Reset the conversation to switch agents. Resetting or stopping generation never reverts file edits.

### Web App Boundaries

- Connects to one project at a time. Chef does not install target project dependencies, create Git branches, or write config files into the project directory. Agents edit the specified directory directly—manage version control and backups yourself.
- Intended for trusted local development servers only. CSP headers are stripped on HTML responses where the overlay is injected.
- Chat history and ACP state are stored per directory hash under `~/.chef/` using atomic renames and throttled streaming writes.

## Development & Verification

Run from the repository root:

```powershell
npm run build
npm test
npx playwright install chromium
npm run test:browser
```

- `npm run build`: Builds `chef-core` (TypeScript declarations + minified overlay), runs type checks, and builds the Web client and server.
- `npm test`: Runs `chef-core` unit tests, packed tarball external-install verification, and `web` server tests.
- `npm run test:browser`: Runs Playwright end-to-end regressions for the built-in Shadow DOM annotator, permission approvals, reset, mobile viewport toggle, and live SSE region highlights.

## License

MIT License — see [LICENSE](LICENSE).
