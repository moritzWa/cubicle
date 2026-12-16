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

## Card details need your Touch ID

```bash
computer_paste({ from: "1password", field: "card_number" })   # then card_expiry, card_cvc
# -> { status: "pasted", label: "Visa/card_number", chars: 16, approved: "touch_id", site: "shop.com" }
# -> { status: "denied", reason: "Touch ID was declined", label: "Visa/card_number", site: "shop.com" }
```

Card fields are `card_number`, `card_expiry` (MM/YY), `card_exp_month`, `card_exp_year`,
`card_cvc` and `card_name`. The agent pays with your default card (`paste.card` below) or
names one with `item`.

One Touch ID approval covers one checkout. The first card field reads the whole card in a
single `op` call, so one prompt. The other fields stay in memory only, as byte buffers that
are never written to disk or logs, and only for the same card, the same page origin
(`https://pay.shop.com` is not `https://shop.com`) and the same agent, for at most 2
minutes. Each field is zeroed once typed, and everything is zeroed at expiry. A different
site, card or agent, a field typed a second time, or a declined first prompt asks again.
Every paste is still its own line in `cubicle events`; reuses say "same Touch ID approval".

These reads never use the service account. Cubicle runs `op` without
`OP_SERVICE_ACCOUNT_TOKEN`, past any wrapper (`OP_SHIM_OFF=1`), and signs out of the app
session first, so the 1Password app asks for Touch ID for every new approval. Just before, a macOS
notification names the card and the site. If you decline, or nobody answers within the
timeout, the result is `denied` and nothing is typed. If the app integration is off
(1Password > Settings > Developer > Integrate with 1Password CLI), the paste is refused;
it never falls back to the service account.

Logins in an approval vault work the same way: the service account cannot see them, so
when no agent-vault item matches the page, Cubicle looks in the approval vaults through
the app, with one Touch ID prompt.

Rules on top of the ones above:

- Card details only go into `https` pages.
- A card with websites saved on it only goes into those sites. A card without any can go
  into any site, which is what your Touch ID is for.
- Every ask, approval, denial and refusal lands in `cubicle events` as
  `paste_approval_asked`, `paste_approved`, `paste_denied` or `paste_refused`, with the
  item name and site. Never the value.

## Config

`~/.cubicle/config.json` (or `CUBICLE_CONFIG`). Every key is optional; these are the
defaults, plus a default card:

```json
{
  "paste": {
    "card": "Visa (personal)",
    "approvalVaults": ["Finance"],
    "approvalFields": ["card_number", "card_expiry", "card_exp_month", "card_exp_year", "card_cvc", "card_name"],
    "approvalOp": "op",
    "approvalTimeoutMs": 60000,
    "notify": true
  }
}
```

The recommended setup: logins agents may use in an "Agents" vault the service account
reads, cards and bank logins in "Finance", which it cannot.

