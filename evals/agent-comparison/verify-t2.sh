#!/bin/zsh
# usage: verify-t2.sh <pair> <cubicle-vm-suffix>
# Reads the test server's cookie log from inside both VMs, so a pass does not rest on the agent's word.
c=local:cubicle-cmp-persist${1}-${2}; u=local:cmp-cua-persist${1}
cua spaces start $c >/dev/null; cua spaces start $u >/dev/null
for i in {1..60}; do o=$(cua sandbox exec -i $c -- echo up </dev/null 2>/dev/null); [[ "$o" == up ]] && break; sleep 3; done
echo "== cubicle $c"; cua sandbox exec -i $c -- bash -c 'cat ~/cookielog.txt' </dev/null
echo "== cua $u"; cua sandbox exec -i $u -- bash -c 'ls -A ~; echo ---; cat ~/cookielog.txt 2>&1; ls ~/.config/chromium 2>&1 | head -3' </dev/null
cua spaces stop $c >/dev/null; cua spaces stop $u >/dev/null; echo stopped
