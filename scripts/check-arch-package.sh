#!/bin/sh
# Installs the pacman package on a bare Arch Linux with install.sh, and checks that everything
# the app needs came with it. Run it in a container, with the repository at /hedgerow and the
# checksums beside the package, as in a release:
#
#   (cd dist && sha256sum Hedgerow-* > SHA256SUMS.txt)
#   docker run --rm -v "$PWD:/hedgerow:ro" archlinux sh /hedgerow/scripts/check-arch-package.sh
set -eu

pacman -Syu --noconfirm --noprogressbar desktop-file-utils >/dev/null
HEDGEROW_URL=file:///hedgerow/dist sh /hedgerow/install.sh

# Every library the app is linked to, except the one beside it.
missing=$(ldd /opt/Hedgerow/hedgerow | grep 'not found' || true)
if [ -n "$missing" ]; then
  echo "The package does not depend on everything it needs:"
  echo "$missing"
  exit 1
fi

test "$(readlink -f /usr/bin/hedgerow)" = /opt/Hedgerow/hedgerow
test "$(cat /opt/Hedgerow/resources/package-type)" = pacman
# The launcher finds the icon by the size of its folder.
test -f /usr/share/icons/hicolor/256x256/apps/hedgerow.png
desktop-file-validate /usr/share/applications/hedgerow.desktop
pacman -Qi hedgerow | grep -E '^(Name|Version|Description|Depends On)'

pacman -R --noconfirm --noprogressbar hedgerow
test ! -e /opt/Hedgerow
test ! -L /usr/bin/hedgerow
echo "ok  the package installs, has what it needs, and removes cleanly"
