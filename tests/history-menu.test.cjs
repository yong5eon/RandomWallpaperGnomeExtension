const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

class Widget {
    constructor(params = {}) {
        Object.assign(this, params);
        this.actor = this;
        this.label = {destroy() {}, set_text() {}};
        this.items = [];
        this.box = {get_children: () => []};
    }
    add_child() {}
    insert_child_above() {}
    set_text(text) { this.text = text; }
    addMenuItem(item, index = this.items.length) {
        this.items.splice(index, 0, item);
        item.parent = this;
    }
    moveMenuItem(item, index) {
        this.items.splice(this.items.indexOf(item), 1);
        this.items.splice(index, 0, item);
    }
    removeAll() {
        for (const item of [...this.items])
            item.destroy();
    }
    destroy() {
        this.destroyed = true;
        if (this.parent)
            this.parent.items.splice(this.parent.items.indexOf(this), 1);
    }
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

const sources = new Map();
let nextSource = 1;
function schedule(callback) {
    const id = nextSource++;
    sources.set(id, callback);
    return id;
}
function tick() {
    for (const [id, callback] of [...sources]) {
        if (sources.has(id) && !callback())
            sources.delete(id);
    }
}
function drain() {
    let remaining = 100;
    while (sources.size && remaining-- > 0)
        tick();
    assert.equal(sources.size, 0);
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
            get_monotonic_time: () => 0,
            timeout_add: (_priority, _interval, callback) => schedule(callback),
            source_remove: id => sources.delete(id),
            SOURCE_REMOVE: false,
            SOURCE_CONTINUE: true,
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
    'gi://St': {default: {Bin: Widget, BoxLayout: Widget, Label: Widget, ScrollView: Widget, PolicyType: {AUTOMATIC: 0}}},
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
    './logger.js': {Logger: {info() {}, error(error) { errors.push(error); }}},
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

test('이력 갱신 요청을 합치고 최신 목록을 반영하며 같은 미리보기는 재사용한다', () => {
    let time = 0;
    const logs = [];
    const menuDependencies = {
        ...dependencies,
        'gi://GLib': {default: {
            get_monotonic_time: () => time,
            idle_add: (_priority, callback) => schedule(callback),
            source_remove: id => sources.delete(id),
            SOURCE_REMOVE: false,
        }},
        'resource:///org/gnome/shell/ui/panelMenu.js': {},
        './historyMenuElements.js': {},
        './wallpaperController.js': {},
        './logger.js': {Logger: {info(message) { logs.push(message); }}},
    };
    const menuSource = fs.readFileSync(path.join(__dirname, '../src/randomWallpaperMenu.ts'), 'utf8')
        .replaceAll('import.meta.url', '"file:///test"');
    const menuCompiled = ts.transpileModule(menuSource, {
        compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
    }).outputText;
    const menuModule = {exports: {}};
    vm.runInThisContext(`(function (require, module, exports) { ${menuCompiled}\n})`)(
        name => {
            if (!(name in menuDependencies))
                throw new Error(`Unexpected dependency: ${name}`);
            return menuDependencies[name];
        },
        menuModule,
        menuModule.exports
    );
    const menu = Object.create(menuModule.exports.RandomWallpaperMenu.prototype);
    menu._historyUpdateSource = null;
    menu._previewPath = null;
    const history = [{path: '/cached/image.jpg'}];
    menu._wallpaperController = {update() {}, getHistoryController() { return {history}; }};
    menu._historySection = {updateList() { time += 25_000; }};
    menu.previewWidget = {preview() { time += 10_000; }, show() {}};
    menu.previewSeparator = {show() {}};
    menu.setHistoryList();
    menu.setHistoryList();
    assert.equal(sources.size, 1);
    drain();
    assert.equal(time, 35_000);
    menu.setHistoryList();
    drain();
    assert.equal(time, 60_000);
    history.unshift({path: '/cached/new-image.jpg'});
    menu.setHistoryList();
    drain();
    assert.equal(time, 95_000);
    assert.equal(logs.length, 3);

    const emptyMenu = Object.create(menuModule.exports.RandomWallpaperMenu.prototype);
    emptyMenu._historyUpdateSource = null;
    const emptyHistory = [];
    let cleared = 0;
    emptyMenu._wallpaperController = {update() {}, getHistoryController() { return {history: emptyHistory}; }};
    emptyMenu.clearHistoryList = () => { cleared++; };
    emptyMenu.setHistoryList();
    drain();
    assert.equal(cleared, 1);
    assert.equal(logs.at(-1), 'Timing history menu (0 entries): 0 ms');
    emptyMenu._historySection = {cancelUpdate() {}};
    emptyMenu._panelMenu = {destroy() {}};
    emptyMenu._observedValues = [];
    emptyMenu._observedBackgroundValues = [];
    emptyMenu.setHistoryList();
    emptyMenu.cleanup();
    assert.equal(sources.size, 0);
});

test('이력 항목을 재사용하고 추가·삭제·정렬하며 대량 생성과 취소를 분할한다', () => {
    const {HistorySection} = moduleUnderTest.exports;
    const savedCallbacks = HistoryElement.prototype.setCallbacks;
    HistoryElement.prototype.setCallbacks = function (enter, leave, select) {
        this.callbacks = {enter, leave, select};
    };
    try {
        const section = new HistorySection();
        const history = Array.from({length: 100}, (_, i) => ({
            id: String(i), timestamp: i, path: `/cache/${i}.jpg`, source: null, adapter: null,
        }));
        const noop = () => {};
        section.updateList(history, noop, noop, noop);
        assert.equal(section.items.length, 0);
        tick();
        assert.equal(section.items.length, 4);
        drain();
        assert.equal(section.items.length, 100);
        const original = [...section.items];
        const newest = {id: 'new', timestamp: 200, path: '/cache/new.jpg', source: null, adapter: null};
        const nextHistory = [newest, {...history[0], timestamp: 201}, ...history.slice(1, 99)];
        let selected;
        section.updateList(nextHistory, noop, noop, value => { selected = value; });
        drain();
        assert.deepEqual(section.items.map(item => item.historyId), nextHistory.map(entry => entry.id));
        assert.equal(section.items[1], original[0]);
        assert.equal(section.items[1]._prefixLabel.text, '2.');
        assert.equal(section.items[1].historyEntry.timestamp, 201);
        assert.ok(original[99].destroyed);
        section.items[1].callbacks.select(section.items[1].historyEntry);
        assert.equal(selected, nextHistory[1]);
        section.updateList(history, noop, noop, noop);
        section.clear();
        assert.equal(sources.size, 0);
        assert.equal(section.items.length, 1);
        section.updateList(history, noop, noop, noop);
        tick();
        section.updateList([newest], noop, noop, noop);
        drain();
        assert.deepEqual(section.items.map(item => item.historyId), ['new']);
    } finally {
        HistoryElement.prototype.setCallbacks = savedCallbacks;
    }
});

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
