import * as os from 'os';
import * as path from 'path';

export const CONFIG_FILE = 'mydebug-servers.json';

export type ServerType = 'tomcat' | 'npm' | 'java' | 'command';
export const SERVER_TYPES: ServerType[] = ['tomcat', 'npm', 'java', 'command'];

export interface Deployment {
    /** A .war file or an exploded web application folder. */
    path: string;
    /** Context path, "/" for the root application. Default: the file or folder name. */
    context?: string;
    /** Tomcat reloads the application when its classes change. Default true for folders. */
    reloadable?: boolean;
}

export interface ServerConfig {
    name: string;
    type: ServerType;

    cwd?: string;
    env?: Record<string, string>;
    envFile?: string;
    /** Port the server listens on; used to tell when it is up and to refuse a start when it is taken. */
    port?: number;
    /** Address opened in the browser. Default for Tomcat: the first deployment. */
    url?: string;
    /** Regular expression; the server counts as started when a line of its output matches. */
    readyPattern?: string;
    openBrowser?: boolean;
    /** Shell commands run one after another before every start. A failing one cancels the start. */
    beforeLaunch?: string[];
    /** Servers started (and waited for) before this one. */
    dependsOn?: string[];
    /** Seconds to wait for the port or the pattern. Default 120. */
    startTimeout?: number;

    // tomcat, java
    javaHome?: string;
    vmArgs?: string | string[];
    debugPort?: number;

    // tomcat
    home?: string;
    /** Folder whose files replace Tomcat's own conf files (server.xml, context.xml, ...). */
    confDir?: string;
    shutdownPort?: number;
    deployments?: Deployment[];

    // npm
    script?: string;
    packageManager?: 'npm' | 'yarn' | 'pnpm' | 'bun';

    // npm, java
    args?: string | string[];

    // java
    jar?: string;
    mainClass?: string;
    classpath?: string[];

    // command
    command?: string;
    /** Used instead of "command" when the server is started with Debug. */
    debugCommand?: string;
}

export interface GroupConfig {
    name: string;
    servers: string[];
}

export interface ConfigFile {
    servers: ServerConfig[];
    groups?: GroupConfig[];
}

/** JSON with comments and trailing commas, so a hand-edited file does not break the view. */
export function parseJsonc(text: string): unknown {
    let out = '';
    let i = 0;
    const n = text.length;
    while (i < n) {
        const c = text[i];
        if (c === '"') {
            const start = i++;
            while (i < n && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
            out += text.slice(start, ++i);
        } else if (c === '/' && text[i + 1] === '/') {
            while (i < n && text[i] !== '\n') i++;
        } else if (c === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end < 0 ? n : end + 2;
        } else {
            out += c;
            i++;
        }
    }
    // trailing commas (outside strings)
    let cleaned = '';
    for (i = 0; i < out.length; i++) {
        const c = out[i];
        if (c === '"') {
            const start = i++;
            while (i < out.length && out[i] !== '"') i += out[i] === '\\' ? 2 : 1;
            cleaned += out.slice(start, i + 1);
        } else if (c === ',') {
            let j = i + 1;
            while (j < out.length && /\s/.test(out[j])) j++;
            if (out[j] !== '}' && out[j] !== ']') cleaned += c;
        } else {
            cleaned += c;
        }
    }
    return JSON.parse(cleaned.replace(/^﻿/, ''));
}

export interface LoadResult {
    config: ConfigFile;
    errors: string[];
}

/** Parses and checks a configuration file. Servers with errors are dropped, the rest stay usable. */
export function loadConfig(text: string): LoadResult {
    const errors: string[] = [];
    let raw: unknown;
    try {
        raw = parseJsonc(text);
    } catch (e) {
        return { config: { servers: [] }, errors: [`Not valid JSON: ${(e as Error).message}`] };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { config: { servers: [] }, errors: ['The file must contain an object with a "servers" list.'] };
    }
    const file = raw as Record<string, unknown>;
    const servers: ServerConfig[] = [];
    const seen = new Set<string>();
    const list = Array.isArray(file.servers) ? file.servers : [];
    if (file.servers !== undefined && !Array.isArray(file.servers)) errors.push('"servers" must be a list.');

    list.forEach((item, index) => {
        const problem = checkServer(item, seen);
        if (problem) {
            const label = item && typeof item === 'object' && typeof (item as ServerConfig).name === 'string'
                ? `"${(item as ServerConfig).name}"` : `#${index + 1}`;
            errors.push(`Server ${label}: ${problem}`);
            return;
        }
        const server = item as ServerConfig;
        seen.add(server.name);
        servers.push(server);
    });

    const groups: GroupConfig[] = [];
    if (Array.isArray(file.groups)) {
        for (const g of file.groups as GroupConfig[]) {
            if (!g || typeof g.name !== 'string' || !Array.isArray(g.servers)) {
                errors.push('A group needs a "name" and a "servers" list.');
                continue;
            }
            const unknown = g.servers.filter(s => !seen.has(s));
            if (unknown.length) errors.push(`Group "${g.name}": unknown server ${unknown.map(s => `"${s}"`).join(', ')}.`);
            groups.push({ name: g.name, servers: g.servers.filter(s => seen.has(s)) });
        }
    }
    for (const s of servers) {
        const unknown = (s.dependsOn ?? []).filter(d => !seen.has(d) || d === s.name);
        if (unknown.length) {
            errors.push(`Server "${s.name}": dependsOn names unknown server ${unknown.map(d => `"${d}"`).join(', ')}.`);
            s.dependsOn = (s.dependsOn ?? []).filter(d => seen.has(d) && d !== s.name);
        }
    }
    return { config: { servers, groups }, errors };
}

function checkServer(item: unknown, seen: Set<string>): string | undefined {
    if (!item || typeof item !== 'object') return 'must be an object.';
    const s = item as ServerConfig;
    if (typeof s.name !== 'string' || !s.name.trim()) return '"name" is missing.';
    if (seen.has(s.name)) return 'the name is used twice.';
    if (!SERVER_TYPES.includes(s.type)) return `"type" must be one of ${SERVER_TYPES.join(', ')}.`;
    if (s.port !== undefined && !validPort(s.port)) return '"port" must be a number between 1 and 65535.';
    if (s.debugPort !== undefined && !validPort(s.debugPort)) return '"debugPort" must be a number between 1 and 65535.';
    if (s.beforeLaunch !== undefined && !isStringList(s.beforeLaunch)) return '"beforeLaunch" must be a list of commands.';
    if (s.dependsOn !== undefined && !isStringList(s.dependsOn)) return '"dependsOn" must be a list of server names.';
    if (s.env !== undefined && (typeof s.env !== 'object' || Array.isArray(s.env))) return '"env" must be an object.';
    if (s.readyPattern !== undefined) {
        try {
            new RegExp(s.readyPattern);
        } catch {
            return '"readyPattern" is not a valid regular expression.';
        }
    }
    switch (s.type) {
        case 'tomcat':
            if (typeof s.home !== 'string' || !s.home) return '"home" (the Tomcat folder) is missing.';
            if (s.deployments !== undefined) {
                if (!Array.isArray(s.deployments)) return '"deployments" must be a list.';
                for (const d of s.deployments) {
                    if (!d || typeof d.path !== 'string' || !d.path) return 'every deployment needs a "path".';
                    if (d.context !== undefined && typeof d.context !== 'string') return 'a deployment "context" must be text.';
                }
            }
            break;
        case 'npm':
            break;
        case 'java':
            if (!s.jar && !s.mainClass) return 'needs a "jar" or a "mainClass".';
            break;
        case 'command':
            if (typeof s.command !== 'string' || !s.command.trim()) return '"command" is missing.';
            break;
    }
    return undefined;
}

function validPort(p: unknown): boolean {
    return typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535;
}

function isStringList(v: unknown): boolean {
    return Array.isArray(v) && v.every(x => typeof x === 'string');
}

/** Replaces ${workspaceFolder}, ${userHome}, ${name}, ${port}, ${debugPort} and ${env:NAME} in every string. */
export function resolveConfig(cfg: ServerConfig, workspaceFolder: string, env: NodeJS.ProcessEnv = process.env): ServerConfig {
    const vars: Record<string, string> = {
        workspaceFolder,
        userHome: os.homedir(),
        name: cfg.name,
        port: cfg.port !== undefined ? String(cfg.port) : '',
        debugPort: cfg.debugPort !== undefined ? String(cfg.debugPort) : '',
    };
    const text = (s: string): string => s.replace(/\$\{([^}]+)\}/g, (whole, key: string) => {
        if (key.startsWith('env:')) return env[key.slice(4)] ?? '';
        return key in vars ? vars[key] : whole;
    });
    const walk = (v: unknown): unknown => {
        if (typeof v === 'string') return text(v);
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === 'object') {
            const o: Record<string, unknown> = {};
            for (const [k, x] of Object.entries(v)) o[k] = walk(x);
            return o;
        }
        return v;
    };
    return walk(cfg) as ServerConfig;
}

/** Context path of a deployment, always starting with "/" ("/" alone is the root application). */
export function contextPath(d: Deployment): string {
    let ctx = d.context;
    if (ctx === undefined) ctx = path.basename(d.path).replace(/\.war$/i, '');
    ctx = ctx.trim().replace(/^\/+|\/+$/g, '');
    return ctx === '' || ctx === 'ROOT' ? '/' : '/' + ctx;
}

/** Splits a command line the way a shell would, keeping quoted parts together. */
export function splitArgs(value: string | string[] | undefined): string[] {
    if (!value) return [];
    if (Array.isArray(value)) return value.filter(v => v !== '');
    const out: string[] = [];
    let cur = '';
    let quote = '';
    let has = false;
    for (const c of value) {
        if (quote) {
            if (c === quote) quote = '';
            else cur += c;
        } else if (c === '"' || c === "'") {
            quote = c;
            has = true;
        } else if (/\s/.test(c)) {
            if (has || cur) out.push(cur);
            cur = '';
            has = false;
        } else {
            cur += c;
        }
    }
    if (has || cur) out.push(cur);
    return out;
}

/** KEY=VALUE lines; # starts a comment, quotes around the value are dropped. */
export function parseEnvFile(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
        if (!m) continue;
        let value = m[2].trim();
        if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
            value = value.slice(1, -1);
        }
        out[m[1]] = value;
    }
    return out;
}
