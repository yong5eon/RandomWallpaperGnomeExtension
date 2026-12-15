const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

class Widget {
    constructor() {
        this.actor = this;
        this.label = {destroy() {}, set_text() {}};
    }
    add_child() {}
    insert_child_above() {}
}

class MenuItem extends Widget {
    constructor(text) {
        super();
        this.text = text;
    }
    connect(_signal, callback) {
        this.activate = callback;
    }
}

class SubMenuItem extends Widget {
    constructor() {
        super();
        this.menu = {
            items: [],
            actor: {},
            addMenuItem(item) { this.items.push(item); },
            connect() {},
        };
    }
}

const calls = [];
const errors = [];
let failure = null;
let defaultUriHandler = null;
const dependencies = {
    'gi://Clutter': {default: {ActorAlign: {FILL: 0}}},
    'gi://Cogl': {default: {}},
    'gi://GdkPixbuf': {default: {}},
    'gi://Gio': {
        default: {
            _promisify() {},
            File: class {},
            AppInfo: {
                get_default_for_uri_scheme() {
                    return defaultUriHandler;
                },
            },
        },
    },
    'gi://GLib': {
        default: {
            uri_parse_scheme(uri) {
                return uri.match(/^([a-z][a-z0-9+.-]*):/i)?.[1] ?? null;
            },
            shell_parse_argv(commandLine) {
                return [true, commandLine.trim().split(/\s+/)];
            },
            path_get_basename: path.posix.basename,
        },
    },
    'gi://GObject': {default: {GTypeName: Symbol('GTypeName'), registerClass() {}}},
    'gi://St': {default: {Bin: Widget, BoxLayout: Widget, Label: Widget}},
    'resource:///org/gnome/shell/extensions/extension.js': {gettext: text => text},
    'resource:///org/gnome/shell/ui/popupMenu.js': {
        PopupBaseMenuItem: Widget,
        PopupMenuItem: MenuItem,
        PopupSubMenuMenuItem: SubMenuItem,
        PopupMenuSection: Widget,
    },
    'resource:///org/gnome/shell/ui/main.js': {},
    './history.js': {},
    './settings.js': {Settings: class {}},
    './utils.js': {
        SourceType: {STATIC_URL: 1},
        execCheck(args) {
            calls.push(args);
            return failure ? Promise.reject(failure) : Promise.resolve();
        },
    },
    './timer.js': {},
    './logger.js': {Logger: {error(error) { errors.push(error); }}},
};

const source = fs.readFileSync(path.join(__dirname, '../src/historyMenuElements.ts'), 'utf8');
const compiled = ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
}).outputText;
const moduleUnderTest = {exports: {}};
vm.runInThisContext(`(function (require, module, exports) { ${compiled}\n})`)(
    name => {
        if (!(name in dependencies))
            throw new Error(`Unexpected dependency: ${name}`);
        return dependencies[name];
    },
    moduleUnderTest,
    moduleUnderTest.exports
);
const {HistoryElement} = moduleUnderTest.exports;

function createHistoryElement(source) {
    const entry = {id: '1', timestamp: 0, path: '/cache/image with spaces.jpg', source, adapter: null};
    return new HistoryElement(entry, 0);
}

function setDefaultUriHandler(id, commandLine) {
    defaultUriHandler = {
        get_id: () => id,
        get_commandline: () => commandLine,
    };
}

test('기록의 Open Image는 로컬 경로를 전달하고 file URI는 xdg-open을 사용한다', () => {
    calls.length = 0;
    setDefaultUriHandler('re.sonny.Junction.desktop', '/usr/bin/flatpak run --command=junction re.sonny.Junction %u');
    const element = createHistoryElement({
        author: null,
        authorUrl: null,
        source: null,
        sourceUrl: null,
        imageLinkUrl: 'file:///cache/image.jpg',
    });

    element.menu.items.find(item => item.text === 'Open Image').activate();
    element.menu.items.find(item => item.text === 'Open Image in Browser').activate();

    assert.deepEqual(calls, [
        ['xdg-open', '/cache/image with spaces.jpg'],
        ['xdg-open', 'file:///cache/image.jpg'],
    ]);
});

test('Open Image in Browser passes the original URI to Junction as one argument', () => {
    calls.length = 0;
    errors.length = 0;
    const uri = 'https://example.test/image%20name?key=value&other=two#fragment';
    setDefaultUriHandler(
        're.sonny.Junction.desktop',
        '/usr/bin/flatpak run --branch=stable --arch=x86_64 --command=junction --file-forwarding re.sonny.Junction @@u %u @@'
    );

    createHistoryElement({imageLinkUrl: uri})
        .menu.items.find(item => item.text === 'Open Image in Browser').activate();

    assert.deepEqual(calls, [['xdg-open', `x-junction://${uri}`]]);
    assert.deepEqual(errors, []);
});

test('Open Image in Browser rejects a Junction-like desktop ID', () => {
    calls.length = 0;
    errors.length = 0;
    setDefaultUriHandler('re.sonny.Junction.other.desktop', '/usr/bin/flatpak run --command=junction re.sonny.Junction %u');

    createHistoryElement({imageLinkUrl: 'https://example.test/image'})
        .menu.items.find(item => item.text === 'Open Image in Browser').activate();

    assert.deepEqual(calls, []);
    assert.equal(errors.length, 1);
});

test('Open Image in Browser rejects unverified Junction launchers', () => {
    calls.length = 0;
    errors.length = 0;
    const launchers = [
        'junction %U',
        'firefox %u',
        '/usr/bin/flatpak-spawn run --command=junction re.sonny.Junction %u',
        '/usr/bin/flatpak run re.sonny.Junction %u',
        '/usr/bin/flatpak run --command=junction re.sonny.Other %u',
        '/usr/bin/flatpak run --command=sh re.sonny.Junction %u',
        '/usr/bin/flatpak run --command=junction --command=junction re.sonny.Junction %u',
        '/usr/bin/flatpak run --command=junction --env=FOO=bar re.sonny.Junction %u',
        '/usr/bin/flatpak run --command=junction re.sonny.Junction --wrapper %u',
    ];

    for (const commandLine of launchers) {
        setDefaultUriHandler('re.sonny.Junction.desktop', commandLine);
        createHistoryElement({imageLinkUrl: 'https://example.test/image'})
            .menu.items.find(item => item.text === 'Open Image in Browser').activate();
    }

    assert.deepEqual(calls, []);
    assert.equal(errors.length, launchers.length);
});

test('Open Image in Browser opens all supported native browsers in a new window', () => {
    calls.length = 0;
    errors.length = 0;
    const uri = 'https://example.test/image';
    const browsers = [
        ['firefox.desktop', 'firefox %u', 'firefox'],
        ['google-chrome.desktop', 'google-chrome-stable %U', 'google-chrome-stable'],
        ['chromium.desktop', 'chromium %u', 'chromium'],
        ['brave-browser.desktop', 'brave-browser %u', 'brave-browser'],
    ];

    for (const [id, commandLine, executable] of browsers) {
        setDefaultUriHandler(id, commandLine);
        const element = createHistoryElement({imageLinkUrl: uri});
        element.menu.items.find(item => item.text === 'Open Image in Browser').activate();
    }

    assert.deepEqual(calls, browsers.map(([, , executable]) => [executable, '--new-window', uri]));
    assert.deepEqual(errors, []);
});

test('Open Image in Browser supports known Flatpak browsers and removes URI forwarding markers', () => {
    calls.length = 0;
    errors.length = 0;
    const uri = 'https://example.test/image';
    const browsers = [
        ['org.mozilla.firefox', 'firefox'],
        ['com.google.Chrome', 'chrome'],
        ['org.chromium.Chromium', 'chromium'],
        ['com.brave.Browser', 'brave'],
    ];

    for (const [appId, command] of browsers) {
        setDefaultUriHandler(
            `${appId}.desktop`,
            `/usr/bin/flatpak run --branch=stable --arch=x86_64 --command=${command} --file-forwarding ${appId} @@u %u @@`
        );
        const element = createHistoryElement({imageLinkUrl: uri});
        element.menu.items.find(item => item.text === 'Open Image in Browser').activate();
    }

    assert.deepEqual(calls, browsers.map(([appId, command]) => [
        '/usr/bin/flatpak',
        'run',
        '--branch=stable',
        '--arch=x86_64',
        `--command=${command}`,
        appId,
        '--new-window',
        uri,
    ]));
    assert.deepEqual(errors, []);
});

test('Open Image in Browser logs unsupported launchers without falling back to xdg-open', () => {
    calls.length = 0;
    errors.length = 0;
    setDefaultUriHandler('custom-browser.desktop', '/usr/bin/browser-wrapper %u');
    const element = createHistoryElement({imageLinkUrl: 'https://example.test/image'});

    element.menu.items.find(item => item.text === 'Open Image in Browser').activate();

    assert.equal(calls.length, 0);
    assert.equal(errors.length, 1);
});

test('Open Image in Browser rejects unknown Flatpak commands and missing handlers', () => {
    calls.length = 0;
    errors.length = 0;
    const uri = 'https://example.test/image';

    setDefaultUriHandler(
        'org.mozilla.firefox.desktop',
        '/usr/bin/flatpak run --command=sh --file-forwarding org.mozilla.firefox @@u %u @@'
    );
    createHistoryElement({imageLinkUrl: uri})
        .menu.items.find(item => item.text === 'Open Image in Browser').activate();

    defaultUriHandler = null;
    createHistoryElement({imageLinkUrl: uri})
        .menu.items.find(item => item.text === 'Open Image in Browser').activate();

    assert.equal(calls.length, 0);
    assert.equal(errors.length, 2);
});

test('Open Image in Browser ignores an empty image link', () => {
    calls.length = 0;
    errors.length = 0;
    defaultUriHandler = null;
    const element = createHistoryElement({imageLinkUrl: ''});

    element.menu.items.find(item => item.text === 'Open Image in Browser').activate();

    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
});

test('Open Image in Browser logs browser launch failures', async () => {
    calls.length = 0;
    errors.length = 0;
    const error = new Error('browser launch failed');
    failure = error;
    setDefaultUriHandler('firefox.desktop', 'firefox %u');
    createHistoryElement({imageLinkUrl: 'https://example.test/image'})
        .menu.items.find(item => item.text === 'Open Image in Browser').activate();

    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, [error]);
    failure = null;
});

test('Open Image in Browser logs Junction launch failures', async () => {
    calls.length = 0;
    errors.length = 0;
    const error = new Error('Junction launch failed');
    failure = error;
    setDefaultUriHandler('re.sonny.Junction.desktop', '/usr/bin/flatpak run --command=junction re.sonny.Junction %u');
    createHistoryElement({imageLinkUrl: 'https://example.test/image'})
        .menu.items.find(item => item.text === 'Open Image in Browser').activate();

    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, [error]);
    failure = null;
});

test('Open Image 실행 오류를 기록한다', async () => {
    calls.length = 0;
    errors.length = 0;
    const error = new Error('open failed');
    failure = error;
    const entry = {id: '1', timestamp: 0, path: '/cache/image.jpg', source: null, adapter: null};
    const element = new HistoryElement(entry, 0);
    element.menu.items.find(item => item.text === 'Open Image').activate();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, [error]);
    failure = null;
});
