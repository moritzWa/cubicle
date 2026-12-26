---
name: cubicle-accounts
description: How to log into any website or admin console as the user and work there from your own Cubicle computer. Use it whenever a task needs one of the user's accounts (a dashboard, inbox, social site, dev platform, store, billing page), hits a login wall, an MFA or authenticator prompt, an SMS or email code, a CAPTCHA or Cloudflare check, a passkey prompt, or a checkout, and when a CLI login (gcloud, az, gh, a vendor CLI) needs a browser step. Also use it for "log in for me", "check my X account", "sign in with 1Password" or "use the VM". Covers named browser profiles, shared computers, computer_paste for passwords, codes and cards, computer_takeover for human-only steps, and checking the result yourself.
---

# Working in the user's accounts with Cubicle

The user delegates account work: reading a message thread, clearing an inbox,
creating an API token, changing a setting, paying an approved invoice. When they
ask you to check something in an account, log in and do it. Don't ask them to
paste, click or log in for you.

All of this runs on your own Cubicle computer, a VM only you can reach. Never use
the browser on the user's screen, not even headless: it interrupts their work and
mixes your tabs with theirs.

## Start: identity, computer, profile

1. Run `cubicle agent token` once in your shell. Pass the token as `agent_token`
   on every `computer_*` call. Subagents share their parent's identity.
2. Call `computer_list`. Use a computer you already own. Call `computer_create`
   only when the list has none. A stopped computer boots on the next call, with
   its disk and logins intact.
3. Call `computer_browser` with a profile named for the site and account, for
   example `github-work` or `stripe-billing`. Profiles persist, so the next
   session starts signed in. After a new login, record what the profile holds with
   `computer_profile_note`.
4. Before logging in, look first: open the site and read the page with
   `computer_page`. If you are already signed in, carry on.

## Finish: call computer_finish when the task is done

Computers are disposable; logins and files are not. Make the computer from a saved
identity and project, and end it with `computer_finish`.

1. `identity_list` shows the identities and projects you may use. Reuse the one
   for the account you need. A new account: `identity_create`, or pass a new
   name to `computer_finish`.
2. `computer_create({ name, identity: "github-work", project: "release-notes" })`
   starts a computer with that identity's newest saved logins (a private copy, so
   parallel agents don't collide) and the project's files in `~/work`.
3. Put everything that must survive in `~/work` (`~/work/downloads` is the browser's
   download folder). Anything left in `~/Downloads` or `~/Desktop` blocks the finish.
4. When the task is done, call `computer_finish`. It saves the identity and
   `~/work`, checks the save, and deletes the computer. It is safe to repeat. On a
   computer you made without an identity, pass `identity` (where its logins go)
   and/or `project` (where `~/work` goes). Call it even if you expect a follow-up:
   the next session makes a fresh computer from the same identity. Use
   `computer_checkpoint` to save mid-task without ending it.
5. If it refuses, read the reason in the answer and `computer_list` (`retire`): a person
   is at the viewer, a job holds an execution lease (`computer_lease`), the browser
   would not close, or files sit outside `~/work`. The computer and the last save are
   untouched; fix it and call `computer_finish` again. Never ask the user to delete a VM.
6. A site may sign a copied session out (rotating tokens, device binding). Log in again normally.

`computer_stop` only powers off and keeps the computer; it is not a finish. Never
stop before finishing: `computer_finish` needs a running computer and has to boot a
stopped one again, which can fail on a busy Mac. The sweep
never retires a computer for being idle alone (only after 14 days unused, with nothing pending), so do not leave the
ending to it.

## Shared computers

`computer_list` also shows shared computers, such as one with the user's own
signed-in browser. Use one by name. The first call claims it, or call
`computer_claim`. "Busy" means another agent holds it: wait with
`computer_claim` and `wait_seconds`, or come back later. Call
`computer_release` when you are done. Never ask the user to assign or free a
computer.

## Credentials and codes

The model never sees a secret. Click the field, then:

- `computer_paste({ from: "1password", field: "username" })`, then `"password"`.
- `computer_paste({ from: "1password", field: "otp" })` for a TOTP code.

Cubicle picks the 1Password item whose URL matches the page's domain and types
the value. You get back only `{ status: "pasted", label, chars }`. A password
only goes into a password field, and a page with no matching item is refused,
which also stops phishing pages. If several items match, pass `item` (title or id).

Rules:

- Never ask the user to paste a password or code into chat. Never print a
  secret, write it to a file, or put it in a tool argument or command line.
- TOTP codes last about 30 seconds. Paste the code and submit right away. If it
  is rejected, wait for the next window and paste a fresh one; don't reuse it.
- If the item has no TOTP and the code lives only on the user's phone, hand off
  that one step (see below). The code would expire in a chat round trip.
- Tick "remember me", "keep me signed in" and "trust this device" on every login.
- Never sign out, clear cookies, use incognito or delete a profile.
- When you create a new account for the user, save it to their logins vault in
  the same task (username, generated password, login URL, what it is for, any
  quirk such as a code by email) and name the item in your report.

## Delivered codes (email, SMS, messaging apps)

Read and enter the code yourself before involving the user:

1. Note the channel, the destination and the time you requested it.
2. Read it with whatever tools you have: a mail tool for email, a messages tool
   for SMS or chat apps. Search the message text, not just the sender: many
   verification texts don't name the service.
3. Match service, destination and time. Never use an older code or one from
   another task.
4. Give a new code 30 to 45 seconds to arrive. If none comes, request one fresh
   code, confirm the site says it was sent, and check again. Don't resend in a
   loop or while the site is throttling. Try another delivery method if offered.
5. Hand off only if those checks fail, and say which channel you checked.

## Sign-in quirks

- **Google sign-in.** Google refuses some automated browsers. Use the Cubicle
  Chromium profile, not a built-in driver browser. On a passkey page choose
  "Try another way", then password, then "Google Authenticator" for the TOTP.
  Sign into Google once in a profile, then reuse it for every "Sign in with
  Google" site.
- **Passkey and security-key prompts.** A passkey prompt is not a dead end.
  Cancel the native dialog and look for "Try another way", "Use another method",
  "Use password" or "Authenticator app". Don't enroll a new passkey to get past
  one. A hardware key that must touch the user's device is a human step.
- **Phone push and number matching.** If the user only has to approve a
  notification on their phone, tell them in one line, then watch the page and
  finish the login yourself. If they must type a number shown on your screen,
  give them the number and the site, and keep watching.
- **Forms that ignore scripted focus.** Some login forms only accept real
  clicks. Click the field with `computer_click` at the coordinates from
  `computer_page`, then paste. If Enter does not submit, click the button.
- **Re-authentication.** Billing, security and API-key pages often ask for the
  password again inside a signed-in session. Paste it the same way.
- **CLI logins.** When `gcloud`, `az`, `gh` or a vendor CLI prints a login
  URL or device code, open that URL in your Cubicle browser, sign in there, and
  enter the device code from the CLI output. If the browser lands on a
  `localhost` callback inside the VM, run the CLI inside the computer with
  `computer_shell` instead, or copy the callback URL to where the CLI listens.
  Check the CLI's own status command afterwards.

## Payment cards

Card fields need the user's Touch ID. Keep cards in their approval vault
(default name: Finance), which the service account cannot read.

- At checkout, click the card number field and call
  `computer_paste({ from: "1password", field: "card_number" })`, then
  `card_expiry` (or `card_exp_month` and `card_exp_year`), `card_cvc` and
  `card_name` as the form needs.
- The first card field asks for Touch ID once for that checkout, naming the card
  and the site. The other fields reuse that approval for a short window on the
  same site.
- `{ status: "denied" }` means the user said no or did not answer. Don't retry
  unasked.
- Never store, print or screenshot card data. Take no screenshot after card
  fields are filled. Untick "save my card" offers.
- Pay only what the user approved. Pick the smallest commitment (monthly over
  yearly) and note the renewal date and how to cancel.
- Fill only required fields on any form. Don't invent data for optional ones.

## Human-only steps

Some steps need the user's eyes or hands: a CAPTCHA or image grid, a Cloudflare
or "confirm you are human" check that does not pass on its own, a hardware key, a
code that exists only on their phone.

1. Try the alternatives first: password, TOTP, delivered codes, another sign-in
   method. An ordinary login page is not a human step.
2. Leave the tab on the exact screen that needs them.
3. Call `computer_takeover` with a short reason. Give the user the URL and the
   one thing to do there. This is the real viewer of your computer. Never build
   your own viewer, screenshot page or tunnel.
4. Don't solve or click inside a CAPTCHA yourself.
5. Check back on your own. The user will not come back to say "done". Re-read the
   page every few minutes, then less often. Once the gate is gone, verify the
   real page works and resume the task without waiting for them.

Bot checkpoints ("we've limited your login", "unusual activity"): try once. If
blocked, hand off that one step. Don't retry in a loop; that makes it worse.

## Be a normal user

Act like one person at a keyboard. Open the pages the task needs, at human pace.
Don't script mass profile visits, bulk messaging or scraping on social and
professional networks. A scripted run that opened profile after profile has
gotten an account restricted. If a task needs data at scale, use the site's
API or export, or ask the user how they want it gathered.

Anything addressed to a person (a message, a post, an invitation, an email):
draft it, show the user, and send only after they approve.

## Verify from the page

Don't report success from a tool's return value or a URL change. Read the page
with `computer_page` or `computer_screenshot`: the setting shows the new
value, the message appears in the thread, the order page shows the receipt.
Reload when it matters. If something failed, say what the page shows.

## Finish

- Leave profiles signed in. Close extra tabs you opened.
- Release any shared computer you claimed.
- Put tokens you created in the tool's standard place with private permissions,
  or in the user's vault, and say where.
- Delete any files you downloaded that are not deliverables.
