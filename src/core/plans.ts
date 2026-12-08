import * as fs from 'fs';
import * as path from 'path';
import { contextPath, parseEnvFile, ServerConfig, splitArgs } from './config';
import { patchServerXml, prepareTomcatBase, sendShutdown, TOMCAT_JDK_OPTIONS, TomcatBase, touchContexts } from './tomcat';
import { findJava, freePort, safeName } from './util';

export type Mode = 'run' | 'debug';

export interface LaunchPlan {
    command: string;
    args: string[];
    shell: boolean;
    cwd: string;
    env: NodeJS.ProcessEnv;
    /** Shown in the console before the process starts. */
    display: string;
    port?: number;
    url?: string;
    /** True when readiness is an HTTP answer from url rather than an open port. */
    probeHttp?: boolean;
    readyPattern?: RegExp;
    startTimeoutMs: number;
    beforeLaunch: string[];
    /** Runs after beforeLaunch, right before the process is started. */
    prepare?: () => void;
    gracefulStop?: () => Promise<void>;
    redeploy?: () => void;
    /** Folder worth opening for this server (Tomcat: its CATALINA_BASE). */
    folder?: string;
}

export interface PlanContext {
    workspaceFolder: string;
    /** Where private server folders (Tomcat bases) are kept. */
    storageDir: string;
    /** JDK homes tried in order after the server's own javaHome. */
    javaHomes: (string | undefined)[];
}

const UTF8_OUTPUT = ['-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8'];

function jdwp(port: number): string {
    return `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${port}`;
}

/** Quotes an argument for a shell command line: spaces and shell characters such as | & < > ^ stay literal. */
function quote(arg: string): string {
    if (arg !== '' && !/[\s"'&|<>^()`$;*?]/.test(arg)) return arg;
    if (process.platform !== 'win32') return `'${arg.replace(/'/g, `'\\''`)}'`;
    return `"${arg.replace(/"/g, '\\"')}"`;
}

/** HTTP port written in the server.xml that will be used, when the configuration names none. */
function configuredHttpPort(home: string, confDir?: string): number | undefined {
    const own = confDir && path.join(confDir, 'server.xml');
    const file = own && fs.existsSync(own) ? own : path.join(home, 'conf', 'server.xml');
    try {
        return patchServerXml(fs.readFileSync(file, 'utf8'), { shutdownPort: 0, shutdownKey: '' }).httpPort;
    } catch {
        return undefined;
    }
}

export function detectPackageManager(dir: string): 'npm' | 'yarn' | 'pnpm' | 'bun' {
    const has = (f: string) => fs.existsSync(path.join(dir, f));
    if (has('pnpm-lock.yaml')) return 'pnpm';
    if (has('yarn.lock')) return 'yarn';
    if (has('bun.lockb') || has('bun.lock')) return 'bun';
    return 'npm';
}

/** Turns a configuration (variables already replaced) into the process to start. */
export async function buildPlan(cfg: ServerConfig, mode: Mode, ctx: PlanContext): Promise<LaunchPlan> {
    const abs = (p: string) => path.resolve(ctx.workspaceFolder, p);
    const cwd = cfg.cwd ? abs(cfg.cwd) : ctx.workspaceFolder;
    if (!fs.existsSync(cwd)) throw new Error(`Folder "${cwd}" does not exist.`);

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (cfg.envFile) {
        const file = abs(cfg.envFile);
        if (!fs.existsSync(file)) throw new Error(`envFile "${file}" does not exist.`);
        Object.assign(env, parseEnvFile(fs.readFileSync(file, 'utf8')));
    }
    Object.assign(env, cfg.env ?? {});

    const base = {
        cwd,
        env,
        port: cfg.port,
        url: cfg.url ?? (cfg.port ? `http://localhost:${cfg.port}/` : undefined),
        readyPattern: cfg.readyPattern ? new RegExp(cfg.readyPattern) : undefined,
        startTimeoutMs: (cfg.startTimeout ?? 120) * 1000,
        beforeLaunch: cfg.beforeLaunch ?? [],
    };

    switch (cfg.type) {
        case 'tomcat': {
            const home = abs(cfg.home!);
            const deployments = (cfg.deployments ?? []).map(d => ({ ...d, path: abs(d.path) }));
            const shutdownPort = cfg.shutdownPort ?? await freePort();
            const java = findJava([cfg.javaHome && abs(cfg.javaHome), ...ctx.javaHomes]);
            const baseDir = path.join(ctx.storageDir, safeName(cfg.name));
            const confDir = cfg.confDir ? abs(cfg.confDir) : undefined;
            if (!fs.existsSync(path.join(home, 'bin', 'bootstrap.jar'))) {
                throw new Error(`"${home}" is not a Tomcat folder (bin/bootstrap.jar is missing).`);
            }
            const httpPort = cfg.port ?? configuredHttpPort(home, confDir);
            let prepared: TomcatBase | undefined;
            const first = deployments.length ? contextPath(deployments[0]) : '/';
            const url = cfg.url ?? `http://localhost:${httpPort ?? 8080}${first === '/' ? '' : first}/`;

            const args = [
                `-Dcatalina.home=${home}`,
                `-Dcatalina.base=${baseDir}`,
                `-Djava.io.tmpdir=${path.join(baseDir, 'temp')}`,
                '-Djava.util.logging.manager=org.apache.juli.ClassLoaderLogManager',
                `-Djava.util.logging.config.file=${path.join(baseDir, 'conf', 'logging.properties')}`,
                '-Djava.protocol.handler.pkgs=org.apache.catalina.webresources',
                ...UTF8_OUTPUT,
                ...splitArgs(cfg.vmArgs),
            ];
            if (mode === 'debug') args.push(jdwp(cfg.debugPort ?? await freePort()));
            const classpath = ['bootstrap.jar', 'tomcat-juli.jar'].map(j => path.join(home, 'bin', j)).join(path.delimiter);
            args.push('-classpath', classpath, 'org.apache.catalina.startup.Bootstrap', 'start');

            env.CATALINA_HOME = home;
            env.CATALINA_BASE = baseDir;
            env.JDK_JAVA_OPTIONS = [env.JDK_JAVA_OPTIONS, TOMCAT_JDK_OPTIONS].filter(Boolean).join(' ');

            const plan: LaunchPlan = {
                ...base,
                command: java,
                args,
                shell: false,
                display: `Tomcat ${home} on port ${httpPort ?? '?'}`,
                port: httpPort,
                url,
                probeHttp: true,
                folder: baseDir,
            };
            // done right before the process starts, when beforeLaunch has built the deployments
            plan.prepare = () => {
                prepared = prepareTomcatBase({ home, base: baseDir, confDir, httpPort: cfg.port, shutdownPort, deployments });
            };
            plan.gracefulStop = async () => {
                if (prepared) await sendShutdown(shutdownPort, prepared.shutdownKey);
            };
            plan.redeploy = () => touchContexts((prepared?.contexts ?? []).map(c => c.file));
            return plan;
        }

        case 'npm': {
            const pkgFile = path.join(cwd, 'package.json');
            if (!fs.existsSync(pkgFile)) throw new Error(`There is no package.json in "${cwd}".`);
            const script = cfg.script ?? 'start';
            const scripts = (JSON.parse(fs.readFileSync(pkgFile, 'utf8')).scripts ?? {}) as Record<string, string>;
            if (!(script in scripts)) {
                const known = Object.keys(scripts).join(', ') || 'none';
                throw new Error(`package.json has no script "${script}" (it has: ${known}).`);
            }
            const pm = cfg.packageManager ?? detectPackageManager(cwd);
            const extra = Array.isArray(cfg.args) ? cfg.args.map(quote).join(' ') : (cfg.args ?? '');
            const command = `${pm} run ${script}` + (extra ? (pm === 'npm' ? ' -- ' : ' ') + extra : '');
            if (env.FORCE_COLOR === undefined && env.NO_COLOR === undefined) env.FORCE_COLOR = '1';
            if (mode === 'debug') env.NODE_OPTIONS = [env.NODE_OPTIONS, '--inspect=127.0.0.1:0'].filter(Boolean).join(' ');
            return { ...base, command, args: [], shell: true, display: command };
        }

        case 'java': {
            const java = findJava([cfg.javaHome && abs(cfg.javaHome), ...ctx.javaHomes]);
            const args = [...UTF8_OUTPUT, ...splitArgs(cfg.vmArgs)];
            if (mode === 'debug') args.push(jdwp(cfg.debugPort ?? await freePort()));
            if (cfg.jar) {
                const jar = path.resolve(cwd, cfg.jar);
                if (!base.beforeLaunch.length && !fs.existsSync(jar)) throw new Error(`"${jar}" does not exist. Build the application first.`);
                args.push('-jar', jar);
            } else {
                if (cfg.classpath?.length) args.push('-classpath', cfg.classpath.map(c => path.resolve(cwd, c)).join(path.delimiter));
                args.push(cfg.mainClass!);
            }
            args.push(...splitArgs(cfg.args));
            return { ...base, command: java, args, shell: false, display: [java, ...args].map(quote).join(' ') };
        }

        case 'command': {
            const command = mode === 'debug' && cfg.debugCommand ? cfg.debugCommand : cfg.command!;
            return { ...base, command, args: [], shell: true, display: command };
        }
    }
}
