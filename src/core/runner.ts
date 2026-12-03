import * as cp from 'child_process';
import { EventEmitter } from 'events';
import { LaunchPlan, Mode } from './plans';
import { httpAnswers, killTree, killTreeSync, portOpen, sleep } from './util';

export type State = 'stopped' | 'building' | 'starting' | 'running' | 'stopping' | 'failed';

export interface DebuggerInfo {
    kind: 'java' | 'node';
    port: number;
}

const MAX_BUFFER = 400_000;
const RED = '\x1b[31m';
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const RESET = '\x1b[0m';

const JAVA_DEBUG = /Listening for transport dt_socket at address: (\d+)/g;
const NODE_DEBUG = /Debugger listening on ws:\/\/[^:\s]+:(\d+)\//g;

/**
 * One server: runs its beforeLaunch commands, starts the process, decides when it is up, and stops the whole
 * process tree. Events: "state", "output" (text), "debugger" (DebuggerInfo).
 */
export class ManagedServer extends EventEmitter {
    state: State = 'stopped';
    mode: Mode = 'run';
    pid?: number;
    url?: string;
    port?: number;
    exitCode?: number | null;
    plan?: LaunchPlan;

    private child?: cp.ChildProcess;
    private buffer = '';
    private tail = '';
    private stopRequested = false;
    private ready = false;
    private debugPorts = new Set<string>();
    private run = 0;

    constructor(public readonly name: string, private readonly planner: (mode: Mode) => Promise<LaunchPlan>) {
        super();
    }

    get active(): boolean {
        return this.state !== 'stopped' && this.state !== 'failed';
    }

    /** Everything printed since the last start, for a console opened later. */
    get output(): string {
        return this.buffer;
    }

    async start(mode: Mode): Promise<void> {
        if (this.active) return;
        const run = ++this.run;
        this.mode = mode;
        this.stopRequested = false;
        this.ready = false;
        this.exitCode = undefined;
        this.pid = undefined;
        this.buffer = '';
        this.tail = '';
        this.debugPorts.clear();
        this.emit('clear');
        this.setState('starting');
        try {
            const plan = await this.planner(mode);
            this.plan = plan;
            this.url = plan.url;
            this.port = plan.port;
            if (this.cancelled(run)) return;
            if (plan.port && await portOpen(plan.port)) {
                throw new Error(`Port ${plan.port} is already in use. Stop whatever uses it, or change the port.`);
            }
            if (plan.beforeLaunch.length) this.setState('building');
            for (const command of plan.beforeLaunch) {
                if (this.cancelled(run)) return;
                this.note(`> ${command}`);
                const code = await this.step(command, plan);
                if (this.cancelled(run)) return;
                if (code !== 0) throw new Error(`"${command}" ended with exit code ${code}; the server was not started.`);
            }
            if (this.cancelled(run)) return;
            plan.prepare?.();
            this.setState('starting');
            this.note(`> ${plan.display}`);
            this.launch(plan, run);
        } catch (e) {
            if (run !== this.run) return;
            this.write(`${RED}${(e as Error).message}${RESET}\n`);
            this.setState('failed');
        }
    }

    async stop(): Promise<void> {
        if (!this.active || this.state === 'stopping') {
            if (this.state === 'stopping') await this.waitStopped(15000);
            return;
        }
        this.stopRequested = true;
        this.setState('stopping');
        const child = this.child;
        if (!child || child.pid === undefined) {
            // still planning: start() notices stopRequested
            return;
        }
        const pid = child.pid;
        const graceful = child === this.mainChild ? this.plan?.gracefulStop : undefined;
        if (graceful) {
            try {
                await graceful();
            } catch {
                // not listening yet, or gone already
            }
            if (await this.waitStopped(10000)) return;
            this.note('The server did not stop by itself; ending the process.');
            killTree(pid, true);
        } else {
            killTree(pid, false);
            if (process.platform !== 'win32' && !(await this.waitStopped(8000))) killTree(pid, true);
        }
        await this.waitStopped(10000);
    }

    async restart(mode: Mode = this.mode): Promise<void> {
        await this.stop();
        await this.start(mode);
    }

    /** For the moment the editor closes: no waiting, no events. */
    killNow(): void {
        this.stopRequested = true;
        if (this.child?.pid !== undefined && this.active) killTreeSync(this.child.pid);
    }

    /** Resolves when the server is up; rejects when it stopped or failed instead. */
    whenRunning(): Promise<void> {
        return new Promise((resolve, reject) => {
            const check = () => {
                if (this.state === 'running') {
                    this.off('state', check);
                    resolve();
                } else if (!this.active) {
                    this.off('state', check);
                    reject(new Error(`${this.name} did not start.`));
                }
            };
            this.on('state', check);
            check();
        });
    }

    private mainChild?: cp.ChildProcess;

    private cancelled(run: number): boolean {
        if (run !== this.run) return true;
        if (this.stopRequested) {
            this.setState('stopped');
            return true;
        }
        return false;
    }

    private spawn(command: string, args: string[], shell: boolean, plan: LaunchPlan): cp.ChildProcess {
        const child = cp.spawn(command, args, {
            cwd: plan.cwd,
            env: plan.env,
            shell,
            windowsHide: true,
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (text: string) => this.onOutput(text));
        child.stderr?.on('data', (text: string) => this.onOutput(text));
        return child;
    }

    private step(command: string, plan: LaunchPlan): Promise<number> {
        return new Promise(resolve => {
            const child = this.spawn(command, [], true, plan);
            this.child = child;
            child.once('error', e => {
                this.write(`${RED}${e.message}${RESET}\n`);
                resolve(-1);
            });
            child.once('close', code => {
                if (this.child === child) this.child = undefined;
                resolve(code ?? -1);
            });
        });
    }

    private launch(plan: LaunchPlan, run: number): void {
        const child = this.spawn(plan.command, plan.args, plan.shell, plan);
        this.child = child;
        this.mainChild = child;
        this.pid = child.pid;
        let finished = false;
        const finish = (code: number | null, message?: string) => {
            if (finished || run !== this.run) return;
            finished = true;
            this.child = undefined;
            this.mainChild = undefined;
            this.pid = undefined;
            this.exitCode = code;
            if (message) this.write(`${RED}${message}${RESET}\n`);
            const wanted = this.stopRequested;
            this.note(wanted ? 'Stopped.' : `Process ended with exit code ${code}.`);
            this.setState(wanted || code === 0 ? 'stopped' : 'failed');
        };
        child.once('error', e => finish(null, `Could not start: ${e.message}`));
        child.once('close', code => finish(code));
        void this.waitReady(plan, run);
    }

    private async waitReady(plan: LaunchPlan, run: number): Promise<void> {
        const deadline = Date.now() + plan.startTimeoutMs;
        const waiting = () => run === this.run && this.state === 'starting';
        if (!plan.readyPattern && !plan.port && !(plan.probeHttp && plan.url)) {
            // nothing to wait for: up as soon as the process survives its first moment
            await sleep(300);
            if (waiting()) this.becomeRunning();
            return;
        }
        while (waiting()) {
            if (plan.readyPattern) {
                if (this.ready) break;
            } else if (plan.probeHttp && plan.url ? await httpAnswers(plan.url) : await portOpen(plan.port!)) {
                break;
            }
            if (Date.now() > deadline) {
                const what = plan.readyPattern ? 'print the expected line' : `answer on port ${plan.port}`;
                this.note(`The server did not ${what} within ${Math.round(plan.startTimeoutMs / 1000)} s; it is still running.`);
                break;
            }
            await sleep(400);
        }
        if (waiting()) this.becomeRunning();
    }

    private becomeRunning(): void {
        this.write(`${GREEN}Started${this.url ? ` at ${this.url}` : ''}.${RESET}\n`);
        this.setState('running');
    }

    private onOutput(text: string): void {
        this.write(text);
        const scan = this.tail + text;
        const lastBreak = scan.lastIndexOf('\n');
        this.tail = lastBreak < 0 ? scan.slice(-2000) : scan.slice(lastBreak + 1).slice(-2000);
        if (this.plan?.readyPattern && !this.ready && this.plan.readyPattern.test(scan)) this.ready = true;
        this.findDebuggers(scan, JAVA_DEBUG, 'java');
        this.findDebuggers(scan, NODE_DEBUG, 'node');
    }

    private findDebuggers(text: string, pattern: RegExp, kind: 'java' | 'node'): void {
        pattern.lastIndex = 0;
        for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
            const key = `${kind}:${m[1]}`;
            if (this.debugPorts.has(key)) continue;
            this.debugPorts.add(key);
            const info: DebuggerInfo = { kind, port: Number(m[1]) };
            this.emit('debugger', info);
        }
    }

    private note(text: string): void {
        this.write(`${DIM}${text}${RESET}\n`);
    }

    private write(text: string): void {
        this.buffer += text;
        if (this.buffer.length > MAX_BUFFER) this.buffer = this.buffer.slice(-MAX_BUFFER / 2);
        this.emit('output', text);
    }

    private setState(state: State): void {
        if (this.state === state) return;
        this.state = state;
        this.emit('state', state);
    }

    private waitStopped(ms: number): Promise<boolean> {
        return new Promise(resolve => {
            if (!this.active) {
                resolve(true);
                return;
            }
            const done = (ok: boolean) => {
                clearTimeout(timer);
                this.off('state', check);
                resolve(ok);
            };
            const check = () => {
                if (!this.active) done(true);
            };
            const timer = setTimeout(() => done(false), ms);
            this.on('state', check);
        });
    }
}
