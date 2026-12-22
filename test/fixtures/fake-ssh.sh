#!/bin/bash
# A stand-in for ssh in key mode: logs argv and stdin, answers like the guest.
ROOT=${CUBICLE_FAKE_ROOT}
echo "ssh $*" >> "$ROOT/calls.log"
last="${@: -1}"
case "$last" in
  "bash -c 'echo up'") echo up ;;
  *'$HOME'*) printf %s /Users/lume ;;
  *"cat > "*) echo "stdin <<$(cat)>>" >> "$ROOT/calls.log" ;;
  *) echo ok ;;
esac
