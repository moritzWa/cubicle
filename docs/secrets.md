# Secrets

```bash
# from 1Password, matched against the page's domain
computer_paste({ from: "1password", field: "password" })

# from anything you stash locally
cubicle stash ssh_pub --file ~/.ssh/id_ed25519.pub
computer_paste({ from: "stash", name: "ssh_pub" })
```

The value travels from your Mac into the computer over the file API, gets typed with
`xdotool`, then shredded. It never lands in a command line, a log, or a model's context.
The agent only handles the name.

A paste is refused when no 1Password item matches the page's registrable domain, when
the focused element is not a text field, and when a password would go anywhere that is
not a password field. A locked vault comes back as `needs_human` rather than hanging.

