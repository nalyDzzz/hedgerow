#!/bin/sh
# Installs the latest release of Hedgerow on Linux or macOS, or updates the copy it installed before:
#
#   curl -fsSL https://raw.githubusercontent.com/nalyDzzz/hedgerow/main/install.sh | sh
#
# - Arch Linux and Omarchy: the pacman package, installed with sudo.
# - Other Linux: the AppImage, as ~/.local/bin/hedgerow, with an entry in the app launcher. Where the
#   library that AppImages need is missing, it is installed with sudo first.
# - macOS: Hedgerow.app, in /Applications, or in ~/Applications for someone who may not write there.
#
# Each download is held to the SHA-256 sum published with the release. The two come from the same place,
# so that catches a damaged download, not a bad release.
set -eu

# Where the files and SHA256SUMS.txt are. CI points this at the installers it has just built.
from=${HEDGEROW_URL:-https://github.com/nalyDzzz/hedgerow/releases/latest/download}

say() { printf '%s\n' "$*"; }
fail() {
  printf 'Hedgerow was not installed: %s\n' "$*" >&2
  exit 1
}
has() { command -v "$1" >/dev/null 2>&1; }

as_root() {
  if [ "$(id -u)" = 0 ]; then
    "$@"
  elif has sudo; then
    sudo "$@"
  else
    fail "this has to be run as root, and there is no sudo: $*"
  fi
}

# fetch <name> <file>
fetch() {
  if has curl; then
    if [ -t 2 ]; then curl -fL --progress-bar -o "$2" "$from/$1"; else curl -fsSL -o "$2" "$from/$1"; fi
  elif has wget; then
    wget -q -O "$2" "$from/$1"
  else
    fail 'it takes curl or wget to download it.'
  fi
}

sha256() {
  if has sha256sum; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

# download <end of the file name>: leaves the file in $tmp and its path in $file.
download() {
  fetch SHA256SUMS.txt "$tmp/SHA256SUMS.txt" || fail "the list of files could not be downloaded from $from."
  line=$(grep -F -- "$1" "$tmp/SHA256SUMS.txt" | head -n 1)
  sum=${line%% *}
  name=${line##*[ *]}
  case $name in
    Hedgerow-*"$1") ;;
    *) fail "the latest release has no file that ends in $1." ;;
  esac
  file=$tmp/$name
  say "Downloading $name"
  fetch "$name" "$file" || fail "$name could not be downloaded."
  [ "$(sha256 "$file")" = "$sum" ] || fail "$name does not match the checksum published with the release. Try again."
}

install_pacman() {
  download -linux-x64.pacman
  say 'Installing the package with pacman'
  as_root pacman -U --noconfirm "$file" ||
    fail 'pacman stopped, for the reason above. If it could not download something, update the system and try again.'
  say 'Hedgerow is installed. Open it from the app launcher, or with: hedgerow'
  say 'To remove it: sudo pacman -R hedgerow'
}

has_fuse() {
  has fusermount && has_libfuse
}

has_libfuse() {
  { ldconfig -p || /sbin/ldconfig -p; } 2>/dev/null | grep -q 'libfuse\.so\.2.*x86-64'
}

# An AppImage mounts itself with FUSE 2, which newer systems no longer come with.
add_fuse() {
  has_fuse && return
  say 'Installing FUSE 2, which an AppImage needs to start'
  if has apt-get; then
    # The name it has since Debian 13 and Ubuntu 24.04, then the one before.
    as_root apt-get update -qq || true
    has_libfuse || as_root apt-get install -y libfuse2t64 || as_root apt-get install -y libfuse2 || true
    # Its fusermount serves FUSE 2 as well. The package called fuse would push out fuse3, which desktops use.
    has fusermount || as_root apt-get install -y fuse3 || true
  elif has dnf; then
    as_root dnf install -y fuse fuse-libs || true
  elif has zypper; then
    as_root zypper --non-interactive install fuse libfuse2 || true
  fi
  has_fuse || fail 'an AppImage needs libfuse.so.2 and fusermount to start. Install FUSE 2 with your package manager and try again.'
}

install_appimage() {
  add_fuse
  download -linux-x86_64.AppImage

  bin=$HOME/.local/bin
  data=${XDG_DATA_HOME:-$HOME/.local/share}
  mkdir -p "$bin" "$data/applications" "$data/icons"

  # Swapped in with a rename, which a copy that is running does not mind.
  chmod 755 "$file"
  mv "$file" "$bin/.hedgerow.new"
  mv "$bin/.hedgerow.new" "$bin/hedgerow"

  # The entry for the launcher and its icons come out of the AppImage.
  (
    cd "$tmp"
    "$bin/hedgerow" --appimage-extract hedgerow.desktop
    "$bin/hedgerow" --appimage-extract 'usr/share/icons/*'
  ) >/dev/null || fail "$bin/hedgerow could not be unpacked."
  cp -R "$tmp/squashfs-root/usr/share/icons/hicolor" "$data/icons/"
  while IFS= read -r entry; do
    case $entry in
      Exec=*) printf 'Exec="%s" %%U\n' "$bin/hedgerow" ;;
      # Hedgerow updates itself in place, and this would go on naming the version it was installed as.
      X-AppImage-Version=*) ;;
      *) printf '%s\n' "$entry" ;;
    esac
  done <"$tmp/squashfs-root/hedgerow.desktop" >"$data/applications/hedgerow.desktop"
  if has update-desktop-database; then update-desktop-database -q "$data/applications" || true; fi

  case :$PATH: in
    *:"$bin":*) say 'Hedgerow is installed. Open it from the app launcher, or with: hedgerow' ;;
    *) say "Hedgerow is installed. Open it from the app launcher, or with: $bin/hedgerow" ;;
  esac
  # The AppImage asks the same when it starts, and adds --no-sandbox by itself when the answer is no.
  if ! unshare -Ur true 2>/dev/null; then
    say "This system does not let an AppImage use Chromium's sandbox, which is how Ubuntu is set up, so Hedgerow runs without it."
  fi
  say "To remove it: rm '$bin/hedgerow' '$data/applications/hedgerow.desktop' '$data'/icons/hicolor/*/apps/hedgerow.png"
}

install_mac() {
  # A shell that runs under Rosetta says x86_64 on Apple silicon too.
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then arch=arm64; else arch=x64; fi

  folder=/Applications
  if [ ! -w "$folder" ]; then
    folder=$HOME/Applications
    mkdir -p "$folder"
  fi
  app=$folder/Hedgerow.app
  if pgrep -f "^$app/Contents/MacOS/" >/dev/null; then fail 'it is open. Quit Hedgerow and try again.'; fi

  download "-mac-$arch.dmg"
  mounted=$tmp/dmg
  hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mounted" "$file" || fail "$name could not be opened."
  # Copied beside the old one first, so that a copy that fails leaves that one alone.
  rm -rf "$folder/.Hedgerow.new.app"
  ditto "$mounted/Hedgerow.app" "$folder/.Hedgerow.new.app" || fail "it could not be copied to $folder."
  rm -rf "$app"
  mv "$folder/.Hedgerow.new.app" "$app"
  say "Hedgerow is installed in $folder."
  say "To remove it: rm -r $app"
}

clean_up() {
  if [ -n "$mounted" ]; then hdiutil detach -quiet "$mounted" || true; fi
  rm -rf "$tmp"
}

main() {
  mounted=
  tmp=$(mktemp -d)
  trap clean_up EXIT
  trap 'exit 1' HUP INT TERM

  case $(uname -s) in
    Darwin) install_mac ;;
    Linux)
      [ "$(uname -m)" = x86_64 ] || fail "there is no build for Linux on $(uname -m) yet, only on x86_64."
      # Debian has a game that is called pacman too.
      if has pacman && [ -d /var/lib/pacman/local ]; then install_pacman; else install_appimage; fi
      ;;
    *) fail 'this script is for Linux and macOS. The installer for Windows is on https://github.com/nalyDzzz/hedgerow/releases/latest' ;;
  esac
}

# On the last line, so that a script that was cut short on its way here does nothing.
main
