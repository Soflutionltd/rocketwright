# Chrome Web Store listing

The texts of the extension's page in the Chrome Web Store Developer Dashboard, kept here because the Web Store API
cannot write them: they are pasted by hand in the dashboard, field by field. The dashboard locks every field while a
version is under review.

Dashboard: <https://chrome.google.com/webstore/devconsole/52065e0a-2cb7-451b-9fa7-7c6379e931e9/amgonogobcfmneginonbkfjlbbnecchp/edit>

Each justification stays under the dashboard's 1000 characters.

## Store listing (`/edit`)

### Description

```text
Rocketwright is the browser companion of the Rocketwright MCP server, the source-available browser automation server for AI agents (Claude, Cursor, any MCP client).

Install the extension, run Rocketwright on your computer and click Connect: the extension pairs with Rocketwright by itself (or paste the token Rocketwright created). Your agent can now open and drive tabs in this browser, with your existing sessions, through the same fast engine that powers Rocketwright: one call can fill a form, click through several pages and read the result.

Teach by demonstration
Type a name, click Start recording and do the task yourself. Rocketwright records your clicks, typing, selections and checkboxes with robust element fingerprints, then replays the task on its own in milliseconds per step, without an AI model in the loop. Password fields are never recorded.

You stay in control
- The agent drives the tabs it opens itself and the tabs you share from the popup. Unless you turn it off in the settings, it may also take over a tab you already have open; the sites you list there are never taken (password manager sites are listed from the start).
- The popup shows who drives what: for each driven tab, the conversation, the window and the site. A click takes you to the tab.
- Each window has a short number and a name, so you can tell your agent which window to work in, or keep it to one window.
- The extension talks only to the Rocketwright server running on your own computer (127.0.0.1), protected by a secret token. Nothing is sent to any other server.
- Chrome shows its standard "started debugging this browser" bar whenever a tab is being driven.
- Source and license terms, including the MIT notice for earlier code: https://github.com/Soflutionltd/rocketwright

Works in Chrome, Edge, Brave, Arc and other Chromium browsers (version 125 or later).
```

## Privacy (`/edit/privacy`)

### Single purpose

```text
Let a local AI agent (the Rocketwright MCP server running on the user's own computer) drive the browser tabs the user allows, and record a task the user performs by hand so the agent can replay it.
```

### Justification: debugger

```text
Rocketwright drives tabs for the user's local AI agent by sending Chrome DevTools Protocol commands to them (navigate, click, type, read the page). chrome.debugger is the only extension API that provides this. It is attached only to tabs the agent opened, the tab the user gave from the popup (Give this tab to my agent) and, unless the user turned that off in the settings, a tab the user has open that the agent asks for by its address (never a site the user listed). Chrome shows its debugging bar while it is attached.
```

### Justification: tabs

```text
Open new tabs for the agent in the background, close them, read the URL of the tab the user shares or records, and show in the popup which tab each agent conversation drives, with its window and its place in the window.
```

### Justification: storage

```text
Keep the connection settings (local port and the token of the user's own Rocketwright server), the names the user gives to this browser and to its windows, and the recording state.
```

### Justification: alarms

```text
Reconnect automatically to the local Rocketwright server every 30 seconds after the browser or the server restarts.
```

### Justification: webNavigation

```text
While the user records a demonstration, detect the navigations the user types in the address bar so they become steps of the recorded task, and notice the tab a click of the agent opens so the agent can go on in it.
```

### Justification: downloads

```text
When the user's local agent clicks a download button for the user (a file the user asked it to fetch), the extension reads that download's state, file path, size and type (chrome.downloads.search) so the agent can wait until the file is complete, tell the user where it is and move it to the folder the user asked for. A download that comes from a site the user excluded is cancelled and its partial file deleted (cancel, removeFile, erase). The extension never starts a download itself and never reads a file's contents. Nothing leaves the computer: the details go only to the Rocketwright server on the user's own computer (127.0.0.1).
```

### Justification: nativeMessaging

```text
Optional permission, requested only when the user clicks Connect with no token entered. It lets the extension ask the Rocketwright server installed on the same computer (native messaging host com.soflution.flintrail, the name it kept from before Rocketwright was renamed, registered by that server and restricted to this extension's ID) for the connection token of its local relay, so the user does not have to copy it by hand. Nothing else is exchanged and nothing leaves the computer. If the user declines, pasting the token still works.
```

### Justification: host permission

```text
The agent can be asked to work on any site the user chooses, and a demonstration can be recorded on any site, so the extension cannot list the sites in advance. Page content is read only in tabs the agent opened, the user shared or the agent took over under the user's settings, and only to carry out the action asked for or to build the replay step. Password fields are ignored. No data is sent anywhere except the Rocketwright server on the user's own computer (127.0.0.1).
```
