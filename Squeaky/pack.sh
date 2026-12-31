#!/bin/sh
# Makes the one file to install: dist/kozu-dsh-squeaky-<version>.tgz.
#
# It holds the plugin, its page, and the engine for both kinds of Mac and of
# Linux computer. Run it on a Mac, or on Linux, where Zig stands in for the
# linker of Xcode.
#
# Intermediate files go to a cache folder outside this project. Set
# CARGO_TARGET_DIR to use another one.
set -eu
cd "$(dirname "$0")"
system=$(uname)
if [ "$system" = Darwin ]; then
  caches="$HOME/Library/Caches"
  command -v cargo >/dev/null || PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"
else
  caches="${XDG_CACHE_HOME:-$HOME/.cache}"
  command -v cargo-zigbuild >/dev/null || { echo "cargo-zigbuild is missing. Get it, and Zig, with: pip install cargo-zigbuild ziglang" >&2; exit 1; }
fi
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$caches/dsh-squeaky-build}"
command -v cargo >/dev/null || { echo "Rust is missing. Get it from https://rustup.rs" >&2; exit 1; }
command -v bun >/dev/null || { echo "Bun is missing. Get it from https://bun.sh" >&2; exit 1; }

program=plugin/bin/dsh-squeaky
mkdir -p plugin/bin dist
rm -f "$program"* dist/*.tgz
# Else the program tells everyone the name of this home folder.
flags="--remap-path-prefix=$HOME=~"
# Arguments for the compiler, with the byte between them that Cargo asks for.
joined() { printf '%s' "$1"; shift; [ $# -eq 0 ] || printf '\037%s' "$@"; }

arm=aarch64-apple-darwin
intel=x86_64-apple-darwin
if [ "$system" = Darwin ]; then
  CARGO_ENCODED_RUSTFLAGS="$flags" cargo build --release --locked --target "$arm" --target "$intel"
  lipo -create -output "$program" "$CARGO_TARGET_DIR/$arm/release/dsh-squeaky" "$CARGO_TARGET_DIR/$intel/release/dsh-squeaky"
  strip "$program"
  # Both steps above break the signature, and Apple's own chips run nothing without one.
  codesign --force --sign - --identifier kozu.dsh-squeaky "$program"
else
  # Zig signs what it links for Apple's own chips. Without the version it would ask for the newest macOS.
  CARGO_ENCODED_RUSTFLAGS="$(joined "$flags" -Clink-arg=-Wl,-dead_strip_dylibs)" MACOSX_DEPLOYMENT_TARGET=11.0 CARGO_PROFILE_RELEASE_STRIP=symbols \
    cargo zigbuild --release --locked --target universal2-apple-darwin
  cp "$CARGO_TARGET_DIR/universal2-apple-darwin/release/dsh-squeaky" "$program"
fi

# These need no library of the computer they run on, so each fits every Linux. Rust brings their linker.
rust=$(rustc --print sysroot)
for arch in x86_64 aarch64; do
  # The linker of Rust 1.98 does not find its own library on a Mac without the first variable.
  DYLD_FALLBACK_LIBRARY_PATH="$rust/lib" CARGO_ENCODED_RUSTFLAGS="$(joined "$flags" -Clinker=rust-lld -Clink-self-contained=yes)" CARGO_PROFILE_RELEASE_STRIP=symbols \
    cargo build --release --locked --target "$arch-unknown-linux-musl"
  cp "$CARGO_TARGET_DIR/$arch-unknown-linux-musl/release/dsh-squeaky" "$program-linux-$arch"
done
chmod 755 "$program"*

(cd plugin && bun build.mjs)
cp LICENSE THIRD_PARTY_NOTICES.md plugin/
(cd plugin && npm pack --silent --pack-destination ../dist)
rm -f plugin/LICENSE plugin/THIRD_PARTY_NOTICES.md
ls -lh dist/*.tgz
