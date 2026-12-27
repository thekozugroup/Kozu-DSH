#!/bin/sh
# Makes the one file to install: dist/kozu-dsh-quota-<version>.tgz.
#
# It holds the plugin, its page, and the core for both kinds of Mac.
#
# Intermediate files go to a cache folder outside this project. Set
# CARGO_TARGET_DIR to use another one.
set -eu
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/Library/Caches/dsh-quota-build}"

command -v cargo >/dev/null || PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"
command -v cargo >/dev/null || { echo "Rust is missing. Get it from https://rustup.rs" >&2; exit 1; }
command -v bun >/dev/null || { echo "Bun is missing. Get it from https://bun.sh" >&2; exit 1; }

arm=aarch64-apple-darwin
intel=x86_64-apple-darwin
# Else the program tells everyone the name of this home folder.
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$HOME=~"
cargo build --release --locked --target "$arm" --target "$intel"
(cd plugin && bun build.mjs)

program=plugin/bin/dsh-quota
mkdir -p plugin/bin dist
rm -f "$program" dist/*.tgz
lipo -create -output "$program" "$CARGO_TARGET_DIR/$arm/release/dsh-quota" "$CARGO_TARGET_DIR/$intel/release/dsh-quota"
strip "$program"
# Both steps above break the signature, and Apple's own chips run nothing without one.
codesign --force --sign - --identifier kozu.dsh-quota "$program"

# The licences of the code adapted here ask for the notices.
cp LICENSE THIRD_PARTY_NOTICES.md plugin/
(cd plugin && npm pack --silent --pack-destination ../dist)
rm -f plugin/THIRD_PARTY_NOTICES.md plugin/LICENSE
ls -lh dist/*.tgz
