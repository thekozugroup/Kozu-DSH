#!/bin/sh
# Installs the Kozu-DSH plugins into DeepSeek Harness, or updates them: sh install.sh [plugin ...]
# publish.mjs puts this file on the branch `plugins`, beside the index.json it reads. The README pipes it into sh.
set -eu

dsh="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"

fail() { echo "$1" >&2; exit 1; }
lower() { echo "$*" | tr '[:upper:]' '[:lower:]'; }
read_index() {
  plutil -extract "plugins$1" raw -o - - <<EOF
$index
EOF
}

[ -x "$dsh" ] || fail "DeepSeek Harness is not in the Applications folder. Install it, open it once, then run this again."
# DSH_HOME is DSH's own variable for a separate copy of its data, which the open app does not use.
if [ -z "${DSH_HOME:-}" ] && pgrep -xq "DeepSeek Harness"; then fail "Quit DeepSeek Harness, then run this again."; fi

# DeepSeek Harness downloads plugins with Git. Without it, this makes macOS offer to install it.
git --version >/dev/null 2>&1 || fail "Git is missing. Install it in the window that macOS opens, then run this again."
index="$(curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/index.json)" ||
  fail "The list of plugins could not be loaded. Check the internet connection, then run this again."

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

# Without its own input it could read the rest of this script.
"$dsh" plugin --profile desktop add "$@" </dev/null
echo "Installed:$installed. Open DeepSeek Harness."
