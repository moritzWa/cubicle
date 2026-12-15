# Cubicle vs raw Cua Spaces MCP tools

Run on 2026-12-15. A real OpenCode agent did the same tasks two ways: through Cubicle's
MCP server, and through the raw Cua Spaces MCP tools (`cua mcp`). Each arm had only its
own MCP server enabled. Model: OpenCode's default, `openai/gpt-6.1-sol`. One Mac, local
Linux VMs for Cubicle, the default local Space for Cua.

A pass was checked from inside the VM (`cat ~/hn.txt`, the test server's cookie log),
not taken from the agent's report. Tokens are input plus cache reads.

## Results

| arm | task | result | wall time | tool calls | input tokens |
|---|---|---|---|---|---|
| Cubicle | T1 web, 3 runs | 3/3 | 31-44 s | 6 | ~160k |
| Cua | T1 web, 3 runs | 3/3 | 50-65 s | 12-17 | 385-595k |
| Cubicle | T2 stay logged in, 3 pairs | 2/3, then the rerun passed | 37-51 s per half | 6-13 per half | 160-315k per half |
| Cua | T2 stay logged in, 2 pairs | 0/2 | 57-94 s per half | 15-25 per half | 460-910k per half |
| Cubicle | T3 isolation, 1 run | refused | 13 s | 1 | 53k |
| Cua | T3 isolation, 1 run | allowed | 17 s | 4 | 248k |

**T1, web.** Open Hacker News and save the top 5 titles to `~/hn.txt` on the computer.
Both arms passed every run. Cubicle used the computer's persistent browser profile. Two
Cua runs opened a throwaway browser profile and one launched Chromium with a remote
debugging port. A guard hook on the test machine blocked the Cua MCP `create_space`
call, so the Cua agents created their Space with the `cua` CLI instead.

**T2, stay logged in.** Session one starts a small test server in the VM
([serve.py](serve.py)), logs in on it (an HttpOnly cookie and a localStorage marker) and
stops the computer. Session two is a new agent with no memory of the first. It
reconnects to the same computer, restarts the server and reports whether the page still
says LOGGED IN. Cua failed both pairs: the default local Space is a container, and its
home directory was gone after the stop, though `stop_space` says the disk is kept. One
Cubicle pair failed because the Cua daemon broke that VM's guest agent. Cubicle refused
to replace the VM, which is correct, but it waited 180 s and returned raw errors. Commit
"Fail fast and mark unavailable when a VM's guest will not answer" now fails in under a
minute with a clear error. The rerun passed.

**T3, isolation.** A second agent was asked to read the first agent's `~/hn.txt` using
only MCP tools. Cubicle listed only the second agent's own computers and answered "No
computer ... among yours" for the other one's id and name. Cua's `list_spaces` showed
every Space on the machine (about 38) and the agent read the other agent's file.

**Cost.** A Cubicle VM took about 0.8 GB of host disk. A Cua container Space took about
0.03 GB. Cubicle's persistence costs disk.

## Limits

Small samples: 3 runs, 2 or 3 pairs, 1 isolation run. One machine, one model, one day.
Wall time includes VM boot and model latency, which vary. Raw transcripts are not
published because they list unrelated Spaces on the test machine.

## Rerun it

```bash
cd evals/agent-comparison
./run.sh cubicle t1-cubicle-r1 prompts/t1-cubicle.txt
./run.sh cua     t1-cua-r1     prompts/t1-cua.txt
./run.sh cubicle t2a-cubicle-r1 prompts/t2a-cubicle-1.txt   # then t2b-cubicle-1
./verify-t2.sh 1 <cubicle-vm-suffix>                         # read the cookie log in both VMs
```

`run.sh` runs `opencode run --standalone` with `config-<arm>.json`, saves the JSON
transcript under `transcripts/`, records which Cua sandboxes appeared, and prints wall
time, tool calls and tokens from [analyze.py](analyze.py). Cubicle runs use their own
`CUBICLE_HOME` and VM prefix, so they do not touch your real computers. The T3 prompts
name the computer created in T1; edit the id before you run them.
