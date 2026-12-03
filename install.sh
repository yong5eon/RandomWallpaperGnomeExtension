#!/bin/bash

set -euo pipefail

datahome="${XDG_DATA_HOME:-$HOME/.local/share}"

extensionFolder="randomwallpaper@iflow.space"
sourcepath="$PWD/$extensionFolder"
targetpath="$datahome/gnome-shell/extensions"
destination="$targetpath/$extensionFolder"

if [ "${1:-}" = "uninstall" ]; then
	echo "# Removing $destination"
	rm -rf -- "$destination"
else
	if [ ! -f "$sourcepath/metadata.json" ]; then
		echo "Build output missing: run ./build.sh from the repository root first." >&2
		exit 1
	fi
	if [ "$sourcepath" -ef "$destination" ] && [ ! -L "$destination" ]; then
		echo "Source and installation directory must be different." >&2
		exit 1
	fi

	echo "# Making extension directory"
	mkdir -p "$targetpath"
	staging=$(mktemp -d "$targetpath/.$extensionFolder.XXXXXX")
	trap 'rm -rf -- "$staging"' EXIT
	cp -a -- "$sourcepath/." "$staging/"
	echo "# Installing extension copy"
	# 기존 링크의 대상이 아니라 링크 자체만 제거한다.
	rm -rf -- "$destination"
	mv -T -- "$staging" "$destination"
	trap - EXIT
fi
