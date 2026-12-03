// Runs inside a real VS Code extension host:
//   Code.exe --extensionDevelopmentPath=<repo> --extensionTestsPath=<repo>/test/vscode/run.js <demo folder>
// The demo folder needs the servers Backend (tomcat, 8181), Frontend (npm, 5173, dependsOn Backend), Broken.
// Results go to the file named by MYDEBUG_TEST_OUT.
const vscode = require('vscode');
const fs = require('fs');
const http = require('http');

const lines = [];
const log = (ok, text) => lines.push(`${ok ? 'PASS' : 'FAIL'}  ${text}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = url => new Promise(resolve => {
    http.get(url, res => { let b = ''; res.on('data', d => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b })); })
        .on('error', () => resolve({ status: 0, body: '' }));
});
async function until(fn, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn()) return true; await sleep(250); }
    return false;
}

exports.run = async function () {
    let failed = false;
    const check = (ok, text) => { log(!!ok, text); if (!ok) failed = true; };
    try {
        const ext = vscode.extensions.getExtension('optona.mydebug-server');
        const api = await ext.activate();
        const state = id => api.servers().find(s => s.id === id)?.state;
        const node = id => ({ kind: 'server', id });
        await until(() => api.servers().length === 3, 5000);
        check(api.servers().length === 3, `configuration loaded: ${api.servers().map(s => s.id).join(', ')}`);

        const all = await vscode.commands.getCommands(true);
        const ours = all.filter(c => c.startsWith('mydebugServer.'));
        check(ours.length >= 16, `${ours.length} commands registered`);

        // the form opens in an editor tab, once per folder
        const webviews = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(t => t.input instanceof vscode.TabInputWebview);
        await vscode.commands.executeCommand('mydebugServer.editConfig', node('Backend'));
        await vscode.commands.executeCommand('mydebugServer.editConfig');
        check(await until(() => webviews().length === 1, 5000), `Edit Configurations opened the form: ${webviews().map(t => t.label).join(', ')}`);
        await vscode.commands.executeCommand('mydebugServer.openConfigFile', node('Backend'));
        check(vscode.window.activeTextEditor?.document.fileName.endsWith('mydebug-servers.json'), 'Open Configuration File opened the JSON');

        // Frontend depends on Backend: starting it brings Tomcat up first
        void vscode.commands.executeCommand('mydebugServer.start', node('Frontend'));
        check(await until(() => state('Backend') === 'running', 60000), 'Backend (Tomcat) running through dependsOn');
        check(await until(() => state('Frontend') === 'running', 30000), 'Frontend (npm) running after it');
        check((await get('http://127.0.0.1:8181/shop/index.html')).body.includes('shop'), 'Tomcat serves the deployment');
        check((await get('http://127.0.0.1:5173/')).body === 'web ok', 'npm script answers');
        const names = vscode.window.terminals.map(t => t.name);
        check(names.includes('Backend') && names.includes('Frontend'), `consoles opened: ${names.join(', ')}`);

        await vscode.commands.executeCommand('mydebugServer.restart', node('Frontend'));
        check(await until(() => state('Frontend') === 'running', 30000), 'Frontend restarted');

        void vscode.commands.executeCommand('mydebugServer.start', node('Broken'));
        check(await until(() => state('Broken') === 'failed', 15000), 'Broken reported as failed');

        await vscode.commands.executeCommand('mydebugServer.stop', node('Frontend'));
        check(state('Frontend') === 'stopped', 'Frontend stopped');
        check((await get('http://127.0.0.1:5173/')).status === 0, 'its port is free');

        // Debug: npm through the built-in Node debugger
        const sessions = [];
        const sub = vscode.debug.onDidStartDebugSession(s => sessions.push(`${s.type}:${s.name}`));
        void vscode.commands.executeCommand('mydebugServer.debug', node('Frontend'));
        check(await until(() => state('Frontend') === 'running', 30000), 'Frontend running in debug mode');
        check(await until(() => sessions.some(s => s.includes('Frontend')), 20000), `Node debugger attached: ${sessions.join(' | ')}`);
        check((await get('http://127.0.0.1:5173/')).body === 'web ok', 'still answers while debugged');
        await vscode.commands.executeCommand('mydebugServer.stop', node('Frontend'));

        // Debug: Tomcat through Debugger for Java (needs the Java extensions in this profile)
        await vscode.commands.executeCommand('mydebugServer.stop', node('Backend'));
        check(state('Backend') === 'stopped', 'Backend stopped cleanly');
        if (vscode.extensions.getExtension('vscjava.vscode-java-debug')) {
            sessions.length = 0;
            void vscode.commands.executeCommand('mydebugServer.debug', node('Backend'));
            check(await until(() => state('Backend') === 'running', 60000), 'Backend running in debug mode');
            const attached = await until(() => sessions.some(s => s.startsWith('java:')), 120000);
            log(attached, `Java debugger attached: ${sessions.join(' | ') || 'no session within 120 s'}`);
        } else {
            lines.push('SKIP  Java debugger: Debugger for Java is not installed in this profile');
        }
        sub.dispose();

        await vscode.commands.executeCommand('mydebugServer.stopAll');
        check(await until(() => api.servers().every(s => s.state === 'stopped' || s.state === 'failed'), 30000), 'Stop All stopped everything');
        check((await get('http://127.0.0.1:8181/')).status === 0, 'Tomcat port is free');
    } catch (e) {
        failed = true;
        lines.push(`FAIL  exception: ${e && e.stack || e}`);
    }
    if (process.env.MYDEBUG_TEST_OUT) fs.writeFileSync(process.env.MYDEBUG_TEST_OUT, lines.join('\n') + '\n');
    if (failed) throw new Error('some checks failed');
};
