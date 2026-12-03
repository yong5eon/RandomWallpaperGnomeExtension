#!/bin/bash

set -euo pipefail

installer="$(cd -- "$(dirname -- "$0")/.." && pwd)/install.sh"
workspace=$(mktemp -d)
trap 'rm -rf -- "$workspace"' EXIT
export XDG_DATA_HOME="$workspace/user data"
extension="randomwallpaper@iflow.space"
sourcepath="$workspace/repository/$extension"
destination="$XDG_DATA_HOME/gnome-shell/extensions/$extension"
mkdir -p "$sourcepath" "$(dirname -- "$destination")"
cd "$workspace/repository"

# 빌드가 없으면 기존 설치를 보존하고 실패한다.
mkdir "$destination"
touch "$destination/existing"
if bash "$installer"; then
	echo "Installation without build output must fail." >&2
	exit 1
fi
test -f "$destination/existing"
bash "$installer" uninstall

printf '{}\n' > "$sourcepath/metadata.json"
printf 'original\n' > "$sourcepath/extension.js"
ln -s "$sourcepath" "$destination"
bash "$installer"
test ! -L "$destination"
cmp "$sourcepath/extension.js" "$destination/extension.js"
printf 'changed\n' > "$sourcepath/extension.js"
test "$(cat "$destination/extension.js")" = original

# 재설치 시 변경된 파일을 복사하고 이전 설치의 잔여 파일을 제거한다.
touch "$destination/obsolete"
bash "$installer"
cmp "$sourcepath/extension.js" "$destination/extension.js"
test ! -e "$destination/obsolete"
bash "$installer" uninstall
test ! -e "$destination"
test -f "$sourcepath/extension.js"

ln -s "$sourcepath" "$destination"
bash "$installer" uninstall
test ! -L "$destination"
test -f "$sourcepath/extension.js"
echo "Install tests passed."
