# Chef

[English](README.md) | **简体中文**

Chef 把运行中的前端项目接入原型工作台。仓库采用 npm workspaces 结构：

- `packages/chef-core`（MIT）：零框架依赖的 Headless 核心包，提供预览代理、热更新转发、结构化标注事件和内置 Shadow DOM 元素标注器。
- `web`（MIT）：参考 Web 工作台，直接依赖 `chef-core`，并额外提供 Codex / Claude Code 对话与一次性权限审批。

## 在其他系统中引入 `chef-core`

在仓库根目录构建并打包本地 tarball（无需构建或启动 Web 应用）：

```powershell
npm install
npm run build:core
npm pack ./packages/chef-core
```

在宿主项目中运行 `npm install <生成的 tgz 文件路径>`。包名为 `chef-core`，附带 TypeScript 类型声明，仅有一个运行时依赖 `httpxy`，内置标注器无第三方 UI 依赖。

```ts
import { createWorkbench } from 'chef-core'

const workbench = await createWorkbench({
  targetPort: 5173,
  // targetHost: '::1',         // 可选，默认 '127.0.0.1'
  // host: '127.0.0.1',         // 可选，默认 '127.0.0.1'
  // port: 0,                   // 可选，默认 0（随机端口）
  // allowedHosts: ['preview.internal.test'],
  // allowedOrigins: ['https://app.internal.test'],
  // onError: (scope, error) => logger.error({ scope, error }),
  async onAnnotation(annotation) {
    // annotation: { comment, pageUrl, element?, elementPath?, selectedText?, boundingBox?, prompt?, metadata? }
    await requirementService.addComment(requirementId, annotation)
  },
  // 可选：非侵入页面区域高亮（即使不传 onAnnotation 也可单独用于评审高亮）
  highlights: [
    { id: 'req-2', selector: '#refund-btn', label: 'REQ-002', color: '#e11d48', pageUrl: '/orders' },
  ],
})

console.log(workbench.port, workbench.previewUrl)

// 运行时通过 SSE 实时更新高亮，无需刷新页面
workbench.setHighlights([{ id: 'req-1', selector: '.filter-bar', label: 'REQ-001' }])
workbench.clearHighlights()

// 关闭对应工作区时调用
await workbench.close()
```

- 仅预览时调用 `createWorkbench({ targetPort: 5173 })`。此时不注入标注脚本，保留页面 CSP。
- 传入 `onAnnotation` 或 `highlights`（含空数组 `[]`）时，注入内置的轻量 Shadow DOM overlay（位于 `/__chef/overlay.js`，带 `ETag` 缓存与 `X-Content-Type-Options: nosniff`）。仅传 `highlights` 时隐藏 `Annotate` 按钮，只呈现高亮区域。
- overlay 通过同源 `GET /__chef/events`（SSE）接收 `{ annotate, highlights }` 实时状态；也提供 `GET /__chef/state` 查询当前状态。
- `workbench.setHighlights()`、`clearHighlights()`、`getHighlights()` 会校验并克隆 `id`、`selector` 与安全 CSS `color`，不会侵入修改目标项目源码。
- 宿主可通过 `overlayScript` 替换标注工具。自定义脚本向同源 `POST /__chef/annotate` 提交 JSON：至少包含 `comment`（或兼容字段 `prompt`），可选 `pageUrl`、`element`、`elementPath`、`selectedText`、`boundingBox`、`metadata`。回调成功后返回 `200`，抛错返回 `500`，超限（>1 MB）返回 `413`。
- 代理会剥离 HTML 响应中的 `X-Frame-Options` 以便嵌入 iframe，改写指向源端口的 `3xx Location` 重定向，并跳过 HTMX（`HX-Request: true`）与非文档类 `Sec-Fetch-Dest` 的局部 HTML 注入。
- 注入扫描会跳过 `<!-- ... -->`、`<script>` 与 `<style>` 内部的 `</body>` 字面量。
- Git 集成、需求管理、权限与部署隔离由宿主负责。`chef-core` 不读取业务目录，不保存会话，不启动 Agent。

## 自带 Web 应用

需要 Node.js 22.13+ 和 npm。先按原有方式启动目标前端项目的开发服务（假设目录为 `C:\work\shop`，端口为 `5173`），再在 Chef 仓库根目录运行：

```powershell
npm install
npm start -- "C:\work\shop" 5173
```

可选第三个参数指定工作台端口（默认 `7788`）。打开 [Chef](http://127.0.0.1:7788)。首次构建后可以用 `npm run start:built -- "C:\work\shop" 5173` 跳过构建。按 Ctrl+C 停止 Chef，目标项目的服务会继续运行。

### 使用

1. 确认顶部项目名和页面相符。悬停项目名可查看 Agent 的工作目录。
2. 点击预览页右下角的 `Annotate`，选中元素并填写修改意见后提交。标注通过 SSE 以结构化草稿追加到输入框。
3. 选择已在本机登录的 Codex 或 Claude Code，检查草稿后发送。`POST /api/send` 会立即返回 `202`，执行进度通过 SSE 推送。根据提示确认操作权限。
4. 在预览中检查变更，可切换到 `390 px` 手机宽度或在新窗口打开。
5. 清空对话后可更换 Agent。清空对话和停止生成均不会撤销文件修改。

### Web 应用边界

- 每次只连接一个项目。Chef 不安装目标项目依赖，不创建 Git 分支，不向项目写入初始化配置。Agent 直接在指定目录工作，请自行管理版本和备份。
- 仅用于可信的本地开发服务。注入标注脚本时会移除对应 HTML 响应头中的 CSP。
- 对话和 ACP 状态按目录保存在 `~/.chef/`（按目录哈希隔离，写入采用原子重命名与流式节流）。

## 开发验证

在仓库根目录运行：

```powershell
npm run build
npm test
npx playwright install chromium
npm run test:browser
```

- `npm run build`：构建 `chef-core`（含 TypeScript 类型声明与压缩后的标注脚本），执行全部类型检查，并构建 Web 客户端与服务端。
- `npm test`：运行 `chef-core` 单元测试、打包 tarball 外部安装验证，以及 `web` 服务端测试。
- `npm run test:browser`：使用 Playwright 运行真实内置 Shadow DOM 标注器、权限审批、清空对话与手机宽度回归测试。

## 许可证

MIT License，见 [LICENSE](LICENSE)。
