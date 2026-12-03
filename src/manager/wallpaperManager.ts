import {Settings} from './../settings.js';
import {getEnumFromSettings} from './../utils.js';

import {gettext as _} from 'gettext';

// Generated code produces a no-shadow rule error
/* eslint-disable */
enum Mode {
    /** Only change the desktop background */
    BACKGROUND,
    /** Only change the lock screen background */
    LOCKSCREEN,
    /** Change the desktop and lock screen background to the same image. */
    // This allows for optimizations when processing images.
    BACKGROUND_AND_LOCKSCREEN,
    /** Change each - the desktop and lock screen background - to different images. */
    BACKGROUND_AND_LOCKSCREEN_INDEPENDENT,
}
/* eslint-enable */

class WallpaperApplyError extends Error {
    readonly appliedPaths: string[];

    constructor(appliedPaths: string[], cause: unknown) {
        super(`Failed to apply all requested wallpapers: ${String(cause)}`, {cause});
        this.name = 'WallpaperApplyError';
        this.appliedPaths = appliedPaths;
    }
}

/**
 * Wallpaper manager is a base class for manager to implement.
 */
abstract class WallpaperManager {
    public canHandleMultipleImages = false;

    protected _backgroundSettings = new Settings('org.gnome.desktop.background');
    protected _screensaverSettings = new Settings('org.gnome.desktop.screensaver');

    /**
     * Set the wallpapers for a given mode.
     *
     * @param {string[]} wallpaperPaths Array of paths to the desired wallpapers, should match the display count
     * @param {Mode} mode Enum indicating what images to change
     */
    async setWallpaper(wallpaperPaths: string[], mode: Mode = Mode.BACKGROUND): Promise<void> {
        if (!Number.isInteger(mode) || mode < Mode.BACKGROUND || mode > Mode.BACKGROUND_AND_LOCKSCREEN_INDEPENDENT)
            throw new Error(`Invalid wallpaper mode: ${mode}`);
        if (wallpaperPaths.length < 1)
            throw new Error('Empty wallpaper array');

        const operations: {paths: string[]; promise: Promise<void>}[] = [];
        if (mode === Mode.BACKGROUND || mode === Mode.BACKGROUND_AND_LOCKSCREEN)
            operations.push({paths: wallpaperPaths, promise: this._setBackground(wallpaperPaths)});

        if (mode === Mode.LOCKSCREEN || mode === Mode.BACKGROUND_AND_LOCKSCREEN)
            operations.push({paths: wallpaperPaths, promise: this._setLockScreen(wallpaperPaths)});

        if (mode === Mode.BACKGROUND_AND_LOCKSCREEN_INDEPENDENT) {
            if (wallpaperPaths.length < 2)
                throw new Error('Not enough wallpaper');

            // Half the images for the background
            const backgroundPaths = wallpaperPaths.slice(0, wallpaperPaths.length / 2);
            operations.push({paths: backgroundPaths, promise: this._setBackground(backgroundPaths)});
            // Half the images for the lock screen
            const lockScreenPaths = wallpaperPaths.slice(wallpaperPaths.length / 2);
            operations.push({paths: lockScreenPaths, promise: this._setLockScreen(lockScreenPaths)});
        }

        // 모든 적용 작업이 끝난 뒤 실패를 전달해야 후보 예약을 안전하게 해제할 수 있다.
        const results = await Promise.allSettled(operations.map(operation => operation.promise));
        const failures = results.filter(result => result.status === 'rejected');
        if (failures.length > 0) {
            const appliedPaths = operations.flatMap((operation, index) => {
                const result = results[index];
                if (result.status === 'fulfilled')
                    return operation.paths;
                return result.reason instanceof WallpaperApplyError ? result.reason.appliedPaths : [];
            });
            throw new WallpaperApplyError(appliedPaths, new AggregateError(
                failures.map(result => result.reason), failures.map(result => String(result.reason)).join('; ')
            ));
        }
    }

    protected abstract _setBackground(_wallpaperPaths: string[]): Promise<void>;
    protected abstract _setLockScreen(_wallpaperPaths: string[]): Promise<void>;
}

/**
 * Retrieve the human readable enum name.
 *
 * @param {Mode} mode The mode to name
 * @returns {string} Name
 */
function _getModeName(mode: Mode): string {
    let name: string;

    switch (mode) {
    case Mode.BACKGROUND:
        name = _('Background');
        break;
    case Mode.LOCKSCREEN:
        name = _('Lockscreen');
        break;
    case Mode.BACKGROUND_AND_LOCKSCREEN:
        name = `${_('Background')} ${_('and')} ${_('Lockscreen')}`;
        break;
    case Mode.BACKGROUND_AND_LOCKSCREEN_INDEPENDENT:
        name = `${_('Background')} ${_('and')} ${_('Lockscreen')} ${_('Independently')}`;
        break;

    default:
        name = 'Mode name not found';
        break;
    }

    return name;
}

/**
 * Get a list of human readable enum entries.
 *
 * @returns {string[]} Array with key names
 */
function getModeNameList(): string[] {
    const list: string[] = [];

    const values = Object.values(Mode).filter(v => !isNaN(Number(v)));
    for (const i of values)
        list.push(_getModeName(i as Mode));

    return list;
}

/**
 * Get a list of all the valid enum entries and return them as an array of strings
 *
 * Note: The list gets pre-filtered of unwanted values.
 *
 * @returns {string[]} Array of string containing valid enum values
 */
function getScalingModeEnum(): string[] {
    const excludes = [
        'none',         // No wallpaper
        'wallpaper',    // Tiled wallpapers, repeating pattern
        'spanned',      // Ignoring aspect ratio
    ];

    return getEnumFromSettings(new Settings('org.gnome.desktop.background'), 'picture-options')
        .filter(s => !excludes.includes(s));
}

export {
    WallpaperManager,
    WallpaperApplyError,
    Mode,
    getModeNameList,
    getScalingModeEnum
};
