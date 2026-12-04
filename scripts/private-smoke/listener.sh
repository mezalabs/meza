# Run via docker exec -w /proc in the target container, as PID 1's user.
set -eu
test "$(basename "$(readlink 1/exe)")" = "$1" || exit 31
port=$(printf '%04X' "$2")
set -- net/tcp
# A kernel without IPv6 has no tcp6. If present it must be read, not skipped.
if [ -e net/tcp6 ] || [ -L net/tcp6 ]; then set -- "$@" net/tcp6; fi
for table do [ -f "$table" ] && [ -r "$table" ] || exit 34; done
inodes=$(awk -v port="$port" '$4=="0A" && $2 ~ (":" port "$") {print $10}' "$@")
test -n "$inodes" || exit 32
links=$(for fd in 1/fd/*; do readlink "$fd" || :; done)
for inode in $inodes; do printf '%s\n' "$links" | grep -Fxq "socket:[$inode]" || exit 33; done
