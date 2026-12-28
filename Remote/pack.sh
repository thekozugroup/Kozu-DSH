#!/bin/sh
# Makes the one file to install: dist/kozu-dsh-remote-<version>.tgz.
#
# It holds the plugin and, inside it, the program for both kinds of Mac and one
# for each kind of Linux computer. The plugin starts that program here, and a
# device gets it from here.
#
# Intermediate files go to a cache folder outside this project. Set
# CARGO_TARGET_DIR to use another one.
set -eu
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/Library/Caches/dsh-remote-build}"

command -v cargo >/dev/null || PATH="$HOME/.cargo/bin:$HOME/.rustup/toolchains/stable-$(uname -m | sed s/arm64/aarch64/)-apple-darwin/bin:$PATH"
command -v cargo >/dev/null || { echo "Rust is missing. Get it from https://rustup.rs" >&2; exit 1; }
for tool in cargo-zigbuild zig; do
  command -v "$tool" >/dev/null || { echo "$tool is missing. It builds the programs for Linux. README.md says where to get it." >&2; exit 1; }
done

# Without this the program would name the folders of whoever built it.
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/build"
export CFLAGS="${CFLAGS:-} -ffile-prefix-map=$HOME=/build"

arm=aarch64-apple-darwin
intel=x86_64-apple-darwin
cargo build --release --locked --target "$arm" --target "$intel"

program=plugin/bin/dsh-remote
mkdir -p plugin/bin dist
rm -f "$program"* dist/*.tgz
lipo -create -output "$program" "$CARGO_TARGET_DIR/$arm/release/dsh-remote" "$CARGO_TARGET_DIR/$intel/release/dsh-remote"
strip "$program"
# Both steps above break the signature, and Apple's own chips run nothing without one.
codesign --force --sign - --identifier kozu.dsh-remote "$program"

# These need no library of the computer they run on, so each fits every Linux.
export ZIG_GLOBAL_CACHE_DIR="$CARGO_TARGET_DIR/zig" CARGO_ZIGBUILD_CACHE_DIR="$CARGO_TARGET_DIR/zigbuild" CARGO_PROFILE_RELEASE_STRIP=symbols
cargo zigbuild --release --locked --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl
for arch in x86_64 aarch64; do
  cp "$CARGO_TARGET_DIR/$arch-unknown-linux-musl/release/dsh-remote" "$program-linux-$arch"
done

cp README.md plugin/README.md
(cd plugin && npm pack --silent --pack-destination ../dist)
ls -lh dist/*.tgz
