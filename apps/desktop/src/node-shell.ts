export const nodePaths = `set -eu
unset HARNESS_DATABASE HARNESS_PORT
account_path=$PATH
PATH=/usr/bin:/bin
export PATH
[ "$(uname -s)" = Linux ] || exit 21
uid=$(id -u)
safe() {
  [ ! -L "$1" ] && [ "$(stat -c %u -- "$1")" = "$uid" ] || return 1
  mode=$(stat -c %a -- "$1") || return 1
  [ "$((0$mode & 022))" = 0 ]
}
safe_parent() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  owner=$(stat -c %u -- "$1") || return 1
  mode=$(stat -c %a -- "$1") || return 1
  [ "$owner" = "$uid" ] || [ "$owner" = 0 ] || return 1
  [ "$((0$mode & 022))" = 0 ] ||
    { [ "$1" = /tmp ] && [ "$owner" = 0 ] && [ "$((0$mode & 01000))" != 0 ]; }
}
case "$HOME" in /*) ;; *) exit 23;; esac
[ "$(realpath -e -- "$HOME")" = "$HOME" ] || exit 23
[ -d "$HOME" ] && safe "$HOME" || exit 23
parent=$(dirname -- "$HOME")
while [ "$parent" != / ]; do
  safe_parent "$parent" || exit 23
  parent=$(dirname -- "$parent")
done
root="$HOME/.harness"
if [ -e "$root" ]; then
  [ -d "$root" ] && safe "$root" || exit 23
elif [ -L "$root" ]; then
  exit 24
fi
fresh() {
  for path in "$root/node" "$root/threads.sqlite" "$root"/threads.sqlite.* "$root"/threads.sqlite-*; do
    if [ "$path" = "$root/threads.sqlite.service-lock" ] && [ -f "$path" ] && safe "$path" && [ "$(stat -c %h -- "$path")" = 1 ]; then continue; fi
    [ ! -e "$path" ] && [ ! -L "$path" ] || exit 24
  done
}`
