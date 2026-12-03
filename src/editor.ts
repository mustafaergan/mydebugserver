import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CONFIG_FILE, GroupConfig, loadConfig, resolveConfig, ServerConfig } from './core/config';
import { portable } from './wizard';

export interface RawConfig extends Record<string, unknown> {
    servers: ServerConfig[];
    groups?: GroupConfig[];
}

export interface EditorHooks {
    read(folder: vscode.WorkspaceFolder): RawConfig;
    write(folder: vscode.WorkspaceFolder, raw: RawConfig): void;
    openFile(folder: vscode.WorkspaceFolder): void;
}

/** Body of the form; the script fills it in. */
export const EDITOR_BODY = `
<div class="main">
  <div class="side">
    <div class="toolbar">
      <select id="add" title="Add a server or a group">
        <option value="">Add…</option>
        <option value="tomcat">Tomcat</option>
        <option value="npm">npm script</option>
        <option value="java">Java application</option>
        <option value="command">Command</option>
        <option value="group">Group</option>
      </select>
      <button id="remove" class="icon" title="Remove">−</button>
      <button id="copy" class="icon" title="Copy">⧉</button>
      <button id="up" class="icon" title="Move up">↑</button>
      <button id="down" class="icon" title="Move down">↓</button>
    </div>
    <div id="list"></div>
  </div>
  <div id="form"></div>
</div>
<div id="errors" hidden></div>
<div class="footer">
  <span class="note"><span id="folder"></span> · changes apply at the next start · <a id="json">Open as JSON</a></span>
  <button id="ok">OK</button>
  <button id="cancel" class="secondary">Cancel</button>
  <button id="apply" class="secondary" disabled>Apply</button>
</div>`;

/** The "Edit Configurations" form, one tab per workspace folder. */
export class ConfigEditor {
    private static readonly open = new Map<string, ConfigEditor>();

    static show(context: vscode.ExtensionContext, folder: vscode.WorkspaceFolder, hooks: EditorHooks, select?: string): void {
        const key = folder.uri.toString();
        const existing = ConfigEditor.open.get(key);
        if (existing) {
            existing.panel.reveal();
            if (select) existing.init(select);
            return;
        }
        ConfigEditor.open.set(key, new ConfigEditor(context, folder, hooks, select));
    }

    private readonly panel: vscode.WebviewPanel;

    private constructor(context: vscode.ExtensionContext, private readonly folder: vscode.WorkspaceFolder,
        private readonly hooks: EditorHooks, private select?: string) {
        const media = vscode.Uri.joinPath(context.extensionUri, 'media');
        this.panel = vscode.window.createWebviewPanel('mydebugServer.editor', 'Server Configurations', vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
        this.panel.iconPath = vscode.Uri.joinPath(media, 'view.svg');
        const web = this.panel.webview;
        const nonce = randomBytes(16).toString('hex');
        web.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${web.asWebviewUri(vscode.Uri.joinPath(media, 'editor.css'))}">
</head>
<body>${EDITOR_BODY}
<script nonce="${nonce}" src="${web.asWebviewUri(vscode.Uri.joinPath(media, 'editor.js'))}"></script>
</body>
</html>`;
        web.onDidReceiveMessage(m => void this.onMessage(m));
        this.panel.onDidDispose(() => ConfigEditor.open.delete(folder.uri.toString()));
    }

    private init(select?: string): void {
        const raw = this.hooks.read(this.folder);
        void this.panel.webview.postMessage({
            type: 'init',
            servers: raw.servers,
            groups: raw.groups ?? [],
            select: select ?? this.select,
            file: `${this.folder.name}/.vscode/${CONFIG_FILE}`,
        });
    }

    private async onMessage(m: { type: string; id?: number } & Record<string, unknown>): Promise<void> {
        const reply = (data: Record<string, unknown>) => void this.panel.webview.postMessage({ id: m.id, ...data });
        switch (m.type) {
            case 'ready':
                this.init();
                break;
            case 'cancel':
                this.panel.dispose();
                break;
            case 'openFile':
                this.hooks.openFile(this.folder);
                break;
            case 'browse': {
                const picked = await vscode.window.showOpenDialog({
                    canSelectFiles: m.kind === 'file',
                    canSelectFolders: m.kind === 'folder',
                    canSelectMany: false,
                    defaultUri: this.folder.uri,
                    title: typeof m.title === 'string' ? m.title : undefined,
                    openLabel: 'Select',
                    filters: m.filters as Record<string, string[]> | undefined,
                });
                reply({ path: picked?.[0] ? portable(this.folder, picked[0].fsPath) : undefined });
                break;
            }
            case 'scripts':
                reply({ scripts: this.scripts(String(m.cwd ?? '')) });
                break;
            case 'save': {
                const servers = (m.servers ?? []) as ServerConfig[];
                const groups = (m.groups ?? []) as GroupConfig[];
                const errors = loadConfig(JSON.stringify({ servers, groups })).errors;
                const names = new Set<string>();
                for (const g of groups) {
                    if (!g.name?.trim()) errors.push('A group has no name.');
                    else if (names.has(g.name)) errors.push(`Group "${g.name}": the name is used twice.`);
                    names.add(g.name);
                }
                if (errors.length) {
                    reply({ errors });
                    break;
                }
                const raw = this.hooks.read(this.folder);
                raw.servers = servers;
                if (groups.length) raw.groups = groups;
                else delete raw.groups;
                try {
                    this.hooks.write(this.folder, raw);
                } catch (e) {
                    reply({ errors: [`Could not write the file: ${(e as Error).message}`] });
                    break;
                }
                reply({ errors: [] });
                if (m.close) this.panel.dispose();
                break;
            }
        }
    }

    /** Script names of the package.json in a server's folder, for the completion of the Script field. */
    private scripts(cwd: string): string[] {
        const root = this.folder.uri.fsPath;
        const resolved = resolveConfig({ name: '', type: 'npm', cwd }, root).cwd ?? '';
        try {
            const pkg = JSON.parse(fs.readFileSync(path.join(path.resolve(root, resolved), 'package.json'), 'utf8'));
            return Object.keys(pkg.scripts ?? {});
        } catch {
            return [];
        }
    }
}
