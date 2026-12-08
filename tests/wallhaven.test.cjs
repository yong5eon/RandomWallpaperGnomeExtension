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
}

class HistoryEntry {
    timestamp = Date.now();

    constructor(_author, source, url) {
        this.source = {source, imageDownloadUrl: url, imageLinkUrl: url};
        this.path = url;
    }
}

const {WallhavenState} = loadModule('src/wallhavenState.ts', {
    './history.js': {HistoryEntry},
    './settings.js': {Settings},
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
    './utils.js': {},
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
    './adapter/unsplash.js': {},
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
    return result;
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

test('기존 이력을 이관하고 적용된 ID를 재시작 후에도 제외한다', () => {
    const settings = new Settings();
    const state = new WallhavenState(settings, [entry('abc123')]);
    assert.equal(state.reserve('abc123'), false);
    assert.equal(state.reserve('def456'), true);
    state.recordApplied([entry('def456')]);
    const restarted = new WallhavenState(settings, []);
    assert.equal(restarted.reserve('abc123'), false);
    assert.equal(restarted.reserve('def456'), false);
    assert.equal(restarted.reserve('ghi789'), true);
});

test('남은 후보를 소비한 뒤 같은 seed의 다음 페이지를 사용한다', async () => {
    const {settings, requests} = setup([page(1, ['abc123', 'def456']), page(2, ['ghi789'])]);
    const state = new WallhavenState(settings, []);
    const first = new WallhavenAdapter('1', null, state);
    const [image1] = await first.requestRandomImage(1);
    state.recordApplied([image1]);
    state.releaseReservations();
    const second = new WallhavenAdapter('1', null, state);
    const [image2] = await second.requestRandomImage(1);
    assert.equal(requests.length, 1);
    assert.equal(image2.source.imageLinkUrl, candidate('def456').url);
    state.recordApplied([image2]);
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
        state.recordApplied([image]);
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
    state.recordApplied([image]);
    state.releaseReservations();
    settings.values.keyword = 'nature';
    const [next] = await adapter.requestRandomImage(1);
    assert.equal(next.source.imageLinkUrl, candidate('ghi789').url);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].searchParams.get('page'), '1');
    assert.equal(requests[1].searchParams.get('q'), 'nature');
});

test('다른 소스의 동일한 후보도 예약 중이거나 사용했으면 제외한다', async () => {
    const {settings} = setup([page(1, ['abc123']), page(1, ['abc123', 'def456'])]);
    const state = new WallhavenState(settings, []);
    const first = new WallhavenAdapter('1', null, state);
    const second = new WallhavenAdapter('2', null, state);
    const [image] = await first.requestRandomImage(1);
    const [other] = await second.requestRandomImage(1);
    assert.equal(image.source.imageLinkUrl, candidate('abc123').url);
    assert.equal(other.source.imageLinkUrl, candidate('def456').url);
    state.recordApplied([image]);
    state.releaseReservations();
    assert.equal(state.reserve('abc123'), false);
    assert.equal(state.reserve('def456'), true);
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

test('신규·재사용 다운로드 실패 후 다음 후보를 먼저 선택하고 순회 후 다시 시도한다', async () => {
    for (const history of [[], [entry('abc123'), entry('def456')]]) {
        const {settings, requests} = setup([page(1, ['abc123', 'def456'], 1)]);
        const state = new WallhavenState(settings, history);
        const before = settings.getStrv('wallhaven-used-ids');
        const adapter = new WallhavenAdapter('1', null, state);
        const [first] = await adapter.requestRandomImage(1);
        state.releaseReservations();
        const [second] = await adapter.requestRandomImage(1);
        state.releaseReservations();
        const [third] = await adapter.requestRandomImage(1);
        assert.equal(first.source.imageLinkUrl, candidate('abc123').url);
        assert.equal(second.source.imageLinkUrl, candidate('def456').url);
        assert.equal(third.source.imageLinkUrl, candidate('abc123').url);
        assert.deepEqual(settings.getStrv('wallhaven-used-ids'), before);
        assert.equal(requests.length, 1);
    }
});

test('검색 소진 후 현재 파일을 제외하고 오래된 순서로 재사용하며 재시작해도 순서를 유지한다', async () => {
    const ids = ['ghi789', 'def456', 'abc123', 'jkl012'];
    const {settings, requests} = setup([page(1, ids, 1), page(1, ids, 1)]);
    const history = ['abc123', 'def456', 'ghi789'].map((id, index) => {
        const image = entry(id);
        image.timestamp = (index + 1) * 10;
        return image;
    }).reverse();
    const state = new WallhavenState(settings, history);
    state.setCurrentImages(['file:///cache/30_wallhaven-ghi789.jpg', candidate('def456').path]);
    const adapter = new WallhavenAdapter('1', null, state);

    const [unused] = await adapter.requestRandomImage(1);
    assert.equal(unused.source.imageLinkUrl, candidate('jkl012').url);
    unused.timestamp = 40;
    state.recordApplied([unused]);
    state.releaseReservations();

    timingLogs.length = 0;
    const [reused] = await adapter.requestRandomImage(1);
    assert.equal(reused.source.imageLinkUrl, candidate('abc123').url);
    assert.deepEqual(settings.getStrv('wallhaven-used-ids'), ['abc123', 'def456', 'ghi789', 'jkl012']);
    assert.ok(timingLogs.some(line => /search exhausted: reusing 1/.test(line)));
    reused.timestamp = 50;
    state.recordApplied([reused]);
    state.releaseReservations();
    assert.equal(requests.length, 1);
    assert.equal(state.reserve('abc123'), false);

    const latestHistory = [reused, unused, ...history];
    state.recordApplied(latestHistory);
    const restarted = new WallhavenState(settings, latestHistory);
    assert.deepEqual(settings.getStrv('wallhaven-used-ids'), ['def456', 'ghi789', 'jkl012', 'abc123']);
    restarted.setCurrentImages([candidate('abc123').path, candidate('def456').path]);
    const [next] = await new WallhavenAdapter('1', null, restarted).requestRandomImage(1);
    assert.equal(next.source.imageLinkUrl, candidate('ghi789').url);
    assert.equal(requests.length, 2);
});

test('소진 후에도 현재·차단·예약 후보는 제외하고 부족하면 확보한 후보와 실패를 전달한다', async () => {
    const ids = ['abc123', 'def456', 'ghi789', 'jkl012'];
    const {settings, requests} = setup([page(1, ids, 1)]);
    const state = new WallhavenState(settings, ids.map(entry));
    state.setCurrentImages(['file:///cache/1_wallhaven-abc123.jpg']);
    BaseAdapter.blocked.add('wallhaven-def456.jpg');
    assert.equal(state.reserve('ghi789', true), true);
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
    assert.deepEqual(settings.getStrv('wallhaven-used-ids'), ids);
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
        const state = new WallhavenState(settings, [entry('abc123')]);
        const adapter = new WallhavenAdapter('1', null, state);
        timingLogs.length = 0;
        await assert.rejects(adapter.requestRandomImage(2), error => {
            assert.deepEqual(error.entries.map(image => image.source.imageLinkUrl), [candidate('def456').url]);
            assert.match(error.message, status === 200 ? /Invalid Wallhaven/ : new RegExp(`HTTP ${status}`));
            return true;
        });
        assert.equal(requests[1].searchParams.get('page'), '2');
        assert.equal(state.reserve('abc123'), false);
        assert.deepEqual(settings.getStrv('wallhaven-used-ids'), ['abc123']);
        assert.ok(timingLogs.every(line => !line.includes('search exhausted')));
    }
});

test('컨트롤러가 밝은·어두운 배경과 잠금화면 및 미리보기 전 배경을 보호한다', async () => {
    Settings.desktopValues = {
        'org.gnome.desktop.background': {
            'picture-uri': 'file:///cache/1_wallhaven-abc123.jpg',
            'picture-uri-dark': 'file:///cache/2_wallhaven-def456.png',
        },
        'org.gnome.desktop.screensaver': {'picture-uri': 'file:///cache/3_wallhaven-ghi789.webp'},
    };
    try {
        const controller = Object.create(WallpaperController.prototype);
        const state = new WallhavenState(new Settings(), []);
        let allowed;
        controller._settings = {getInt: () => Mode.BACKGROUND, getBoolean: () => false};
        controller._wallhavenState = state;
        controller._startLoadingHooks = [];
        controller._stopLoadingHooks = [];
        controller.savedBackgroundURI = 'file:///cache/4_wallhaven-jkl012.jpeg';
        controller._getCurrentDisplayCount = () => 1;
        controller._getRandomAdapter = () => [{
            id: '1', type: 1, imageCount: 1,
            adapter: {async requestRandomImage() {
                allowed = ['abc123', 'def456', 'ghi789', 'jkl012', 'mno345'].map(id => state.reserve(id, true));
                return [];
            }},
        }];
        await controller.fetchNewWallpaper();
        assert.deepEqual(allowed, [false, false, false, false, true]);
    } finally {
        Settings.desktopValues = {};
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
    const state = new WallhavenState(settings, [entry('abc123')]);
    const adapter = new WallhavenAdapter('1', null, state);
    await assert.rejects(adapter.requestRandomImage(1), /page limit/);
    assert.equal(requests.length, 3);
    assert.equal(state.reserve('ghi789'), true);
    state.releaseReservations();
    assert.equal(state.reserve('ghi789'), true);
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
    await controller.fetchNewWallpaper();
    assert.deepEqual(settings.getStrv('wallhaven-used-ids'), []);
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
    await controller.fetchNewWallpaper();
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
    assert.equal(timers.size, 1);
    controller.cleanup();
    assert.equal(timers.size, 0);
    finishSearch([]);
    await pending;
    assert.equal(timers.size, 0);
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
    await controller.fetchNewWallpaper();
    assert.deepEqual(notifications, []);
    enabled = true;
    await controller.fetchNewWallpaper();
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
    await controller.fetchNewWallpaper();
    assert.deepEqual(applied, [image.path, existing.path]);
    assert.deepEqual(settings.getStrv('wallhaven-used-ids'), ['abc123']);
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
    await controller.fetchNewWallpaper();
    assert.deepEqual(settings.getStrv('wallhaven-used-ids'), ['abc123']);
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
    await controller.fetchNewWallpaper();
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
