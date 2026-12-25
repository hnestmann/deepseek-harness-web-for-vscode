// Command wiring for the extension lifecycle (T3).
import * as os from "node:os";
import * as vscode from "vscode";
import { DshServerManager, type StartOptions } from "./serverManager.js";
import { t } from "./i18n.js";

/** The first workspace folder, or the OS home when no folder is open. */
export function workspaceRoot(): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
}

/**
 * Public authority the browser leg will use to reach dsh web. Behind
 * code-server's /proxy/<port>/ path proxy, dsh sees the code-server Host
 * (e.g. code.example.com) and rejects it with 403 "forbidden" unless it was
 * started with --trusted-host <that-host>. asExternalUri asks the workbench
 * what public URI a local host:port maps to.
 */
export async function externalTrustedHosts(): Promise<string[]> {
  try {
    const ext = await vscode.env.asExternalUri(vscode.Uri.parse("http://127.0.0.1:0"));
    if (!ext || !ext.authority) return [];
    const url = new URL(`${ext.scheme}://${ext.authority}`);
    if (
      url.hostname === "127.0.0.1" ||
      url.hostname === "localhost" ||
      url.hostname === "[::1]" ||
      url.hostname === "::1"
    ) {
      return [];
    }
    return [url.host];
  } catch {
    return [];
  }
}

/**
 * Start dsh with every public authority the workbench maps this extension's
 * traffic to. Local/desktop VS Code maps to loopback, which dsh already
 * trusts, so this only adds --trusted-host on proxied hosts such as
 * code-server.
 */
export async function startServer(manager: DshServerManager, opts: StartOptions = {}): Promise<string> {
  const trustedHosts = opts.trustedHosts ?? (await externalTrustedHosts());
  return manager.start({ ...opts, trustedHosts });
}

export function registerCommands(
  context: vscode.ExtensionContext,
  manager: DshServerManager,
  revealPanel: () => void
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("deepseek-harness-for-vscode.start", async () => {
      try {
        const url = await startServer(manager, { cwd: workspaceRoot() });
        revealPanel();
        vscode.window.showInformationMessage(`DeepSeek Harness ready at ${url}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(t("command.startFailed", { message: msg }));
      }
    }),
    vscode.commands.registerCommand("deepseek-harness-for-vscode.stop", async () => {
      manager.stop();
      vscode.window.showInformationMessage("DeepSeek Harness stopped.");
    }),
    vscode.commands.registerCommand("deepseek-harness-for-vscode.openBrowser", async () => {
      // dsh 0.1.2+ needs the launch token in the URL for a real browser to
      // mint its session cookie; the bare server URL would 401.
      const url = manager.browserUrl ?? manager.serverUrl;
      if (!url) {
        vscode.window.showWarningMessage(t("command.notRunning"));
        return;
      }
      let target = vscode.Uri.parse(url);
      try {
        target = await vscode.env.asExternalUri(target);
      } catch {
        /* fall back to the local URL */
      }
      await vscode.env.openExternal(target);
    }),
    vscode.commands.registerCommand("deepseek-harness-for-vscode.openPanel", () => {
      revealPanel();
    })
  );
}
