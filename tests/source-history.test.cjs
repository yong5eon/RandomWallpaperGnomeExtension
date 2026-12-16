const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {pathToFileURL} = require('node:url');
const vm = require('node:vm');
const ts = require('typescript');

function load(file, dependencies) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const compiled = ts.transpileModule(source, {
        compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
    }).outputText;
    const module = {exports: {}};
    vm.runInThisContext(`(function (require, module, exports) { ${compiled}\n})`, {filename: file})(
        name => {
            if (!(name in dependencies))
                throw new Error(`Unexpected dependency: ${name}`);
            return dependencies[name];
        },
        module,
        module.exports
    );
    return module.exports;
}

const SourceType = {UNSPLASH: 0, WALLHAVEN: 1, REDDIT: 2, GENERIC_JSON: 3, LOCAL_FOLDER: 4, STATIC_URL: 5};
const schemas = {
    RWG_SETTINGS_SCHEMA_PATH: '/test',
    RWG_SETTINGS_SCHEMA_SOURCES_GENERAL: 'general',
    RWG_SETTINGS_SCHEMA_SOURCES_UNSPLASH: 'unsplash',
    RWG_SETTINGS_SCHEMA_SOURCES_REDDIT: 'reddit',
    RWG_SETTINGS_SCHEMA_SOURCES_GENERIC_JSON: 'json',
    RWG_SETTINGS_SCHEMA_SOURCES_LOCAL_FOLDER: 'local',
    RWG_SETTINGS_SCHEMA_SOURCES_URL_SOURCE: 'url',
};
const values = {
    'image-url': 'https://example.test/image.jpg',
    'request-url': 'https://example.test/api',
    'image-path': 'image',
    'folder': '/pictures',
    'subreddits': 'test',
    'allow-sfw': true,
};

class Settings {
    constructor(schema = '') {
        this.schema = schema;
        this.records = [];
    }
    getString(key) { return values[key] ?? ''; }
    getBoolean(key) { return values[key] ?? false; }
    getInt() { return 0; }
    getStrv(key) { return ['source-used-images', 'history'].includes(key) ? [...this.records] : []; }
    setStrv(_key, value) { this.records = [...value]; }
}
schemas.Settings = Settings;

class HistoryEntry {
    constructor(_author, source, url) {
        this.source = {source, imageDownloadUrl: url, imageLinkUrl: url};
        this.id = url;
        this.path = url;
    }
}

const logger = {debug() {}, info() {}, warn() {}, error() {}};
const utils = {
    SourceType,
    fileName: url => url.split('/').pop(),
    getRandomNumber: () => 0,
    shuffleArray: items => [...items],
};
let response;
class SoupBowl {
    newGetMessage() { return {}; }
    async send_and_receive() { return new TextEncoder().encode(JSON.stringify(response)); }
}
class File {
    static new_for_path() {
        let remaining = 1;
        return {
            enumerate_children() {
                return {
                    next_file() {
                        if (!remaining--)
                            return null;
                        return {get_file_type: () => 1, get_content_type: () => 'image/jpeg'};
                    },
                    get_child() {
                        return {
                            get_uri: () => 'file:///pictures/image.jpg',
                            get_basename: () => 'image.jpg',
                        };
                    },
                };
            },
        };
    }
}
const gio = {
    _promisify() {}, File, FileType: {DIRECTORY: 2},
    FileCopyFlags: {NONE: 0}, FileQueryInfoFlags: {NONE: 0},
};
const {WallhavenState} = load('src/wallhavenState.ts', {
    './history.js': {HistoryEntry},
    './settings.js': schemas,
    './utils.js': utils,
});
const {BaseAdapter} = load('src/adapter/baseAdapter.ts', {
    'gi://Gio': {default: gio},
    'gi://GdkPixbuf': {default: {}},
    './../settings.js': schemas,
    './../history.js': {HistoryEntry},
    './../logger.js': {Logger: logger},
    './../soupBowl.js': {SoupBowl},
});
const common = {
    './../settings.js': schemas,
    './../utils.js': utils,
    './../adapter/baseAdapter.js': {BaseAdapter},
    './../history.js': {HistoryEntry},
    './../logger.js': {Logger: logger},
    '../logger.js': {Logger: logger},
};
const {UnsplashAdapter} = load('src/adapter/unsplash.ts', common);
const {RedditAdapter} = load('src/adapter/reddit.ts', common);
const {GenericJsonAdapter} = load('src/adapter/genericJson.ts', {
    ...common,
    './../jsonPath.js': {
        getTarget: (data, target) => target === 'image' ? [data.image, 'image'] : [null, ''],
        replaceRandomInPath: target => target,
    },
});
const {LocalFolderAdapter} = load('src/adapter/localFolder.ts', {
    ...common,
    'gi://Gio': {default: gio},
    'gi://GLib': {default: {}},
});
const {UrlSourceAdapter} = load('src/adapter/urlSource.ts', common);

test('이력이 비어 있어도 이력 비우기를 완료한다', () => {
    const {HistoryController} = load('src/history.ts', {
        'gi://Gio': {default: {Settings: {sync() {}}}},
        'gi://GLib': {default: {}},
        './utils.js': utils,
        './logger.js': {Logger: logger},
        './settings.js': schemas,
    });
    const history = Object.create(HistoryController.prototype);
    history.history = [];
    history._settings = new Settings();
    assert.doesNotThrow(() => history.clear());
});

test('이력 비우기는 표시 이력을 저장소에서도 제거한다', () => {
    let remaining = 1;
    const gioHistory = {
        Settings: {sync() {}},
        FileQueryInfoFlags: {NONE: 0},
        file_new_for_path() {
            return {enumerate_children() {
                return {next_file: () => remaining-- > 0 ? {get_name: () => 'current.jpg'} : null};
            }};
        },
    };
    const {HistoryController} = load('src/history.ts', {
        'gi://Gio': {default: gioHistory},
        'gi://GLib': {default: {}},
        './utils.js': utils,
        './logger.js': {Logger: logger},
        './settings.js': schemas,
    });
    const history = new HistoryController('/cache/');
    history._settings.records = [JSON.stringify({id: 'current.jpg', path: '/cache/current.jpg', timestamp: 1})];
    history.clear();
    assert.deepEqual(history.history, []);
    assert.deepEqual(history._settings.records, []);
    history.load();
    assert.deepEqual(history.history, []);
});

test('오래된 표시 이력 상태에서 추가해도 다른 상태가 저장한 항목을 보존한다', () => {
    const {HistoryController} = load('src/history.ts', {
        'gi://Gio': {default: {Settings: {sync() {}}}},
        'gi://GLib': {default: {}},
        './utils.js': utils,
        './logger.js': {Logger: logger},
        './settings.js': schemas,
    });
    const shared = new Settings();
    shared.getInt = () => 10;
    const older = new HistoryController('/cache/');
    const newer = new HistoryController('/cache/');
    older._settings = shared;
    newer._settings = shared;
    const first = {id: 'first', path: '/cache/first', timestamp: 1};
    const second = {id: 'second', path: '/cache/second', timestamp: 2};
    newer.insert([second]);
    older.insert([first]);
    assert.deepEqual(shared.records.map(value => JSON.parse(value).id), ['first', 'second']);
});

test('적용 후 저장 실패해도 다른 이력 객체의 비우기가 현재 파일을 보존한다', () => {
    const deleted = [];
    const {HistoryController} = load('src/history.ts', {
        'gi://Gio': {default: {
            Settings: {sync() {}},
            FileQueryInfoFlags: {NONE: 0},
            file_new_for_path(filename) {
                if (filename === '/cache/')
                    return {enumerate_children() {
                        const names = ['old', 'current'];
                        return {next_file: () => names.length ? {get_name: () => names.shift()} : null};
                    }};
                return {delete() { deleted.push(filename); }};
            },
        }},
        'gi://GLib': {default: {}},
        './utils.js': utils,
        './logger.js': {Logger: logger},
        './settings.js': schemas,
    });
    const shared = new Settings();
    shared.getInt = () => 10;
    const previous = {id: 'old', path: '/cache/old', timestamp: 1};
    const current = {id: 'current', path: '/cache/current', timestamp: 2};
    shared.records = [JSON.stringify(previous)];
    const older = new HistoryController('/cache/');
    const newer = new HistoryController('/cache/');
    older._settings = shared;
    newer._settings = shared;
    const save = shared.setStrv.bind(shared);
    shared.setStrv = () => { throw new Error('save failed'); };
    assert.throws(() => older.insert([current]), /save failed/);
    shared.setStrv = save;
    newer.clear();
    assert.deepEqual(deleted, ['/cache/old']);
    assert.deepEqual(shared.records, []);
});

test('같은 파일 URL은 내용이 바뀌어도 제외하고 다른 URL은 선택한다', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'source-history-'));
    const firstPath = path.join(directory, 'first.jpg');
    const secondPath = path.join(directory, 'second.jpg');
    t.after(() => {
        fs.unlinkSync(firstPath);
        fs.unlinkSync(secondPath);
        fs.rmdirSync(directory);
    });
    fs.writeFileSync(firstPath, 'first content');
    fs.writeFileSync(secondPath, 'second image');

    const state = new WallhavenState(new Settings());
    const adapter = new LocalFolderAdapter('1', 'first');
    adapter.setSelectionState(state);
    let imagePath = firstPath;
    adapter._listDirectory = () => [{get_uri: () => pathToFileURL(imagePath).href}];
    const [image] = await adapter.requestRandomImage(1);
    image.adapter = {id: '1', type: SourceType.LOCAL_FOLDER};
    state.recordApplied([image]);
    state.releaseReservations();

    fs.writeFileSync(firstPath, 'changed content');
    assert.equal(fs.readFileSync(firstPath, 'utf8'), 'changed content');
    await assert.rejects(adapter.requestRandomImage(1), error => Array.isArray(error) && error.length === 0);
    imagePath = secondPath;
    assert.equal((await adapter.requestRandomImage(1))[0].source.imageDownloadUrl, pathToFileURL(secondPath).href);
});

test('HTTP 오류와 이미지가 아닌 응답을 다운로드 성공으로 처리하지 않는다', async () => {
    let status = 404;
    let validImage = false;
    let writes = 0;
    let deleted = 0;
    let cleanupError = null;
    const {BaseAdapter: DownloadAdapter} = load('src/adapter/baseAdapter.ts', {
        'gi://Gio': {default: {
            FileCreateFlags: {NONE: 0},
            file_new_for_path() {
                return {
                    replace() {
                        writes++;
                        return {write_all() {}, close() {}};
                    },
                    delete() {
                        deleted++;
                        if (cleanupError)
                            throw cleanupError;
                    },
                };
            },
        }},
        'gi://GdkPixbuf': {default: {Pixbuf: {new_from_file() {
            if (!validImage)
                throw new Error('not an image');
        }}}},
        './../settings.js': schemas,
        './../history.js': {HistoryEntry},
        './../logger.js': {Logger: logger},
        './../soupBowl.js': {SoupBowl},
    });
    const adapter = new DownloadAdapter({id: '1', name: null, defaultName: 'test', schemaID: 'test', schemaPath: '/test'});
    adapter._bowl = {
        newGetMessage: () => ({status_code: status}),
        async send_and_receive() { return new TextEncoder().encode('response'); },
    };
    const image = new HistoryEntry(null, 'test', 'https://example.test/image.jpg');
    await assert.rejects(adapter.fetchFile(image), /HTTP 404/);
    assert.equal(writes, 0);
    status = 200;
    await assert.rejects(adapter.fetchFile(image), /valid image/);
    assert.equal(deleted, 1);
    cleanupError = new Error('cleanup failed');
    await assert.rejects(adapter.fetchFile(image), error =>
        error instanceof AggregateError && error.cause === cleanupError &&
        error.errors.some(failure => failure.message === 'not an image'));
    validImage = true;
    assert.equal(await adapter.fetchFile(image), image);
});

test('모든 비 Wallhaven 소스는 동일 URL을 소스별로 독립적으로 제외한다', async () => {
    const imageUrl = values['image-url'];
    const cases = [
        [UnsplashAdapter, SourceType.UNSPLASH, [{
            urls: {raw: imageUrl}, links: {html: imageUrl}, user: {name: 'user', links: {html: imageUrl}},
        }]],
        [RedditAdapter, SourceType.REDDIT, {data: {children: [{data: {
            post_hint: 'image', over_18: false, subreddit_name_prefixed: 'r/test', permalink: 'post',
            preview: {images: [{source: {url: imageUrl}}]},
        }}]}}],
        [GenericJsonAdapter, SourceType.GENERIC_JSON, {image: imageUrl}],
        [LocalFolderAdapter, SourceType.LOCAL_FOLDER, null],
        [UrlSourceAdapter, SourceType.STATIC_URL, null],
    ];

    for (const [Adapter, type, body] of cases) {
        response = body;
        const settings = new Settings();
        const state = new WallhavenState(settings);
        const first = new Adapter('1', 'first');
        const second = new Adapter('2', 'second');
        first.setSelectionState(state);
        second.setSelectionState(state);
        const [image] = await first.requestRandomImage(1);
        image.adapter = {id: '1', type};
        state.recordApplied([image]);
        state.releaseReservations();

        await assert.rejects(first.requestRandomImage(1), error => Array.isArray(error) && error.length === 0, Adapter.name);
        const [other] = await second.requestRandomImage(1);
        assert.equal(other.source.imageDownloadUrl, image.source.imageDownloadUrl, Adapter.name);
        state.releaseReservations();
        const restarted = new WallhavenState(settings);
        first.setSelectionState(restarted);
        await assert.rejects(first.requestRandomImage(1), error => Array.isArray(error) && error.length === 0, Adapter.name);
        restarted.clear();
        assert.equal((await first.requestRandomImage(1)).length, 1, Adapter.name);
    }
});
