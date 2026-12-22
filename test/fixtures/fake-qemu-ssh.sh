#!/bin/sh
# Fake ssh for unit tests: the "guest" is this machine. Records argv (to prove nothing secret is on it),
# ignores options, and runs the remote command like sshd would (sh -c "<args joined by spaces>").
prev=""; for a in "$@"; do [ "$prev" = "-i" ] && printf '%s\n' "$*" >> "$(dirname "$a")/ssh.log"; prev="$a"; done
for a in "$@"; do [ "$a" = "-O" ] && exit 0; [ "$a" = "-W" ] && exec cat; done
while [ $# -gt 0 ]; do
  case "$1" in *@127.0.0.1) shift; break ;; esac
  shift
done
exec sh -c "$*"