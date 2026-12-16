const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

let monotonicTime = 0;
const timers = new Map();
let nextTimer = 1;
const glib = {
    PRIORITY_DEFAULT: 0,
    SOURCE_CONTINUE: true,
    get_monotonic_time: () => monotonicTime,
    timeout_add(_priority, _interval, callback) {
        const id = nextTimer++;
        timers.set(id, callback);
        return id;
    },
    source_remove(id) { return timers.delete(id); },
};
const timingLogs = [];

function loadModule(file, dependencies) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
        .replaceAll('import.meta.url', '"file:///test"');
    const compiled = ts.transpileModule(source, {
        compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
    }).outputText;
    const module = {exports: {}};
    function requireDependency(name) {
        if (!(name in dependencies))
            throw new Error(`Unexpected dependency: ${name}`);
        return dependencies[name];
    }
    vm.runInThisContext(`(function (require, module, exports) { ${compiled}\n})`, {filename: file})(
        requireDependency, module, module.exports
    );
    return module.exports;
}

class Settings {
    static desktopValues = {};

    constructor(schema = '') {
        this.schema = schema;
        this.values = {
            'wallhaven-used-ids': [],
            'source-used-images': [],
            'keyword': '',
            'api-key': '',
            'minimal-resolution': '1920x1080',
            'aspect-ratios': '16x9',
            'category-general': true,
            'allow-sfw': true,
            ...Settings.desktopValues[schema],
        };
    }
    listKeys() { return Object.keys(this.values); }
    getStrv(key) { return [...(this.values[key] ?? [])]; }
    setStrv(key, value) { this.values[key] = [...value]; }
    getString(key) { return this.values[key] ?? ''; }
    getBoolean(key) { return this.values[key] ?? false; }
    getInt() { return 0; }
}

class HistoryEntry {
    timestamp = Date.now();

    constructor(_author, source, url) {
        this.source = {source, imageDownloadUrl: url, imageLinkUrl: url};
        this.path = url;
        this.id = url;
    }
}

const {WallhavenState} = loadModule('src/wallhavenState.ts', {
    './history.js': {HistoryEntry},
    './settings.js': {Settings},
    './utils.js': {SourceType: {WALLHAVEN: 1}},
});

class BaseAdapter {
    constructor() {
        this._settings = BaseAdapter.settings;
        this._sourceName = 'Wallhaven';
        this._bowl = BaseAdapter.bowl;
    }
    _isImageBlocked(filename) { return BaseAdapter.blocked.has(filename); }
}
BaseAdapter.blocked = new Set();

const {WallhavenAdapter, WallhavenSearchError} = loadModule('src/adapter/wallhaven.ts', {
    'gi://Gio': {default: {}},
    'gi://GdkPixbuf': {default: {}},
    'gi://GLib': {default: glib},
    'resource:///org/gnome/shell/ui/main.js': {layoutManager: {}},
    './../settings.js': {RWG_SETTINGS_SCHEMA_PATH: '/test'},
    './../utils.js': {
        fileName: url => url.split('/').pop(),
        getRandomNumber: () => 0,
    },
    './../adapter/baseAdapter.js': {BaseAdapter},
    './../history.js': {HistoryEntry},
    './../logger.js': {Logger: {debug() {}, error() {}, warn() {}, info(message) { timingLogs.push(message); }}},
    './../wallhavenState.js': {WallhavenState},
});

const {WallpaperManager, WallpaperApplyError, Mode} = loadModule('src/manager/wallpaperManager.ts', {
    './../settings.js': {Settings},
    './../utils.js': {},
    'gettext': {gettext: value => value},
});

const utils = loadModule('src/utils.ts', {
    'gi://Gio': {default: {}},
    'gi://GLib': {default: glib},
    './manager/defaultWallpaperManager.js': {},
    './manager/hydraPaper.js': {},
    './manager/superPaper.js': {},
    './logger.js': {},
    './settings.js': {Settings},
});

const defaultUtils = {
    isImageMerged: () => false,
    PictureUriApplyError: utils.PictureUriApplyError,
    setPictureUriOfSettingsObject(settings) {
        if (settings.schema === 'org.gnome.desktop.screensaver')
            throw new Error('lock screen write failed');
    },
};

const {DefaultWallpaperManager} = loadModule('src/manager/defaultWallpaperManager.ts', {
    '../utils.js': defaultUtils,
    './wallpaperManager.js': {WallpaperManager, WallpaperApplyError},
    '../logger.js': {Logger: {warn() {}}},
    '../settings.js': {Settings},
});

const {ExternalWallpaperManager} = loadModule('src/manager/externalWallpaperManager.ts', {
    'gi://Gio': {default: {}},
    'gi://GLib': {default: {}},
    '../utils.js': {},
    './defaultWallpaperManager.js': {DefaultWallpaperManager},
    './wallpaperManager.js': {Mode, WallpaperManager, WallpaperApplyError},
    '../logger.js': {Logger: {debug() {}}},
});

const notifications = [];
const {WallpaperController} = loadModule('src/wallpaperController.ts', {
    'gi://Gio': {default: {_promisify() {}, File: {prototype: {}}}},
    'gi://GLib': {default: glib},
    'resource:///org/gnome/shell/extensions/extension.js': {Extension: {}},
    './history.js': {HistoryEntry},
    './settings.js': {Settings},
    './utils.js': utils,
    './timer.js': {},
    './logger.js': {Logger: {debug() {}, info(message) { timingLogs.push(message); }, warn() {}, error() {}}},
    './manager/wallpaperManager.js': {Mode, WallpaperApplyError},
    './notifications.js': {Notification: {
        newWallpaper() { notifications.push('success'); },
        fetchWallpaperFailed() { notifications.push('failure'); },
    }},
    './adapter/genericJson.js': {},
    './adapter/localFolder.js': {},
    './adapter/reddit.js': {},
    './adapter/unsplash.js': {UnsplashAdapter: class {
        setSelectionState(state) { this.state = state; }
    }},
    './adapter/urlSource.js': {},
    './adapter/wallhaven.js': {WallhavenAdapter, WallhavenSearchError},
    './wallhavenState.js': {WallhavenState},
});

function candidate(id) {
    return {
        id,
        url: `https://wallhaven.cc/w/${id}`,
        path: `https://w.wallhaven.cc/full/${id.slice(0, 2)}/wallhaven-${id}.jpg`,
    };
}

function entry(id) {
    const image = candidate(id);
    const result = new HistoryEntry(null, 'Wallhaven', image.path);
    result.source.imageLinkUrl = image.url;
    result.adapter = {id: '1', type: 1};
    return result;
}

function record(state, image, source = '1') {
    image.adapter = {id: source, type: 1};
    state.recordApplied([image]);
}

function used(settings) {
    return settings.getStrv('source-used-images').map(value => JSON.parse(value));
}

function setup(pages) {
    const settings = new Settings();
    const requests = [];
    BaseAdapter.settings = settings;
    BaseAdapter.blocked = new Set();
    BaseAdapter.bowl = {
        newGetMessage(url) {
            return {url, request_headers: {append() {}}, response_headers: {get_one() { return null; }}};
        },
        async send_and_receive(message) {
            requests.push(new URL(message.url));
            const page = pages[requests.length - 1];
            if (!page)
                throw new Error('Unexpected request');
            message.status_code = 200;
            return new TextEncoder().encode(JSON.stringify(page));
        },
    };
    return {settings, requests};
}

function page(number, ids, last = 2) {
    return {
        data: ids.map(candidate),
        meta: {seed: 'abc123', current_page: number, last_page: last, per_page: 24, total: ids.length},
    };
}

test('기존 공통 기록은 무시하고 소스별 적용 기록을 재시작 후에도 유지한다', async () => {
    const {settings} = setup([page(1, ['abc123'], 1)]);
    settings.setStrv('wallhaven-used-ids', ['abc123']);
    const state = new WallhavenState(settings);
    assert.equal(state.reserve('1', 'abc123'), true);
    state.releaseReservations();
    record(state, entry('def456'));
    const restarted = new WallhavenState(settings);
    assert.equal(restarted.reserve('1', 'abc123'), true);
    assert.equal(restarted.reserve('1', 'def456'), false);
    assert.equal(restarted.reserve('2', 'def456'), true);
    state.releaseReservations();
    const [image] = await new WallhavenAdapter('1', null, state).requestRandomImage(1);
    assert.equal(image.source.imageLinkUrl, candidate('abc123').url);
});

test('동시에 존재하는 상태는 서로의 기록을 덮어쓰거나 비운 기록을 복구하지 않는다', () => {
    const settings = new Settings();
    const older = new WallhavenState(settings);
    const newer = new WallhavenState(settings);
    record(newer, entry('abc123'));
    record(older, entry('def456'));
    assert.deepEqual(used(settings), [['1', 'abc123'], ['1', 'def456']]);
    newer.refreshUsed();
    assert.equal(newer.reserve('1', 'def456'), false);

    newer.clear();
    record(older, entry('ghi789'));
    assert.deepEqual(used(settings), [['1', 'ghi789']]);
});

test('남은 후보를 소비한 뒤 같은 seed의 다음 페이지를 사용한다', async () => {
    const {settings, requests} = setup([page(1, ['abc123', 'def456']), page(2, ['ghi789'])]);
    const state = new WallhavenState(settings, []);
    const first = new WallhavenAdapter('1', null, state);
    const [image1] = await first.requestRandomImage(1);
    record(state, image1);
    state.releaseReservations();
    const second = new WallhavenAdapter('1', null, state);
    const [image2] = await second.requestRandomImage(1);
    assert.equal(requests.length, 1);
    assert.equal(image2.source.imageLinkUrl, candidate('def456').url);
    record(state, image2);
    state.releaseReservations();
    const [image3] = await second.requestRandomImage(1);
    assert.equal(image3.source.imageLinkUrl, candidate('ghi789').url);
    assert.equal(requests[1].searchParams.get('page'), '2');
    assert.equal(requests[1].searchParams.get('seed'), 'abc123');
});

test('응답 seed가 달라도 최초 seed로 순회하며 사용한 이미지를 제외한다', async () => {
    const secondPage = page(2, ['abc123', 'def456'], 3);
    secondPage.meta.seed = 'h5e1dQ';
    const thirdPage = page(3, ['def456', 'ghi789'], 3);
    thirdPage.meta.seed = 'ktAr0V';
    const {settings, requests} = setup([page(1, ['abc123'], 3), secondPage, thirdPage]);
    const state = new WallhavenState(settings, []);
    const adapter = new WallhavenAdapter('1', null, state);

    for (const id of ['abc123', 'def456', 'ghi789']) {
        const [image] = await adapter.requestRandomImage(1);
        assert.equal(image.source.imageLinkUrl, candidate(id).url);
        record(state, image);
        state.releaseReservations();
    }

    assert.deepEqual(requests.map(request => request.searchParams.get('page')), ['1', '2', '3']);
    assert.deepEqual(requests.map(request => request.searchParams.get('seed')), [null, 'abc123', 'abc123']);
});

test('조건이 바뀌면 검색 상태만 초기화하고 사용 기록을 유지한다', async () => {
    const {settings, requests} = setup([page(1, ['abc123', 'def456']), page(1, ['abc123', 'ghi789'])]);
    const state = new WallhavenState(settings, []);
    const adapter = new WallhavenAdapter('1', null, state);
    const [image] = await adapter.requestRandomImage(1);
    record(state, image);
    state.releaseReservations();
    settings.values.keyword = 'nature';
    const [next] = await adapter.requestRandomImage(1);
    assert.equal(next.source.imageLinkUrl, candidate('ghi789').url);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].searchParams.get('page'), '1');
    assert.equal(requests[1].searchParams.get('q'), 'nature');
});

test('서로 다른 소스는 동일한 후보의 사용 기록과 검색을 따로 관리한다', async () => {
    const {settings, requests} = setup([page(1, ['abc123'], 1), page(1, ['abc123'], 1)]);
    const state = new WallhavenState(settings, []);
    const first = new WallhavenAdapter('1', null, state);
    const second = new WallhavenAdapter('2', null, state);
    const [image] = await first.requestRandomImage(1);
    assert.equal(image.source.imageLinkUrl, candidate('abc123').url);
    await assert.rejects(second.requestRandomImage(1), /No eligible Wallhaven images/);
    record(state, image);
    state.releaseReservations();
    const [other] = await second.requestRandomImage(1);
    assert.equal(other.source.imageLinkUrl, candidate('abc123').url);
    state.releaseReservations();
    assert.equal(state.reserve('1', 'abc123'), false);
    assert.equal(state.reserve('2', 'abc123'), true);
    assert.equal(requests.length, 2);
});

test('검색 설정을 변경했다 되돌리면 이전 seed와 페이지를 사용하지 않는다', async () => {
    const {settings, requests} = setup([
        page(1, ['abc123', 'def456']),
        page(1, ['ghi789']),
        page(1, ['jkl012']),
    ]);
    const state = new WallhavenState(settings);
    const adapter = new WallhavenAdapter('1', null, state);
    const [first] = await adapter.requestRandomImage(1);
    record(state, first);
    state.releaseReservations();
    settings.values.keyword = 'nature';
    await adapter.requestRandomImage(1);
    state.releaseReservations();
    settings.values.keyword = '';
    const [again] = await adapter.requestRandomImage(1);
    assert.equal(again.source.imageLinkUrl, candidate('jkl012').url);
    assert.deepEqual(requests.map(request => request.searchParams.get('page')), ['1', '1', '1']);
    assert.deepEqual(requests.map(request => request.searchParams.get('seed')), [null, null, null]);
});

test('두 Wallhaven 소스는 각자의 seed와 페이지를 이어간다', async () => {
    const pages = [
        page(1, ['abc123']), page(1, ['def456']),
        page(2, ['ghi789']), page(2, ['jkl012']),
    ];
    pages[0].meta.seed = 'aaaaaa';
    pages[1].meta.seed = 'bbbbbb';
    const {settings, requests} = setup(pages);
    const state = new WallhavenState(settings);
    const first = new WallhavenAdapter('1', null, state);
    const second = new WallhavenAdapter('2', null, state);
    for (const [adapter, source] of [[first, '1'], [second, '2'], [first, '1'], [second, '2']]) {
        const [image] = await adapter.requestRandomImage(1);
        record(state, image, source);
        state.releaseReservations();
    }
    assert.deepEqual(requests.map(request => request.searchParams.get('page')), ['1', '1', '2', '2']);
    assert.deepEqual(requests.map(request => request.searchParams.get('seed')), [null, null, 'aaaaaa', 'bbbbbb']);
});

test('같은 타입의 서로 다른 소스는 각자의 어댑터로 선택한다', () => {
    const controller = Object.create(WallpaperController.prototype);
    controller._getRandomSource = () => ['1', '2'];
    controller._wallhavenState = new WallhavenState(new Settings());
    const adapters = controller._getRandomAdapter(2);
    assert.deepEqual(adapters.map(adapter => [adapter.id, adapter.imageCount]), [['1', 1], ['2', 1]]);
    assert.notEqual(adapters[0].adapter, adapters[1].adapter);
});

test('다른 이미지의 임시 파일명이 같아도 소스별 기록과 파일 경로를 구분한다', async () => {
    const settings = new Settings();
    const state = new WallhavenState(settings);
    const controller = Object.create(WallpaperController.prototype);
    controller.wallpaperLocation = '/cache';
    controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
    controller._wallhavenState = state;
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [];
    controller._getCurrentDisplayCount = () => 2;
    controller._getRandomAdapter = () => ['1', '2'].map(id => ({
        id, type: 1, imageCount: 1,
        adapter: {
            async requestRandomImage() {
                const image = entry(id === '1' ? 'abc123' : 'def456');
                image.id = '123_image.jpg';
                image.path = '/cache/123_image.jpg';
                return [image];
            },
            async fetchFile(value) { return value; },
        },
    }));
    controller._historyController = {history: [], insert() {}, getEntryByPath() { return null; }};
    const applied = [];
    controller._wallpaperManager = {async setWallpaper(paths) { applied.push(...paths); }};
    controller._runPostCommands = () => {};
    await controller.fetchNewWallpaper();
    assert.equal(new Set(applied).size, 2);
    assert.deepEqual(used(settings), [['1', 'abc123'], ['2', 'def456']]);
});

test('per_page가 문자열이거나 24가 아니어도 검색 응답을 허용한다', async () => {
    const stringPerPage = page(1, ['abc123'], 1);
    stringPerPage.meta.per_page = '24';
    const customPerPage = page(1, ['def456'], 1);
    customPerPage.meta.per_page = 64;
    const {settings} = setup([stringPerPage, customPerPage]);
    const state = new WallhavenState(settings, []);
    const [first] = await new WallhavenAdapter('1', null, state).requestRandomImage(1);
    const [second] = await new WallhavenAdapter('2', null, state).requestRandomImage(1);
    assert.equal(first.source.imageLinkUrl, candidate('abc123').url);
    assert.equal(second.source.imageLinkUrl, candidate('def456').url);
});

test('다운로드 실패한 후보는 기록하지 않고 다음 후보부터 다시 시도한다', async () => {
    const {settings, requests} = setup([page(1, ['abc123', 'def456'], 1)]);
    const state = new WallhavenState(settings);
    const adapter = new WallhavenAdapter('1', null, state);
    const [first] = await adapter.requestRandomImage(1);
    state.releaseReservations();
    const [second] = await adapter.requestRandomImage(1);
    state.releaseReservations();
    const [third] = await adapter.requestRandomImage(1);
    assert.equal(first.source.imageLinkUrl, candidate('abc123').url);
    assert.equal(second.source.imageLinkUrl, candidate('def456').url);
    assert.equal(third.source.imageLinkUrl, candidate('abc123').url);
    assert.deepEqual(used(settings), []);
    assert.equal(requests.length, 1);
});

test('검색 소진 시 사용한 이미지를 재사용하지 않고 이력 초기화 후 다시 선택한다', async () => {
    const {settings, requests} = setup([page(1, ['abc123'], 1), page(1, ['abc123'], 1)]);
    const state = new WallhavenState(settings);
    const adapter = new WallhavenAdapter('1', null, state);
    const [image] = await adapter.requestRandomImage(1);
    record(state, image);
    state.releaseReservations();
    await assert.rejects(adapter.requestRandomImage(1), /No eligible Wallhaven images/);
    state.clear();
    assert.deepEqual(used(settings), []);
    const restarted = new WallhavenState(settings);
    assert.equal(restarted.reserve('1', 'abc123'), true);
    const [again] = await adapter.requestRandomImage(1);
    assert.equal(again.source.imageLinkUrl, candidate('abc123').url);
    assert.equal(requests.length, 2);
});

test('사용·차단·예약 후보는 제외하고 부족하면 확보한 후보와 실패를 전달한다', async () => {
    const ids = ['abc123', 'def456', 'ghi789', 'jkl012'];
    const {settings, requests} = setup([page(1, ids, 1)]);
    const state = new WallhavenState(settings);
    record(state, entry('abc123'));
    BaseAdapter.blocked.add('wallhaven-def456.jpg');
    assert.equal(state.reserve('1', 'ghi789'), true);
    const adapter = new WallhavenAdapter('1', null, state);
    await assert.rejects(adapter.requestRandomImage(2), error => {
        assert.ok(error instanceof WallhavenSearchError);
        assert.match(error.message, /No eligible Wallhaven images/);
        assert.deepEqual(error.entries.map(image => image.source.imageLinkUrl), [candidate('jkl012').url]);
        return true;
    });
    state.releaseReservations();
    BaseAdapter.blocked.clear();
    const [next] = await adapter.requestRandomImage(1);
    assert.equal(next.source.imageLinkUrl, candidate('def456').url);
    assert.deepEqual(used(settings), [['1', 'abc123']]);
    assert.equal(requests.length, 1);
});

test('HTTP·rate limit·잘못된 페이지 오류는 소진으로 처리하지 않는다', async () => {
    for (const status of [500, 429, 200]) {
        const {settings, requests} = setup([
            page(1, ['abc123', 'def456'], 2),
            page(status === 200 ? 9 : 2, ['abc123'], 2),
        ]);
        const send = BaseAdapter.bowl.send_and_receive;
        BaseAdapter.bowl.send_and_receive = async message => {
            const bytes = await send(message);
            if (requests.length === 2)
                message.status_code = status;
            return bytes;
        };
        const state = new WallhavenState(settings);
        record(state, entry('abc123'));
        const adapter = new WallhavenAdapter('1', null, state);
        timingLogs.length = 0;
        await assert.rejects(adapter.requestRandomImage(2), error => {
            assert.deepEqual(error.entries.map(image => image.source.imageLinkUrl), [candidate('def456').url]);
            assert.match(error.message, status === 200 ? /Invalid Wallhaven/ : new RegExp(`HTTP ${status}`));
            return true;
        });
        assert.equal(requests[1].searchParams.get('page'), '2');
        assert.equal(state.reserve('1', 'abc123'), false);
        assert.deepEqual(used(settings), [['1', 'abc123']]);
        assert.ok(timingLogs.every(line => !line.includes('search exhausted')));
    }
});


test('손상된 다운로드 파일은 실패 후 제거한다', async () => {
    let deleted = false;
    const logs = [];
    class AdapterBase {
        constructor() {
            this._settings = new Settings();
            this._sourceName = 'Wallhaven';
            this._bowl = {
                newGetMessage() {
                    return {status_code: 200, request_headers: {append() {}}};
                },
                async send_and_receive() {
                    return new TextEncoder().encode('not an image');
                },
            };
        }
        _isImageBlocked() { return false; }
    }
    const {WallhavenAdapter: CorruptAdapter} = loadModule('src/adapter/wallhaven.ts', {
        'gi://Gio': {default: {
            FileCreateFlags: {NONE: 0},
            file_new_for_path() {
                return {
                    replace() {
                        return {
                            write_all() {},
                            close() {},
                        };
                    },
                    delete() { deleted = true; },
                };
            },
        }},
        'gi://GdkPixbuf': {default: {
            Pixbuf: {new_from_file() { throw new Error('invalid image'); }},
        }},
        'gi://GLib': {default: glib},
        'resource:///org/gnome/shell/ui/main.js': {layoutManager: {}},
        './../settings.js': {RWG_SETTINGS_SCHEMA_PATH: '/test'},
        './../utils.js': {fileName: value => value.split('/').pop()},
        './../adapter/baseAdapter.js': {BaseAdapter: AdapterBase},
        './../history.js': {HistoryEntry},
        './../logger.js': {Logger: {debug() {}, error() {}, warn() {}, info(message) { logs.push(message); }}},
        './../wallhavenState.js': {WallhavenState},
    });
    const corruptAdapter = new CorruptAdapter('1', null, new WallhavenState(new Settings(), []));
    await assert.rejects(
        corruptAdapter.fetchFile(entry('abc123')),
        error => error.cause instanceof Error && /invalid image/.test(error.cause.message)
    );
    assert.equal(deleted, true);
    assert.ok(logs.some(line => /network wait:/.test(line)));
    assert.ok(logs.some(line => /file write:/.test(line)));
    assert.ok(logs.some(line => /image validation:/.test(line)));
    assert.ok(logs.every(line => !line.includes('abc123')));
});

test('차단·사용 후보만 있으면 제한된 요청 후 실패하고 실패 후보는 재사용 가능하다', async () => {
    const {settings, requests} = setup([
        page(1, ['abc123', 'def456'], 5),
        page(2, ['abc123'], 5),
        page(3, ['abc123'], 5),
    ]);
    BaseAdapter.blocked.add('wallhaven-def456.jpg');
    const state = new WallhavenState(settings);
    record(state, entry('abc123'));
    const adapter = new WallhavenAdapter('1', null, state);
    await assert.rejects(adapter.requestRandomImage(1), /page limit/);
    assert.equal(requests.length, 3);
    assert.equal(state.reserve('1', 'ghi789'), true);
    state.releaseReservations();
    assert.equal(state.reserve('1', 'ghi789'), true);
});

test('적용 실패를 전달하고 성공한 적용만 사용 기록에 남긴다', async () => {
    class Manager extends WallpaperManager {
        async _setBackground() { throw new Error('apply failed'); }
        async _setLockScreen() {}
    }
    await assert.rejects(new Manager().setWallpaper(['image'], Mode.BACKGROUND), /apply failed/);

    const settings = new Settings();
    const state = new WallhavenState(settings, []);
    const image = entry('abc123');
    const controller = Object.create(WallpaperController.prototype);
    controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => true};
    controller._wallhavenState = state;
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [];
    controller._historyController = {history: [], insert() { throw new Error('unexpected history write'); }};
    controller._wallpaperManager = {async setWallpaper() { throw new Error('apply failed'); }};
    controller._getCurrentDisplayCount = () => 1;
    controller._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 1,
        adapter: {async requestRandomImage() { return [image]; }, async fetchFile(value) { return value; }},
    }];
    notifications.length = 0;
    await assert.rejects(controller.fetchNewWallpaper(), /apply failed/);
    assert.deepEqual(used(settings), []);
    assert.deepEqual(notifications, ['failure']);
});

test('교체 단계와 실패 총 시간을 기록하고 지연 감시를 종료한다', async () => {
    const state = new WallhavenState(new Settings(), []);
    const image = entry('abc123');
    const controller = Object.create(WallpaperController.prototype);
    controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
    controller._wallhavenState = state;
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [];
    controller._getCurrentDisplayCount = () => 1;
    controller._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 1,
        adapter: {
            async requestRandomImage() {
                monotonicTime += 400_000;
                [...timers.values()][0]();
                return [image];
            },
            async fetchFile(value) { return value; },
        },
    }];
    controller._historyController = {history: []};
    controller._wallpaperManager = {async setWallpaper() { throw new Error('apply failed'); }};
    timingLogs.length = 0;
    monotonicTime = 0;
    await assert.rejects(controller.fetchNewWallpaper(), /apply failed/);
    assert.ok(timingLogs.some(line => /event loop delay: 300 ms/.test(line)));
    assert.ok(timingLogs.some(line => /image selection: 400 ms/.test(line)));
    assert.ok(timingLogs.some(line => /image fetching:/.test(line)));
    assert.ok(timingLogs.some(line => /wallpaper apply:/.test(line)));
    assert.ok(timingLogs.some(line => /wallpaper change total \(failed\): 400 ms/.test(line)));
    assert.equal(timers.size, 0);
    assert.ok(timingLogs.every(line => !line.includes(image.source.imageDownloadUrl)));
});

test('성공한 교체의 이력과 전체 처리 시간을 기록한다', async () => {
    const state = new WallhavenState(new Settings(), []);
    const image = entry('abc123');
    const controller = Object.create(WallpaperController.prototype);
    controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
    controller._wallhavenState = state;
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [() => { monotonicTime += 100_000; }];
    controller._getCurrentDisplayCount = () => 1;
    controller._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 1,
        adapter: {async requestRandomImage() { return [image]; }, async fetchFile(value) { return value; }},
    }];
    controller._historyController = {history: [], insert() {}, getEntryByPath() { return null; }};
    controller._wallpaperManager = {async setWallpaper() { monotonicTime += 50_000; }};
    controller._runPostCommands = () => {};
    timingLogs.length = 0;
    monotonicTime = 0;
    await controller.fetchNewWallpaper();
    assert.ok(timingLogs.some(line => /wallpaper apply: 50 ms/.test(line)));
    assert.ok(timingLogs.some(line => /history update:/.test(line)));
    assert.ok(timingLogs.some(line => /wallpaper change total \(success\): 150 ms/.test(line)));
    assert.equal(timers.size, 0);
});

test('교체 중 확장을 비활성화하면 이벤트 루프 감시를 제거한다', async () => {
    let finishSearch;
    const controller = Object.create(WallpaperController.prototype);
    controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
    controller._backendConnection = {setBoolean() {}};
    controller._observedValues = [];
    controller._observedBackgroundValues = [];
    controller._wallhavenState = new WallhavenState(new Settings(), []);
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [];
    controller._getCurrentDisplayCount = () => 1;
    controller._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 1,
        adapter: {requestRandomImage: () => new Promise(resolve => { finishSearch = resolve; })},
    }];
    const pending = controller.fetchNewWallpaper();
    await Promise.resolve();
    assert.equal(timers.size, 1);
    controller.cleanup();
    assert.equal(timers.size, 0);
    finishSearch([]);
    await assert.rejects(pending, /Unable to request new images/);
    assert.equal(timers.size, 0);
});

test('메뉴와 설정의 이력 비우기는 가져오기 완료 후 기록과 검색 상태를 초기화한다', async () => {
    for (const viaSettings of [false, true]) {
        let finishSearch;
        const events = [];
        const settings = new Settings();
        const state = new WallhavenState(settings);
        const previousSearch = state.getSearch('1', 'config', 'query');
        previousSearch.seed = 'abc123';
        record(state, entry('abc123'));
        const controller = Object.create(WallpaperController.prototype);
        controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
        controller._wallhavenState = state;
        controller._startLoadingHooks = [];
        controller._stopLoadingHooks = [];
        controller._historyController = {
            history: [],
            insert() { events.push('insert'); },
            clear() { events.push('clear'); },
            getEntryByPath() { return null; },
        };
        controller._wallpaperManager = {async setWallpaper() { events.push('apply'); }};
        controller._getCurrentDisplayCount = () => 1;
        controller._getRandomAdapter = () => [{
            id: '1', type: 1, imageCount: 1,
            adapter: {
                requestRandomImage: () => new Promise(resolve => { finishSearch = resolve; }),
                async fetchFile(value) { return value; },
            },
        }];
        controller._runPostCommands = () => {};
        controller.update = () => {};
        controller._backendConnection = {getBoolean: () => true, setBoolean() {}};

        const pending = controller.fetchNewWallpaper();
        await Promise.resolve();
        if (viaSettings)
            controller._clearHistory();
        else
            controller.deleteHistory();
        assert.deepEqual(events, []);
        finishSearch([entry('def456')]);
        await pending;
        assert.deepEqual(events, ['apply', 'insert', 'clear']);
        assert.deepEqual(used(settings), []);
        assert.equal(new WallhavenState(settings).reserve('1', 'def456'), true);
        assert.equal(state.getSearch('1', 'config', 'query').seed, null);
    }
});

test('재활성화 후 이력 비우기는 이전 가져오기 완료를 기다린다', async () => {
    let finishSearch;
    let finishNewSearch;
    const events = [];
    const settings = new Settings();
    const older = Object.create(WallpaperController.prototype);
    older._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
    older._backendConnection = {setBoolean() {}};
    older._observedValues = [];
    older._observedBackgroundValues = [];
    older._wallhavenState = new WallhavenState(settings);
    older._startLoadingHooks = [];
    older._stopLoadingHooks = [];
    older._historyController = {
        history: [],
        insert() { events.push('insert'); },
        getEntryByPath() { return null; },
    };
    older._wallpaperManager = {async setWallpaper() { events.push('apply'); }};
    older._getCurrentDisplayCount = () => 1;
    older._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 1,
        adapter: {
            requestRandomImage: () => new Promise(resolve => { finishSearch = resolve; }),
            async fetchFile(value) { return value; },
        },
    }];
    older._runPostCommands = () => {};
    const pending = older.fetchNewWallpaper();
    await Promise.resolve();
    older.cleanup();

    const newer = Object.create(WallpaperController.prototype);
    newer._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
    newer._wallhavenState = new WallhavenState(settings);
    newer._startLoadingHooks = [];
    newer._stopLoadingHooks = [];
    newer._historyController = {
        history: [],
        clear() { events.push('clear'); },
        insert() { events.push('new insert'); },
        getEntryByPath() { return null; },
    };
    newer._wallpaperManager = {async setWallpaper() { events.push('new apply'); }};
    newer._getCurrentDisplayCount = () => 1;
    newer._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 1,
        adapter: {
            requestRandomImage: () => new Promise(resolve => { finishNewSearch = resolve; }),
            async fetchFile(value) { return value; },
        },
    }];
    newer._runPostCommands = () => {};
    newer.deleteHistory();
    const queued = newer.fetchNewWallpaper();
    await newer.fetchNewWallpaper();
    assert.deepEqual(events, []);
    finishSearch([entry('def456')]);
    await pending;
    await Promise.resolve();
    assert.deepEqual(events, ['apply', 'insert', 'clear']);
    assert.deepEqual(used(settings), []);
    assert.equal(new WallhavenState(settings).reserve('1', 'def456'), true);
    finishNewSearch([entry('ghi789')]);
    await queued;
    assert.deepEqual(events, ['apply', 'insert', 'clear', 'new apply', 'new insert']);
    assert.deepEqual(used(settings), [['1', 'ghi789']]);
});

test('대기 중 비활성화한 컨트롤러는 나중에 가져오지 않는다', async () => {
    let finishSearch;
    const older = Object.create(WallpaperController.prototype);
    older._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
    older._wallhavenState = new WallhavenState(new Settings());
    older._startLoadingHooks = [];
    older._stopLoadingHooks = [];
    older._getCurrentDisplayCount = () => 1;
    older._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 1,
        adapter: {requestRandomImage: () => new Promise(resolve => { finishSearch = resolve; })},
    }];
    const pending = older.fetchNewWallpaper();
    await Promise.resolve();

    const newer = Object.create(WallpaperController.prototype);
    newer._backendConnection = {setBoolean() {}};
    newer._observedValues = [];
    newer._observedBackgroundValues = [];
    newer._getRandomAdapter = () => { throw new Error('disabled controller started fetching'); };
    const queued = newer.fetchNewWallpaper();
    const cancelled = assert.rejects(queued, /cancelled.*disabled/);
    newer.cleanup();
    finishSearch([]);
    await assert.rejects(pending, /Unable to request new images/);
    await cancelled;
});

test('자동 가져오기 중 타이머가 정리되면 완료 후 다시 예약하지 않는다', async () => {
    let finishCallback;
    const {AFTimer} = loadModule('src/timer.ts', {
        'gi://GLib': {default: {...glib, SOURCE_REMOVE: false}},
        './logger.js': {Logger: {debug() {}, error() {}}},
        './settings.js': {Settings},
    });
    const timer = AFTimer.getTimer();
    timer._settings = {getInt64: () => 1, setInt64() {}};
    timer.remainingMinutes = () => 1;
    timer._surpassedInterval = () => true;
    timer.registerCallback(() => new Promise(resolve => { finishCallback = resolve; }));
    const pending = timer.start();
    AFTimer.destroy();
    finishCallback();
    await pending;
    assert.equal(timers.size, 0);

    const active = AFTimer.getTimer();
    active._settings = {getInt64: () => 1, setInt64() {}};
    active.remainingMinutes = () => 1;
    active._surpassedInterval = () => true;
    active.registerCallback(async () => {});
    await active.start();
    assert.equal(timers.size, 1);
    AFTimer.destroy();
    assert.equal(timers.size, 0);
});

test('가져오기가 실패해도 대기 중인 이력 비우기를 수행한다', async () => {
    let finishSearch;
    const events = [];
    const settings = new Settings();
    const state = new WallhavenState(settings);
    record(state, entry('abc123'));
    const controller = Object.create(WallpaperController.prototype);
    controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
    controller._wallhavenState = state;
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [];
    controller._historyController = {clear() { events.push('clear'); }};
    controller._getCurrentDisplayCount = () => 1;
    controller._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 1,
        adapter: {requestRandomImage: () => new Promise(resolve => { finishSearch = resolve; })},
    }];
    const pending = controller.fetchNewWallpaper();
    await Promise.resolve();
    controller.deleteHistory();
    finishSearch([]);
    await assert.rejects(pending, /Unable to request new images/);
    assert.deepEqual(events, ['clear']);
    assert.deepEqual(used(settings), []);
});

test('대기 중 이력 비우기가 실패하면 가져오기 결과와 함께 오류를 전달한다', async () => {
    for (const fetchFails of [false, true]) {
        let finishSearch;
        const clearError = new Error('clear failed');
        const controller = Object.create(WallpaperController.prototype);
        controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
        controller._wallhavenState = new WallhavenState(new Settings());
        controller._startLoadingHooks = [];
        let stopped = false;
        controller._stopLoadingHooks = [() => { stopped = true; }];
        controller._historyController = {
            history: [],
            clear() { throw clearError; },
            insert() {},
            getEntryByPath() { return null; },
        };
        controller._wallpaperManager = {async setWallpaper() {}};
        controller._getCurrentDisplayCount = () => 1;
        controller._getRandomAdapter = () => [{
            id: '1', type: 1, imageCount: 1,
            adapter: {
                requestRandomImage: () => new Promise(resolve => { finishSearch = resolve; }),
                async fetchFile(image) { return image; },
            },
        }];
        controller._runPostCommands = () => {};
        const pending = controller.fetchNewWallpaper();
        await Promise.resolve();
        controller.deleteHistory();
        finishSearch(fetchFails ? [] : [entry('abc123')]);
        await assert.rejects(pending, error => fetchFails
            ? error instanceof AggregateError && error.cause === clearError &&
                error.errors[1] === clearError && /Unable to request new images/.test(error.errors[0].message)
            : error === clearError);
        assert.equal(stopped, true);
    }
});

test('소진 후 차단 후보만 남아도 설정에 따라 실패 알림을 표시한다', async () => {
    const {settings} = setup([page(1, ['abc123'], 1)]);
    BaseAdapter.blocked.add('wallhaven-abc123.jpg');
    const state = new WallhavenState(settings, [entry('abc123')]);
    const adapter = new WallhavenAdapter('1', null, state);
    const controller = Object.create(WallpaperController.prototype);
    let enabled = false;
    controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => enabled};
    controller._wallhavenState = state;
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [];
    controller._getCurrentDisplayCount = () => 1;
    controller._getRandomAdapter = () => [{id: '1', type: 1, imageCount: 1, adapter}];
    notifications.length = 0;
    await assert.rejects(controller.fetchNewWallpaper(), /Unable to request new images/);
    assert.deepEqual(notifications, []);
    enabled = true;
    await assert.rejects(controller.fetchNewWallpaper(), /Unable to request new images/);
    assert.deepEqual(notifications, ['failure']);
});

test('다중 화면에서 일부 다운로드 실패 시 기존 이력으로 보충한다', async () => {
    const settings = new Settings();
    const state = new WallhavenState(settings, []);
    const image = entry('abc123');
    const existing = entry('def456');
    const failed = entry('ghi789');
    const controller = Object.create(WallpaperController.prototype);
    const applied = [];
    const history = [];
    controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
    controller._wallhavenState = state;
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [];
    controller._historyController = {
        history: [existing], getRandom: () => existing, getEntryByPath: () => null,
        insert: values => history.push(...values),
    };
    controller._wallpaperManager = {async setWallpaper(paths) { applied.push(...paths); }};
    controller._getCurrentDisplayCount = () => 2;
    controller._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 2,
        adapter: {
            async requestRandomImage() { return [image, failed]; },
            async fetchFile(value) {
                if (value === failed)
                    throw new Error('download failed');
                return value;
            },
        },
    }];
    controller._runPostCommands = () => {};
    notifications.length = 0;
    timingLogs.length = 0;
    await assert.rejects(controller.fetchNewWallpaper(), /Some new wallpapers could not be fetched/);
    assert.deepEqual(applied, [image.path, existing.path]);
    assert.deepEqual(used(settings), [['1', 'abc123']]);
    assert.deepEqual(history, [image]);
    assert.deepEqual(notifications, []);
    assert.ok(timingLogs.some(line => /wallpaper change total \(partial\):/.test(line)));
    assert.equal(timers.size, 0);
});

test('적용이 부분적으로 실패하면 실제로 적용된 ID만 기록한다', async () => {
    class Manager extends WallpaperManager {
        async _setBackground() {}
        async _setLockScreen() { throw new Error('lock screen failed'); }
    }
    const settings = new Settings();
    const state = new WallhavenState(settings, []);
    const background = entry('abc123');
    const lockScreen = entry('def456');
    const controller = Object.create(WallpaperController.prototype);
    controller._settings = {getInt: () => Mode.BACKGROUND_AND_LOCKSCREEN_INDEPENDENT, getBoolean: () => true};
    controller._wallhavenState = state;
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [];
    const inserted = [];
    controller._historyController = {history: [], insert(entries) { inserted.push(...entries); }};
    controller._wallpaperManager = new Manager();
    controller._getCurrentDisplayCount = () => 1;
    controller._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 2,
        adapter: {
            async requestRandomImage() { return [background, lockScreen]; },
            async fetchFile(value) { return value; },
        },
    }];
    notifications.length = 0;
    await assert.rejects(controller.fetchNewWallpaper(), /Failed to apply all requested wallpapers/);
    assert.deepEqual(used(settings), [['1', 'abc123']]);
    assert.deepEqual(inserted.map(entry => entry.source.imageLinkUrl), [background.source.imageLinkUrl]);
    assert.deepEqual(notifications, ['failure']);
});

test('사용 ID 저장이 실패해도 부분 적용 이력은 보존한다', async () => {
    class Manager extends WallpaperManager {
        async _setBackground() {}
        async _setLockScreen() { throw new WallpaperApplyError(['/wallpaper'], new Error('lock screen failed')); }
    }
    const settings = new Settings();
    settings.setStrv = () => { throw new Error('settings write failed'); };
    const state = new WallhavenState(settings, []);
    const image = entry('abc123');
    image.path = '/wallpaper';
    const inserted = [];
    const controller = Object.create(WallpaperController.prototype);
    controller._settings = {getInt: () => Mode.BACKGROUND_AND_LOCKSCREEN, getBoolean: () => true};
    controller._wallhavenState = state;
    controller._startLoadingHooks = [];
    controller._stopLoadingHooks = [];
    controller._historyController = {history: [], insert(entries) { inserted.push(...entries); }};
    controller._wallpaperManager = new Manager();
    controller._getCurrentDisplayCount = () => 1;
    controller._getRandomAdapter = () => [{
        id: '1', type: 1, imageCount: 1,
        adapter: {async requestRandomImage() { return [image]; }, async fetchFile(value) { return value; }},
    }];
    notifications.length = 0;
    await assert.rejects(controller.fetchNewWallpaper(), error =>
        error instanceof AggregateError && /partially applied but recording failed/.test(error.message) &&
        error.cause === error.errors[1]);
    assert.deepEqual(inserted, [image]);
    assert.deepEqual(notifications, ['failure']);
});

test('외부 manager의 동기 설정 오류에서도 성공한 배경 경로를 전달한다', async () => {
    class Manager extends ExternalWallpaperManager {}
    await assert.rejects(
        new Manager().setWallpaper(['wallpaper'], Mode.BACKGROUND_AND_LOCKSCREEN),
        error => error instanceof WallpaperApplyError &&
            error.appliedPaths.includes('wallpaper') && /lock screen write failed/.test(error.message)
    );
});

test('외부 매니저 실행 후 설정 오류가 나도 적용된 경로를 전달한다', async () => {
    const {HydraPaper} = loadModule('src/manager/hydraPaper.ts', {
        'gi://Gio': {default: {_promisify() {}, Subprocess: {prototype: {}}}},
        '../utils.js': {},
        './../settings.js': {Settings},
        './externalWallpaperManager.js': {ExternalWallpaperManager},
        './wallpaperManager.js': {WallpaperApplyError},
    });
    const {Superpaper} = loadModule('src/manager/superPaper.ts', {
        '../utils.js': {},
        './externalWallpaperManager.js': {ExternalWallpaperManager},
        './wallpaperManager.js': {WallpaperApplyError},
    });
    const paths = ['/first', '/second'];
    const hydra = new HydraPaper();
    hydra._runExternal = async () => {};
    hydra._syncColorModes = async () => { throw new Error('sync failed'); };
    await assert.rejects(hydra.setWallpaper(paths, Mode.BACKGROUND),
        error => error instanceof WallpaperApplyError &&
            paths.every(path => error.appliedPaths.includes(path)));

    for (const Manager of [HydraPaper, Superpaper]) {
        const manager = new Manager();
        manager._runExternal = async () => {};
        manager._screensaverSettings.setString = () => { throw new Error('settings failed'); };
        await assert.rejects(manager.setWallpaper(paths, Mode.LOCKSCREEN),
            error => error instanceof WallpaperApplyError &&
                paths.every(path => error.appliedPaths.includes(path)));
    }
});

test('밝은 모드 설정 후 어두운 모드 설정이 실패하면 부분 적용을 보존한다', () => {
    const written = [];
    const settings = {
        listKeys: () => ['picture-uri', 'picture-uri-dark'],
        isWritable: key => key !== 'picture-uri-dark',
        setString: key => written.push(key),
    };
    assert.throws(() => utils.setPictureUriOfSettingsObject(settings, 'file:///wallpaper'),
        error => error instanceof utils.PictureUriApplyError && /picture-uri-dark/.test(error.message));
    assert.deepEqual(written, ['picture-uri']);
});

test('한 URI만 적용된 오류가 manager를 통해 성공 경로로 전달된다', async () => {
    const original = defaultUtils.setPictureUriOfSettingsObject;
    defaultUtils.setPictureUriOfSettingsObject = () => {
        throw new utils.PictureUriApplyError(new Error('dark write failed'));
    };
    try {
        const manager = new DefaultWallpaperManager();
        await assert.rejects(manager.setWallpaper(['/wallpaper'], Mode.BACKGROUND),
            error => error instanceof WallpaperApplyError &&
                error.appliedPaths.includes('/wallpaper') && /dark write failed/.test(error.message));
    } finally {
        defaultUtils.setPictureUriOfSettingsObject = original;
    }
});
