# 로컬 설치

소스를 수정하고 빌드한 결과를 GNOME Shell 확장 프로그램으로 설치하는 방법입니다. 설치 스크립트는 빌드 결과를 복사하므로 설치본과 저장소의 빌드 결과는 분리됩니다.

[metadata.json](./src/metadata.json)에 지정된 지원 GNOME Shell 버전은 48, 49, 50입니다.

## 빌드 도구 설치

Debian 13에서는 다음 패키지가 필요합니다.

```shell
sudo apt install nodejs npm blueprint-compiler gettext libglib2.0-bin gnome-shell unzip
```

## 소스 수정 및 빌드

저장소의 `src/`에서 코드를 수정한 뒤 저장소 루트에서 빌드합니다.

```shell
./build.sh
```

[build.sh](./build.sh)은 npm 의존성을 설치하고 TypeScript, UI, 스키마와 번역을 빌드합니다. 기존 `randomwallpaper@iflow.space/` 빌드 출력 디렉터리는 삭제하고 다시 생성하며 `src/po/`의 번역 템플릿도 갱신합니다.

## 기존 설치 백업

같은 UUID의 확장이 이미 설치되어 있다면 먼저 비활성화하고 백업합니다. 아래 명령은 백업 경로가 이미 존재하면 이동하지 않습니다.

```shell
gnome-extensions disable randomwallpaper@iflow.space

target="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/randomwallpaper@iflow.space"
backup="$HOME/randomwallpaper-iflow-backup"

test ! -e "$backup" && test ! -L "$backup" &&
  mv -T -- "$target" "$backup"
```

백업 경로가 이미 존재하면 다른 경로를 선택하세요. 기존 설치가 없다면 이 단계를 건너뜁니다.

## 로컬 빌드 설치 및 활성화

저장소 루트에서 다음 명령을 실행합니다.

```shell
./install.sh
```

[install.sh](./install.sh)은 현재 디렉터리를 기준으로 `randomwallpaper@iflow.space/` 빌드 결과를 사용자 확장 디렉터리에 복사합니다. 따라서 반드시 저장소 루트에서 실행해야 합니다. 기존 설치본은 교체하며, 기존 심볼릭 링크가 있으면 링크만 제거하고 복사본으로 전환합니다. 링크가 가리키던 빌드 결과는 삭제하지 않습니다.

Wayland에서는 로그아웃 후 다시 로그인하고 확장을 활성화합니다.

```shell
gnome-extensions enable randomwallpaper@iflow.space
gnome-extensions info randomwallpaper@iflow.space
```

## 수정 사항 다시 적용

저장소 루트에서 빌드와 설치를 모두 다시 실행한 뒤 로그아웃하고 다시 로그인합니다.

```shell
./build.sh && ./install.sh
```

설치본 삭제는 저장소 루트에서 `./install.sh uninstall`로 수행합니다.

오류 로그는 저장소 루트에서 `./debug.sh`로 확인할 수 있습니다. 설정 창의 로그는 `./debug.sh prefs`로 확인합니다.
