import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ServerConfig, ServerType } from './core/config';

const EXCLUDE = '**/{node_modules,.git,.gradle,.idea}/**';

interface PathPick extends vscode.QuickPickItem {
    value?: string;
    browse?: 'file' | 'folder';
}

/** Path as written into the file: relative to the workspace folder when it is inside it. */
export function portable(folder: vscode.WorkspaceFolder, file: string): string {
    const rel = path.relative(folder.uri.fsPath, file);
    if (rel === '') return '${workspaceFolder}';
    if (rel.startsWith('..') || path.isAbsolute(rel)) return file;
    return '${workspaceFolder}/' + rel.split(path.sep).join('/');
}

async function browse(kind: 'file' | 'folder', title: string, filters?: Record<string, string[]>): Promise<string | undefined> {
    const picked = await vscode.window.showOpenDialog({
        canSelectFiles: kind === 'file',
        canSelectFolders: kind === 'folder',
        canSelectMany: false,
        title,
        openLabel: 'Select',
        filters,
    });
    return picked?.[0]?.fsPath;
}

async function pickPath(items: PathPick[], placeHolder: string, browseTitle: string,
    filters?: Record<string, string[]>): Promise<string | undefined | null> {
    const picked = await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true });
    if (!picked) return undefined;
    if (picked.browse) return (await browse(picked.browse, browseTitle, filters)) ?? undefined;
    return picked.value ?? null;
}

async function askPort(prompt: string, value: string, required: boolean): Promise<number | undefined | null> {
    const text = await vscode.window.showInputBox({
        prompt,
        value,
        validateInput: v => {
            if (!v.trim()) return required ? 'A port is needed.' : undefined;
            const n = Number(v);
            return Number.isInteger(n) && n >= 1 && n <= 65535 ? undefined : 'A number between 1 and 65535.';
        },
    });
    if (text === undefined) return undefined;
    return text.trim() ? Number(text) : null;
}

async function askName(suggestion: string, taken: Set<string>): Promise<string | undefined> {
    let name = suggestion;
    for (let i = 2; taken.has(name); i++) name = `${suggestion} ${i}`;
    const text = await vscode.window.showInputBox({
        prompt: 'Name of the server',
        value: name,
        validateInput: v => (!v.trim() ? 'A name is needed.' : taken.has(v.trim()) ? 'There is already a server with this name.' : undefined),
    });
    return text?.trim();
}

/** Asks what is needed for a new server; undefined when the user backs out. */
export async function addServerWizard(folder: vscode.WorkspaceFolder, taken: Set<string>): Promise<ServerConfig | undefined> {
    const type = await vscode.window.showQuickPick<vscode.QuickPickItem & { type: ServerType }>([
        { label: '$(server) Tomcat', description: 'Apache Tomcat with your web applications', type: 'tomcat' },
        { label: '$(package) npm script', description: 'a script of package.json (npm, yarn, pnpm, bun)', type: 'npm' },
        { label: '$(coffee) Java application', description: 'a runnable jar, for example Spring Boot', type: 'java' },
        { label: '$(terminal) Command', description: 'any command line: Maven, Gradle, Python, Docker…', type: 'command' },
    ], { placeHolder: 'What kind of server?' });
    if (!type) return undefined;
    switch (type.type) {
        case 'tomcat': return tomcat(folder, taken);
        case 'npm': return npm(folder, taken);
        case 'java': return java(folder, taken);
        case 'command': return command(folder, taken);
    }
}

async function tomcat(folder: vscode.WorkspaceFolder, taken: Set<string>): Promise<ServerConfig | undefined> {
    const isTomcat = (dir: string) => fs.existsSync(path.join(dir, 'bin', 'bootstrap.jar'));
    const known = [...new Set([process.env.CATALINA_HOME, process.env.TOMCAT_HOME].filter((h): h is string => !!h && isTomcat(h)))];
    let home: string | undefined | null;
    if (known.length) {
        home = await pickPath([
            ...known.map(h => ({ label: path.basename(h), description: h, value: h })),
            { label: '$(folder-opened) Browse…', browse: 'folder' as const },
        ], 'Tomcat folder (the one that contains bin and conf)', 'Select the Tomcat folder');
    } else {
        home = await browse('folder', 'Select the Tomcat folder (the one that contains bin and conf)');
    }
    if (!home) return undefined;
    if (!isTomcat(home)) {
        void vscode.window.showErrorMessage(`"${home}" is not a Tomcat folder: bin/bootstrap.jar is missing.`);
        return undefined;
    }

    const port = await askPort('HTTP port', '8080', true);
    if (!port) return undefined;

    const [webXmls, wars] = await Promise.all([
        vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/WEB-INF/web.xml'), EXCLUDE, 40),
        vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/{target,build/libs}/*.war'), EXCLUDE, 40),
    ]);
    const exploded = webXmls.map(u => path.dirname(path.dirname(u.fsPath)));
    // a built application comes before the source folder, which has no compiled classes
    const built = (p: string) => (/[\\/](target|build)[\\/]/.test(p) ? 0 : 1);
    exploded.sort((a, b) => built(a) - built(b) || a.localeCompare(b));
    const rel = (p: string) => path.relative(folder.uri.fsPath, p) || '.';
    const app = await pickPath([
        ...exploded.map(p => ({ label: `$(folder) ${path.basename(p)}`, description: rel(p), value: p })),
        ...wars.map(u => ({ label: `$(file-zip) ${path.basename(u.fsPath)}`, description: rel(u.fsPath), value: u.fsPath })),
        { label: '$(folder-opened) Browse for a folder…', description: 'an exploded web application (contains WEB-INF)', browse: 'folder' as const },
        { label: '$(file-zip) Browse for a .war file…', browse: 'file' as const },
        { label: 'Nothing for now', description: 'add deployments in the file later' },
    ], 'Web application to deploy', 'Select the web application', { 'Web archive': ['war'] });
    if (app === undefined) return undefined;

    const server: ServerConfig = { name: '', type: 'tomcat', home: portable(folder, home), port, deployments: [] };
    if (app) {
        const suggested = '/' + path.basename(app).replace(/\.war$/i, '');
        const context = await vscode.window.showInputBox({
            prompt: 'Context path ("/" for the root application)',
            value: suggested,
            validateInput: v => (v.startsWith('/') ? undefined : 'Start with "/".'),
        });
        if (context === undefined) return undefined;
        server.deployments!.push({ path: portable(folder, app), context });

        const build = await buildSuggestion(folder);
        if (build === undefined) return undefined;
        if (build) server.beforeLaunch = [build];
    }
    const name = await askName('Tomcat', taken);
    if (!name) return undefined;
    server.name = name;
    return server;
}

/** Offers the build of the project as a beforeLaunch step. Empty string: none; undefined: backed out. */
async function buildSuggestion(folder: vscode.WorkspaceFolder): Promise<string | undefined> {
    const root = folder.uri.fsPath;
    const has = (f: string) => fs.existsSync(path.join(root, f));
    const win = process.platform === 'win32';
    const options: string[] = [];
    if (has('pom.xml')) options.push(has(win ? 'mvnw.cmd' : 'mvnw') ? `${win ? 'mvnw.cmd' : './mvnw'} -q -DskipTests package` : 'mvn -q -DskipTests package');
    if (has('build.gradle') || has('build.gradle.kts')) {
        options.push(has(win ? 'gradlew.bat' : 'gradlew') ? `${win ? 'gradlew.bat' : './gradlew'} war` : 'gradle war');
    }
    if (!options.length) return '';
    const picked = await vscode.window.showQuickPick([
        ...options.map(o => ({ label: o, description: 'run before every start', value: o })),
        { label: 'Do not build', description: 'start with whatever is on disk', value: '' },
    ], { placeHolder: 'Build the project before every start?' });
    return picked?.value;
}

async function npm(folder: vscode.WorkspaceFolder, taken: Set<string>): Promise<ServerConfig | undefined> {
    const files = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/package.json'), EXCLUDE, 60);
    files.sort((a, b) => a.fsPath.length - b.fsPath.length);
    let dir: string | undefined | null;
    if (files.length === 1) {
        dir = path.dirname(files[0].fsPath);
    } else {
        dir = await pickPath([
            ...files.map(u => {
                const d = path.dirname(u.fsPath);
                return { label: path.relative(folder.uri.fsPath, d) || path.basename(d), description: 'package.json', value: d };
            }),
            { label: '$(folder-opened) Browse…', browse: 'folder' as const },
        ], 'Folder of the package.json', 'Select the folder that contains package.json');
    }
    if (!dir) return undefined;

    let scripts: Record<string, string> = {};
    try {
        scripts = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts ?? {};
    } catch {
        void vscode.window.showErrorMessage(`There is no readable package.json in "${dir}".`);
        return undefined;
    }
    const names = Object.keys(scripts);
    if (!names.length) {
        void vscode.window.showErrorMessage('This package.json has no scripts.');
        return undefined;
    }
    const preferred = ['dev', 'start', 'serve', 'watch', 'preview'];
    const rank = (s: string) => (preferred.indexOf(s) < 0 ? preferred.length : preferred.indexOf(s));
    names.sort((a, b) => rank(a) - rank(b));
    const script = await vscode.window.showQuickPick(
        names.map(s => ({ label: s, description: scripts[s] })), { placeHolder: 'Script to run', matchOnDescription: true });
    if (!script) return undefined;

    const port = await askPort('Port the script listens on (empty: none). The server counts as started when the port answers.', '', false);
    if (port === undefined) return undefined;

    const base = path.basename(dir);
    const name = await askName(`${base} ${script.label}`, taken);
    if (!name) return undefined;
    const server: ServerConfig = { name, type: 'npm', script: script.label };
    if (path.relative(folder.uri.fsPath, dir) !== '') server.cwd = portable(folder, dir);
    if (port) server.port = port;
    return server;
}

async function java(folder: vscode.WorkspaceFolder, taken: Set<string>): Promise<ServerConfig | undefined> {
    const jars = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/{target,build/libs}/*.jar'), EXCLUDE, 40);
    const usable = jars.filter(u => !/-(sources|javadoc|plain)\.jar$/.test(u.fsPath));
    const jar = await pickPath([
        ...usable.map(u => ({ label: `$(file-zip) ${path.basename(u.fsPath)}`, description: path.relative(folder.uri.fsPath, u.fsPath), value: u.fsPath })),
        { label: '$(folder-opened) Browse for a .jar file…', browse: 'file' as const },
    ], 'Runnable jar', 'Select the jar', { 'Java archive': ['jar'] });
    if (!jar) return undefined;
    const port = await askPort('Port the application listens on (empty: none)', '8080', false);
    if (port === undefined) return undefined;
    const build = await buildSuggestion(folder);
    if (build === undefined) return undefined;
    const name = await askName(path.basename(jar).replace(/(-\d[\w.-]*)?\.jar$/, ''), taken);
    if (!name) return undefined;
    const server: ServerConfig = { name, type: 'java', jar: portable(folder, jar) };
    if (port) server.port = port;
    if (build) server.beforeLaunch = [build.replace(/ war$/, ' build -x test')];
    return server;
}

async function command(_folder: vscode.WorkspaceFolder, taken: Set<string>): Promise<ServerConfig | undefined> {
    const line = await vscode.window.showInputBox({
        prompt: 'Command line, run in the workspace folder',
        placeHolder: 'mvn spring-boot:run',
        validateInput: v => (v.trim() ? undefined : 'A command is needed.'),
    });
    if (!line) return undefined;
    const port = await askPort('Port the server listens on (empty: none)', '', false);
    if (port === undefined) return undefined;
    const name = await askName(line.trim().split(/\s+/).slice(0, 2).join(' '), taken);
    if (!name) return undefined;
    const server: ServerConfig = { name, type: 'command', command: line.trim() };
    if (port) server.port = port;
    return server;
}
