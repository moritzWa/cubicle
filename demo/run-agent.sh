#!/bin/zsh
# usage: run-agent.sh <label> <agent-name> <prompt> [extra opencode args]
# One real OpenCode agent run against the demo Cubicle home, with VM screenshots taken
# every second while it runs.
D=${0:A:h}
label=$1; agent=$2; prompt=$3; shift 3
export CUBICLE_HOME=$D/cubicle-home CUBICLE_CUA_PREFIX=cubicle-demo-
out=$D/out/$label; mkdir -p $out/shots
VM=${CUBICLE_DEMO_VM:?set CUBICLE_DEMO_VM to the cua name of the demo computer}
cat > $D/opencode.json <<EOF
{"mcp":{"servers":{"cubicle":{"type":"local","command":["bun","$D/../bin/mcp.ts"],"environment":{"CUBICLE_HOME":"$CUBICLE_HOME","CUBICLE_CUA_PREFIX":"cubicle-demo-"}}}}}
EOF
token=$(bun $D/../bin/cubicle.ts agent token --name $agent | tail -1)
pre="Use the Cubicle MCP tools (tools.cubicle.*; find them with search()). Pass agent_token \"$token\" on every call. Do not ask questions."
( while true; do t=$(perl -MTime::HiRes=time -e 'printf "%.2f", time'); cua sandbox screenshot $VM -o $out/shots/$t.png >/dev/null 2>&1; sleep 0.7; done ) &
poll=$!
date +%s.%N > $out/start
OPENCODE_CONFIG=$D/opencode.json opencode run --standalone --format json --title "demo-$label" "$@" "$pre

$prompt" > $out/run.jsonl 2> $out/run.err
rc=$?
date +%s.%N > $out/end
sleep 2; kill $poll
echo "rc=$rc"; tail -c 1500 $out/run.jsonl
