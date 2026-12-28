/** A newer version of this app: looking for one, and downloading it. */

import { api, whyFailed } from './api.js';
import { $, clear, el } from './dom.js';
import { jot } from './log.js';
import { openPrefs, prefsDialog, pstate, savePrefs, showPane } from './prefs.js';

/** What the engine knows of a newer version. It keeps downloading while this window is closed. */
function paintUpdate({ update, download }) {
  const newer = Boolean(update && update.newer);
  const state = download ? download.state : '';
  $('newVersion').hidden = !newer;
  $('newVersion').textContent = newer ? 'Version ' + update.latest + ' is out' : '';
  $('checkUpdate').hidden = newer;
  $('getUpdate').hidden = !newer || !update.installer || state === 'running';
  $('getUpdate').textContent = state === 'ready' ? download.openLabel
    : newer && update.installer ? 'Download (' + Math.round(update.installer.size / 1e6) + ' MB)' : '';
  $('getUpdate').dataset.does = state === 'ready' ? 'open' : 'download';
  $('updateProgress').hidden = state !== 'running';
  if (state === 'running') { $('updateProgress').max = download.size; $('updateProgress').value = download.received; }
  // An address to copy and not a link: this window opens nothing, on purpose.
  $('updateUrl').hidden = !newer || state === 'running' || state === 'ready';
  const changes = newer && update.changes;
  $('updateChanges').hidden = !changes;
  $('updateRest').hidden = !changes || $('updateUrl').hidden;
  if (changes) paintChanges(update);
  if (!update) return;
  $('updateUrl').value = update.url;
  say($('updateAnswer'), !newer ? 'This is the newest version.'
    : state === 'running' ? 'Downloading ' + download.version + '…'
      : state === 'ready' ? update.installer.name + ' is in your Downloads folder. ' + download.next
        : state === 'failed' ? download.version + ' was not downloaded: ' + download.reason
          : update.latest + ' is out, and this is ' + update.current + '.' + (changes ? '' : ' What is new in it:'));
}
/** Only when it is another list: this is painted again and again while a download runs. */
function paintChanges({ latest, changes }) {
  const [title, list] = $('updateChanges').children;
  const now = JSON.stringify([latest, changes]);
  if (list.dataset.has === now) return;
  list.dataset.has = now;
  title.textContent = 'New in ' + latest;
  clear(list);
  for (const point of changes) {
    const li = el('li');
    li.append(...point.map(({ text, as }) => (as ? el(as, '', text) : text)));
    list.append(li);
  }
}
/** Only when it is something else: a screen reader reads it out each time it is set. */
const say = (node, text) => { if (node.textContent !== text) node.textContent = text; };

let nextLook = 0;
export async function followUpdate() {
  const r = await api('GET', '/v1/update');
  if (r.status !== 200) return;
  paintUpdate(r.body);
  if (r.body.download && r.body.download.state === 'running' && prefsDialog.open) {
    clearTimeout(nextLook);
    nextLook = setTimeout(followUpdate, 500);
  }
}

/** Why nothing came of it, if nothing did. */
async function checkForUpdate() {
  $('checkUpdate').disabled = true;
  $('updateAnswer').textContent = 'Asking github.com…';
  const r = await api('POST', '/v1/update', {});
  $('checkUpdate').disabled = false;
  if (r.status === 200) { paintUpdate({ update: r.body, download: null }); return ''; }
  $('updateAnswer').textContent = whyFailed(r);
  return whyFailed(r);
}
/** At the start. A window opened again, or loaded again, goes by what the engine already knows. */
export async function lookForUpdate() {
  const r = await api('GET', '/v1/update');
  if (r.status !== 200) return;
  if (r.body.update) { paintUpdate(r.body); return; }
  if (!pstate.prefs || !pstate.prefs.checkUpdates) return;
  const why = await checkForUpdate();
  if (why !== '') jot('nobody could say whether there is a new version', why);
}

$('checkUpdate').addEventListener('click', checkForUpdate);
$('newVersion').addEventListener('click', () => { showPane('about'); openPrefs(); });
$('checkUpdates').addEventListener('change', () => savePrefs({ checkUpdates: $('checkUpdates').checked }));
$('getUpdate').addEventListener('click', async () => {
  const does = $('getUpdate').dataset.does;
  const r = await api('POST', '/v1/update/' + does, {});
  if (r.status >= 400) $('updateAnswer').textContent = whyFailed(r);
  else if (does === 'download') followUpdate();
});
