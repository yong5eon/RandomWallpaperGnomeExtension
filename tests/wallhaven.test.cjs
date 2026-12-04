const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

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
        };
    }
    getStrv(key) { return [...(this.values[key] ?? [])]; }
    setStrv(key, value) { this.values[key] = [...value]; }
    getString(key) { return this.values[key] ?? ''; }
    getBoolean(key) { return this.values[key] ?? false; }
}

class HistoryEntry {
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
    'resource:///org/gnome/shell/ui/main.js': {layoutManager: {}},
    './../settings.js': {RWG_SETTINGS_SCHEMA_PATH: '/test'},
    './../utils.js': {
        fileName: url => url.split('/').pop(),
        getRandomNumber: () => 0,
    },
    './../adapter/baseAdapter.js': {BaseAdapter},
    './../history.js': {HistoryEntry},
    './../logger.js': {Logger: {debug() {}, error() {}, warn() {}, info() {}}},
    './../wallhavenState.js': {WallhavenState},
});

const {WallpaperManager, WallpaperApplyError, Mode} = loadModule('src/manager/wallpaperManager.ts', {
    './../settings.js': {Settings},
    './../utils.js': {},
    'gettext': {gettext: value => value},
});

const utils = loadModule('src/utils.ts', {
    'gi://Gio': {default: {}},
    'gi://GLib': {default: {}},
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
    'gi://GLib': {default: {}},
    'resource:///org/gnome/shell/extensions/extension.js': {Extension: {}},
    './history.js': {HistoryEntry},
    './settings.js': {Settings},
    './utils.js': {},
    './timer.js': {},
    './logger.js': {Logger: {debug() {}, info() {}, warn() {}, error() {}}},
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

test('다운로드 실패 후 다음 후보를 먼저 선택한다', async () => {
    const {settings, requests} = setup([page(1, ['abc123', 'def456'], 1)]);
    const state = new WallhavenState(settings, []);
    const adapter = new WallhavenAdapter('1', null, state);
    const [first] = await adapter.requestRandomImage(1);
    state.releaseReservations();
    const [second] = await adapter.requestRandomImage(1);
    assert.equal(first.source.imageLinkUrl, candidate('abc123').url);
    assert.equal(second.source.imageLinkUrl, candidate('def456').url);
    assert.equal(requests.length, 1);
});

test('손상된 다운로드 파일은 실패 후 제거한다', async () => {
    let deleted = false;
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
        'resource:///org/gnome/shell/ui/main.js': {layoutManager: {}},
        './../settings.js': {RWG_SETTINGS_SCHEMA_PATH: '/test'},
        './../utils.js': {fileName: value => value.split('/').pop()},
        './../adapter/baseAdapter.js': {BaseAdapter: AdapterBase},
        './../history.js': {HistoryEntry},
        './../logger.js': {Logger: {debug() {}, error() {}, warn() {}, info() {}}},
        './../wallhavenState.js': {WallhavenState},
    });
    const corruptAdapter = new CorruptAdapter('1', null, new WallhavenState(new Settings(), []));
    await assert.rejects(
        corruptAdapter.fetchFile(entry('abc123')),
        error => error.cause instanceof Error && /invalid image/.test(error.cause.message)
    );
    assert.equal(deleted, true);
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

test('미사용 후보를 찾지 못하면 설정에 따라 실패 알림을 표시한다', async () => {
    const {settings} = setup([page(1, ['abc123'], 1)]);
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
    await controller.fetchNewWallpaper();
    assert.deepEqual(applied, [image.path, existing.path]);
    assert.deepEqual(settings.getStrv('wallhaven-used-ids'), ['abc123']);
    assert.deepEqual(history, [image]);
    assert.deepEqual(notifications, []);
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
