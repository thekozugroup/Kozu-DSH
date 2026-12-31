#!/bin/sh
# Makes the one file to install: dist/kozu-dsh-token-<version>.tgz.
#
# It holds the plugin, its page, and the engine as WebAssembly, which is the
# same file for every computer.
#
# Intermediate files go to a cache folder outside this project. Set
# CARGO_TARGET_DIR to use another one.
set -eu
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/Library/Caches/dsh-token-build}"

command -v cargo >/dev/null || PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"
command -v cargo >/dev/null || { echo "Rust is missing. Get it from https://rustup.rs" >&2; exit 1; }
command -v bun >/dev/null || { echo "Bun is missing. Get it from https://bun.sh" >&2; exit 1; }

target=wasm32-unknown-unknown
# Else the engine tells everyone the name of this home folder.
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$HOME=~"
cargo build --release --locked --lib --target "$target"
cp "$CARGO_TARGET_DIR/$target/release/dsh_token.wasm" plugin/lib/token.wasm
(cd plugin && bun build.mjs)

mkdir -p dist
rm -f dist/*.tgz
# The licences of the text and code adapted here ask for the notices.
cp LICENSE THIRD_PARTY_NOTICES.md plugin/
(cd plugin && npm pack --silent --pack-destination ../dist)
rm -f plugin/THIRD_PARTY_NOTICES.md plugin/LICENSE
ls -lh dist/*.tgz
