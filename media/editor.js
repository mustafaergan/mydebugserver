// The "Edit Configurations" form: servers on the left, the selected one on the right.
// The model is the content of mydebug-servers.json itself; keys this form does not know are kept as they are.
(function () {
    const vscode = acquireVsCodeApi();

    let servers = [];
    let groups = [];
    let sel = null; // { kind: 'server' | 'group', index }
    let tab = 0;
    let dirty = false;
    let errors = [];
    let seq = 0;
    const waiting = new Map(); // request id -> callback

    const TYPES = {
        tomcat: { label: 'Tomcat', tabs: ['Server', 'Deployment', 'Startup', 'Before launch'] },
        npm: { label: 'npm', tabs: ['Configuration', 'Startup', 'Before launch'] },
        java: { label: 'Java', tabs: ['Configuration', 'Startup', 'Before launch'] },
        command: { label: 'Command', tabs: ['Configuration', 'Startup', 'Before launch'] },
    };
    const DEFAULTS = {
        tomcat: () => ({ name: 'Tomcat', type: 'tomcat', home: '', port: 8080, deployments: [] }),
        npm: () => ({ name: 'npm', type: 'npm', script: 'start' }),
        java: () => ({ name: 'Java', type: 'java', jar: '' }),
        command: () => ({ name: 'Command', type: 'command', command: '' }),
    };

    function h(tag, attrs, ...children) {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v === undefined || v === null || v === false) continue;
            if (k === 'class') el.className = v;
            else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
            else if (k === 'value') el.value = v;
            else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = !!v;
            else el.setAttribute(k, v === true ? '' : v);
        }
        for (const c of children.flat()) {
            if (c === undefined || c === null || c === false) continue;
            el.append(c.nodeType ? c : document.createTextNode(String(c)));
        }
        return el;
    }

    function ask(message, callback) {
        const id = ++seq;
        waiting.set(id, callback);
        vscode.postMessage({ ...message, id });
    }

    function touch() {
        dirty = true;
        errors = [];
        renderFooter();
    }

    function uniqueName(base) {
        const taken = new Set([...servers.map(s => s.name), ...groups.map(g => g.name)]);
        let name = base;
        for (let i = 2; taken.has(name); i++) name = `${base} ${i}`;
        return name;
    }

    function current() {
        if (!sel) return undefined;
        return sel.kind === 'server' ? servers[sel.index] : groups[sel.index];
    }

    // ---- list ----------------------------------------------------------------------------------------------

    function renderList() {
        const list = document.getElementById('list');
        list.replaceChildren();
        const row = (kind, index, badge, badgeClass, name) => h('div', {
            class: 'row' + (sel && sel.kind === kind && sel.index === index ? ' selected' : ''),
            onclick: () => select(kind, index),
        }, h('span', { class: 'badge ' + badgeClass }, badge), h('span', { class: 'row-name' }, name || '(no name)'));

        if (!servers.length && !groups.length) list.append(h('div', { class: 'empty' }, 'No servers yet. Use Add.'));
        servers.forEach((s, i) => list.append(row('server', i, (TYPES[s.type]?.label ?? '?')[0].toUpperCase(), 'b-' + s.type, s.name)));
        if (groups.length) list.append(h('div', { class: 'list-head' }, 'Groups'));
        groups.forEach((g, i) => list.append(row('group', i, 'G', 'b-group', g.name)));

        const has = !!current();
        document.getElementById('remove').disabled = !has;
        document.getElementById('copy').disabled = !has || sel.kind !== 'server';
        document.getElementById('up').disabled = !has || sel.index === 0;
        document.getElementById('down').disabled = !has || sel.index >= (sel.kind === 'server' ? servers : groups).length - 1;
    }

    function select(kind, index) {
        sel = { kind, index };
        tab = 0;
        renderList();
        renderForm();
    }

    function add(type) {
        if (type === 'group') {
            groups.push({ name: uniqueName('Group'), servers: [] });
            select('group', groups.length - 1);
        } else {
            const s = DEFAULTS[type]();
            s.name = uniqueName(s.name);
            servers.push(s);
            select('server', servers.length - 1);
        }
        touch();
    }

    function remove() {
        const item = current();
        if (!item) return;
        if (sel.kind === 'server') {
            servers.splice(sel.index, 1);
            for (const s of servers) if (s.dependsOn) s.dependsOn = s.dependsOn.filter(d => d !== item.name);
            for (const g of groups) g.servers = g.servers.filter(d => d !== item.name);
        } else {
            groups.splice(sel.index, 1);
        }
        const arr = sel.kind === 'server' ? servers : groups;
        sel = arr.length ? { kind: sel.kind, index: Math.min(sel.index, arr.length - 1) }
            : servers.length ? { kind: 'server', index: 0 } : groups.length ? { kind: 'group', index: 0 } : null;
        touch();
        renderList();
        renderForm();
    }

    function copy() {
        const item = current();
        if (!item || sel.kind !== 'server') return;
        const clone = JSON.parse(JSON.stringify(item));
        clone.name = uniqueName(item.name);
        servers.splice(sel.index + 1, 0, clone);
        touch();
        select('server', sel.index + 1);
    }

    function move(by) {
        const arr = sel.kind === 'server' ? servers : groups;
        const to = sel.index + by;
        if (to < 0 || to >= arr.length) return;
        [arr[sel.index], arr[to]] = [arr[to], arr[sel.index]];
        sel.index = to;
        touch();
        renderList();
    }

    function rename(item, name) {
        const old = item.name;
        item.name = name;
        if (sel.kind === 'server' && old !== name) {
            for (const s of servers) if (s.dependsOn) s.dependsOn = s.dependsOn.map(d => (d === old ? name : d));
            for (const g of groups) g.servers = g.servers.map(d => (d === old ? name : d));
        }
        touch();
        renderList();
    }

    // ---- fields --------------------------------------------------------------------------------------------

    function set(obj, key, value) {
        if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) delete obj[key];
        else obj[key] = value;
        touch();
    }

    function line(label, control, hint) {
        return h('div', { class: 'field' }, h('label', {}, label), h('div', { class: 'control' }, control, hint && h('div', { class: 'hint' }, hint)));
    }

    function asText(v) {
        if (Array.isArray(v)) return v.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
        return v ?? '';
    }

    function text(obj, key, label, opts = {}) {
        const input = h('input', {
            type: 'text', value: asText(obj[key]), placeholder: opts.placeholder, spellcheck: 'false', list: opts.list,
            oninput: e => { set(obj, key, e.target.value); opts.onchange?.(); },
        });
        return line(label, input, opts.hint);
    }

    /** A roomy field for options: one per line or separated by spaces, as you like. */
    function area(obj, key, label, opts = {}) {
        const value = Array.isArray(obj[key]) ? obj[key].join('\n') : (obj[key] ?? '');
        const input = h('textarea', {
            rows: Math.min(8, Math.max(opts.rows ?? 3, String(value).split('\n').length)), placeholder: opts.placeholder, spellcheck: 'false',
            oninput: e => set(obj, key, e.target.value.includes('\n') ? e.target.value.split('\n').map(l => l.trim()).filter(Boolean) : e.target.value),
        });
        input.value = value;
        return line(label, input, opts.hint);
    }

    function number(obj, key, label, opts = {}) {
        const input = h('input', {
            type: 'number', class: 'short', min: 1, max: opts.max ?? 65535, value: obj[key] ?? '', placeholder: opts.placeholder,
            oninput: e => set(obj, key, e.target.value === '' ? undefined : Number(e.target.value)),
        });
        return line(label, input, opts.hint);
    }

    function pathField(obj, key, label, kind, opts = {}) {
        const input = h('input', {
            type: 'text', value: obj[key] ?? '', placeholder: opts.placeholder, spellcheck: 'false',
            oninput: e => { set(obj, key, e.target.value); opts.onchange?.(); },
        });
        const button = h('button', {
            class: 'secondary browse', title: 'Browse…',
            onclick: () => ask({ type: 'browse', kind, filters: opts.filters, title: label }, m => {
                if (!m.path) return;
                input.value = m.path;
                set(obj, key, m.path);
                opts.onchange?.();
            }),
        }, '…');
        return line(label, h('div', { class: 'with-button' }, input, button), opts.hint);
    }

    function check(obj, key, label, fallback, text_) {
        const input = h('input', {
            type: 'checkbox', checked: obj[key] ?? fallback,
            onchange: e => {
                if (e.target.checked === fallback) delete obj[key];
                else obj[key] = e.target.checked;
                touch();
            },
        });
        return line(label, h('label', { class: 'check' }, input, text_));
    }

    function choice(obj, key, label, options) {
        const select_ = h('select', { onchange: e => set(obj, key, e.target.value) },
            options.map(([value, name]) => h('option', { value, selected: (obj[key] ?? '') === value }, name)));
        return line(label, select_);
    }

    function head(title) {
        return h('div', { class: 'section' }, title);
    }

    /** A list of single-line values with add, remove and reorder. */
    function listEditor(obj, key, placeholder, addLabel) {
        const box = h('div', { class: 'table' });
        const draw = () => {
            const items = obj[key] ?? [];
            box.replaceChildren(...items.map((value, i) => h('div', { class: 'table-row' },
                h('input', {
                    type: 'text', value, placeholder, spellcheck: 'false',
                    oninput: e => { obj[key][i] = e.target.value; touch(); },
                }),
                h('button', { class: 'icon', title: 'Move up', disabled: i === 0, onclick: () => { [items[i - 1], items[i]] = [items[i], items[i - 1]]; touch(); draw(); } }, '↑'),
                h('button', { class: 'icon', title: 'Move down', disabled: i === items.length - 1, onclick: () => { [items[i + 1], items[i]] = [items[i], items[i + 1]]; touch(); draw(); } }, '↓'),
                h('button', { class: 'icon', title: 'Remove', onclick: () => { items.splice(i, 1); set(obj, key, items); draw(); } }, '✕'),
            )), h('button', { class: 'secondary', onclick: () => { obj[key] = [...items, '']; touch(); draw(); box.querySelector('.table-row:last-of-type input')?.focus(); } }, addLabel));
        };
        draw();
        return box;
    }

    function envEditor(obj) {
        const box = h('div', { class: 'table' });
        // kept as pairs while editing so a half-typed name does not vanish
        let pairs = Object.entries(obj.env ?? {});
        const store = () => {
            const env = {};
            for (const [k, v] of pairs) if (k.trim()) env[k.trim()] = v;
            if (Object.keys(env).length) obj.env = env;
            else delete obj.env;
            touch();
        };
        const draw = () => {
            box.replaceChildren(
                pairs.length ? h('div', { class: 'table-row table-head' }, h('span', {}, 'Name'), h('span', {}, 'Value'), h('span', { class: 'icon-space' })) : null,
                ...pairs.map((pair, i) => h('div', { class: 'table-row' },
                    h('input', { type: 'text', value: pair[0], placeholder: 'NAME', spellcheck: 'false', oninput: e => { pair[0] = e.target.value; store(); } }),
                    h('input', { type: 'text', value: pair[1], placeholder: 'value', spellcheck: 'false', oninput: e => { pair[1] = e.target.value; store(); } }),
                    h('button', { class: 'icon', title: 'Remove', onclick: () => { pairs.splice(i, 1); store(); draw(); } }, '✕'),
                )),
                h('button', { class: 'secondary', onclick: () => { pairs.push(['', '']); draw(); box.querySelector('.table-row:last-of-type input')?.focus(); } }, 'Add variable'),
            );
        };
        draw();
        return box;
    }

    function deploymentEditor(s) {
        const box = h('div', { class: 'table' });
        const addPath = kind => ask({ type: 'browse', kind, filters: kind === 'file' ? { 'Web archive': ['war'] } : undefined, title: 'Select the web application' }, m => {
            if (!m.path) return;
            const base = m.path.split(/[\\/]/).pop().replace(/\.war$/i, '');
            s.deployments = [...(s.deployments ?? []), { path: m.path, context: '/' + base }];
            touch();
            draw();
        });
        const draw = () => {
            const items = s.deployments ?? [];
            box.replaceChildren(
                items.length
                    ? h('div', { class: 'table-row table-head dep' }, h('span', {}, 'Artifact (.war file or exploded folder)'), h('span', {}, 'Context path'), h('span', {}, 'Reload'), h('span', { class: 'icon-space' }))
                    : h('div', { class: 'empty' }, 'Nothing is deployed. Add a .war file or an exploded web application folder.'),
                ...items.map((d, i) => h('div', { class: 'table-row dep' },
                    h('input', { type: 'text', value: d.path ?? '', spellcheck: 'false', oninput: e => { d.path = e.target.value; touch(); } }),
                    h('input', { type: 'text', value: d.context ?? '', placeholder: '/' + (d.path ?? '').split(/[\\/]/).pop().replace(/\.war$/i, ''), spellcheck: 'false', oninput: e => set(d, 'context', e.target.value) }),
                    h('input', {
                        type: 'checkbox', title: 'Tomcat reloads the application when its classes change',
                        checked: d.reloadable ?? !/\.war$/i.test(d.path ?? ''),
                        onchange: e => { d.reloadable = e.target.checked; touch(); },
                    }),
                    h('button', { class: 'icon', title: 'Remove', onclick: () => { items.splice(i, 1); s.deployments = items; touch(); draw(); } }, '✕'),
                )),
                h('div', { class: 'buttons-left' },
                    h('button', { class: 'secondary', onclick: () => addPath('folder') }, 'Add folder…'),
                    h('button', { class: 'secondary', onclick: () => addPath('file') }, 'Add .war file…')),
            );
        };
        draw();
        return box;
    }

    function dependsEditor(s) {
        const others = servers.filter(o => o !== s);
        if (!others.length) return h('div', { class: 'hint' }, 'There are no other servers.');
        return h('div', { class: 'checks' }, others.map(o => h('label', { class: 'check' },
            h('input', {
                type: 'checkbox', checked: (s.dependsOn ?? []).includes(o.name),
                onchange: e => {
                    const now = (s.dependsOn ?? []).filter(d => d !== o.name);
                    if (e.target.checked) now.push(o.name);
                    set(s, 'dependsOn', now);
                },
            }), o.name)));
    }

    // ---- tabs ----------------------------------------------------------------------------------------------

    function browserFields(s, fallback, urlHint) {
        return [
            head('Open browser'),
            check(s, 'openBrowser', 'After launch', fallback, 'Open the address when the server is up'),
            text(s, 'url', 'URL', { placeholder: urlHint }),
        ];
    }

    function mainTab(s) {
        switch (s.type) {
            case 'tomcat':
                return [
                    pathField(s, 'home', 'Tomcat home', 'folder', { hint: 'The folder that contains bin and conf. It is never modified.' }),
                    number(s, 'port', 'HTTP port', { placeholder: 'server.xml' }),
                    pathField(s, 'javaHome', 'JRE', 'folder', { placeholder: 'Default JDK' }),
                    area(s, 'vmArgs', 'VM options', { placeholder: '-Xmx1g\n-Dspring.profiles.active=dev', hint: 'JVM parameters, separated by spaces or one per line: memory, -D system properties, agents…' }),
                    ...browserFields(s, true, 'http://localhost:<port>/<first deployment>/'),
                    head('Advanced'),
                    number(s, 'debugPort', 'Debug port', { placeholder: 'free port' }),
                    number(s, 'shutdownPort', 'Shutdown port', { placeholder: 'free port' }),
                    pathField(s, 'confDir', 'Configuration folder', 'folder', { hint: 'Its files (server.xml, context.xml, tomcat-users.xml…) replace Tomcat\'s own conf files.' }),
                ];
            case 'npm': {
                const listId = 'scripts-' + (++seq);
                const options = h('datalist', { id: listId });
                const load = () => ask({ type: 'scripts', cwd: s.cwd ?? '' }, m => options.replaceChildren(...m.scripts.map(n => h('option', { value: n }))));
                load();
                return [
                    pathField(s, 'cwd', 'package.json folder', 'folder', { placeholder: 'Workspace folder', onchange: load }),
                    text(s, 'script', 'Script', { placeholder: 'start', list: listId }), options,
                    area(s, 'args', 'Arguments', { rows: 2, placeholder: '--host 0.0.0.0', hint: 'Passed to the script.' }),
                    choice(s, 'packageManager', 'Package manager', [['', 'Detect from the lock file'], ['npm', 'npm'], ['yarn', 'yarn'], ['pnpm', 'pnpm'], ['bun', 'bun']]),
                    number(s, 'port', 'Port', { hint: 'The server counts as started when this port answers.' }),
                    ...browserFields(s, false, 'http://localhost:<port>/'),
                ];
            }
            case 'java':
                return [
                    pathField(s, 'jar', 'Jar', 'file', { filters: { 'Java archive': ['jar'] }, hint: 'A runnable jar, for example a Spring Boot application.' }),
                    text(s, 'mainClass', 'Main class', { hint: 'Used when there is no jar, together with the class path.' }),
                    line('Class path', listEditor(s, 'classpath', 'target/classes', 'Add entry')),
                    area(s, 'vmArgs', 'VM options', { placeholder: '-Xmx1g\n-Dspring.profiles.active=dev', hint: 'JVM parameters, separated by spaces or one per line: memory, -D system properties, agents…' }),
                    area(s, 'args', 'Program arguments', { rows: 2, placeholder: '--server.port=8090', hint: 'Passed to the application itself.' }),
                    pathField(s, 'javaHome', 'JRE', 'folder', { placeholder: 'Default JDK' }),
                    pathField(s, 'cwd', 'Working folder', 'folder', { placeholder: 'Workspace folder' }),
                    number(s, 'port', 'Port', { hint: 'The server counts as started when this port answers.' }),
                    number(s, 'debugPort', 'Debug port', { placeholder: 'free port' }),
                    ...browserFields(s, false, 'http://localhost:<port>/'),
                ];
            default:
                return [
                    text(s, 'command', 'Command', { placeholder: 'mvn spring-boot:run' }),
                    text(s, 'debugCommand', 'Debug command', { hint: 'Used instead of the command when the server is started with Debug.' }),
                    pathField(s, 'cwd', 'Working folder', 'folder', { placeholder: 'Workspace folder' }),
                    number(s, 'port', 'Port', { hint: 'The server counts as started when this port answers.' }),
                    ...browserFields(s, false, 'http://localhost:<port>/'),
                ];
        }
    }

    function startupTab(s) {
        return [
            s.type === 'tomcat' ? pathField(s, 'cwd', 'Working folder', 'folder', { placeholder: 'Workspace folder' }) : null,
            line('Environment variables', envEditor(s)),
            pathField(s, 'envFile', 'Environment file', 'file', { hint: 'KEY=VALUE lines added to the environment.' }),
            head('Ready'),
            text(s, 'readyPattern', 'Ready pattern', { hint: 'Regular expression. The server counts as started when its output matches, instead of waiting for the port.' }),
            number(s, 'startTimeout', 'Timeout (seconds)', { placeholder: '120', max: 86400 }),
            head('Start after'),
            line('Depends on', dependsEditor(s), 'These servers are started, and waited for, first.'),
        ];
    }

    function beforeTab(s) {
        return [
            h('div', { class: 'hint block' }, 'Commands run in the working folder before every start, one after another. A failing command cancels the start.'),
            listEditor(s, 'beforeLaunch', 'mvn -q -DskipTests package', 'Add command'),
        ];
    }

    function renderForm() {
        const form = document.getElementById('form');
        const item = current();
        if (!item) {
            form.replaceChildren(h('div', { class: 'placeholder' }, 'Add a server to begin: Tomcat, an npm script, a Java application or any command.'));
            return;
        }
        const name = h('div', { class: 'field name' }, h('label', {}, 'Name'),
            h('div', { class: 'control' }, h('input', { type: 'text', value: item.name ?? '', spellcheck: 'false', oninput: e => rename(item, e.target.value) })));

        if (sel.kind === 'group') {
            const members = h('div', { class: 'checks' }, servers.map(s => h('label', { class: 'check' },
                h('input', {
                    type: 'checkbox', checked: item.servers.includes(s.name),
                    onchange: e => {
                        item.servers = item.servers.filter(n => n !== s.name);
                        if (e.target.checked) item.servers.push(s.name);
                        touch();
                    },
                }), s.name)));
            form.replaceChildren(name, h('div', { class: 'type-line' }, 'Group: servers started and stopped together'),
                h('div', { class: 'pane' }, line('Servers', servers.length ? members : h('div', { class: 'hint' }, 'There are no servers yet.'))));
            return;
        }

        const meta = TYPES[item.type] ?? TYPES.command;
        const tabs = h('div', { class: 'tabs' }, meta.tabs.map((t, i) => h('button', {
            class: 'tab' + (i === tab ? ' active' : ''), onclick: () => { tab = i; renderForm(); },
        }, t + (t === 'Deployment' && item.deployments?.length ? ` (${item.deployments.length})` : '')
            + (t === 'Before launch' && item.beforeLaunch?.length ? ` (${item.beforeLaunch.length})` : ''))));
        const title = meta.tabs[tab];
        const body = title === 'Deployment' ? [deploymentEditor(item)]
            : title === 'Startup' ? startupTab(item)
            : title === 'Before launch' ? beforeTab(item)
            : mainTab(item);
        form.replaceChildren(name, h('div', { class: 'type-line' }, meta.label + ' server'), tabs, h('div', { class: 'pane' }, body));
    }

    function renderFooter() {
        document.getElementById('apply').disabled = !dirty;
        const box = document.getElementById('errors');
        box.replaceChildren(...errors.map(e => h('div', {}, e)));
        box.hidden = !errors.length;
    }

    function save(close) {
        ask({ type: 'save', servers, groups, close }, m => {
            errors = m.errors ?? [];
            if (!errors.length) dirty = false;
            renderFooter();
        });
    }

    // ---- wiring --------------------------------------------------------------------------------------------

    window.addEventListener('message', event => {
        const m = event.data;
        if (m.type === 'init') {
            servers = m.servers ?? [];
            groups = (m.groups ?? []).map(g => ({ ...g, servers: g.servers ?? [] }));
            dirty = false;
            errors = [];
            const index = servers.findIndex(s => s.name === m.select);
            sel = index >= 0 ? { kind: 'server', index } : servers.length ? { kind: 'server', index: 0 } : groups.length ? { kind: 'group', index: 0 } : null;
            tab = 0;
            document.getElementById('folder').textContent = m.file;
            renderList();
            renderForm();
            renderFooter();
        } else if (m.id && waiting.has(m.id)) {
            const callback = waiting.get(m.id);
            waiting.delete(m.id);
            callback(m);
        }
    });

    document.getElementById('add').addEventListener('change', e => {
        const type = e.target.value;
        e.target.value = '';
        if (type) add(type);
    });
    document.getElementById('remove').addEventListener('click', remove);
    document.getElementById('copy').addEventListener('click', copy);
    document.getElementById('up').addEventListener('click', () => move(-1));
    document.getElementById('down').addEventListener('click', () => move(1));
    document.getElementById('ok').addEventListener('click', () => save(true));
    document.getElementById('apply').addEventListener('click', () => save(false));
    document.getElementById('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
    document.getElementById('json').addEventListener('click', () => vscode.postMessage({ type: 'openFile' }));

    vscode.postMessage({ type: 'ready' });
})();
