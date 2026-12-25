# Bugfix — code-server / 受信 Web 主机：`--trusted-host` 与 dist 全量本地化

**日期**: 2026-12-25 ｜ **影响**: 扩展 v0.3.6（code-server / 路径代理部署，dsh 0.3.0-rc.4）
**环境**: headless Linux + code-server `/proxy/<port>/` 路径代理，全局 `dsh@0.3.0-rc.4`
**来源**: 用户反馈（前序会话）：code-server 中内嵌面板空白；插件"在浏览器打开"返回 `403 forbidden`。
前序会话先修复了已安装的上游 0.0.4 构建，本记录是把同一组修复回移到本 fork 的 TypeScript 源码。

## 现象

- 内嵌面板不再报错，但页面为空（前端资源未加载）。
- 从插件执行"在浏览器打开"访问 `https://<code-server>/proxy/<port>/` 得到响应体 `forbidden`。
- 同一主机上直接运行 `dsh` CLI 正常。

## 根因

| # | 事实 |
|---|---|
| 1 | dsh web 的 `/api` 浏览器信任围栏校验 `Host`。经 code-server  `/proxy/<port>/` 代理后，dsh 看到的是 code-server 域名，不在回环/受信名单中，因此返回 403 |
| 2 | "在浏览器打开"直接使用了本地 tokenized URL，没有经过 workbench 的 external URI 映射，因此不会落到 `/proxy/<port>/` |
| 3 | webview 运行在 code-server 的 webview 源，不能直连 `127.0.0.1:<port>`。旧组装只本地化 `/assets`，插件批次、manifest、favicon 仍指向 `serverBase` 或 webview 相对路径，代理环境下加载失败 |
| 4 | bridge 用 `location.href` 解析相对 URL，而组装页注入了 `<base>`；在带路径的 webview 页面中，相对 API/WebSocket URL 会落到错误路径 |
| 5 | `ws-open-res` 失败时客户端仍标记为 OPEN 并触发 `open`，上层无法感知握手失败 |

## 修复

| 文件 | 改动 |
|---|---|
| `src/documentAssembly.ts` | HTML 资源标签、boot manifest 的 entries/batches 全部缓存为本地 webview URI；带 query 的插件批次按内容哈希落到 `plugins/<sha1>.js`；递归处理 CSS `url()`、webmanifest 图标和 shell bundle 的相对 import；移除原有 `<base>` 并注入 `<base href="/">`；缓存键改为 `dsh03-v2:<rev>`；CSP 允许 `blob:` 图片 |
| `media/bridge-client.js` | 相对 fetch/WebSocket URL 统一按 `document.baseURI` 解析；`addEventListener` 支持 `{ once: true }`；`ws-open-res` 失败时置 CLOSED 并触发 `error`/`close` |
| `src/bridgeCore.ts` | extension host 铸造的会话 Cookie 优先于 webview 传入的 Cookie（大小写不敏感） |
| `src/serverManager.ts` | `StartOptions.trustedHosts`；启动参数追加可重复的 `--trusted-host <authority>` |
| `src/commands.ts` | `externalTrustedHosts()` 通过 `vscode.env.asExternalUri` 推导公开 authority；loopback 不追加；`startServer()` 统一注入；"在浏览器打开"也经过 `asExternalUri` |
| `src/dshPanel.ts`、`src/launcherView.ts`、`src/extension.ts` | 所有 `manager.start` 入口改走 `startServer`，自动重启路径同样携带受信 host |
| `test/*` | 覆盖资源本地化、查询串插件缓存、cookie 全量携带、base 注入、相对 URL、WebSocket 失败、`--trusted-host` 参数和 loopback 过滤 |

## 验证

- `npm run compile`（tsc strict）：零 issue。
- `npm test`：**111 项 111 过**。
- `node --check media/bridge-client.js`：通过。
- 单测覆盖矩阵：0.1.2 相对 `./assets` + batches、0.1.7 `<base href="./">` 相对 `plugins/`、HTML `&amp;` 实体解码、缓存复用、插件批次查询串哈希、每请求携带会话 Cookie、公开 host 推导（含端口、loopback、异常回退）、`--trusted-host` 参数拼接。
- 前序会话已在同一份补丁内容上做过 code-server 实测：经路径代理的 token 交换返回 303 且 Cookie authority 正确、根页面 200、插件批次 200、`/api/remote.mux` WebSocket 握手成功。本次 fork 移植只做了编译与单测验证，未在 code-server 上重新部署。

## 风险与后续

- `asExternalUri("http://127.0.0.1:0")` 是 workbench 的公开入口查询；返回回环或调用失败时自动回退为不追加 `--trusted-host`，不会放宽围栏。
- 仅把实际公开的 authority 加入 dsh 信任名单；没有修改 dsh 的 `/api` 信任逻辑，也没有监听 `0.0.0.0`。
- 缓存格式带版本前缀，升级后首次组装会一次性重新下载 dist；旧缓存不需要手工清理。
- 依赖 dsh 的 `--trusted-host` 参数；本地桌面/回环场景不传该参数，因此不受旧版本参数解析影响。

## 关联

- [20260924-dsh-0.1.7-relative-plugins](../20260924-dsh-0.1.7-relative-plugins/record.md)（相对插件 URL 的首次适配）
- [20260907-dsh-0.1.2-rc1-auth](../20260907-dsh-0.1.2-rc1-auth/record.md)（启动令牌换 Cookie、0.1.2 相对 assets 布局）
