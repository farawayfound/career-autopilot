# CareerAutopilot Companion — Using the Extension

**Audience:** you, the person applying for jobs.
(If you're curious how it works under the hood, career-ops's own
`docs/extension/agent.md` has the architecture and API contract.)

> **It never submits.** It fills, inserts, attaches, and copies. You always
> click the form's own Submit button yourself. This is a hard rule across all of
> career-ops and the extension has no code path that breaks it.

The companion fills job application forms **in your own browser**, using data
from your CareerAutopilot pipeline. It is the alternative to the dashboard's
live-browser mirror: the mirror remote-controls a worker machine's browser,
the companion brings the data to the browser you are already signed in to, so
your answers stay on your machine and in the tab in front of you.

---

## 0. Getting a token

Two ways to run this, and everything below works the same either way — only
where the server URL and token come from differs.

**Hosted (most people).** Request access at **davidchui.work** — sign up (or
sign in), then ask for CareerAutopilot access from the Career tab. You'll get an
email when it's approved. Once in, open **Career → Companion** and press
**Create token** — it's shown once, so copy it right away. Your server URL is
just `https://davidchui.work`.

**Self-hosted.** Run your own `career-ops` autopilot server, and use its own
URL plus the `server.token` value from its config. If it runs on the same
machine you're installing the extension on, setup finds the token by itself;
otherwise you'll paste in both values once.

Either way, the token stays on this machine — it lives in the browser's
extension storage and a gitignored config file next to the extension's code,
never in git, never printed to a terminal.

---

## 1. Launching it — the icon

**Double-click `companion.cmd` in the repo root.** That is the whole first run
on any PC with the repo synced.

It installs whatever is missing, asks once for your server URL and API token
(§0 above), walks you through the two steps only you can do, and then opens a
ready-to-go browser: extension loaded, settings filled in, sitting on your
pipeline dashboard. From there, open any application in your queue and the
panel takes over.

It also leaves **`CareerAutopilot Companion.lnk`** next to it, with a proper icon.
**Drag that to the taskbar or the Desktop** — that is your one-click launcher
from then on. It keeps working from anywhere on the machine; it remembers where
the repo is.

Set it up before the extension was renamed? The launcher used to be called
`Career-Ops Companion.lnk`. The next run replaces that copy, in the repo root
and on the Desktop, with the new one. A taskbar pin under the old name is left
alone. It still opens, but setup no longer refreshes it, so unpin it and pin
the new Desktop shortcut instead. Setup tells you when it finds one.

Every run after the first is a few seconds of checks and then the browser. The
launcher exits once the browser is up — the browser is your own session from
then on, so closing the console window no longer closes it.

<details>
<summary>On a Mac or Linux box instead</summary>

Double-click **`companion.command`** for the first run. On macOS, setup then
writes **`CareerAutopilot Companion.app`** in the repo root — that is the launcher
with the proper icon: **drag it onto the Dock to pin it** (`--desktop` also
symlinks it onto the Desktop). Same two targets as the Windows .lnk: while
something still needs setting up it opens Terminal on `companion.command`;
once the extension is loaded and its config file is written it opens Chrome
directly, no Terminal window at all. Unlike Windows, rerunning setup refreshes the app in place and
a Dock pin survives it — the Dock pins by path, not by Explorer's bookkeeping.
An app made before the rename, `Career-Ops Companion.app`, becomes a link to the
new one rather than being deleted, so a Dock pin to it keeps opening the
current launcher. Pin the new one when convenient, then remove the old pin and
delete the link.

On Linux, setup writes `career-ops-companion.desktop` next to it — copy that
into `~/.local/share/applications/` for the applications menu.
</details>

### The shortcut, and what it skips

Once setup has finished, the shortcut points **straight at Chrome** — no console
window, no Node, nothing to wait for. It is on the Desktop; to get it on the
taskbar, right-click it → **Pin to taskbar** (Windows has no supported way for a
script to pin anything, so this one click is yours). If the menu is the short
one, **Show more options** first.

Two things worth knowing about it:

- **It skips the checks.** If the server token is ever rotated (or your
  CareerAutopilot access changes), the shortcut still opens the browser and the
  panel just says the token was rejected. That is the moment to double-click
  **`companion.cmd`** instead — setup rewrites the config file the extension
  reads, and the extension picks it up by itself (on its next start, or the
  moment the server rejects the old token).
- **The taskbar icon may be Chrome's, not ours.** The Desktop icon is right; the
  live taskbar button can fall back to the plain Chrome icon, because Chrome
  owns that once a window is open. Cosmetic.

Do **not** hand-edit a shortcut you have already pinned. Explorer re-resolves a
pinned `.lnk` against its own bookkeeping, decides it no longer matches, and
deletes the pin — that happened once here, which is why setup now refuses to
touch the pin folder at all.

### The same thing from a terminal

```bash
npm run setup:companion    # setup only — no browser
npm run companion          # launch, assuming setup has run
npm run companion -- https://boards.greenhouse.io/acme/jobs/123   # start on a specific application
```

`node extension/setup-companion.mjs --recheck` re-asks for the server URL and token, which
is what you want after the token is rotated. `--desktop` also drops the shortcut
straight onto your Desktop. `--server <url>` (or the `COMPANION_URL` environment
variable) points setup at a specific server without being asked; `COMPANION_TOKEN`
does the same for the token — handy for a scripted or repeat install.

Logins persist between runs (`.companion-profile-chrome/`), so you sign into
the dashboard and any ATS accounts once and they stick. After editing extension
code, hit the 🔄 reload icon on `chrome://extensions`.

### Setting up a second PC

1. Sync the repo (it is the same checkout — nothing extra to install by hand).
2. Double-click `companion.cmd`.
3. Give it the server URL and token when it asks — see §0. Hosted: your
   server URL is `https://davidchui.work` and the token is whatever you
   created on **Career → Companion**. Self-hosted: setup pulls the token off
   this machine automatically if it also runs the server here, and asks
   otherwise.
4. Drag the shortcut it created to the taskbar.

Your answers land in `config/companion.local.json`, which is gitignored — the
token stays on that machine and is never committed or printed — and are copied
to `extension/companion.local.json` (also gitignored), which is what the
extension itself reads.

### It runs in real Chrome, in a profile of its own

Applying means signing in *inside* this browser: Google OAuth on some boards,
and an email+password candidate account per Workday tenant — whose screening
questions only ever render once you are signed in. Branded Chrome is the only
build where that works, so it is the only browser the companion runs in. The
old Chromium path is retired.

Setup walks you through the two steps nobody can do for you, opening the right
page for each and checking afterwards that it actually took:

1. **Load the extension once.** Chrome has ignored the `--load-extension` flag
   since v137, so setup opens `chrome://extensions` and waits while you turn on
   **Developer mode**, click **Load unpacked**, and choose this checkout's
   `extension/` directory (setup prints the exact path). The profile keeps it
   after that.
2. **Sign the profile in to Chrome.** Your saved passwords, autofill and the
   password generator come with it — which is why creating a Workday account no
   longer means switching to your normal Chrome to look a credential up.

Everything else it does itself: finds Chrome, resolves the server URL and token,
writes them into `extension/companion.local.json` *before* you load the
extension — so the first load is already a configured load; the extension
imports that file by itself whenever it starts — and then verifies by asking
the extension, from a throwaway browser, whether it imported the file, and by
making it call the server through its own fetch — not merely by checking the
server is up. (That in-browser check needs Playwright; if it isn't installed,
setup says so and skips it — everything else still works. `npm install playwright`
adds it.) Rerun setup whenever; finished steps prompt for nothing, and
anything left is listed again at the end.

### If the panel says "not configured"

The extension reads its server URL and token from `companion.local.json` in
the directory it was loaded from. The panel saying *not configured — run the
companion setup…* means that file is missing there. Three causes, in the order
they actually happen:

1. **The extension was loaded from a different checkout** than the one setup
   ran in — a worktree, or an older clone a Desktop shortcut still points at.
   Setup now detects this: it prints the directory the extension really came
   from, writes the file there too when that checkout gitignores it, and
   otherwise tells you to either run setup there or re-load the extension
   from this checkout's `extension/` folder.
2. **The extension is running code from before this file existed.** Hit the
   🔄 reload icon on its card at `chrome://extensions` once; it imports the
   file the moment it starts.
3. **Storage holds something else** (typed by hand, or left over). Open the
   extension's options page and press **Reload from setup file** — the file
   wins.

It is a separate profile from your everyday one on purpose: the extension can
read every page in whatever profile it lives in, so keep it to job applications.

**Prefer email+password over "Sign in with Google"** when a board offers both.
A per-tenant account you own outright is one your password manager can hold,
and it does not care what the OAuth path is doing that week.

<details>
<summary>If Chrome is not installed</summary>

Setup stops and says to install it. There is no fallback any more: a portable
Chromium and Playwright's bundled build both lack the API keys Chrome sign-in
needs, so every login this thing exists for failed in them. `COMPANION_CHROME`
still points at a Chrome kept somewhere unusual.
</details>

### What a healthy run looks like

```
[1] Node.js          ✓ v24.18.0
[2] Dependencies     ✓ already installed
[3] Browser          ✓ Google Chrome
                       (path to your Chrome install)
                     Sign this profile into Chrome on first run — your saved
                     passwords come with it.
[4] CareerAutopilot server
      ✓ using saved settings (config/companion.local.json)
      ✓ reachable — HTTP 200, profile plan with 9 contact fields
[5] Launcher icon    ✓ CareerAutopilot Companion.lnk (in the repo root)

Ready.
```

`cannot reach …` means the server is down, or you are offline. Setup continues
and the browser still opens, so fix connectivity and press **Test connection**
on the extension's options page. `token rejected or your CareerAutopilot access is
not active` means either the token was rotated (rerun with `--recheck`) or —
on the hosted service — your access has been paused; check the Career page.

Everything below is the manual equivalent, for a browser you want to set up by
hand or keep configured permanently.

---

## 2. Manual setup (alternative to the icon)

### Install (free — no Chrome Web Store account, no $5 developer fee)

1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`)
2. Turn on **Developer mode** — top-right toggle
3. Click **Load unpacked**
4. Select the `extension/` directory in your career-ops checkout

The extension stays loaded across restarts. You only redo this if you move the
folder or you want to pick up code changes after a `git pull` (then just hit the
🔄 reload icon on its card).

### Connect it to your server

The setup script does this for you: it writes `extension/companion.local.json`
and the extension imports it by itself. By hand instead, click the extension's
**Details → Extension options**, then set:

| Field | Value |
|---|---|
| **Server URL** | Hosted: `https://davidchui.work`. Self-hosted: wherever `autopilot/server.mjs` listens — loopback (`http://127.0.0.1:8377`) if it runs on this same machine, its own URL otherwise. |
| **API token** | Hosted: created on **Career → Companion → Create token**. Self-hosted: the `server.token` value from `config/autopilot.local.yml` on the server machine. |

Paste it, click **Save**, then **Test connection**. A good result reads:

> Connected — profile plan loaded (9 contact fields on file).

If it says the token was rejected, the server is up but the value is wrong (or,
on the hosted service, your CareerAutopilot access isn't active). If it says it
cannot reach the URL, check the server is running and that you have network
access to it.

---

## 3. Applying to a job

The panel has three tabs — **Fill**, **AI**, **Generate message**. Nothing
fills, uploads or calls a model by itself: a matched page opens the panel at
most, and every fill is your click on **⚡ Fill everything**. Nothing on the AI
tab (or anywhere else) calls your fleet's model without you pressing its own
button. Every AI button's tooltip says what it will do and that it costs one
model call before you click it.

### On a matched page (default)

Open the job's application page. If the URL matches an item in your active
queue and the site is a known ATS, the panel **opens by itself with that item
loaded** and the toolbar icon shows a green ✓. That is all a page load does.
Press **⚡ Fill everything** and it fills contact fields, screening answers,
the cover letter (text *and*, where the form takes an attachment, the actual
PDF file) and attaches the resume — in one click, no model call. Nothing is
filled or uploaded before that click: not on first load, not on the
application's later pages, and never on your own dashboard, which the
extension refuses to fill or upload to at all. Nothing is drafted
automatically either — drafting open questions is a button on the AI tab. You
review everything and click Submit yourself — the extension has no way to do
that, ever.

Turn the opening off in the extension options ("Open the panel when a page
matches a queue item"), or widen the matching to non-ATS sites.

### Multi-page applications ("Continue" / "Next step")

Once a page is matched or linked, the extension remembers it for that browser
tab: on every later Continue/Next-step page in the **same** application the
panel arrives with that item already loaded, without asking you to pick it
again — press **⚡ Fill everything** on each page; nothing fills by itself. The
panel header shows **"Linked: Company — Role · Unlink"** whenever a link is
active. The link is per-tab and clears itself once you submit, once the tab
leaves the application's site, or when you close the tab — reopening the same
posting later starts fresh.

**Unlink** is for a match that is wrong — two roles at one employer, or the
same role title at two employers, are the usual ways it happens. Clicking it
turns auto-link off for that tab: the extension stops matching the pages in
that tab to your pipeline, on the page you are on and on every page you go to
next, and the header says **"Auto-link is off in this tab"**. You get the list
of your applications instead; pick the right one and the tab is linked to it,
and the panel stays on it for its next steps as usual. If none applies, carry on from your
profile. **Turn back on** in the header undoes it. Other tabs are not
affected, and a new tab starts with auto-link on.

After an Unlink the extension also stops watching that tab for a submit of the
application you unlinked, so submitting the form will not mark the wrong one
as applied. If you submit without linking the right application, mark it on
the dashboard.

**⏸ Pause** in the panel header holds the two things the panel still does
without a further click of yours: the fill a finished **＋ Process this page**
starts, and the filling of a part of the form that appears within half a
minute of your ⚡ (an embedded form frame that mounts late). A fill or upload
still waiting for its field is dropped too, and the mark holds across reloads
of the page. The header turns into **▶ Resume** and a notice under it says
the tab is paused. ⚡ Fill everything and each row's Insert, Copy and Attach
still work, so you can finish the form by hand. The tab keeps its link, other
tabs are not affected, and **▶ Resume** (or closing the tab) ends it.

### Manual (fallback, and non-queue pages)

1. **Open the job's application page** in a normal tab.
2. **Click the toolbar icon** (or press **Alt+Shift+C**). The panel opens down
   the right-hand side — drag its header to move it out of the way (a
   double-click on the header puts it back), or click **⤢** to collapse it to
   a small pill that stays out from underneath a Continue button. It reopens
   full-size the same way.
3. **Check the header.** The panel matches the page URL against your active
   queue automatically. When it finds a match it shows the company and role,
   and loads that item's tailored answers and cover letter. When it doesn't,
   a filterable list appears — type a company or role to narrow it down, or
   stay in profile-only mode, which still fills your contact details on any
   form. If the panel has a good guess (matched from the page's own title),
   it is shown first with a one-click **Link** button. Only items in an
   active state are offered (`pending_review`, `needs_input`, `approved`,
   `needs_human`, `filled_awaiting_user`) — the same set, same order, as your
   dashboard's **Ready for review** list.
4. **Click ⚡ Fill everything.** It fills the fields, attaches the resume and
   cover letter, in one go — deterministic, no model call. Then read the
   status line, e.g. *"Fill: 7 done, 2 left for you — review before
   submitting."*
5. **Work the leftovers.** Every field is a row with a coloured dot:

   | Dot | Meaning | What to do |
   |---|---|---|
   | 🟢 green | filled, or already had a value | nothing — an existing value is left exactly as you had it |
   | 🟣 purple | filled with a **best guess** | verify it — the closest match wasn't exact (e.g. it picked "I am not a protected veteran" for a stored "No") |
   | 🟠 amber | not found, or the fill failed | click the field on the page, press **Insert** |
   | ⚫ grey | left blank on purpose (live fill only) | fill it yourself — sensitive, unclear, or the model declined |

   Amber is not a failure state, it is the fallback rung. **Insert** types the
   value into whichever field you last clicked. **Copy** puts it on the
   clipboard for anything the extension cannot script at all. A purple dot's
   tooltip names the value it picked — hover before trusting it.

6. **Attach the resume and cover letter.** Each has its own **Attach** button
   that pushes the file straight into the form's file input, and a **⬇** to
   download the correctly-named PDF if a custom uploader rejects the
   automatic attach. Both files are named for the application they belong
   to — `JaneD_CV_Google_SEII.pdf` / `JaneD_CoverLetter_Google_SEII.pdf`
   (first name and last initial, the company, the role's initials) — so a
   Downloads folder full of them stays searchable instead of piling up as
   numbered copies of one name. The cover letter only ever goes into the
   form's own cover-letter upload: many forms ask for none, and then nothing
   is attached and the panel says so. A résumé-parser box such as Ashby's
   "Autofill from resume" is never taken for the Resume question.
7. **Answer the custom questions** — see the AI tab below, or **✨ Live fill**
   for everything left on the page at once.
8. **Review the whole form yourself, then click Submit.**

### The AI tab — live fill, drafting, one question at a time

Everything here costs one call to your fleet's model, and only runs when you
press its button. The status line at the top says your plan (paid/free), how
many live fills and drafts you have left today, and — for the fleet owner
only — whether their knowledge-base context is switched on.

- **✨ Live fill** — first runs the same deterministic fill as ⚡ Fill
  everything (so the model is never asked about something your profile
  already answers), then reads every remaining open question on the page and
  fills a best answer for each: free-text answers in your own voice, and for
  dropdowns/radio groups, a value copied exactly from the option list (never
  invented). **Paid plan only** — a free account's button is disabled with a
  tooltip explaining why; ask whoever administers your account to upgrade
  your tier. Results land as rows for review, exactly like the deterministic
  fill's — purple for a lower-confidence answer, grey for one it left blank.
- **Also live-fill the next steps of this application** — a checkbox, off by
  default. With it ticked, a later Continue page still only fills itself
  deterministically on its own — you get a one-line **"This step has N open
  questions — Live-fill them?"** offer instead of a silent extra model call,
  and pressing that offer's own button is what actually runs it.
- **Draft open questions** — the old always-on drafting, now a deliberate
  button: drafts an answer for every open free-text question on the page (up
  to 6 per press) from your CV/profile, filled where a matching field is
  found and listed for review either way.
- **Read focused / Draft answer / Insert** — the single-question path for one
  box at a time: click into the field, **Read focused** pulls its question
  text (or type it yourself), **Draft answer** writes one answer, review and
  **Insert** it (or **Copy**).

**Remembered answers.** Every answer drafted for a linked application — from
Draft open questions, the single-question path, or Live fill — is saved on
your server against that application, not just this browser tab. The AI tab's
**Remembered answers** section lists them: pick an application from the
dropdown (the linked one is preselected) to see its questions and answers,
each with **Insert**, **Copy**, **Edit**, and **Delete**. Two things ride on
this list existing: later drafts for the *same* application read it back and
are told not to repeat an opening line or lean on the same project twice, so
five answers on one form add up to one story instead of five restatements of
your best bullet point; and interview prep reads it too, so prep for that
company can expect a question that probes a claim you already put on the
form. An entry is marked *inserted into the form* once the companion places a
*fresh* draft there — the single-question box's own Insert, an auto-draft
fill, or a live-fill placement — not by re-using an already-saved answer's own
Insert/Copy button here in the Remembered answers list, which only puts the
stored text in front of you again and reaches no server. Either way that mark
only means the extension put an answer in front of the company, never that
the company read it or that the application was submitted; `submitted_at` is
set once your own **Submit ✔** click and confirmation are detected (§3
above), not before.

Self-ID / EEO questions are tucked into a collapsible **Self-ID / EEO
answers** section on the Fill tab, prefilled from your saved answers where
you have set them — including radio-group questions the extension used to
miss entirely, now matched the same best-guess way as dropdowns.

### A posting the pipeline has never seen — "＋ Process this page"

Somebody sends you a link. It is on a board nobody tracks, or it came from a
newsletter, or a friend forwarded it. The scanners will never find it, so
there is no evaluation, no score, no tailored CV — nothing to fill from.

Open the panel and press **＋ Process this page**. That hands the URL to your
own server, which runs the full evaluation: fetch the JD, score it, write the
report, tailor the CV, draft the cover letter and screening answers, and
package it for review. **Paid plan only** for a guest account — a free
account keeps the automatic scheduled scan instead, just not this on-demand
button; the disabled button's tooltip says so.

**Then close the tab.** Nothing depends on the page staying open. The work runs
on your server and can take several minutes — longer if a scan is already
running, since evaluations run one at a time.

Track it on your dashboard's **Career** page under **Sent for evaluation**:

| Chip | Meaning |
|---|---|
| 🟠 queued | waiting for the current cycle to finish; when another scan is running and yours starts when it finishes, the panel says **Waiting for your turn** (and how many are ahead of you) |
| 🔵 running | being evaluated right now |
| 🟢 done | evaluated — the note says the score and whether it was packaged |
| 🔴 failed | the note says why (posting closed, board the fetcher can't read) |

While you wait, the panel checks less often and tells you it is **Waiting for
your turn**. It makes no promise about how long that takes: your request starts
when the scan running now finishes. You can close the page. A finished package
appears in **Ready for review**; if the panel stops watching first, press **⟳**
afterwards to load the plan. This wording appears only once your CareerAutopilot
server queues requests this way; until then the panel says what it always has.

When it lands, the application shows up in **Ready for review** like anything
the scanner found, and you apply from there — reopen the posting and the panel
will match it automatically.

Two things worth knowing:

- **Sending the same posting twice is free.** It recognises a URL already
  queued, already in the queue, or already in your tracker, and tells you where
  it is instead of burning a second evaluation.
- **Your server fetches the page itself, not your browser.** A posting behind a
  login will come back as *failed — unsupported job board*. Public postings
  (which is nearly all of them) are fine.

### Generate message — replying to a recruiter

The panel's **Generate message** tab, when your account has this feature
turned on (the fleet owner's own account only — a paid guest account gets a
clear "admin-only" message instead of a draft). Open it
on a recruiter's message, a LinkedIn thread, a posting or a profile:

1. Optionally **select** the text you are replying to (a selection is read
   verbatim; otherwise the panel reads the messaging surface, or the page).
2. Optionally add context — who they are, what you want to say, a role to mention.
3. **Generate message** — a minute on your server's model. The draft is plain
   prose tailored to the context you gave it.
4. Read and edit it. Then **Insert into focused field** (click into the reply
   box first) or **Copy**.

It never sends.

### After you press Submit

You click the form's own Submit — the extension never does. When it sees the
confirmation page that follows, it records the application for you: the queue
card moves to **processed** and the tracker row moves to **Applied**. The panel
says which, e.g. *"Submitted ✔ recorded — tracker #142 → Applied."* The toolbar
icon turns to ✔.

It only reports on **two** signals: your click, and then a page that actually
says the application was received. A click on its own is never enough — forms
reject and re-render, and a tracker row that claims Applied for an application
that never went out is worse than no automation. So it errs toward missing
things.

When it misses one — an unusual confirmation page, the panel was never open,
you applied from your phone — open your dashboard's **Career** page, find the
card, and press **Mark as applied**. Same two writes, one click. It tells you
what moved, including the case where it moved nothing because your row already
says Interview.

Tracker rows only ever move **forward**. A late or duplicate signal cannot pull
a row back from Responded/Interview/Offer to Applied, and cannot reopen a
Rejected one.

### What it will never do to your work

Anything you typed yourself wins. If you answer a question by hand while a
draft is still being written, the draft does not replace it — it lands in the
Fill tab's **Drafted this session** list instead, and the field keeps your
text. Same for a dropdown you corrected or a radio button you switched: a
later fill leaves them alone. And the resume is only ever attached
automatically inside the application itself, never into a support-chat or
feedback widget the careers page happens to embed.

That Fill-tab list and the AI tab's **Remembered answers** list look similar
but answer different questions: **Drafted this session** is what landed on
*this* page during *this* browser session — it clears when you close the tab.
Remembered answers is what is saved on the server for this application across
every session, past and future, and is what feeds the next draft and
interview prep. Editing or deleting an answer only ever happens on the AI
tab's saved list.

---

## 4. Why it degrades instead of failing

Wide compatibility was the design goal, so there are four rungs and a failure on
one just moves you down to the next:

| Tier | Mechanism | Covers |
|---|---|---|
| **A** | Known-ATS selector packs | Greenhouse, Lever, Ashby |
| **B** | Generic label matching | Any plain-DOM form |
| **C** | Assisted insert — click field, press **Insert** | Anything scriptable |
| **D** | **Copy** → paste yourself | Everything, Workday included |

So the one-click fill is not really the product — **the checklist is**. ⚡ just
pre-completes as much of it as it can, and whatever it misses stays one click
from done. A form where nothing fills is still faster than typing from
scratch.

Every **Insert** also copies to the clipboard as a silent backstop, so if no
field was focused you lose nothing — the panel tells you it copied instead.

---

## 5. When something goes wrong

**"The panel didn't open by itself."**
Opening on a match needs three things: the "Open the panel when a page matches
a queue item" toggle on (extension options), the page URL matching an active
queue item, and the site being a recognised ATS host (or the "watch every
site" toggle on). It opens only — the fill is always your ⚡. A branded careers domain that
isn't in the ATS host list won't trigger — open the panel manually (toolbar
icon or Alt+Shift+C); everything else works the same.

**"Nothing filled / fields not found."**
Many ATSes mount the form lazily. The filler now waits up to ~8 seconds for
the form to appear, but if the page is a job *description* with an Apply
button, click Apply first so the form actually exists in the DOM, then
⚡ Fill everything.

**"Insert does nothing."**
Insert targets the last field you clicked. Click directly into the field, then
press Insert without clicking anywhere else in between. Panel buttons are built
not to steal focus, so clicking them will not blur your field.

**Dropdowns behave oddly.**
`react-select` comboboxes (very common on Greenhouse) rebuild their DOM on every
keystroke. This is the least reliable path by design. If one misbehaves, set it
by hand.

**The form is inside an iframe.**
Already handled — the engine is injected into every frame, and the panel only
renders in the top one.

**Workday.**
Workday is effectively Tier D. Use Copy on each row. This is expected, not a
bug.

**Wrong company/role in the header.**
The URL matcher guessed wrong. Pick the right item from the dropdown; it
reloads the plan.

**"I submitted, but the tracker still says Evaluated."**
The confirmation page did not say anything the detector recognises, or the
panel had never opened on that page so nothing was armed. Use **Mark as
applied** on the card on your dashboard's Career page.

**Nothing works after a `git pull`.**
Reload the extension on `chrome://extensions` — content scripts are cached until
you do — then reload any application tab that was already open. A panel opened
before the reload can no longer reach the extension; it says "reload this page
to reconnect the panel" when you press a button.

---

## 6. Privacy

- The token lives in `chrome.storage.local` and is sent only to the server URL
  you configured. Content scripts never see it — the service worker holds it and
  proxies the calls. The file it is imported from,
  `extension/companion.local.json`, is gitignored and is not web-accessible: a
  web page cannot fetch it, only the extension can.
- Do not install this in a browser profile you share.
- Your CV, answers, and drafts never leave the server you configured. Nothing
  is sent anywhere else.
- **Live fill** only ever reads what is left EMPTY on the page after the
  deterministic fill has already run — never a value you or the plan already
  filled in — and never a demographic/EEO question, a criminal-history field,
  a reference's contact details, or anything salary-shaped, no matter what
  they end up sitting next to; those stay canned-only or blank for you to
  fill by hand. File inputs are never part of what it reads.
