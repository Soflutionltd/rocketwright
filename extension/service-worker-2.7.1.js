// The extension's service worker: its code is in background.js.
// This file carries the version in its name, and is renamed with every version (the manifest names it). A browser
// that loads the extension from a folder (unpacked, or --load-extension) keeps the worker script it registered the
// first time, whatever the folder holds afterwards, even across its own restarts: it reads the manifest again, not
// the script. Under a name it has never seen, it has no copy to keep and reads the code of this version.
importScripts('background.js');
