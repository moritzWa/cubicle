# Demo video recording

How the demo film was recorded. Everything runs on a disposable `cubicle-demo-*` VM with its own `CUBICLE_HOME`.

- `acme.py`: the fake Acme Billing sign-in site, served inside the VM as http://app.acme.test (systemd, port 80, `/etc/hosts`). The "verify you are human" tick stands in for a CAPTCHA.
- `run-agent.sh`: one real `opencode run` with only the Cubicle MCP server, plus a VM screenshot loop.
- `takeover.mjs`: plays the human in the real Cua viewer (headless Chromium at 2x) and records it.
- v2 (1Password and checkout): with `ACME_PASSWORD` and `ACME_TOTP` in `/etc/acme.env`, `acme.py` adds a TOTP step, an ended trial, a checkout with a test card and a receipt. The credentials live in a dedicated 1Password item, "Cubicle demo (fake Acme login)", that the agent pastes with `computer_paste`. `takeover-pay.mjs` plays you clicking Pay in the viewer.

The film itself (narration, compositing, music) is built outside the repo.
