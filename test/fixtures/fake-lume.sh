#!/bin/bash
# A stand-in for the lume binary: state file, call log, banner-prefixed JSON, ssh/cp emulation.
ROOT=${CUBICLE_FAKE_ROOT}
echo "lume $*" >> "$ROOT/calls.log"
ST=$(cat "$ROOT/state")
cmd=$1; shift
banner() { printf '  ⠀⣀⣀⡀  \033[1mlume v0.7.0\033[0m\n   macOS VM CLI and server\n\n'; }
case "$cmd" in
  get)
    name=$1
    banner
    if [ "$name" != office ] && [ "$name" != linuxy ]; then echo "Virtual machine not found: $name" >&2; exit 1; fi
    case "$ST" in
      running) printf '[\n  {"name":"office","status":"running","ipAddress":"192.168.64.9","vncUrl":"vnc://:pass-word@127.0.0.1:%s","os":"macOS"}\n]\n' "${FAKE_LUME_VNC_PORT:-5901}" ;;
      weird) printf '[{"name":"office","status":"provisioning"}]\n' ;;
      *) printf '[{"name":"office","status":"stopped","ipAddress":null,"vncUrl":null,"savedState":true}]\n' ;;
    esac ;;
  run) echo running > "$ROOT/state"; echo "Started" ;;
  stop) echo stopped > "$ROOT/state" ;;
  ssh)
    shift  # vm name
    while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done
    shift
    c="$3"   # bash -c CMD
    echo "guest: $c" >> "$ROOT/calls.log"
    case "$c" in
      "echo up") echo up ;;
      *'$HOME'*) printf %s /Users/lume ;;
      pbpaste) printf %s guest-clip ;;
      "test -x "*) exit 1 ;;
      *"call list_apps"*)
        if [ -f "$ROOT/driver-starting" ]; then
          rm "$ROOT/driver-starting"
          echo 'Cua Driver daemon is not running' >&2
          exit 1
        fi
        echo '[]' ;;
      *) echo ok ;;
    esac ;;
  cp)
    a=$1; b=$2
    case "$a" in
      office:*) printf 'PNGBYTES' > "$b" ;;
      *) echo "put $b <<$(cat "$a")>>" >> "$ROOT/calls.log" ;;
    esac ;;
  *) echo "unexpected: $cmd $*" >&2; exit 2 ;;
esac
