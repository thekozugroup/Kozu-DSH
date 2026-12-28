#!/bin/sh
# Installs the Kozu-DSH plugins into DeepSeek Harness, or updates them: sh install.sh [plugin ...]
# publish.mjs puts this file on the branch `plugins`, beside the index.json it reads.
set -eu

index="$(dirname "$0")/index.json"
dsh="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"

fail() { echo "$1" >&2; exit 1; }
lower() { echo "$*" | tr '[:upper:]' '[:lower:]'; }
read_index() { plutil -extract "plugins$1" raw -o - "$index"; }

[ -x "$dsh" ] || fail "DeepSeek Harness is not in the Applications folder. Install it, open it once, then run this again."
# DSH_HOME is DSH's own variable for a separate copy of its data, which the open app does not use.
if [ -z "${DSH_HOME:-}" ] && pgrep -xq "DeepSeek Harness"; then fail "Quit DeepSeek Harness, then run this again."; fi

asked=$#
wanted=" $(lower "$*") "
set --
available=""
installed=""
count="$(read_index "")"
i=0
while [ "$i" -lt "$count" ]; do
  plugin=".$i"
  i=$((i + 1))
  title="$(read_index "$plugin.title")"
  available="$available $title"
  case "$asked$wanted" in 0* | *" $(lower "$title") "*) ;; *) continue ;; esac
  latest="$plugin.versions.0" # The newest version is listed first.
  set -- "$@" "git+$(read_index "$latest.source.url").git#$(read_index "$latest.source.commit")&path:/$(read_index "$latest.source.path")"
  installed="$installed $title $(read_index "$latest.version")"
done
[ "$asked" -eq 0 ] || [ "$#" -eq "$asked" ] || fail "Choose from:$available"

"$dsh" plugin --profile desktop add "$@"
echo "Installed:$installed. Open DeepSeek Harness."
