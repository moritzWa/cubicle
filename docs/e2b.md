# The E2B backend

Cubicle started on [E2B](https://e2b.dev) cloud sandboxes. The path still works with `CUBICLE_BACKEND=e2b`; the default is now local Cua QEMU VMs.

The computer is an [E2B](https://e2b.dev) desktop sandbox running Ubuntu, Xfce and real
Google Chrome. Between tasks the whole machine is paused, RAM and disk, so logins survive
and idle time is free. Resuming takes about a second.

It pauses itself after 90 seconds without a tool call. That is for correctness rather
than cost: a sandbox that reaches its own timeout silently reverts to the last explicit
pause, and nothing raises an error.

Chrome publishes its interface over AT-SPI, so `vmagent/accessibility.py` can read the
focused tab's URL, the focused element and every field with its coordinates. Input goes
through `xdotool` against the X display, never CDP or automation flags, which keeps
`navigator.webdriver` false and sign-in pages well behaved.


## Things that cost me a day

- A sandbox id is a credential. `https://6080-<id>.e2b.app/vnc.html` serves the live
  desktop with no auth.
- The sandbox timeout loses data. It reverts to the last pause and `connect()` still
  succeeds, so nothing looks wrong.
- Chrome joins the accessibility tree only if it starts after the a11y bus, with
  `--force-renderer-accessibility`. Otherwise the tree is empty and nothing says why.
- noVNC cannot read your Mac's clipboard. Syncing it with `xclip` fails too, because the
  X clipboard lives inside whichever process owns it, so replacing `xclip` empties it.
  Type values in instead.
- `pkill -f foo` matches the shell that is running it. Kill by port.
- Google did not flag the datacenter IP. A fresh profile over VNC got the usual passkey
  prompt and a new-sign-in email, nothing more.
- The desktop image autostarts a screensaver that blanks the screen to black, which
  looks exactly like a broken stream.

