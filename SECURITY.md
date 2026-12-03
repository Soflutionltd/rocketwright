# Security policy

## Reporting a vulnerability

Report it privately with GitHub's **[Report a vulnerability](https://github.com/Soflutionltd/rocketwright/security/advisories/new)** form (Security tab of this repository). Please do not open a public issue for a vulnerability.

Say what you found, how to reproduce it, and which version and system you used (`npx rocketwright --version`, and the extension's version from `fl_extension` or the browser's extensions page). The maintainer answers on the report itself, fixes confirmed vulnerabilities in a new release, and credits you in its notes unless you prefer otherwise.

## Supported versions

Only the latest release is supported: the latest `rocketwright` on npm and the latest extension on the Chrome Web Store. Rocketwright updates itself from npm unless it is started with `NO_UPDATE_NOTIFIER=1` or `SOFLUTION_AUTO_UPDATE=0`. Versions published as `flintrail` (1.x) are not maintained.

## What Rocketwright is, in security terms

Rocketwright gives an AI agent the means to drive a browser. Through the extension, that is the browser where you are signed in to your accounts. The agent then acts with your sessions: what you can do on a site by clicking, it can do.

### What Rocketwright does not protect against

- **An agent that is wrong, or misled by a page.** Any page the agent reads can contain text written to steer it (prompt injection). Rocketwright does not check whether an action is wise and does not ask you before a click, a form or a purchase. An agent driving your browser can read your mail, post, delete or buy on any site you are signed in to there. The only limits are the ones listed in the next section.
- **Reading what a page holds.** `eval`, `fl_extract` and the `request` action run with the page's own privileges. The agent can read what the page's scripts can read: page content, local storage, cookies that are not `HttpOnly`, tokens the site keeps in the page. `fl_network` shows the site's API calls with their bodies.
- **Seeing a secret.** Passwords and codes Rocketwright filled are masked in what it returns, and so are values in known credential formats. This is pattern matching: a secret in an unknown format, split or encoded, is not masked. "The agent is not given the password" is what Rocketwright ensures; "the agent can never learn a secret shown on a page" is not.
- **Being signed in.** `fl_login` does not return the password, but after it the agent drives the signed-in account. By default the extension asks you before each fill; an installation updated from 2.9.0 or earlier, or one where you turned *Ask me before each fill* off, fills without asking.
- **Files of your computer.** The `upload` action sends a file to a site by its path: any file your account can read, except Rocketwright's own (token, saved sessions, launch-mode profile).
- **Other programs running under your account.** Anything that can read `~/.rocketwright/token` can connect to the local relay and drive your browsers as an agent would. Anything that can read `~/.rocketwright/sessions` or the launch-mode profile holds your sign-ins for those sites. These files are readable by your account only; they are not encrypted.
- **One conversation against another.** Each conversation drives its own tabs, but the caller states who it is. This keeps agents out of each other's way; it is not a boundary between an honest agent and a hostile one.
- **Desktop apps.** `fl_desktop` and `fl_desktop_act` act through the accessibility permission you grant to the app that runs Rocketwright. They refuse browsers, password managers, terminals, code editors and system settings, and nothing else. `ROCKETWRIGHT_ALLOWED_DOMAINS` does not apply to them.
- **A compromised release.** By default a new version on npm is installed and started within hours, with dependencies resolved by `npm install` at that time. Releases are built by GitHub Actions and published with npm provenance, but the updater does not verify that provenance, and nobody reviews a release before it reaches you. Pin a version and turn updates off if that matters to you.
- **The HTTP mode over a network.** It is plain HTTP with one bearer token. TLS, and who can reach the port, are yours to set up.
- **What a site thinks of automation.** Rocketwright does nothing to hide that a page is automated, and does not solve CAPTCHAs. A site's terms may forbid automated use.

### What it does limit

Each item is implemented in the source and described in the [README](README.md#security); none has been reviewed by a third party.

- **The sites the agent may work on**: `ROCKETWRIGHT_ALLOWED_DOMAINS`, read at start-up, which no tool can change.
- **Which of your tabs it may take**: in the extension settings, taking over an open tab can be turned off, and sites can be listed that are never taken (password manager sites are listed from the start). These settings change only from a real click or keystroke in the settings page.
- **Passwords**: never returned to the agent, filled only on the site the login is saved for, never recorded in a flow. *Ask me before each fill* shows you the site and the login first. `ROCKETWRIGHT_PASSWORDS=off` removes the tool.
- **Secrets shown once** (`fl_capture_secret`, `fl_paste_secret`): stored in a vault without being returned, with your click for anything but a known kind of token on the site that issues it, unless you turned the question off.
- **Codes and links sent by e-mail**: only from the sender's own organisation to its own site, never for payment, bank or crypto sites.
- **Direct API replay**: never the default, and kept only for flows that make exactly one write request to their own site and handle no password or credential.
- **The local relay**: listens on `127.0.0.1` only, refuses connections from web pages, and checks the token by a challenge so that it does not travel (extensions older than 1.4 still send it over the local connection).
- **Pairing**: the browser starts the native messaging host only for the Rocketwright extension's IDs.
- **The dedicated browser**: attach mode refuses a browser that is not Chrome for Testing, unless you allow it.
- **A trail**: every password fill, capture and paste is written to `~/.rocketwright/fill-audit.log` and to the extension's history, without the value.

## What it installs

Listed in the README, with how to remove each item: [Before you install](README.md#before-you-install), [Your data](README.md#your-data), [Uninstall](README.md#uninstall).

The extension asks for `debugger`, `tabs`, `storage`, `alarms`, `webNavigation` and access to every site, and for `nativeMessaging` (the Chrome Web Store version asks for it at the first *Connect*). It connects only to `ws://127.0.0.1:<port>` and to the native messaging host on the same computer.

## State of review

Rocketwright has one maintainer. No audit report by an outside security firm has been published. The test suite runs in CI on Linux; the password managers and the desktop automation are tested against stand-ins, not the real programs. The source is public to read, and reports from outside are welcome.

## Verifying a release

- **npm**: each version is published by the `release.yml` workflow of this repository with [npm provenance](https://docs.npmjs.com/generating-provenance-statements); the package page on npmjs.com shows the commit and the workflow it was built from.
- **`rocketwright.mcpb`**: its SHA-256 is recorded in the [MCP Registry](https://registry.modelcontextprotocol.io) entry `com.soflution/rocketwright` for that version.
- **The extension**: the Chrome Web Store copy has the ID `amgonogobcfmneginonbkfjlbbnecchp`. A copy loaded unpacked from this repository has the ID `hgkglidmccenjlhdcplcpkgbadonplnb`. The pairing host accepts these two only, plus any you add with `ROCKETWRIGHT_EXTENSION_IDS`.
