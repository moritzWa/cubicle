# Demo video recording

How the demo film was recorded. Everything runs on a disposable `cubicle-demo-*` VM with its own `CUBICLE_HOME`.

- `acme.py`: the fake Acme Billing sign-in site, served inside the VM as http://app.acme.test (systemd, port 80, `/etc/hosts`). The "verify you are human" tick stands in for a CAPTCHA.
- `run-agent.sh`: one real `opencode run` with only the Cubicle MCP server, plus a VM screenshot loop.
- `takeover.mjs`: plays the human in the real Cua viewer (headless Chromium at 2x) and records it.

The film itself (narration, compositing, music) is built outside the repo.
