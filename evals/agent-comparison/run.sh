#!/bin/zsh
# usage: run.sh <arm:cubicle|cua> <label> <promptfile> [extra opencode args...]
# Runs one real OpenCode agent with only one MCP server enabled and records its transcript.
D=${0:A:h}
cd $D
arm=$1; label=$2; pf=$3; shift 3
export CUBICLE_HOME=$D/cubicle-home CUBICLE_CUA_PREFIX=cubicle-cmp-
mkdir -p $D/transcripts
snap() { ls ~/.cua/sandboxes | sed 's/.json$//' | sort; }
log=$D/transcripts/$label.meta
{ echo "label=$label arm=$arm start=$(date +%s)"; echo "df_before_kb=$(df -k / | tail -1 | awk '{print $4}')"; } > $log
snap > $D/transcripts/$label.sb_before
prompt=$(sed "s#__DIR__#$D#g" $pf)
OPENCODE_CONFIG=$D/config-$arm.json opencode run --standalone --format json --title "cmp-$label" "$@" "$prompt" > $D/transcripts/$label.jsonl 2> $D/transcripts/$label.err
rc=$?
snap > $D/transcripts/$label.sb_after
{ echo "rc=$rc end=$(date +%s)"; echo "df_after_kb=$(df -k / | tail -1 | awk '{print $4}')"; echo "new_sandboxes=$(comm -13 $D/transcripts/$label.sb_before $D/transcripts/$label.sb_after | tr '\n' ' ')"; } >> $log
cat $log
python3 $D/analyze.py $D/transcripts/$label.jsonl
