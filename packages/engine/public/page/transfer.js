/*
  Export and import, which are how a collection reaches somebody else.

  The file goes OUT as the bytes on disk, so what a colleague receives is byte for byte the file
  in your repository, comments and all. It comes back IN through the parser and is written in
  this app's own format, so no field this version does not model ends up in the collection
  directory. Neither direction touches run history: a receipt carries cluster output and is
  never in one of these files. What an exported collection DOES carry is whatever an ingest
  pulled out of a cluster, which is cluster data -- README.md says so where somebody will read
  it before sending one.
*/

import { api, whyFailed } from './api.js';
import { collUrl, openCollectionFile, renderCollections } from './collections.js';
import { $, el } from './dom.js';
import { announce } from './log.js';
import { showCollection } from './saving.js';
import { state } from './state.js';

/**
 * Hand the file to the browser's downloader.
 *
 * A link with `download` and a `blob:` URL, not a navigation: every byte of this app is behind a
 * bearer token that a browser cannot put on an `<a href>`, so the bytes are fetched here with
 * the token and handed over as a blob. The page's CSP is `default-src 'none'`, which governs
 * what the page may FETCH; a download started by a link the page created is not a fetch, and
 * this was checked in a real browser rather than assumed.
 */
export async function exportCollection(summary) {
  const r = await api('GET', collUrl(summary.id) + '/file');
  if (r.status !== 200) {
    announce('err', summary.name + ' could not be exported', whyFailed(r));
    return;
  }
  const url = URL.createObjectURL(new Blob([r.text], { type: 'application/yaml' }));
  const a = el('a');
  a.href = url;
  // The ID, never the display name: an id has been through `isWorkspaceId`, and a name can hold
  // a quote, a slash or a dot-dot. The engine sends the same filename in content-disposition.
  a.download = summary.id + '.yaml';
  document.body.append(a);
  a.click();
  a.remove();
  // Revoked on the next turn of the loop: the click has already handed the blob to the
  // downloader by then, and holding the URL keeps the whole file in memory.
  setTimeout(() => URL.revokeObjectURL(url), 0);
  announce('', 'exported ' + summary.id + '.yaml',
    'It is the file as it is on disk, with everything in this collection. For one you ingested, that is objects from a cluster.');
}

/**
 * Take a collection file the browser handed over.
 *
 * The size is checked HERE as well as in the engine, because the engine's refusal for a body
 * over its limit is the HTTP server's and arrives as a 413 with nothing in it to show. A file
 * picked by mistake -- a 400 MB tarball renamed, a log -- should say what is wrong with it
 * rather than failing at the socket.
 *
 * The filename's stem is offered as the id, so a file exported from this app comes back under
 * the id it left with and a re-import of something you already have is a refusal by id rather
 * than a second copy you cannot tell from the first. A stem that is not an id is not an error
 * anybody can act on -- an operating system appended " (1)", or the file was renamed -- so the
 * import is retried without one. What an id may be is the ENGINE's answer, never a second
 * opinion in this file: the page reads `bad-id` off the refusal and does not test the stem.
 */
/** What a collection file may be, as the engine has it. */
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

async function importCollectionFile(file) {
  if (!file) return;
  if (file.size > MAX_IMPORT_BYTES) {
    announce('err', file.name + ' is too large to be a collection',
      'It is ' + Math.round(file.size / 1e6) + ' MB, and a collection is at most ' + Math.floor(MAX_IMPORT_BYTES / 1e6) + ' MB.');
    return;
  }
  let text;
  try {
    text = await file.text();
  } catch (e) {
    announce('err', file.name + ' could not be read', String(e && e.message));
    return;
  }
  const stem = file.name.replace(/\.ya?ml$/i, '');
  let r = await api('POST', '/v1/collections/import', { text, id: stem });
  if (r.status === 400 && r.body && r.body.error === 'bad-id') {
    r = await api('POST', '/v1/collections/import', { text });
  }
  if (r.status === 409) {
    /*
      The one outcome that must not be an overwrite, and must not be a dead end either. Nothing
      has been written at this point: the engine created the file with O_EXCL and it already
      existed. Asking is the way forward, and the same prompt the delete button uses.
    */
    const copy = confirm('You already have a collection stored as ' + stem
      + '. Nothing has been overwritten. Import this file as a second collection?');
    if (!copy) { announce('', 'nothing was imported', 'The collection you have was left as it is.'); return; }
    r = await api('POST', '/v1/collections/import', { text });
  }
  if (r.status !== 201) {
    announce('err', file.name + ' was not imported', whyFailed(r));
    return;
  }
  state.expanded.add(r.body.id);
  await showCollection(r.body.id);
  await openCollectionFile(r.body.id);
  renderCollections();
  announce('', 'imported ' + r.body.name,
    r.body.requests + ' request(s), ' + r.body.manifests + ' manifest(s)'
    + (r.body.rewritten
      ? '. It was written again in this app\u2019s own format, so its comments and any field this version does not know are gone.'
      : '.'));
}

$('importCollection').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  // Cleared before the import, so choosing the same file twice fires `change` both times --
  // which is exactly what somebody does after being told the id is taken.
  e.target.value = '';
  await importCollectionFile(file);
});
