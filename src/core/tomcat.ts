import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { contextPath, Deployment } from './config';
import { xmlEscape } from './util';

/** Module flags catalina.bat passes on Java 9+. JDK_JAVA_OPTIONS is ignored by Java 8, so it is safe everywhere. */
export const TOMCAT_JDK_OPTIONS = [
    '--add-opens=java.base/java.lang=ALL-UNNAMED',
    '--add-opens=java.base/java.lang.reflect=ALL-UNNAMED',
    '--add-opens=java.base/java.io=ALL-UNNAMED',
    '--add-opens=java.base/java.util=ALL-UNNAMED',
    '--add-opens=java.base/java.util.concurrent=ALL-UNNAMED',
    '--add-opens=java.rmi/sun.rmi.transport=ALL-UNNAMED',
].join(' ');

/** Runs fn on the parts of an XML text that are not inside comments. */
function outsideComments(xml: string, fn: (part: string) => string): string {
    return xml.split(/(<!--[\s\S]*?-->)/).map((part, i) => (i % 2 ? part : fn(part))).join('');
}

function setAttr(tag: string, name: string, value: string): string {
    const re = new RegExp(`(\\s${name}\\s*=\\s*)("[^"]*"|'[^']*')`);
    if (re.test(tag)) return tag.replace(re, (_m, head: string) => `${head}"${xmlEscape(value)}"`);
    return tag.replace(/^(<[\w:.-]+)/, (_m, head: string) => `${head} ${name}="${xmlEscape(value)}"`);
}

function getAttr(tag: string, name: string): string | undefined {
    const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
    return m ? (m[1] ?? m[2]) : undefined;
}

export interface ServerXmlPorts {
    httpPort?: number;
    shutdownPort: number;
    shutdownKey: string;
}

export interface PatchedServerXml {
    xml: string;
    /** Port of the HTTP connector after patching, when one was found. */
    httpPort?: number;
}

/** Sets the shutdown port and key and the port of the first plain HTTP connector; everything else stays. */
export function patchServerXml(xml: string, ports: ServerXmlPorts): PatchedServerXml {
    let httpPort: number | undefined;
    let serverDone = false;
    let connectorDone = false;
    const patched = outsideComments(xml, part => part
        .replace(/<Server\b[^>]*>/, tag => {
            if (serverDone) return tag;
            serverDone = true;
            return setAttr(setAttr(tag, 'port', String(ports.shutdownPort)), 'shutdown', ports.shutdownKey);
        })
        .replace(/<Connector\b[^>]*>/g, tag => {
            if (connectorDone) return tag;
            const protocol = getAttr(tag, 'protocol') ?? 'HTTP/1.1';
            const plainHttp = /^HTTP\/|Http11/i.test(protocol) && getAttr(tag, 'SSLEnabled') !== 'true';
            if (!plainHttp) return tag;
            connectorDone = true;
            if (ports.httpPort !== undefined) {
                httpPort = ports.httpPort;
                return setAttr(tag, 'port', String(ports.httpPort));
            }
            const current = Number(getAttr(tag, 'port'));
            if (Number.isInteger(current)) httpPort = current;
            return tag;
        }));
    return { xml: patched, httpPort };
}

/** File name of a context descriptor in conf/Catalina/localhost: "/" is ROOT, "/a/b" is a#b. */
export function contextFileName(context: string): string {
    const trimmed = context.replace(/^\/+|\/+$/g, '');
    return (trimmed === '' ? 'ROOT' : trimmed.replace(/\//g, '#')) + '.xml';
}

/** Context descriptor pointing at the deployment; keeps what the application's own META-INF/context.xml says. */
export function contextXml(d: Deployment): string {
    const docBase = path.resolve(d.path);
    let isDir = false;
    try {
        isDir = fs.statSync(docBase).isDirectory();
    } catch {
        // reported by the caller
    }
    const reloadable = d.reloadable ?? isDir;
    const own = path.join(docBase, 'META-INF', 'context.xml');
    if (isDir && fs.existsSync(own)) {
        const text = fs.readFileSync(own, 'utf8');
        let done = false;
        const merged = outsideComments(text, part => part.replace(/<Context\b[^>]*>/, tag => {
            if (done) return tag;
            done = true;
            let t = setAttr(tag, 'docBase', docBase);
            if (getAttr(tag, 'reloadable') === undefined) t = setAttr(t, 'reloadable', String(reloadable));
            return t;
        }));
        if (done) return merged;
    }
    return `<?xml version="1.0" encoding="UTF-8"?>\n<Context docBase="${xmlEscape(docBase)}" reloadable="${reloadable}"/>\n`;
}

export interface TomcatBaseOptions {
    home: string;
    base: string;
    confDir?: string;
    httpPort?: number;
    shutdownPort: number;
    deployments: Deployment[];
}

export interface TomcatBase {
    base: string;
    httpPort?: number;
    shutdownKey: string;
    contexts: { context: string; file: string }[];
}

function copyDir(from: string, to: string): void {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        const src = path.join(from, entry.name);
        const dst = path.join(to, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== 'Catalina') copyDir(src, dst);
        } else if (entry.isFile()) {
            fs.copyFileSync(src, dst);
        }
    }
}

/**
 * Builds a private CATALINA_BASE: Tomcat's conf files (then the user's, on top), a server.xml with our ports,
 * and one context descriptor per deployment. The Tomcat folder itself is never written to.
 */
export function prepareTomcatBase(o: TomcatBaseOptions): TomcatBase {
    if (!fs.existsSync(path.join(o.home, 'bin', 'bootstrap.jar'))) {
        throw new Error(`"${o.home}" is not a Tomcat folder (bin/bootstrap.jar is missing).`);
    }
    for (const d of o.deployments) {
        if (!fs.existsSync(d.path)) throw new Error(`Deployment "${d.path}" does not exist. Build the application first.`);
    }
    for (const dir of ['conf', 'logs', 'temp', 'work', 'webapps']) fs.mkdirSync(path.join(o.base, dir), { recursive: true });

    const conf = path.join(o.base, 'conf');
    copyDir(path.join(o.home, 'conf'), conf);
    if (o.confDir) {
        if (!fs.existsSync(o.confDir)) throw new Error(`confDir "${o.confDir}" does not exist.`);
        copyDir(o.confDir, conf);
    }

    const shutdownKey = randomBytes(12).toString('hex');
    const serverXml = path.join(conf, 'server.xml');
    const patched = patchServerXml(fs.readFileSync(serverXml, 'utf8'),
        { httpPort: o.httpPort, shutdownPort: o.shutdownPort, shutdownKey });
    fs.writeFileSync(serverXml, patched.xml);

    const contextDir = path.join(conf, 'Catalina', 'localhost');
    fs.rmSync(contextDir, { recursive: true, force: true });
    fs.mkdirSync(contextDir, { recursive: true });
    const contexts: { context: string; file: string }[] = [];
    const used = new Set<string>();
    for (const d of o.deployments) {
        const context = contextPath(d);
        if (used.has(context)) throw new Error(`Two deployments use the context path "${context}".`);
        used.add(context);
        const file = path.join(contextDir, contextFileName(context));
        fs.writeFileSync(file, contextXml(d));
        contexts.push({ context, file });
    }
    return { base: o.base, httpPort: patched.httpPort, shutdownKey, contexts };
}

/** Asks Tomcat to stop the way shutdown.bat does: the key, sent to the shutdown port. */
export function sendShutdown(port: number, key: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ port, host: '127.0.0.1' }, () => socket.end(key));
        socket.setTimeout(3000, () => socket.destroy(new Error('timeout')));
        socket.once('close', () => resolve());
        socket.once('error', reject);
    });
}

/** Makes Tomcat redeploy by touching the context descriptors; autoDeploy picks the change up within seconds. */
export function touchContexts(files: string[]): void {
    const now = new Date();
    for (const f of files) {
        try {
            fs.utimesSync(f, now, now);
        } catch {
            // the descriptor is gone; the next start writes it again
        }
    }
}
