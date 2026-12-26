/*
  The workbench page. No framework, no bundler, no build step: the files in this folder are served
  as they are. `index.html` fetches this one, and every file that it or another one imports.

  Three rules they all keep:

    1. The token lives in api.js and nowhere else — never localStorage, never sessionStorage, never
       a cookie, never a query string. It arrives in the URL fragment, which the browser does not
       send to a server.
    2. Command output is untrusted text. It reaches the DOM through textContent or an input's
       value, never through innerHTML, and never as an attribute a browser would fetch.
    3. The structured row and the literal line are bound through the ENGINE's parser
       (POST /v1/command -> parseCommand / renderCommand / locateVerb), so what the fields say
       and what the engine will execute cannot drift apart. There is no parser in this page.
*/

import { token } from './api.js';
import { loadCommands, refreshCapabilities } from './capabilities.js';
import { loadTargets, renderNamespaceList } from './clusters.js';
import { loadCollections, renderCollections } from './collections.js';
import { setSync } from './command-bar.js';
import { loadEnvironments } from './environments.js';
import { listen } from './events.js';
import { loadHistory } from './history.js';
import { applyPanels, restoreSplits } from './layout.js';
import { loadPrefs, pstate } from './prefs.js';
import { loadPlugins, renderSignIn } from './signin.js';
import { openTab } from './tabs.js';
import { loadTestKinds } from './tests.js';
import { lookForUpdate } from './updates.js';
import { loadBinaries } from './versions.js';

// Makes the dividers draggable. The sizes themselves come with the preferences: the page is not
// allowed to read web storage.
restoreSplits();

renderCollections();
loadCollections();
listen();
// The remembered environment and the remembered target are both in the preferences, so both
// wait for them.
loadPrefs().then(() => {
  applyPanels(pstate.prefs);
  loadEnvironments();
  lookForUpdate();
  Promise.all([loadTargets(), loadPlugins()]).then(() => {
    renderSignIn();
    renderNamespaceList();
    refreshCapabilities();
  });
});
loadHistory();
loadCommands();
loadTestKinds();
openTab({ text: 'kubectl get pods -n kube-system' });
loadBinaries();
if (!token) setSync('bad', 'no token in the URL fragment: nothing can be sent');
