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
const dependencies = {
    'gi://Clutter': {default: {ActorAlign: {FILL: 0}}},
    'gi://Cogl': {default: {}},
    'gi://GdkPixbuf': {default: {}},
    'gi://Gio': {default: {_promisify() {}, File: class {}}},
    'gi://GLib': {default: {}},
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

test('기록의 Open Image는 출처 정보와 무관하게 로컬 경로를 전달한다', () => {
    for (const sourceInfo of [null, {author: null, authorUrl: null, source: null, sourceUrl: null, imageLinkUrl: 'https://example.test/image'}]) {
        calls.length = 0;
        const entry = {id: '1', timestamp: 0, path: '/cache/image with spaces.jpg', source: sourceInfo, adapter: null};
        const element = new HistoryElement(entry, 0);
        element.menu.items.find(item => item.text === 'Open Image').activate();
        assert.deepEqual(calls, [['xdg-open', entry.path]]);

        if (sourceInfo) {
            element.menu.items.find(item => item.text === 'Open Image in Browser').activate();
            assert.deepEqual(calls[1], ['xdg-open', sourceInfo.imageLinkUrl]);
        }
    }
});

test('Open Image 실행 오류를 기록한다', async () => {
    const error = new Error('open failed');
    failure = error;
    const entry = {id: '1', timestamp: 0, path: '/cache/image.jpg', source: null, adapter: null};
    const element = new HistoryElement(entry, 0);
    element.menu.items.find(item => item.text === 'Open Image').activate();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, [error]);
    failure = null;
});
