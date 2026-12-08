import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CONFIG_FILE, contextPath, GroupConfig, loadConfig, parseJsonc, resolveConfig, ServerConfig } from './core/config';
import { buildPlan, Mode } from './core/plans';
import { DebuggerInfo, ManagedServer, State } from './core/runner';
import { ConfigEditor, RawConfig } from './editor';
import { addServerWizard } from './wizard';

interface Entry {
    id: string;
    cfg: ServerConfig;
    folder: vscode.WorkspaceFolder;
    server: ManagedServer;
    /** Node inspectors seen since the last start; the first one of an npm server is the package manager itself. */
    inspectors: number;
}

interface Group extends GroupConfig {
    folder: vscode.WorkspaceFolder;
}

type Node =
    | { kind: 'server'; id: string }
    | { kind: 'deployment'; id: string; context: string; path: string }
    | { kind: 'group'; group: Group }
    | { kind: 'member'; id: string }
    | { kind: 'problem'; text: string; folder: vscode.WorkspaceFolder };

const TYPE_LABEL: Record<string, string> = { tomcat: 'Tomcat', npm: 'npm', java: 'Java', command: 'Command' };

let host: Host | undefined;

/** What other extensions (and the tests) can read: the servers and their state. */
export interface Api {
    servers(): { id: string; type: string; state: State; mode: Mode; port?: number; url?: string; pid?: number }[];
}

export function activate(context: vscode.ExtensionContext): Api {
    const h = new Host(context);
    host = h;
    context.subscriptions.push(h);
    return { servers: () => h.snapshot() };
}

export function deactivate(): void {
    host?.shutdown();
}

function settings(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('mydebugServer');
}

function configUri(folder: vscode.WorkspaceFolder): vscode.Uri {
    return vscode.Uri.joinPath(folder.uri, '.vscode', CONFIG_FILE);
}

function javaHomes(): (string | undefined)[] {
    const java = vscode.workspace.getConfiguration('java');
    const runtimes = java.get<{ path?: string; default?: boolean }[]>('configuration.runtimes') ?? [];
    return [
        settings().get<string>('javaHome') || undefined,
        ...runtimes.filter(r => r.default).map(r => r.path),
        process.env.JAVA_HOME,
        process.env.JDK_HOME,
        java.get<string>('jdt.ls.java.home') || undefined,
        ...runtimes.map(r => r.path),
    ];
}

/** A terminal that shows the output of one server; closing it leaves the server running. */
class ServerConsole {
    private readonly emitter = new vscode.EventEmitter<string>();
    private terminal?: vscode.Terminal;
    private opened = false;

    constructor(private readonly entry: Entry, private readonly onInterrupt: () => void) {}

    show(preserveFocus: boolean): void {
        if (!this.terminal) {
            const pty: vscode.Pseudoterminal = {
                onDidWrite: this.emitter.event,
                open: () => {
                    this.opened = true;
                    this.emitter.fire(toTerminal(this.entry.server.output));
                },
                close: () => {
                    this.opened = false;
                    this.terminal = undefined;
                },
                handleInput: data => {
                    if (data === '\x03') this.onInterrupt();
                },
            };
            this.terminal = vscode.window.createTerminal({
                name: this.entry.cfg.name,
                pty,
                iconPath: new vscode.ThemeIcon('server-process'),
            });
        }
        this.terminal.show(preserveFocus);
    }

    write(text: string): void {
        if (this.opened) this.emitter.fire(toTerminal(text));
    }

    clear(): void {
        if (this.opened) this.emitter.fire('\x1b[2J\x1b[3J\x1b[H');
    }

    dispose(): void {
        this.terminal?.dispose();
        this.emitter.dispose();
    }
}

function toTerminal(text: string): string {
    return text.replace(/\r?\n/g, '\r\n');
}

class Host implements vscode.TreeDataProvider<Node>, vscode.Disposable {
    private readonly entries = new Map<string, Entry>();
    private readonly consoles = new Map<string, ServerConsole>();
    private groups: Group[] = [];
    private problems: { text: string; folder: vscode.WorkspaceFolder }[] = [];
    private readonly changed = new vscode.EventEmitter<Node | undefined>();
    readonly onDidChangeTreeData = this.changed.event;
    private readonly status: vscode.StatusBarItem;
    private readonly disposables: vscode.Disposable[] = [];
    private reloadTimer?: NodeJS.Timeout;

    constructor(private readonly context: vscode.ExtensionContext) {
        this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
        this.status.command = 'mydebugServer.servers.focus';

        const watcher = vscode.workspace.createFileSystemWatcher(`**/.vscode/${CONFIG_FILE}`);
        const later = () => this.reloadSoon();
        watcher.onDidChange(later);
        watcher.onDidCreate(later);
        watcher.onDidDelete(later);

        const cmd = (name: string, fn: (node?: Node) => unknown) =>
            vscode.commands.registerCommand(`mydebugServer.${name}`, fn);

        this.disposables.push(
            this.status, watcher, this.changed,
            vscode.window.createTreeView('mydebugServer.servers', { treeDataProvider: this, showCollapseAll: false }),
            vscode.workspace.onDidChangeWorkspaceFolders(later),
            cmd('add', () => this.add()),
            cmd('editConfig', node => this.editConfig(node)),
            cmd('openConfigFile', node => this.openConfigFile(node)),
            cmd('refresh', () => this.reload()),
            cmd('startAll', () => this.startMany([...this.entries.keys()])),
            cmd('stopAll', () => this.stopMany([...this.entries.keys()])),
            cmd('start', node => this.withServer(node, 'Start which server?', e => !e.server.active, e => this.start(e.id, 'run'))),
            cmd('debug', node => this.withServer(node, 'Debug which server?', e => !e.server.active, e => this.start(e.id, 'debug'))),
            cmd('stop', node => this.withServer(node, 'Stop which server?', e => e.server.active, e => e.server.stop())),
            cmd('restart', node => this.withServer(node, 'Restart which server?', e => e.server.active, e => this.restart(e))),
            cmd('redeploy', node => this.withServer(node, 'Redeploy on which server?',
                e => e.cfg.type === 'tomcat' && e.server.active, e => this.redeploy(e))),
            cmd('openBrowser', node => this.withServer(node, 'Open which server?', () => true, e => this.openBrowser(e))),
            cmd('showConsole', node => this.withServer(node, 'Show the console of which server?', () => true, e => this.console(e).show(false))),
            cmd('openFolder', node => this.withServer(node, 'Open the folder of which server?', () => true, e => this.openFolder(e))),
            cmd('remove', node => this.withServer(node, 'Remove which server?', e => !e.server.active, e => this.remove(e))),
            cmd('startGroup', node => node?.kind === 'group' && this.startMany(this.groupIds(node.group))),
            cmd('stopGroup', node => node?.kind === 'group' && this.stopMany(this.groupIds(node.group))),
        );
        this.reload();
    }

    // ---- configuration -------------------------------------------------------------------------------------

    private reloadSoon(): void {
        clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => this.reload(), 200);
    }

    private idOf(folder: vscode.WorkspaceFolder, name: string): string {
        return (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? `${folder.name}: ${name}` : name;
    }

    private reload(): void {
        const seen = new Set<string>();
        this.groups = [];
        this.problems = [];
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            if (folder.uri.scheme !== 'file') continue;
            let text: string;
            try {
                text = fs.readFileSync(configUri(folder).fsPath, 'utf8');
            } catch {
                continue;
            }
            const { config, errors } = loadConfig(text);
            for (const e of errors) this.problems.push({ text: e, folder });
            for (const cfg of config.servers) {
                const id = this.idOf(folder, cfg.name);
                seen.add(id);
                const existing = this.entries.get(id);
                if (existing) {
                    existing.cfg = cfg;
                    existing.folder = folder;
                } else {
                    this.entries.set(id, this.createEntry(id, cfg, folder));
                }
            }
            for (const g of config.groups ?? []) this.groups.push({ ...g, folder });
        }
        for (const [id, entry] of this.entries) {
            if (seen.has(id)) continue;
            // removed from the file: nothing would be left to stop it with
            // the listeners go only after the stop: stop() itself waits for the state events
            void entry.server.stop().finally(() => entry.server.removeAllListeners());
            this.consoles.get(id)?.dispose();
            this.consoles.delete(id);
            this.entries.delete(id);
        }
        this.refresh();
    }

    private createEntry(id: string, cfg: ServerConfig, folder: vscode.WorkspaceFolder): Entry {
        const entry: Entry = { id, cfg, folder, inspectors: 0, server: undefined as unknown as ManagedServer };
        entry.server = new ManagedServer(cfg.name, (mode: Mode) => {
            const root = entry.folder.uri.fsPath;
            const storage = (this.context.storageUri ?? this.context.globalStorageUri).fsPath;
            return buildPlan(resolveConfig(entry.cfg, root), mode, {
                workspaceFolder: root,
                storageDir: path.join(storage, 'servers'),
                javaHomes: javaHomes(),
            });
        });
        entry.server.on('state', (state: State) => this.onState(entry, state));
        entry.server.on('output', (text: string) => this.consoles.get(id)?.write(text));
        entry.server.on('clear', () => {
            entry.inspectors = 0;
            this.consoles.get(id)?.clear();
        });
        entry.server.on('debugger', (info: DebuggerInfo) => this.attachDebugger(entry, info).catch(e =>
            void vscode.window.showErrorMessage(`Could not attach the debugger to ${entry.cfg.name}: ${(e as Error).message}`)));
        return entry;
    }

    // ---- actions -------------------------------------------------------------------------------------------

    private console(entry: Entry): ServerConsole {
        let c = this.consoles.get(entry.id);
        if (!c) {
            c = new ServerConsole(entry, () => void entry.server.stop());
            this.consoles.set(entry.id, c);
        }
        return c;
    }

    private async start(id: string, mode: Mode, chain = new Set<string>()): Promise<void> {
        const entry = this.entries.get(id);
        if (!entry || entry.server.active || chain.has(id)) return;
        chain.add(id);
        for (const name of entry.cfg.dependsOn ?? []) {
            const dep = this.entries.get(this.idOf(entry.folder, name));
            if (!dep || dep.server.state === 'running') continue;
            await this.start(dep.id, 'run', chain);
            try {
                await dep.server.whenRunning();
            } catch {
                void vscode.window.showErrorMessage(`${entry.cfg.name} was not started because ${name} did not start.`);
                return;
            }
        }
        if (settings().get<boolean>('showConsoleOnStart', true)) this.console(entry).show(true);
        await entry.server.start(mode);
    }

    private async restart(entry: Entry): Promise<void> {
        const mode = entry.server.mode;
        await entry.server.stop();
        await this.start(entry.id, mode);
    }

    private startMany(ids: string[]): void {
        for (const id of ids) void this.start(id, 'run');
    }

    private stopMany(ids: string[]): void {
        for (const id of ids) void this.entries.get(id)?.server.stop();
    }

    private groupIds(group: Group): string[] {
        return group.servers.map(name => this.idOf(group.folder, name)).filter(id => this.entries.has(id));
    }

    private redeploy(entry: Entry): void {
        const redeploy = entry.server.plan?.redeploy;
        if (!redeploy) return;
        redeploy();
        void vscode.window.setStatusBarMessage(`$(cloud-upload) ${entry.cfg.name}: redeploying…`, 5000);
    }

    private openBrowser(entry: Entry): void {
        const cfg = resolveConfig(entry.cfg, entry.folder.uri.fsPath);
        const url = entry.server.url ?? cfg.url ?? (cfg.port ? `http://localhost:${cfg.port}/` : undefined);
        if (!url) {
            void vscode.window.showInformationMessage(`${entry.cfg.name} has no "port" or "url" to open.`);
            return;
        }
        void vscode.env.openExternal(vscode.Uri.parse(url));
    }

    private openFolder(entry: Entry): void {
        const cfg = resolveConfig(entry.cfg, entry.folder.uri.fsPath);
        const folder = entry.server.plan?.folder ?? path.resolve(entry.folder.uri.fsPath, cfg.cwd ?? '.');
        if (!fs.existsSync(folder)) {
            void vscode.window.showInformationMessage('The server folder is created when the server is first started.');
            return;
        }
        void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(folder));
    }

    private async add(): Promise<void> {
        const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
        if (!folders.length) {
            void vscode.window.showInformationMessage('Open a folder first.');
            return;
        }
        const folder = folders.length === 1 ? folders[0]
            : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Add the server to which folder?' });
        if (!folder) return;
        const taken = new Set(this.readRaw(folder).servers.map(s => s.name));
        const server = await addServerWizard(folder, taken);
        if (!server) return;
        const raw = this.readRaw(folder);
        raw.servers.push(server);
        this.writeRaw(folder, raw);
        this.reload();
        this.showEditor(folder, server.name);
    }

    private async remove(entry: Entry): Promise<void> {
        const yes = await vscode.window.showWarningMessage(
            `Remove the server "${entry.cfg.name}" from ${CONFIG_FILE}?`, { modal: true }, 'Remove');
        if (yes !== 'Remove') return;
        const raw = this.readRaw(entry.folder);
        raw.servers = raw.servers.filter(s => s.name !== entry.cfg.name);
        for (const g of raw.groups ?? []) g.servers = g.servers.filter(s => s !== entry.cfg.name);
        this.writeRaw(entry.folder, raw);
        this.reload();
    }

    private readRaw(folder: vscode.WorkspaceFolder): RawConfig {
        try {
            const raw = parseJsonc(fs.readFileSync(configUri(folder).fsPath, 'utf8')) as Record<string, unknown>;
            if (raw && typeof raw === 'object') {
                return { ...raw, servers: Array.isArray(raw.servers) ? raw.servers as ServerConfig[] : [] } as RawConfig;
            }
        } catch {
            // no file yet, or one that cannot be read: start a new one
        }
        return { servers: [] };
    }

    private writeRaw(folder: vscode.WorkspaceFolder, raw: unknown): void {
        const file = configUri(folder).fsPath;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n');
    }

    private entryOf(node?: Node): Entry | undefined {
        return node && (node.kind === 'server' || node.kind === 'member' || node.kind === 'deployment')
            ? this.entries.get(node.id) : undefined;
    }

    private folderOf(node?: Node): vscode.WorkspaceFolder | undefined {
        const folder = this.entryOf(node)?.folder
            ?? (node?.kind === 'problem' ? node.folder : node?.kind === 'group' ? node.group.folder : undefined);
        if (folder) return folder;
        const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
        return folders.find(f => fs.existsSync(configUri(f).fsPath)) ?? folders[0];
    }

    private showEditor(folder: vscode.WorkspaceFolder, select?: string): void {
        ConfigEditor.show(this.context, folder, {
            read: f => this.readRaw(f),
            write: (f, raw) => {
                this.writeRaw(f, raw);
                this.reload();
            },
            openFile: f => void this.openConfigFile({ kind: 'problem', text: '', folder: f }),
        }, select);
    }

    /** Opens the form, on the server when one is given. A file that cannot be read is opened as text instead. */
    private editConfig(node?: Node): void {
        const folder = this.folderOf(node);
        if (!folder) {
            void vscode.window.showInformationMessage('Open a folder first.');
            return;
        }
        if (node?.kind === 'problem' && /^Not valid JSON/.test(node.text)) {
            void this.openConfigFile(node);
            return;
        }
        this.showEditor(folder, this.entryOf(node)?.cfg.name);
    }

    /** Opens the configuration file, with the cursor on the server when one is given. */
    private async openConfigFile(node?: Node): Promise<void> {
        const entry = this.entryOf(node);
        const folder = this.folderOf(node);
        if (!folder) return;
        if (!fs.existsSync(configUri(folder).fsPath)) this.writeRaw(folder, { servers: [] });
        const doc = await vscode.workspace.openTextDocument(configUri(folder));
        const editor = await vscode.window.showTextDocument(doc);
        if (entry) {
            const at = doc.getText().indexOf(`"name": ${JSON.stringify(entry.cfg.name)}`);
            if (at >= 0) {
                const pos = doc.positionAt(at);
                editor.selection = new vscode.Selection(pos, pos);
                editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
            }
        }
    }

    private async withServer(node: Node | undefined, placeHolder: string, filter: (e: Entry) => boolean,
        action: (e: Entry) => unknown): Promise<void> {
        let entry = node && 'id' in node ? this.entries.get(node.id) : undefined;
        if (!entry) {
            const candidates = [...this.entries.values()].filter(filter);
            if (!candidates.length) {
                void vscode.window.showInformationMessage(this.entries.size ? 'No server is in the right state for that.' : 'There are no servers yet.');
                return;
            }
            const picked = await vscode.window.showQuickPick(
                candidates.map(e => ({ label: e.id, description: `${TYPE_LABEL[e.cfg.type]} · ${e.server.state}`, entry: e })),
                { placeHolder });
            entry = picked?.entry;
        }
        if (entry) await action(entry);
    }

    // ---- events of the servers -----------------------------------------------------------------------------

    private onState(entry: Entry, state: State): void {
        this.refresh();
        if (state === 'running') {
            const open = entry.cfg.openBrowser ?? entry.cfg.type === 'tomcat';
            if (open && entry.server.url) void vscode.env.openExternal(vscode.Uri.parse(entry.server.url));
        } else if (state === 'failed') {
            void vscode.window.showErrorMessage(`${entry.cfg.name} failed. See its console for the reason.`, 'Show Console')
                .then(choice => choice && this.console(entry).show(false));
        }
    }

    private async attachDebugger(entry: Entry, info: DebuggerInfo): Promise<void> {
        if (entry.server.mode !== 'debug') return;
        const name = `${entry.cfg.name} (attach)`;
        if (info.kind === 'java') {
            if (!vscode.extensions.getExtension('vscjava.vscode-java-debug')) {
                void vscode.window.showWarningMessage(
                    `${entry.cfg.name} waits for a debugger on port ${info.port}. Install "Debugger for Java" to attach from VS Code.`);
                return;
            }
            await vscode.debug.startDebugging(entry.folder,
                { type: 'java', request: 'attach', name, hostName: '127.0.0.1', port: info.port });
            return;
        }
        // npm, yarn and pnpm are Node programs themselves: their own inspector comes first and is of no interest
        const first = entry.inspectors++ === 0;
        if (first && entry.cfg.type === 'npm' && entry.cfg.packageManager !== 'bun') return;
        await vscode.debug.startDebugging(entry.folder, {
            type: 'node', request: 'attach', name, address: '127.0.0.1', port: info.port,
            continueOnAttach: true, skipFiles: ['<node_internals>/**'],
        });
    }

    // ---- view ----------------------------------------------------------------------------------------------

    private refresh(): void {
        this.changed.fire(undefined);
        const all = [...this.entries.values()];
        const running = all.filter(e => e.server.active).length;
        if (!all.length) {
            this.status.hide();
            return;
        }
        const failed = all.some(e => e.server.state === 'failed');
        this.status.text = `$(server-process) ${running}/${all.length}`;
        this.status.tooltip = `MyDebug Server: ${running} of ${all.length} running` + (failed ? ', one failed' : '');
        this.status.backgroundColor = failed ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
        this.status.show();
    }

    getChildren(node?: Node): Node[] {
        if (!node) {
            return [
                ...this.problems.map(p => ({ kind: 'problem' as const, ...p })),
                ...[...this.entries.keys()].map(id => ({ kind: 'server' as const, id })),
                ...this.groups.map(group => ({ kind: 'group' as const, group })),
            ];
        }
        if (node.kind === 'server') {
            const entry = this.entries.get(node.id);
            if (!entry || entry.cfg.type !== 'tomcat') return [];
            const cfg = resolveConfig(entry.cfg, entry.folder.uri.fsPath);
            return (cfg.deployments ?? []).map(d => ({
                kind: 'deployment' as const, id: node.id, context: contextPath(d), path: d.path,
            }));
        }
        if (node.kind === 'group') return this.groupIds(node.group).map(id => ({ kind: 'member' as const, id }));
        return [];
    }

    getTreeItem(node: Node): vscode.TreeItem {
        switch (node.kind) {
            case 'problem': {
                const item = new vscode.TreeItem(node.text);
                item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
                item.tooltip = node.text;
                item.command = { command: 'mydebugServer.editConfig', title: 'Edit Configuration', arguments: [node] };
                return item;
            }
            case 'group': {
                const item = new vscode.TreeItem(node.group.name, vscode.TreeItemCollapsibleState.Collapsed);
                item.iconPath = new vscode.ThemeIcon('layers');
                item.description = 'group';
                item.contextValue = 'group';
                return item;
            }
            case 'deployment': {
                const item = new vscode.TreeItem(node.context);
                item.description = node.path;
                item.tooltip = `${node.context} → ${node.path}`;
                item.iconPath = new vscode.ThemeIcon(/\.war$/i.test(node.path) ? 'file-zip' : 'folder');
                return item;
            }
            case 'member':
            case 'server': {
                const entry = this.entries.get(node.id);
                if (!entry) return new vscode.TreeItem(node.id);
                const { server, cfg } = entry;
                const hasChildren = node.kind === 'server' && cfg.type === 'tomcat' && (cfg.deployments?.length ?? 0) > 0;
                const item = new vscode.TreeItem(node.kind === 'server' ? node.id : cfg.name,
                    hasChildren ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
                const port = server.active ? server.port ?? cfg.port : cfg.port;
                const state = server.state + (server.active && server.mode === 'debug' ? ' (debug)' : '');
                item.description = [TYPE_LABEL[cfg.type], port ? `:${port}` : undefined, state].filter(Boolean).join(' · ');
                item.iconPath = stateIcon(server.state, server.mode);
                item.contextValue = `server.${cfg.type}.${server.active ? 'active' : 'idle'}`;
                const tip = new vscode.MarkdownString(`**${cfg.name}** — ${TYPE_LABEL[cfg.type]}, ${state}`);
                if (server.active && server.url) tip.appendMarkdown(`\n\n${server.url}`);
                if (server.pid) tip.appendMarkdown(`\n\nPID ${server.pid}`);
                if (server.state === 'failed' && server.exitCode != null) tip.appendMarkdown(`\n\nExit code ${server.exitCode}`);
                item.tooltip = tip;
                return item;
            }
        }
    }

    snapshot(): ReturnType<Api['servers']> {
        return [...this.entries.values()].map(e => ({
            id: e.id, type: e.cfg.type, state: e.server.state, mode: e.server.mode,
            port: e.server.port ?? e.cfg.port, url: e.server.url, pid: e.server.pid,
        }));
    }

    shutdown(): void {
        if (!settings().get<boolean>('stopOnClose', true)) return;
        for (const entry of this.entries.values()) entry.server.killNow();
    }

    dispose(): void {
        clearTimeout(this.reloadTimer);
        this.shutdown();
        for (const c of this.consoles.values()) c.dispose();
        for (const d of this.disposables) d.dispose();
    }
}

function stateIcon(state: State, mode: Mode): vscode.ThemeIcon {
    switch (state) {
        case 'running':
            return mode === 'debug'
                ? new vscode.ThemeIcon('debug-alt', new vscode.ThemeColor('debugIcon.startForeground'))
                : new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed'));
        case 'building':
            return new vscode.ThemeIcon('tools');
        case 'starting':
        case 'stopping':
            return new vscode.ThemeIcon('loading~spin');
        case 'failed':
            return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
        default:
            return new vscode.ThemeIcon('circle-outline');
    }
}
