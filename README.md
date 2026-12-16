RandomWallpaperGnome3
=====================

Random Wallpapers for Gnome 3 is a gnome-shell extension that fetches a random wallpaper from an online source and sets it as desktop background.

Install and try the extension at [extensions.gnome.org](https://extensions.gnome.org/extension/1040/random-wallpaper/).

![Screenshot](/assets/screenshot.png)

## Features

* Various configurable wallpaper sources
    * [Unsplash](https://unsplash.com/)
    * [Wallhaven](https://wallhaven.cc/)
    * [Reddit](https://reddit.com)
    * Basically any JSON API/File ([Examples](https://github.com/ifl0w/RandomWallpaperGnome3/wiki/Generic-JSON-Source))
        * Chromecast Images
        * NASA Picture of the day
        * Bing Picture of the day
        * Google Earth View
    * Local folders
    * Static URLs
* Multiple sources to create a pool of sources
* History of previous images
    * Save your favourite wallpaper
    * Add images to a block list
* Set the lock screen background
* Timer based renewal (Auto-Fetching)
    * Load a new wallpaper on startup
    * Pause the timer when desired
* Support for multiple monitors using third party tools
    * [Hydra Paper](https://hydrapaper.gabmus.org/)
    * [Superpaper](https://github.com/hhannine/superpaper)
* Execute a custom command after every new wallpaper ([Examples](https://github.com/ifl0w/RandomWallpaperGnome3/wiki/Post-commands))
* Request new wallpapers with a keyboard shortcut/hotkey ([Guide](https://github.com/ifl0w/RandomWallpaperGnome3/wiki/Creating-a-shortcut---hotkey))

## 소스별 중복 방지

성공적으로 적용한 이미지는 각 소스별로 기록하고 이후 해당 소스에서 새 이미지를 가져올 때 제외합니다. Wallhaven은 이미지 ID를, 다른 소스는 이미지 URL을 사용합니다. 같은 URL에서 이미지 내용이 바뀌어도 같은 이미지로 취급하므로 고정 URL 소스는 이력을 비우기 전까지 다시 가져오지 않습니다.

기록은 이력 길이와 무관하게 유지되며 확장을 다시 시작해도 남습니다. 이력을 비우면 모든 소스의 사용 기록과 검색 진행 상태도 초기화됩니다. 이미지를 가져오는 중에 이력을 비우면 가져오기가 끝난 후 초기화합니다. 기존 Wallhaven 공통 기록은 새로운 소스별 기록에 적용되지 않습니다.

미사용 이미지를 찾지 못하면 이미 사용한 이미지를 새 이미지로 다시 가져오지 않고 오류를 기록합니다. 이력에서 직접 선택하거나 다중 화면의 부족한 자리를 기존 이력으로 채우는 동작은 유지됩니다. 실패 알림은 기존 알림 설정을 따릅니다.

## Installation
### Release Archives
Archives from the [release page](https://github.com/ifl0w/RandomWallpaperGnome3/releases) can be installed and uninstalled using the gnome-extensions command line tool with the commands below.
```
gnome-extensions install <path-to-archive>
```

```
gnome-extensions uninstall randomwallpaper@iflow.space
```

### Symlink to the Repository
__Installing this way has following advantages:__
* Updating the extension using git (`git pull && ./build.sh`)
* Switching between versions and branches using git (run `./build.sh` after switching branch).

Requires [`blueprint-compiler`](https://repology.org/project/blueprint-compiler/versions) and [`npm`](https://repology.org/project/npm/versions) at install and update time.

저장소를 복제하고 저장소 루트에서 `./build.sh && ./install.sh`를 실행하면 빌드 결과를 사용자 확장 디렉터리에 복사합니다. 수정 사항을 반영할 때도 빌드와 설치를 모두 다시 실행합니다.
This installation will depend on the repository folder, so do not delete the cloned folder.

Then open the command prompt (Alt+F2) end enter `r` to restart the gnome session.
In the case you are using Wayland, then no restart should be required.

Now you should be able to activate the extension through the gnome-tweak-tool.

확장을 삭제하려면 저장소 루트에서 `./install.sh uninstall`을 실행합니다.

## Build From Source
Requires [`blueprint-compiler`](https://repology.org/project/blueprint-compiler/versions) and [`npm`](https://repology.org/project/npm/versions) at install and update time.

Clone or download the repository and copy the folder `randomwallpaper@iflow.space` in the repository to `$XDG_DATA_HOME/gnome-shell/extensions/` (usually `$HOME/.local/share/gnome-shell/extensions/`).
Run `./build.sh` inside the repository.

Then open the command prompt (Alt+F2) end enter `r` to restart the gnome session.
In the case you are using Wayland, then no restart should be required.

Now, you should be able to activate the extension through the gnome-tweak-tool.

## Debugging
You can follow the output of the extension with `./debug.sh`. Information should be printed using the existing logger class but can also be printed with `global.log()` (not recommended).
To debug the `prefs.js` use `./debug.sh prefs`.

배경화면 교체 진단 로그는 확장 설정의 로그 레벨을 `INFO` 이상으로 설정한 뒤 저장소 루트에서 `./debug.sh filtered`로 확인합니다. `Timing` 로그에는 이미지 선택·다운로드·적용, 이력 갱신과 전체 처리 시간이 밀리초로 표시됩니다. Wallhaven의 네트워크 대기와 파일 저장·이미지 검증 시간도 별도로 기록합니다. Shell 이벤트 루프 지연은 교체 처리 중 150ms 이상 늦어진 경우 기록하며, 원인이 반드시 이 확장이라는 뜻은 아닙니다. 전체 시간은 확장 프로그램의 교체 처리 시간이며 실제 화면 렌더링 완료 시간은 아닙니다.

이력 메뉴는 기존 항목을 재사용하고 여러 차례에 나눠 갱신합니다. 따라서 교체 총 시간에는 지연 실행되는 메뉴 갱신 전체가 포함되지 않습니다. 메뉴 로그의 `created`는 새로 만든 항목 수이며 `work`는 실제 처리 시간 합계, `max batch`는 가장 오래 걸린 한 차례의 처리 시간, `elapsed`는 대기를 포함한 시간입니다. 첫 목록은 점진적으로 표시되며 갱신 중 새 요청이 오면 최신 이력으로 전환합니다.

Wallhaven의 검색 후보와 random seed, 페이지 진행 상태는 확장이 실행되는 동안 소스와 검색 조건별로 유지됩니다. 검색 설정이 바뀌면 해당 검색 진행 상태만 초기화하며 소스의 사용 기록은 유지합니다. 네트워크 오류·rate limit·요청당 3페이지 제한은 검색 소진과 구분하여 실패로 처리합니다.

## Compiling individual parts
### Schemas
This can be done with the command:
~~~
glib-compile-schemas --targetdir="randomwallpaper@iflow.space/schemas/" "src/schemas"
~~~

### UI
Requires [`blueprint-compiler`](https://jwestman.pages.gitlab.gnome.org/blueprint-compiler/):
~~~
blueprint-compiler batch-compile "src/ui" "randomwallpaper@iflow.space/ui" "src"/ui/*.blp
~~~

### TypeScript
Requires [`npm`](https://repology.org/project/npm/versions):
~~~
npm install
npx --silent tsc
~~~

## Adding new sources
1. Build UI for settings using the [blueprint-compiler](https://jwestman.pages.gitlab.gnome.org/blueprint-compiler/) language in `src/ui/mySource.blp` - see [Workbench](https://apps.gnome.org/app/re.sonny.Workbench/) for a live preview editor.
1. Create and add a settings layout to the `src/schemas/….gschema.xml`. Also add your source to the `types` enum.
1. Create your logic hooking the settings in a `src/ui/mySource.ts`
1. Add the new source to `src/ui/sourceRow.ts:_getSettingsGroup()`, don't forget the import statement.
1. Create a adapter to read the settings and fetching the images and additional information in `src/adapter/mySource.ts` by extending the `BaseAdapter`.
1.  Add your adapter to `src/wallpaperController.ts:_getRandomAdapter()`, don't forget the import statement.

## Support Me
If you enjoy this extension and want to support the development, then feel free to buy me a coffee. :wink: :coffee:


[![Donate](https://img.shields.io/badge/Donate-PayPal-green.svg)](https://www.paypal.com/cgi-bin/webscr?cmd=_s-xclick&hosted_button_id=RBLX73X4DPS7A)
