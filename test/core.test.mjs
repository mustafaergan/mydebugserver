// Tests of the editor-independent core: node --test test/core.test.mjs   (after "npm run compile")
// The Tomcat tests run only when TOMCAT_HOME (and optionally TEST_JAVA_HOME) point at real installations.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';

const require = createRequire(import.meta.url);
const config = require('../out/core/config.js');
const tomcat = require('../out/core/tomcat.js');
const { buildPlan } = require('../out/core/plans.js');
const { ManagedServer } = require('../out/core/runner.js');
const { freePort, portOpen, sleep } = require('../out/core/util.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mydebug-server-'));
const servers = [];
after(async () => {
    for (const s of servers) await s.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
});

function get(url) {
    return new Promise((resolve, reject) => {
        http.get(url, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', d => (body += d));
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
}

function make(cfg, extra = {}) {
    const ctx = { workspaceFolder: tmp, storageDir: path.join(tmp, 'storage'), javaHomes: [process.env.TEST_JAVA_HOME, process.env.JAVA_HOME], ...extra };
    const server = new ManagedServer(cfg.name, mode => buildPlan(config.resolveConfig(cfg, ctx.workspaceFolder), mode, ctx));
    servers.push(server);
    return server;
}

async function until(fn, ms = 20000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await fn()) return true;
        await sleep(200);
    }
    return false;
}

const LISTENER = `
const http = require('http');
const port = Number(process.argv[2]);
http.createServer((q, r) => r.end('hello ' + (process.env.GREETING || ''))).listen(port, '127.0.0.1', () => console.log('listening on ' + port));
`;
fs.writeFileSync(path.join(tmp, 'listener.js'), LISTENER);

test('jsonc: comments and trailing commas', () => {
    const v = config.parseJsonc('{ // one\n "a": "x // not a comment", /* two */ "b": [1, 2,], }');
    assert.deepEqual(v, { a: 'x // not a comment', b: [1, 2] });
});

test('loadConfig keeps good servers and reports bad ones', () => {
    const { config: c, errors } = config.loadConfig(JSON.stringify({
        servers: [
            { name: 'web', type: 'npm', script: 'dev', dependsOn: ['api', 'ghost'] },
            { name: 'api', type: 'tomcat', home: 'x' },
            { name: 'api', type: 'command', command: 'x' },
            { name: 'bad', type: 'jetty' },
            { name: 'noHome', type: 'tomcat' },
            { name: 'port', type: 'command', command: 'x', port: 70000 },
        ],
        groups: [{ name: 'all', servers: ['web', 'api', 'ghost'] }],
    }));
    assert.deepEqual(c.servers.map(s => s.name), ['web', 'api']);
    assert.deepEqual(c.servers[0].dependsOn, ['api']);
    assert.deepEqual(c.groups[0].servers, ['web', 'api']);
    assert.equal(errors.length, 6);
    assert.match(config.loadConfig('{ nope').errors[0], /Not valid JSON/);
});

test('variables, context paths, arguments, env files', () => {
    const r = config.resolveConfig(
        { name: 'a', type: 'command', port: 3000, command: 'run ${port} ${env:X} ${unknown}', cwd: '${workspaceFolder}/web', env: { P: '${port}' } },
        '/ws', { X: 'yes' });
    assert.equal(r.command, 'run 3000 yes ${unknown}');
    assert.equal(r.cwd, '/ws/web');
    assert.equal(r.env.P, '3000');
    assert.equal(config.contextPath({ path: '/x/shop.war' }), '/shop');
    assert.equal(config.contextPath({ path: '/x/shop', context: '/' }), '/');
    assert.equal(config.contextPath({ path: '/x/shop', context: 'a/b/' }), '/a/b');
    assert.deepEqual(config.splitArgs('-Xmx1g "-Da=b c" \'-Dd=e f\'  -x'), ['-Xmx1g', '-Da=b c', '-Dd=e f', '-x']);
    assert.deepEqual(config.parseEnvFile('# c\nA=1\nexport B="two words"\n\nC = x=y\n'), { A: '1', B: 'two words', C: 'x=y' });
});

test('server.xml: only the live HTTP connector and the shutdown port change', () => {
    const xml = `<?xml version="1.0"?>
<Server port="8005" shutdown="SHUTDOWN">
  <!-- <Connector port="1111" protocol="HTTP/1.1" /> -->
  <Service name="Catalina">
    <Connector port="8080" protocol="HTTP/1.1"
               connectionTimeout="20000" redirectPort="8443" />
    <Connector protocol="AJP/1.3" port="8009" />
    <Connector port="8443" protocol="org.apache.coyote.http11.Http11NioProtocol" SSLEnabled="true" />
  </Service>
</Server>`;
    const out = tomcat.patchServerXml(xml, { httpPort: 9090, shutdownPort: 9005, shutdownKey: 'k&y' });
    assert.equal(out.httpPort, 9090);
    assert.match(out.xml, /<Server port="9005" shutdown="k&amp;y">/);
    assert.match(out.xml, /<Connector port="9090" protocol="HTTP\/1.1"/);
    assert.match(out.xml, /<!-- <Connector port="1111"/);
    assert.match(out.xml, /port="8009"/);
    assert.match(out.xml, /<Connector port="8443"/);
    assert.equal(tomcat.patchServerXml(xml, { shutdownPort: 1, shutdownKey: 'x' }).httpPort, 8080);
    assert.equal(tomcat.contextFileName('/'), 'ROOT.xml');
    assert.equal(tomcat.contextFileName('/a/b'), 'a#b.xml');
});

test('context descriptor keeps the application\'s own context.xml', () => {
    const app = path.join(tmp, 'ctxapp');
    fs.mkdirSync(path.join(app, 'META-INF'), { recursive: true });
    fs.writeFileSync(path.join(app, 'META-INF', 'context.xml'), '<Context antiResourceLocking="false">\n  <Resource name="jdbc/x"/>\n</Context>');
    const xml = tomcat.contextXml({ path: app });
    assert.match(xml, /<Context reloadable="true" docBase="[^"]*ctxapp" antiResourceLocking="false">/);
    assert.match(xml, /<Resource name="jdbc\/x"\/>/);
    assert.match(tomcat.contextXml({ path: path.join(tmp, 'x.war') }), /reloadable="false"/);
});

test('command server: starts, is up when the port answers, stops with its whole process tree', async () => {
    const port = await freePort();
    const s = make({ name: 'cmd', type: 'command', command: `node listener.js ${port}`, port, env: { GREETING: 'there' } });
    const states = [];
    s.on('state', st => states.push(st));
    await s.start('run');
    await s.whenRunning();
    assert.equal((await get(`http://127.0.0.1:${port}/`)).body, 'hello there');
    assert.equal(s.url, `http://localhost:${port}/`);
    assert.match(s.output, /listening on/);
    await s.stop();
    assert.equal(s.state, 'stopped');
    assert.ok(await until(async () => !(await portOpen(port))), 'the port is free again');
    assert.deepEqual(states, ['starting', 'running', 'stopping', 'stopped']);
});

test('a taken port refuses the start', async () => {
    const port = await freePort();
    const blocker = http.createServer().listen(port, '127.0.0.1');
    const s = make({ name: 'busy', type: 'command', command: `node listener.js ${port}`, port });
    await s.start('run');
    blocker.close();
    assert.equal(s.state, 'failed');
    assert.match(s.output, /already in use/);
});

test('beforeLaunch runs first; a failing step cancels the start', async () => {
    const port = await freePort();
    const ok = make({
        name: 'built', type: 'command', port, command: `node listener.js ${port}`,
        beforeLaunch: ['node -e "require(\'fs\').writeFileSync(\'built.txt\',\'1\')"'], readyPattern: 'listening on \\d+',
    });
    await ok.start('run');
    await ok.whenRunning();
    assert.ok(fs.existsSync(path.join(tmp, 'built.txt')));
    await ok.stop();

    const bad = make({ name: 'broken', type: 'command', command: 'node listener.js 1', beforeLaunch: ['node -e "process.exit(3)"'] });
    await bad.start('run');
    assert.equal(bad.state, 'failed');
    assert.match(bad.output, /exit code 3/);
});

test('a process that dies is reported as failed, one that ends cleanly as stopped', async () => {
    const dies = make({ name: 'dies', type: 'command', command: 'node -e "setTimeout(()=>process.exit(2),600)"' });
    await dies.start('run');
    assert.ok(await until(() => dies.state === 'failed'));
    assert.equal(dies.exitCode, 2);
    const ends = make({ name: 'ends', type: 'command', command: 'node -e "setTimeout(()=>{},600)"' });
    await ends.start('run');
    assert.ok(await until(() => ends.state === 'stopped'));
});

test('npm server: runs the script, passes arguments, Debug exposes the inspector', async () => {
    const dir = path.join(tmp, 'web');
    fs.mkdirSync(dir);
    fs.copyFileSync(path.join(tmp, 'listener.js'), path.join(dir, 'listener.js'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'web', scripts: { dev: 'node listener.js' } }));
    const port = await freePort();
    const s = make({ name: 'web', type: 'npm', cwd: 'web', script: 'dev', args: String(port), port });
    const debuggers = [];
    s.on('debugger', d => debuggers.push(d));
    await s.start('debug');
    await s.whenRunning();
    assert.equal((await get(`http://127.0.0.1:${port}/`)).status, 200);
    assert.ok(await until(() => debuggers.length >= 2), 'npm itself and the script both announce an inspector');
    assert.ok(debuggers.every(d => d.kind === 'node' && d.port > 0));
    await s.stop();
    assert.ok(await until(async () => !(await portOpen(port))), 'the script behind npm is gone too');

    const missing = make({ name: 'missing', type: 'npm', cwd: 'web', script: 'nope' });
    await missing.start('run');
    assert.equal(missing.state, 'failed');
    assert.match(missing.output, /no script "nope" \(it has: dev\)/);
});

test('stop during beforeLaunch cancels the start', async () => {
    const s = make({ name: 'slow', type: 'command', command: 'node listener.js 1', beforeLaunch: ['node -e "setTimeout(()=>{},20000)"'] });
    await Promise.all([s.start('run'), (async () => {
        await until(() => s.state === 'building');
        await s.stop();
    })()]);
    assert.equal(s.state, 'stopped');
});

const TOMCAT = process.env.TOMCAT_HOME;
test('Tomcat: private base, deployment, redeploy, debug port, clean shutdown', { skip: !TOMCAT && 'TOMCAT_HOME is not set' }, async () => {
    const app = path.join(tmp, 'shop');
    fs.mkdirSync(path.join(app, 'WEB-INF'), { recursive: true });
    fs.writeFileSync(path.join(app, 'index.html'), 'shop v1 ğüş');
    const before = fs.readFileSync(path.join(TOMCAT, 'conf', 'server.xml'), 'utf8');
    const port = await freePort();
    const s = make({ name: 'Tomcat 10', type: 'tomcat', home: TOMCAT, port, vmArgs: '-Xmx256m -Ddemo=1', deployments: [{ path: 'shop' }, { path: 'shop', context: '/' }] });
    const debuggers = [];
    s.on('debugger', d => debuggers.push(d));
    await s.start('debug');
    await s.whenRunning();
    assert.equal(s.url, `http://localhost:${port}/shop/`);
    assert.equal((await get(`http://127.0.0.1:${port}/shop/index.html`)).body, 'shop v1 ğüş');
    assert.equal((await get(`http://127.0.0.1:${port}/index.html`)).status, 200);
    assert.equal(debuggers.length, 1);
    assert.equal(debuggers[0].kind, 'java');
    assert.ok(await portOpen(debuggers[0].port), 'the debug port listens');

    const base = s.plan.folder;
    assert.ok(fs.existsSync(path.join(base, 'conf', 'Catalina', 'localhost', 'shop.xml')));
    assert.ok(fs.existsSync(path.join(base, 'conf', 'Catalina', 'localhost', 'ROOT.xml')));
    assert.equal(fs.readFileSync(path.join(TOMCAT, 'conf', 'server.xml'), 'utf8'), before, 'the Tomcat folder is untouched');

    const mark = s.output.length;
    await sleep(1500); // descriptor times have a coarse resolution
    s.plan.redeploy();
    assert.ok(await until(() => /Undeploying context \[\/shop\]|Reloading context|Deploying deployment descriptor/i.test(s.output.slice(mark)), 30000),
        'Tomcat notices the touched descriptor');
    assert.ok(await until(async () => (await get(`http://127.0.0.1:${port}/shop/index.html`).catch(() => ({}))).status === 200));

    const pid = s.pid;
    await s.stop();
    assert.equal(s.state, 'stopped');
    assert.doesNotMatch(s.output.slice(-600), /did not stop by itself/);
    assert.ok(await until(async () => !(await portOpen(port))));
    assert.ok(pid > 0);

    const wrong = make({ name: 'wrong', type: 'tomcat', home: tmp });
    await wrong.start('run');
    assert.match(wrong.output, /not a Tomcat folder/);
    const noApp = make({ name: 'noApp', type: 'tomcat', home: TOMCAT, port, deployments: [{ path: 'nothing-here.war' }] });
    await noApp.start('run');
    assert.match(noApp.output, /does not exist/);
});
