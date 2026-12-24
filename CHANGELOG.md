# Changelog

What changed for users, newest first. Rebuilt from the commit history and the [releases](https://github.com/Soflutionltd/rocketwright/releases). Dates are those of the release tag. A version number that has no entry of its own was never published: its changes are listed under the next published version.

The server (npm package `rocketwright`) and the browser extension carry the same version number. The extension reaches the Chrome Web Store after the store's review, so it can be a few days behind.

## 2.16.17 (unreleased)

- Added on-demand performance and memory measurements and computed CSS checks for a single tab. The dedicated browser also supports short, opt-in CPU profiles. No diagnostic runs during ordinary navigation.
- Added read-only inspection of active extension workers and running versus on-disk version checks in the isolated test browser. No new browser permission or dependency is required.

## 2.16.16 (2026-12-23)

- Added a self-contained macOS engine for ArcCode and a standalone installer for Claude Code and Codex. Existing Rocketwright and McpHub connections are preserved. Browser access still requires approval in the extension.

## 2.16.15 (2026-12-22)

- Report a lost tab to McpHub after snapshot recovery fails. Agents can check the outcome on another page without replaying the interrupted action or sharing page content.

## 2.16.13 (2026-12-17)

- Clicks can wait for a new, exact confirmation with `readyText`. Recordings preserve that check. Existing confirmation text stops the click before submission.
- Scoped snapshots scan fewer controls. The extension can locate one controlled tab without listing the entire profile.
- Human checks that clear on their own no longer take focus unnecessarily. A closed tab or an incomplete check cannot confirm success.
- Multiple conversations share one browser work window. An offered tab can be picked up from the extension, and toolbar tab numbers can be hidden.
- Temporary trace cleanup now handles a leftover network file when the main trace has already been removed.
- New Soflution contributions are covered by the Soflution Source Available License. Existing MIT rights and third-party notices are preserved.

## 2.16.12 (2026-12-14)

- **Every agent is told that browser work goes through Rocketwright.** Rocketwright's instructions, read by any client with or without a hub, now say not to drive a browser with a shell command (`open`, AppleScript, Playwright or Puppeteer, a script on port 9222), another browser tool (Claude in Chrome, a built-in browser on a signed-in page) or clicks on the screen, and name the tool to use instead. Only a hub such as McpHub can block those calls; without one, this is advice the agent reads.

## 2.16.11 (published in 2.16.12)

- **A secret stored in McpHub is pasted behind its sandbox.** fl_paste_secret asks McpHub for the secret when McpHub lets Rocketwright read it (its `vaultRead` list): the McpHub sandbox no longer stops a token Rocketwright stored from being typed into a page. The agent still never sees it.

## 2.16.10 (published in 2.16.12)

- **Questions drop from the toolbar icon.** When Rocketwright needs your answer (fill a login, capture or paste a secret), the question opens under its icon in the browser window in front of you, instead of a window of its own in the middle of the screen. Click outside it and the answer is no, at once. When the browser is not in front, the separate window still opens, so no question is lost.
- **No more reload by hand.** An extension loaded from the folder of the Rocketwright that runs reloads itself, once, when that Rocketwright is newer. An extension installed from the store is never reloaded this way.

## 2.16.9 (published in 2.16.12)

- **A guardrail choice is saved on the click.** Each rule of **Agent guardrails** has three buttons (Block, Ask, Allow) instead of a drop-down, whose choice could come too late after the click to count and was then undone without a word.

## 2.16.8 (published in 2.16.12)

- **Rocketwright's guardrails are set in the extension.** The settings page has a new **Agent guardrails** section: for each thing an agent might do with a browser outside Rocketwright (open a page in the foreground, AppleScript on a browser, Claude in Chrome, a hand-written CDP script…), choose Block, Ask or Allow. Rocketwright gives these rules with your choices to the MCP hub that runs it (McpHub), at start and again as soon as you change one; the latest change made in any of your browsers counts. McpHub shows them read-only, with one switch to apply them or not. No choice saved yet: Block everywhere.

## 2.16.7 (published in 2.16.12)

- **Rocketwright brings its own guardrails to McpHub.** The rules that send an agent's browser work to Rocketwright are given by Rocketwright itself, in its `initialize` answer, instead of being written in the hub's configuration.

## 2.16.6 (2026-12-14)

- **"Look at my tab" answers sooner.** The instructions tell agents to call `fl_adopt {offered:true}` first, with no `fl_tabs` before, and to answer from the snapshot it returns (it holds the page's text) instead of reading the page again: one round trip instead of two or three. "tab" alone counts too. The snapshot of an offered tab now holds 3,000 characters of the page's text (400 for other tabs), unless `text` says otherwise.

## 2.16.5 (2026-12-14)

- **Nothing under the button when no conversation waits.** Without the `wait-offer` hook, the popup no longer says "No conversation is waiting": the click offers the tab, and you tell your agent "look at my tab".

## 2.16.4 (2026-12-14)

- **Tab numbers come back after the extension is reloaded.** A reloaded extension lost its numbers, and the relay only sent numbers that had changed: the popup showed *Tab -* and the icon no number. The browser that sends its tabs is now always answered.

## 2.16.3 (published in 2.16.4)

- **The popup says less.** After *Give this tab to my agent*, the button turns green (*Given to my agent*) and no text appears under it; a click on the green button takes the tab back. The line naming the tab is still copied quietly, for a chat that cannot be woken.

## 2.16.2 (2026-12-14)

- **A conversation that cannot tell when you last wrote there no longer takes your click.** It counted as written to just now, and won over the conversation you were in. It now comes last. The user's last message is also found in long conversations (it was looked for in the last 512 KB of the transcript only), and the summary written when a conversation is compacted no longer counts as a message of yours.

## 2.16.1 (2026-12-14)

- **A click goes to the conversation you wrote to last.** 2.16.0 woke the conversation whose agent finished its turn last: an agent working on its own took the click meant for the conversation you were talking to. The relay now goes by the time of your last message in each conversation's transcript; messages from other sessions and background tasks do not count.

## 2.16.0 (2026-12-14)

- **One click wakes the conversation you wrote to last** (extension 2.16.0: reload it). With `rocketwright wait-offer` as a Claude Code hook on `Stop` (with `asyncRewake`), each conversation waits for a tab once its turn ends. *Give this tab to my agent* then wakes only the conversation you wrote to last (the time of your last message in its transcript, not when its agent finished: an agent working on its own does not take your clicks), which takes the tab and carries on, without a word typed. The popup says where the tab goes (*Goes to: localvault: “Vas-y, essayons.”*), from the conversation's folder and the user's last message. A newer wait of the same conversation ends the older one without waking it, and waiting conversations do not keep the relay running.

## 2.15.0 (2026-12-14)

- **Give a tab to your agent in one click** (extension 2.15.0: reload it). *Give this tab to my agent*, under *Here* in the popup, replaces *Share with agent*. It offers the tab you are on for 10 minutes (one per browser, until an agent takes it or the tab closes) and copies a line such as `Rocketwright tab: brave-antoine #2033319586 (example.com)` to paste into any chat. `fl_tabs` lists the offered tab first, marked *offered by the user*, and `fl_adopt {offered:true}` takes the latest offer without its number. The debugging bar only shows once an agent takes the tab.
- **The never-taken-over list holds for shared tabs too.** *Share with agent* gave any tab, a password manager's included, without a word. Offering a site of *Never these sites* now asks first and names it; the confirmation holds for that tab and that site, once. A pasted line only names a tab: it opens nothing on that list.

## 2.14.0 (2026-12-13)

- **Browsers can be driven through the desktop.** Chrome refuses every extension on its Web Store, including the developer dashboard. `fl_desktop` can now reach a browser window through the accessibility tree. Password managers, terminals, code editors and system settings stay refused.
- **Open, act and read in one call.** `fl_open` takes `actions`, an optional final `extract`, and `snapshot: false` for a compact result. `close: true` is for a new dedicated tab only.
- **Read public pages in parallel.** `fl_parallel` takes up to 20 URLs, reads up to four at once in separate temporary contexts without sign-ins, and returns results or errors in input order. CSS and text waits are optional.
- **Fewer waits on the way through a form.** No fixed delay after each input. The engine checks for newly visible targets, follows network events and avoids a second settling pass before a snapshot. A known result is still best expressed as a `wait` immediately after the action. A JavaScript condition that never resolves now times out too.
- **Less work on repeated reads.** Large pages reuse an index of interactive elements until a structural change, while visibility and field state stay live. `text: 0` skips the body text read. `within` compares rows in one browser call, including matches past the first 60.
- **Local performance checks.** `npm run bench:perf` reports median, p95, successes and failures on five checked tasks. It does not need a signed-in browser.
- **A test browser for extensions under development.** `fl_open` with `browser: "test"` starts a throwaway headless browser with an empty profile, loads the unpacked extensions given in `extensions` and serves a folder of local pages with `serve`. `fl_extract` with `world` runs code where an extension's content scripts run, which the page cannot read (test browser only). The same browser is available to a project's own test files through `rocketwright/testing`, run with `rocketwright test <files>`; `rocketwright install-browser` downloads its Chromium once, for CI.
- **`rocketwright show-trace <file>`** opens a trace saved by `fl_trace`.

## 2.13.0 (2026-12-09)

- **Waits end the moment the page is ready.** In a tab driven through the extension, the browser slows down timers inside the page: a 60 ms timer fired after about 160 ms, and the engine's own `waitFor` noticed an element about 280 ms after it appeared. Element, text and role waits and the settling after each action are now timed from the server, looking at the page every 15 to 20 ms. Measured in Chrome: waiting for an element 280 ms to 30 ms after it shows; a click that loads nothing 386 ms to 145-215 ms; a key press 217 ms to 112 ms. A click whose result comes from a request is still waited for.
- **`{do:"wait", js:"..."}`: wait for a condition.** Any JavaScript condition (an element drawn, a total shown), checked every 20 ms; the next step starts as soon as it is true, and the answer gives its value. An error while checking (the element read is not there yet) counts as not yet. Also works in an embedded frame with `frame`, and in flows exported as end-to-end tests.
- **Fixed pauses are named.** A `wait` with only `ms` adds a note to the answer pointing to the wait that follows the page, and an `eval` that reads an element not drawn yet says to wait for it first.
- **Password manager frames no longer cost the tab** (extension 2.13.0). The browser stops any extension from driving a tab in which another extension (1Password, Bitwarden...) puts its own frame, so the agent lost its tab on every sign-in page. In a tab an agent drives, the extension now takes such frames out of the page as soon as they appear; when the browser let the tab go anyway, the frame is taken out and the tab is taken back by itself, at the agent's next call or right away when it happened during an action. Taking over a tab that already holds such a frame takes the frame out and attaches again. The user's other tabs keep their password manager.
- **`fl_show` in the dedicated browser tells the truth.** It only made the tab active in its window and answered "the tab is in front", while the window stayed behind other apps, or did not exist at all when the browser runs headless: the user was sent to a window they could not find. It now takes the window out of the Dock, brings the browser's app to the front by the process that owns the debugging port, reads the result back, and says what was not done (or that a headless browser cannot be shown, and to open the page in one of the user's browsers).
- **Tabs are released after 15 minutes without use instead of 5** (extension 2.12.6: reload it). An agent waiting for the user (a code, a CAPTCHA, a reply) lost its tab every 5 minutes and had to take it back.

## 2.12.5 (2026-12-03)

- **`fl_open` asks McpHub to open a profile of `profiles.json` on every system.** Rocketwright asked the hub only once it had a command of its own to open the browser, so on Linux it refused before asking.

## 2.12.4 (2026-12-03)

- **A Chrome or Brave profile opened by name, though macOS hides the browser's files.** macOS keeps other apps out of a browser's data folder, so Rocketwright could not list its profiles, and `fl_open {browser:"chrome-soflution"}` said the profile list cannot be read. Name the profile in `~/.rocketwright/profiles.json` (`{"chrome-soflution": {"app": "Google Chrome", "dir": "Profile 5"}}`): `fl_open` opens it (through McpHub's `launch` list behind McpHub), and the extension that shows up right after takes that name for good.
- **`fl_capture_secret` stores into the McpHub vault from inside McpHub's sandbox**, through McpHub (a `vaultWrite` list of allowed names on the rocketwright server). Into 1Password, it no longer fails with "provide the item category with '--category' flag".
- `fl_login` refuses at once a `field` that is not a ref of the page, instead of failing after 8 s.
- **`downloadAll`: every invoice of a list in one action.** `{do:"downloadAll", rows:"table tbody tr", match:"2025", dir:"~/Factures"}` goes through the rows of a list, keeps those whose text matches (a year, numbers, an amount: a regex, case ignored), clicks the download link of each (the one named like a download, Télécharger, PDF, Facture..., or the one `selector` names inside the row) and saves every file in `dir` under the name the site gives. The answer lists each file with its row, and each row that failed with why; the next row is still tried. At most 100 files (`max`, up to 500). One after another: a tab downloads one file at a time.
- **Downloads without the "Save as" dialog.** In a browser where "Ask where to save each file" is on, a download step opened the system's save dialog, and the action stayed stuck on it. A file a driven tab downloads (a page answering with `Content-Disposition: attachment`) is now read from the page by the extension and written by Rocketwright, where the download step asks (or in its downloads folder for a plain click); the browser starts no download, so it asks nothing, and the user's own downloads are left alone. Big files come in 1 MB pieces, never whole in memory. A file a script makes (`blob:`) or one from an embedded frame of another site still goes through the browser's downloads, as before.
- **A tab lost while an action runs says why.** `fl_act` answered the engine's own words, "Target page, context or browser has been closed": it now says why the tab stopped being driven (closed in the browser, swapped by the browser for another tab, a password manager's frame, Rocketwright stopping), that the action may or may not have taken effect, and how to take the tab back. Each such loss now leaves a line in `~/.rocketwright/relay.log`, and so does a driven tab closed in the browser.
- **Tabs survive a restart of Rocketwright behind a hub.** When McpHub restarts Rocketwright (its configuration reloaded, McpHub updated), each conversation it names takes its tabs of your browsers back at its next call, under the same ids (`t8` stays `t8`), for 10 minutes; the answer says so. Another conversation cannot take them. Tabs of the dedicated browser are not kept.
- `fl_tabs all:true` and `fl_tabs` for a browser say who shares the listed tabs: your conversation, every conversation of a project, or every agent of the process.
- **Tab numbers are each tab's place in its window**, from the left, every window starting at 1: the last tab of a window of 34 tabs is 34, whatever the other windows and browsers hold. A tab opened, closed or moved renumbers the tabs after it in its window, and the badges follow. Until 2.11.0 a tab kept a number of its own, which left gaps and climbed past 100 for about 100 tabs. As each window has its own tab 1, `fl_adopt {number}` takes a tab only when one tab holds that number, or with `window` (and `browser`) to say which: else nothing is taken and the answer lists the windows that have it.

- **No more pauses after a click.** After a click, a key, a choice, a box checked, a drag, a file sent, `goto` or `back`, `fl_act` now waits by itself until the page has loaded what the action asked for: the requests it started are answered, then the page stops changing (at most 10 s; images, fonts and streams do not count). An action that loads nothing costs about a tenth of a second. Measured with `bench/settle.mjs` (10 steps, a result coming 0.3 to 1.2 s after each click): 58.2 s with the 3 s pauses agents used to add, 1.3 s without them but 0 right reads out of 10, now 12.5 s with 10 right reads out of 10. `settle: false` goes on at once.
- Fixed: `fl_capture_secret` into McpHub said "Captured" when McpHub reported success but its vault never got the secret (a sandbox around Rocketwright forbidding McpHub's folder). The vault is now read back, and nothing listed means an error that says why.
- **`fl_show` works inside a sandbox that forbids `osascript`.** It brought the browser to the front through `osascript`, which a sandbox such as McpHub's "shield" forbids, since that program runs any script: `fl_show` failed with `spawn EPERM`, and the only fix was to allow `osascript`, and with it every script. Rocketwright now ships a small macOS program of its own, `bin/rocketwright-macos-apps` (source in `native/macos-apps.swift`), that does two things only: bring an app to the front by its process id, and quit Chrome for Testing before restarting it with its debugging port (also done through `osascript` before). It takes no script and needs no Accessibility permission, so the sandbox runs it as it is: nothing to allow. One universal binary (Apple silicon and Intel, ad hoc signed, 190 KB), built by `npm run build:native` on a Mac and shipped in the package. About 60 ms per call inside the shield, as `osascript` took: the gain is what the sandbox no longer has to allow, not speed.
- Fixed: `fl_show` did not bring the user's main browser to the front inside McpHub's "shield" ("the app of brave-antoine was not found among this computer's browser profiles"). The shield hides the browsers' own folders, so the profile and its lock could not be read. The browser's process is now found by the data folder it was started with, read from the running instances by `bin/rocketwright-macos-apps instance`, which reads no file.
- **A click that cannot happen fails in 2.5 s, not 8 s.** A radio, checkbox or switch drawn over by its own styling (Material, Google Payments) is then clicked through its label, or through the page's own `click()`, and kept only if its state changed: the answer says which. Anything else fails at once with what keeps it from use.
- **Elements with no name get a guessed one** in snapshots, from a tooltip or the nearest short text around them, marked `(name guessed from nearby text: use its ref)`. The accessible name now also counts `aria-labelledby`, a picture's `alt` and an icon's `title`.
- **A tab the extension let go after 5 minutes without use is taken back by itself**, under the same tab id, on the next call, while it stays on the same site. Gone to another site, it stays the user's.
- After `fl_act` reaches another page, the snapshot lists 40 elements instead of 100 (`max` to see more). On the same page it keeps the length it had, so changes can still be told as a difference.
- `fl_login`: the note that a 1Password service account never opens a Private vault now also shows when the account's token reaches the 1Password CLI through a wrapper.

## 2.11.0 (2026-12-03)

- **Downloads are followed to the end, from any frame.** In your browsers the extension now sees every download (new permission *Manage your downloads*: a copy from the Chrome Web Store asks you to accept it once), a button inside an embedded frame of another site included. `{do:"download"}` clicks, waits until the file is whole, and answers its path, size and type; `dir` and `filename` put it where you want under the name you want, moved (across disks, copied then deleted: one file in the end), never over another file, and never into a hidden folder or `~/Library`. Before, in your browsers, the step waited 30 seconds for nothing while the browser saved the file on its own, so trying again made duplicates.
- A click that downloads a file without a `download` step is now told in the answer, with where the browser saved it.
- New `fl_downloads`: the latest downloads of your browsers (path, size, type, date, address, state) and each profile's download folder.
- `fl_extract` and `{do:"eval"}` take `frame`, to read an embedded frame of another site (an image a generator shows in its frame). Code that reads as one expression (`document.title`, with or without its `;`) answers its value, and is never run twice, and an `eval` that returns nothing says so even with `snapshot: false`, where it used to answer only the address.

- **Every tab has a number of its own** (`tab 47`), unique across all your browsers, that stays while the tab is open whatever tabs open, close or move around it; a browser restarted gives its restored tabs their numbers back by their address. The extension's icon shows the number of the tab you are on, and the popup reads `Antoine › Window 1 › Tab 47`, with its sections now titled *Browser*, *Window · 1* and *Tab · 47*. Tell your agent "work in tab 47" (or "Soflution, window 2, tab 47"): `fl_adopt` takes `number`, with `browser` and `window` checked against where the tab really is (a tab elsewhere is refused, never taken). `fl_tabs all:true` and the `Where:` line give the number too.
- Fixed: a window of a browser you named in the popup was called after Rocketwright's key (`brave-antoine 1`) instead of your name (`Antoine 1`).
- A tab or window name made of digits only is refused: it would be read as a number.
- Fixed: an action with a key Rocketwright does not know was run without it, without a word: `{do:"eval", code:"..."}` (instead of `js`) answered `null`. It is now refused before anything runs, the key named (`fl_act` and `fl_desktop`).
- A click or a download that waits in vain on an element now says why a person could not use it either: hidden, cut off by its container (a result area still loading, 2 px high), covered by another element (with that element named), or disabled. It used to say only `Timeout 8000ms exceeded`.

## 2.10.0 (2026-12-03)

- **A page that needs you is put in front of you.** New `fl_show`: the tab becomes active, its window comes out of the Dock and to the front, and the browser's app comes in front of the app you are in (macOS, by its process: a second instance of the same browser is told apart). The agent calls it before any message that sends you to a tab, and `fl_open`, `fl_adopt` and `fl_release` take `show: true`. `fl_show` with `wait` waits for you to finish the step.
- **A CAPTCHA or a bank's 3-D Secure check is shown to you by itself**, once per step (hCaptcha, reCAPTCHA, Cloudflare Turnstile, Arkose, 3-D Secure frames really on screen; invisible widgets are left alone), and the answer tells the agent the page waits for you. A field for a one-time code only reminds the agent to fill it with `fl_mail_code` or `fl_login`, or to show it to you. Otherwise nothing takes your screen.
- A click on a driven tab in the popup also brings its window out of the Dock.

## 2.9.0 (2026-12-02)

- **A window is named after its browser profile and its number** (`Antoine 1`, `Antoine 2`), no longer after the site it showed first.

## 2.8.0 (2026-11-30)

Includes 2.7.0 and 2.7.1, which were not published separately.

- **Browsers, windows and tabs have names.** Each tab has a name of its own in its browser, after what it shows (`Github`, then `Github 2`) or the one you give it in the popup, and `fl_adopt` takes a tab by that name. The popup's top line reads browser, window, tab. A browser Rocketwright cannot name is shown as *Unnamed browser* and its popup asks for a name.
- **`fl_close` closes a tab the agent does not drive**, or can no longer drive (a page no extension may script), by the same rules as taking a tab over: off when taking over open tabs is off, never a site you listed, never a tab another conversation drives. It also respects `ROCKETWRIGHT_ALLOWED_DOMAINS`.
- **Fix: an extension loaded from the installation's folder takes the new code when its browser restarts.** Until now the browser kept the code it had first loaded, and the extension had to be reloaded by hand.

## 2.6.0 (2026-11-30)

- **Behind a hub** that runs one Rocketwright for every agent: Rocketwright tells the hub while it drives tabs (so the hub does not stop it), lets a conversation's tabs go when the hub says it has ended, and asks the hub to open a browser when a sandbox forbids Rocketwright to.
- **Fix: a browser you just quit is opened again at the first `fl_open`** instead of waiting for a connection that cannot come.

## 2.5.0 (2026-11-30)

Includes 2.4.0, which was not published separately.

- **Each conversation sees and drives its own tabs only.** A tab of another conversation is refused, with the name of the conversation it belongs to. The popup lists who drives what. Recordings and captured requests belong to the conversation that made them. A tab left without a conversation can be taken back after 5 minutes.
- **`fl_open` opens a browser profile that is not running**, in the background (macOS), with the extension of the installation loaded. A browser that is open is still never restarted.
- **Windows have short numbers** (`W1`, `W2`), the extension's icon shows the number of the window you are looking at, and every answer says where the tab is (browser, window, place from the left).
- Without a hub, the MCP protocol alone names the conversation (the client's name and its project folder).

## 2.3.1 (2026-11-28)

Includes 2.3.0, which was not published separately.

- **Each window has a stable identifier, and one task stays in one window**: `newWindow` opens a window only once per conversation, and never while the site is already open in a window.
- **Fix: a page with frames from another site** (a Microsoft Entra sign-in) no longer blocks `fl_snapshot` or `fl_adopt`.
- **Fix: no more WebSocket error in the extension's page** when Rocketwright is not running.
- Dependency fixes: tldts 7.6.3, ws 8.23.1.

## 2.2.0 (2026-11-27)

- **Each window has a name**, after the site most of its tabs show or the one you type in the popup, and a conversation works in the window you name (`fl_open` with `window`).

## 2.1.0 (2026-11-27)

- **`fl_mail_code` and `fl_mail_link`**: a verification code or link sent by e-mail is read from your webmail open in the same browser (Gmail, Outlook on the web) and typed or opened, without being returned to the agent. The Outlook sender is the real address, never a display name, and no token is returned in the list of links.
- **`fl_reopen`** opens the page of a tab again in a fresh tab, when a tab was cut off by another extension or the agent ran JavaScript in it.
- **`fl_tabs` with `all: true`** lists the tabs already open in your browsers, and `fl_adopt` takes one by its id.
- **A tab opened by a click** of the agent is driven at once and named in the answer.
- **`fl_login` with `username`** types a username other than the saved login's.
- **Rocketwright no longer starts one of your browsers by itself** when its extension is not connected: it says why instead. (2.5.0 brought back opening a closed profile, only when `fl_open` names it.)
- Fix: browser instances made by `flintrail --separate-profile` are found again.

## 2.0.1 (2026-11-27)

- **Fix: the agent's tab opens in the background**, without taking the screen.

## 2.0.0 (2026-11-27)

- **Flintrail is renamed Rocketwright.** The npm package is now `rocketwright`. The `flintrail` command and `FLINTRAIL_*` variables still work, `~/.flintrail` is moved to `~/.rocketwright` with a link left where it was, and the native messaging host keeps its old name (`com.soflution.flintrail`) so that an extension and a server of different versions still find each other. The `flintrail` npm package is deprecated.
- `fl_open` no longer opens a new tab or window for a site you already have open: it takes that tab, and says so.

## 1.5.15 (2026-11-26)

- The server gives agents instructions at connection on how to choose the browser, with the link of the extension.
- `fl_login` works on local development addresses, a saved login being tied to its host and port.

## 1.5.14 (2026-11-25)

Includes 1.5.4 to 1.5.13, which were not published separately.

- **`fl_capture_secret` and `fl_paste_secret`**: a token a site shows once goes straight into a vault (McpHub or 1Password), and is pasted into another site after your click. The setting *Ask me before capturing or pasting a secret* is yours alone to change.
- **Values that look like credentials are masked in everything returned to the agent** (known token formats, then `sk-` and `AKIA` keys, and the start of a secret shown cut short).
- **More password sources for `fl_login`**: Dashlane, LastPass, Proton Pass, KeePassXC. 1Password vaults can be allowed or excluded by the user.
- **New tools**: `fl_mock`, `fl_trace`, `fl_video`, `fl_flow_export`, `fl_session`, `fl_emulate`, `fl_pdf`; drag and drop, `within`, waits on an element or on the network, dialogs listed by themselves, shorter snapshots. A trace or video is deleted before any secret is typed.
- **`--separate-profile`** (macOS) gives a browser profile an instance of its own, so the debugging bar stays in its windows.
- **Security fixes**: a form marked to send by GET is filled but never sent (the password would land in the address); Rocketwright never uploads its own files (sessions, token, profile) to a site; vault rules also apply to `fl_paste_secret`.
- The extension no longer opens an agent window by itself; `fl_open` takes the site's tab where it is. New extension design, settings wheel in the popup. A browser profile's default name ("Person 1") no longer names the browser.
- A second benchmark: four everyday tasks against Microsoft's and Google's browser MCP servers (`npm run bench:tasks`).

## 1.5.3 (2026-11-24)

Includes 1.5.1 and 1.5.2, which were not published separately.

- **An agent can take over a tab you have open without sharing it first**, according to the extension settings.
- **`fl_release`** lets a tab go without closing it, and `fl_open` takes the tab that is already open.
- Each browser keeps a stable name, remembered in `browsers.json`. The popup shows the browser's name, ready to edit. The pairing host reads the profile name when the relay cannot, and logs why when it cannot either.
- The agent is told why a tab is no longer driven when another extension takes the page.

## 1.5.0 (2026-11-23)

- **Password filling settings in the extension**, changed by the user only: on or off, ask before each fill, sites, one-time codes, with a history of fills.
- **`fl_login` with `account`** refuses a saved login for anyone else than the account named, and uses the login of the account the page shows.
- **Security fix: `fl_desktop` no longer drives browsers, password managers or terminals.**
- Fixes: tabs stay visible and kept when the extension reconnects; tab events are held until the page's frames are known.

## 1.4.0 (2026-11-23)

- **A shared relay** for the extension: several conversations drive the browsers at the same time.
- **Automatic pairing** of the extension through a native messaging host, and browsers chosen by name. Profiles are recognised, a window can be chosen, a profile can be opened.
- **Direct replay** (`fl_run` with `direct: true`): the flow's own API request instead of the UI steps, for flows that end on a single write request.
- **Allowed sites** (`FLINTRAIL_ALLOWED_DOMAINS`, now `ROCKETWRIGHT_ALLOWED_DOMAINS`), with fixes for ways around the list found before release.
- **Snapshots that only say what changed** after an action.
- **Desktop apps** through the accessibility tree (`fl_desktop`, `fl_desktop_act`).
- A regular Chrome with its own profile can be the dedicated browser (`FLINTRAIL_DEDICATED_PROFILE`).
- The extension is published on the Chrome Web Store. Releases are published to npm from GitHub Actions by trusted publishing.
- Dependency security fixes: ws 8.23, the browser engine 1.65.1, agent-desktop 1.3.1.

## 1.3.0 (2026-10-29)

- **`fl_login`**: sign in with your own passwords without returning them to the agent. Sources: the browser's password manager, 1Password, Bitwarden, any command. One-time codes are masked too, and no Bitwarden password is kept in the login list cache.
- First version published on npm (as `flintrail`, on 14 November 2026). Earlier versions were installed from GitHub.

## 1.2.1 (2026-10-28)

- **Automatic updates** without restarting the MCP client (the supervisor).
- **`fl_adopt`** takes over a tab you opened; new tabs open in the profile you are using.
- Published to the official MCP Registry.
- Fix: attaching to a recent Chrome no longer hangs.

## 1.2.0 (2026-10-26)

- New actions in `fl_act`: `upload`, `mouse`, `dialog`, `resize`. New tool `fl_console`. `fl_screenshot` of one element.
- Fix: the server exits when the stdio client disconnects, leaving no process attached to the browser.

## 1.1.0 (2026-10-26)

- **Browser extension**: drive any Chromium browser, and teach a flow by demonstration.
- First public version (1.0, the same day): live driving with batched actions, record and replay, API replay, benchmark against Microsoft's browser MCP.
