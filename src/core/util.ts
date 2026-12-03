import * as cp from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';

function connects(port: number, host: string, timeout: number): Promise<boolean> {
    return new Promise(resolve => {
        const socket = net.connect({ port, host });
        const done = (ok: boolean) => {
            socket.destroy();
            resolve(ok);
        };
        socket.setTimeout(timeout, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
    });
}

/** True when something accepts connections on the port, on IPv4 or IPv6 loopback. */
export async function portOpen(port: number, timeout = 400): Promise<boolean> {
    const [v4, v6] = await Promise.all([connects(port, '127.0.0.1', timeout), connects(port, '::1', timeout)]);
    return v4 || v6;
}

/** True when the address answers with any HTTP status. */
export function httpAnswers(url: string, timeout = 1500): Promise<boolean> {
    return new Promise(resolve => {
        let settled = false;
        const done = (ok: boolean) => {
            if (!settled) {
                settled = true;
                resolve(ok);
            }
        };
        try {
            const lib = url.startsWith('https:') ? https : http;
            const req = lib.get(url, { timeout, rejectUnauthorized: false } as https.RequestOptions, res => {
                res.resume();
                done(true);
            });
            req.on('timeout', () => {
                req.destroy();
                done(false);
            });
            req.on('error', () => done(false));
        } catch {
            done(false);
        }
    });
}

export function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const port = (server.address() as net.AddressInfo).port;
            server.close(() => resolve(port));
        });
    });
}

export function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Ends a process together with everything it started. */
export function killTree(pid: number, force: boolean): void {
    if (process.platform === 'win32') {
        cp.execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
        return;
    }
    const signal = force ? 'SIGKILL' : 'SIGTERM';
    try {
        process.kill(-pid, signal);
    } catch {
        try {
            process.kill(pid, signal);
        } catch {
            // already gone
        }
    }
}

/** Same as killTree, but returns only after the request was made; for the moment the editor closes. */
export function killTreeSync(pid: number): void {
    if (process.platform === 'win32') {
        try {
            cp.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000 });
        } catch {
            // nothing more to do
        }
        return;
    }
    killTree(pid, false);
}

/** The java executable of the first usable home, or plain "java" (the PATH). */
export function findJava(homes: (string | undefined)[]): string {
    const exe = process.platform === 'win32' ? 'java.exe' : 'java';
    for (const home of homes) {
        if (!home) continue;
        const candidate = path.join(home, 'bin', exe);
        if (fs.existsSync(candidate)) return candidate;
    }
    return 'java';
}

export function safeName(name: string): string {
    return name.replace(/[^\p{L}\p{N}._-]+/gu, '_') || 'server';
}

export function xmlEscape(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
