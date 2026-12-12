/* Joiner · browser front end (build spec §18).
 *
 * The whole of this file is drawing and events. It decides nothing: it asks
 * the Python session for a Screen, draws it, and posts an Action back. What a
 * menu says, what a click selects and how a figure reads all come from
 * joiner.view, which is the same code the desktop app runs.
 *
 * The one thing it does own is the projection — how a box in cabinet
 * coordinates becomes pixels — because that is genuinely a property of the
 * medium. It is the same cabinet oblique the Qt preview paints.
 */
'use strict';

const $ = (id) => document.getElementById(id);

let session = null;      // the Python Session, over the wire
let screen = null;       // the frame being drawn
let hits = [];           // [box, corners] in painting order, for picking
let view = { scale: 1, offX: 0, offY: 0 };
let turned = false;         // did the last right-button gesture turn the view   // the last transform, for unprojecting
let dragging = null;     // the division being dragged in the preview
let lastPointer = [0, 0];
let navigating = null;   // {kind:'orbit'|'pan'} while the view is being moved
let hovering = null;     // the id of the box under the pointer

/* ---- boot ---------------------------------------------------------------- */

const CDN = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';

/* Local copy first, CDN second. A vendored runtime makes the build genuinely
   static — no network at all, which is also the cleanest answer to the AGPL
   network clause — while the fallback keeps a bare checkout working. */
/* What the build put in this folder: 'local' if the runtime is vendored here,
   'cdn' if it is not. A folder built by web/build.py says so; a source tree
   served straight out of web/ says nothing, and then the page asks. */
const RUNTIME = document.documentElement.dataset.runtime || 'ask';

async function loadRuntime(step) {
  const bases = RUNTIME === 'cdn' ? [CDN] : ['vendor/pyodide/', CDN];
  for (const base of bases) {
    if (base !== CDN && RUNTIME === 'ask' && !(await vendored(base))) continue;
    try {
      await addScript(base + 'pyodide.js');
      step(base === CDN ? 'starting python (cdn)…' : 'starting python…', 18);
      return await loadPyodide({ indexURL: base });
    } catch (error) {
      console.warn('pyodide not at ' + base, error);
    }
  }
  throw new Error('no Python runtime — the CDN is unreachable and this build '
    + 'has no vendored copy (python web/build.py --out … --pyodide)');
}

/* Whether the runtime is really there, for a source tree that carries no
   marker. A missing file comes back from a web host as its own 404 *page*,
   which the browser refuses to execute on MIME grounds and reports in red —
   the fallback always worked, but it looked like the program breaking. */
async function vendored(base) {
  try {
    const answer = await fetch(base + 'pyodide.js', { method: 'HEAD' });
    if (!answer.ok) return false;
    // a 200 that is HTML is somebody's index page, not a script
    return !/text\/html/i.test(answer.headers.get('content-type') || '');
  } catch (error) {
    return false;                      // no such path, or the host said no
  }
}

function addScript(src) {
  return new Promise((resolve, reject) => {
    const tag = document.createElement('script');
    tag.src = src;
    tag.onload = resolve;
    tag.onerror = () => reject(new Error('cannot load ' + src));
    document.head.append(tag);
  });
}

async function boot() {
  const note = $('boot-note'), fill = $('boot-fill');
  const step = (text, pct) => { note.textContent = text; fill.style.width = pct + '%'; };

  step('starting python…', 8);
  const pyodide = await loadRuntime(step);

  step('loading joiner…', 55);
  // Cache-busted: a rebuilt zip beside an unchanged page is exactly what a
  // reload gives you, and a browser will happily keep yesterday's Python.
  const zip = await (await fetch('joiner-src.zip?v=' + Date.now(), { cache: 'no-store' }))
    .arrayBuffer();
  await pyodide.unpackArchive(zip, 'zip', { extractDir: '/joiner-src' });
  pyodide.runPython(`import sys; sys.path.insert(0, "/joiner-src")`);

  step('deriving…', 82);
  // what a page can do: files come and go as downloads and uploads, and DXF
  // wants a folder, so it is not claimed here
  session = pyodide.runPython(`
from joiner.view.wire import Session
_session = Session(capabilities=("open", "save", "export-cut-list", "print"))
_session
`);

  await loadGlyphs();
  step('ready', 100);
  $('boot').hidden = true;
  $('app').hidden = false;
  wire();
  fillCutHead(toJs(session.cut_list_columns()));
  // What this browser changed in the settings window, before the first frame
  // is drawn, so the page opens in the shop's own unit.
  const kept = remembered('settings');
  draw(toJs(kept ? session.take_overrides(JSON.stringify(kept))
                 : session.screen()));
  // Asked once the window is up, not while it is booting: a question in front
  // of a page that has not drawn yet is a question about nothing.
  offerDraft();
}

/* Pyodide hands back a proxy; a plain object is easier to draw from and does
   not have to be freed. */
function toJs(value) {
  return value.toJs ? value.toJs({ dict_converter: Object.fromEntries }) : value;
}

/* Actions this page answers itself. The document knows nothing about files —
 * on purpose, since the desktop's answer is a dialog and ours is a download. */
const FILE_ACTIONS = {
  save: () => {
    const name = documentName();
    download(name, session.project_json(), 'application/json');
    // A download is this page's Save, so the document is told: it has no other
    // way to know, and the tab and the leaving-guard both read the answer.
    forget('draft');
    draw(toJs(session.saved(name)));
    return '';
  },
  save_as: () => FILE_ACTIONS.save(),
  export_cut_list: () => {
    download('cut-list.csv', session.cut_list_csv(), 'text/csv');
    return 'Downloaded cut-list.csv';
  },
  open: () => {
    if (mayLoseIt('Opening another project')) pickFile();
    return '';
  },
  print: () => { printCutList(); return ''; },
};

/* The cut list, on paper. What goes on the sheet is the view layer's — the same
 * document the desktop sends to its printer — so a list carried to the bench is
 * the same one whichever half of the program printed it. This page's half is
 * the printer dialog and a picture of what the canvas is showing.
 *
 * A frame of its own rather than a new window: a popup is blocked as often as
 * it is opened, and printing should not depend on somebody's settings. */
function printCutList() {
  let picture = '';
  try {
    picture = $('scene').toDataURL('image/png');
  } catch (error) {
    // A picture that will not render costs the picture, not the printing.
  }
  const html = session.cut_list_html(picture);
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed; right:0; bottom:0; width:0; height:0; border:0';
  frame.onload = () => {
    frame.contentWindow.focus();
    frame.contentWindow.print();
    // Left in place for a moment: removing the frame while the print dialog is
    // still reading from it prints an empty sheet in some browsers.
    setTimeout(() => frame.remove(), 60000);
  };
  document.body.append(frame);
  frame.srcdoc = html;
}

/* What the file is called. The document keeps the name once it has one; before
   that it is the same name the desktop offers. */
function documentName() {
  return (screen && screen.name) || 'cabinet.joiner';
}

/* Ask before work goes. A page cannot make a modal of its own that a person
   trusts, so this is the browser's own question, in the browser's own words. */
function mayLoseIt(what) {
  if (!screen || !screen.dirty) return true;
  return window.confirm(`${what} will lose changes that have not been saved.`);
}

function send(action) {
  const local = FILE_ACTIONS[action.name];
  if (action.name === 'set_setting') {
    // The file is the truth on the desktop; here the browser's own storage is
    // the nearest thing to one, and it is written the moment it changes.
    draw(toJs(session.dispatch(pyodideAction(action))));
    keepSettings();
    return;
  }
  if (local) {
    const said = local();
    if (said) draw(toJs(session.say(said)));
    return;
  }
  draw(toJs(session.dispatch(pyodideAction(action))));
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* The cut list's headings come from the same tuple the file's header does,
   so a column added there arrives here without anyone remembering to. */
function fillCutHead(names) {
  const row = document.querySelector('#cut thead tr');
  row.replaceChildren(...names.map((name) => {
    const cell = document.createElement('th');
    cell.textContent = name;
    return cell;
  }));
}

function pickFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.joiner,.json,application/json';
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    draw(toJs(session.open_json(await file.text())));
  });
  input.click();
}

function pyodideAction(action) {
  // Pyodide converts a plain object to a dict when it crosses.
  return JSON.stringify(action);
}

/* ---- drawing one frame --------------------------------------------------- */

function draw(next) {
  try {
    drawFrame(next);
  } catch (error) {
    // One broken pane must not take the window with it. Say so where the user
    // is already looking, and keep going.
    console.error(error);
    const status = $('status');
    if (status) {
      status.hidden = false;
      status.dataset.tone = 'bad';
      // TONE_CHARS deliberately: this runs when a frame has just failed to
      // draw, which is the one moment not to ask the DOM for anything clever
      status.textContent = TONE_CHARS.bad + ' the page could not draw that frame: '
        + error.message + ' — try a hard reload (Ctrl+Shift+R)';
    }
  }
}

/* What each pane was last drawn from, so an unchanged one is left alone.
 * Compared by value rather than by guessing which actions matter: the frame is
 * data, and equal data is equal. */
const drawn = {};

function changed(what, value) {
  const now = JSON.stringify(value);
  if (drawn[what] === now) return false;
  drawn[what] = now;
  return true;
}

function drawFrame(next) {
  screen = next;
  window.__frame = next;   // for web/check.py to look at
  // from the frame, not from the page: the version tells you which *sources*
  // the tab is running, which is the thing a cached copy gets wrong
  const version = $('version');
  if (version) version.textContent = screen.version ? 'v' + screen.version : '';
  // Which document, and whether it is saved — the dot is the convention every
  // editor uses and the one thing a person checks before closing a tab.
  document.title = (screen.dirty ? '• ' : '')
    + (screen.name || 'Untitled cabinet') + ' — Joiner';
  keepDraft();
  drawMode(screen.mode);
  drawHead(screen.head);
  drawMenubar(screen.menus || [], screen.menus_shape || '');
  drawBar(screen.bar || [], screen.menus_shape || '');
  drawFields(screen.fields);
  // The tree too, and this one is not only about work: rebuilding it replaces
  // the row under the pointer between mousedown and mouseup, so the browser
  // never calls it a click. Leaving a field committed a value that had not
  // changed, the tree was rebuilt anyway, and the first click on a row after
  // typing did nothing at all.
  if (changed('tree', screen.tree)) drawTree(screen.tree);
  // A camera move produces a whole frame, because a frame is the whole answer
  // — but it cannot have changed the item list or the cut list, and rebuilding
  // that DOM on every pointermove of an orbit is work nobody sees.
  if (changed('parts', screen.parts)) drawParts(screen.parts);
  if (changed('cut', screen.cut_list)) drawCut(screen.cut_list);
  drawDetail(screen.detail);
  drawStatus(screen.status);
  if (changed('history', screen.history || [])) drawHistory(screen.history || []);
  drawFinder(screen.finder);
  drawSettings(screen.settings || []);
  drawFilters(screen.filters || []);
  drawNotice(screen.notice);
  drawRail(screen);
  resizeScene();
}

/* The menu bar. Same descriptions as the right-click menus, drawn along the
 * top instead of at the cursor — so the two can never offer different things.
 * Rebuilt only when the shape changes, which keeps an open menu open. */
/* Whether a row can be used. A submenu carries no action of its own — it
 * carries the rows that do — so asking for one greyed every submenu in the
 * bar, and left a *newly* enabled item greyed until the menu's shape changed:
 * the tape fraction turned on with the unit and still read as refused. */
function usable(item) {
  return !!(item.enabled && (item.action || item.kind === 'submenu'));
}

function drawMenubar(menus, shape) {
  const host = $('menubar');
  if (!host) return;
  if (host.dataset.shape === shape) { syncMenubar(menus); return; }
  host.innerHTML = '';
  for (const described of menus) {
    const top = el('div', 'top', described.label);
    top.dataset.menu = described.label;
    const drop = el('div', 'drop');
    drop.hidden = true;
    build(drop, described.items);
    top.append(drop);
    top.addEventListener('click', (event) => {
      event.stopPropagation();
      const open = top.dataset.open === '1';
      closeMenubar();
      if (!open) { top.dataset.open = '1'; drop.hidden = false; }
    });
    top.addEventListener('mouseenter', () => {
      if (host.querySelector('.top[data-open="1"]')) {
        closeMenubar();
        top.dataset.open = '1';
        drop.hidden = false;
      }
    });
    host.append(top);
  }
  host.dataset.shape = shape;
}

/* What a command is called ON THE BAR. The menu says the whole thing, because
 * a menu is read; the bar is scanned, so it takes a word and the title carries
 * the rest. Here rather than in the registry, because it is a fact about a
 * narrow button and not about the command. */
const BAR_WORDS = {
  'New cabinet': 'New', 'Open project…': 'Open', 'Save project': 'Save',
  'Print the cut list…': 'Print', 'Copy the structure': 'Copy',
  'Delete the selection': 'Delete', 'Find a command or a part…': 'Find',
  'Settings…': 'Settings', 'Fit in the window': 'Fit',
  'Keys and what they do': 'Keys',
};

function barWord(label) {
  return BAR_WORDS[label] || label.split(' ')[0].replace(/…$/, '');
}

/* The panel's head: what it is about, at the top of it.
 *
 * Three facts and a way out. The kind says what sort of thing is in hand, the
 * name says which one, the note says what made it — and the name is a
 * *chooser* of the things at the same level, so a part four openings down is
 * reachable by naming it rather than by hunting the tree for it.
 *
 * The chooser is drawn with the context-menu code, because it is a menu: the
 * rows arrive as menu rows from the view layer, one of them ticked. */
function drawHead(head) {
  const host = $('head');
  if (!host) return;
  host.innerHTML = '';
  if (!head || (!head.kind && !head.name)) { host.hidden = true; return; }
  host.hidden = false;
  host.append(el('div', 'head-kind', head.kind));

  const siblings = head.siblings || [];
  if (head.name) {
    if (siblings.length) {
      const pick = el('button', 'head-name pick');
      pick.type = 'button';
      pick.append(el('span', '', head.name));
      const mark = glyph('chevron-down', 'head-mark');
      if (mark) pick.append(mark);
      pick.title = 'The others at this level';
      pick.addEventListener('click', (event) => {
        event.stopPropagation();
        const box = pick.getBoundingClientRect();
        openMenu({ clientX: box.left, clientY: box.bottom + 2 }, siblings);
      });
      host.append(pick);
    } else {
      host.append(el('div', 'head-name', head.name));
    }
  }
  if (head.note) host.append(el('div', 'head-note', head.note));
}

/* Which kind of work this window is doing, and the panes that kind wants.
 *
 * Both come off the frame. The page does not know what a cabinet mode is or
 * which panes a job needs — it is told a name and a list of panes, and it
 * draws the ones it was given. That is what lets a mode rearrange the window
 * without this file learning anything about jobs. */
function drawMode(mode) {
  if (!mode) return;
  const chip = $('mode');
  if (chip) {
    chip.textContent = mode.title || '';
    chip.title = mode.about || '';
  }
  const wanted = new Set(mode.panes || []);
  for (const pane of document.querySelectorAll('[data-pane]')) {
    pane.hidden = wanted.size > 0 && !wanted.has(pane.dataset.pane);
  }
}

/* The command bar: the marked rows of the menus, grouped as they are grouped
 * there. Not a second list — the view layer assembles it out of the same
 * items, so the two cannot disagree about what a command is called, whether it
 * can run, or whether it is currently on. That was the whole objection when
 * the first bar came out; it is answered by assembly rather than discipline.
 *
 * Groups come out in menu order, so the left end never moves. */
function drawBar(groups, shape) {
  const host = $('bar');
  if (!host) return;
  if (host.dataset.shape === shape) { syncBar(groups); return; }
  host.innerHTML = '';
  for (const group of groups) {
    if (host.childElementCount) host.append(el('span', 'bar-sep'));
    for (const item of group.items) {
      const on = usable(item);
      const button = el('button', 'bar-item' + (on ? '' : ' disabled'));
      button.type = 'button';
      button.dataset.label = item.label;
      button.dataset.group = group.label;
      /* A refusal keeps its place and says why, the way the menus do. */
      button.title = (!item.enabled && item.why) || item.label;
      button.disabled = !on;
      if (item.checked !== null && item.checked !== undefined) {
        button.dataset.on = item.checked ? '1' : '0';
      }
      const mark = item.glyph ? glyph(item.glyph, 'bar-mark') : null;
      if (mark) button.append(mark);
      button.append(el('span', 'bar-word', barWord(item.label)));
      // What it does goes on the rail while the pointer is over it. The
      // tooltip still carries the refusal, because a refusal has to survive a
      // person who never looks at the rail.
      wireRail(button, item);
      if (on) button.addEventListener('click', () => send(item.action));
      host.append(button);
    }
  }
  host.dataset.shape = shape;
}

/* Same marks, possibly different state — the bar carries both. */
function syncBar(groups) {
  const host = $('bar');
  if (!host) return;
  for (const group of groups) {
    for (const item of group.items) {
      const button = [...host.querySelectorAll('.bar-item')].find(
        (b) => b.dataset.group === group.label && b.dataset.label === item.label);
      if (!button) continue;
      const on = usable(item);
      button.disabled = !on;
      button.classList.toggle('disabled', !on);
      button.title = (!item.enabled && item.why) || item.label;
      if (item.checked !== null && item.checked !== undefined) {
        button.dataset.on = item.checked ? '1' : '0';
      }
    }
  }
}

function syncMenubar(menus) {
  const host = $('menubar');
  for (const described of menus) {
    const drop = host.querySelector(`.top[data-menu="${described.label}"] .drop`);
    if (!drop) continue;
    const rows = drop.querySelectorAll('.row');
    let i = 0;
    for (const item of described.items) {
      if (item.kind === 'separator') continue;
      const row = rows[i++];
      if (!row) break;
      row.className = 'row ' + (usable(item) ? 'item' : 'disabled');
      row.title = (!item.enabled && item.why) || '';
      const tick = row.querySelector('.tick');
      if (tick) showTick(tick, item.checked);
      for (const child of item.items || []) {
        const sub = rows[i++];
        if (!sub) break;
        sub.className = 'row ' + (usable(child) ? 'item' : 'disabled');
        const mark = sub.querySelector('.tick');
        if (mark) showTick(mark, child.checked);
      }
    }
  }
}

/* A tick is the house's own check, where the sheet has loaded. */
function showTick(host, on) {
  const mark = on ? glyph('done', 'tick-mark') : null;
  if (mark) host.replaceChildren(mark);
  else host.textContent = on ? TICK_CHAR : ' ';
}

function closeMenubar() {
  for (const top of document.querySelectorAll('#menubar .top')) {
    top.dataset.open = '0';
    const drop = top.querySelector('.drop');
    if (drop) drop.hidden = true;
  }
}

/* Fields are built ONCE and updated in place.
 *
 * Rebuilding them per frame threw the edit away: type into Width, click
 * anything that dispatches — the canvas, a tree row — and the redraw replaced
 * the input element before its change event could fire. The typed value went
 * with the old node, and the field looked like it simply refused to be
 * adjusted. The same rule the desktop already followed: never write over a
 * control the user is currently in. */
function drawFields(fields) {
  const host = $('fields');
  // Rebuilt only when the *set* of fields changes — the tape fraction appears
  // and disappears with the unit — never merely because a value did.
  const shape = fields.map((f) => f.name + ':' + f.kind + ':' + (f.source || '')
                                + (f.kind === 'group' ? ':' + f.value : '')
                                + (f.locked === null || f.locked === undefined ? '' : ':lock')).join(',');
  if (host.dataset.shape !== shape) { buildFields(host, fields); host.dataset.shape = shape; }

  for (const field of fields) {
    const node = host.querySelector(`[data-name="${field.name}"]`);
    if (!node) continue;
    if (field.kind === 'length') {
      if (document.activeElement !== node) node.value = field.value;
      node.dataset.invalid = field.invalid ? '1' : '0';
      // a locked value is not an editable one: a field that takes the typing
      // and then refuses it is a control that lies about what it does
      node.readOnly = !!field.locked;
      node.dataset.held = field.locked ? '1' : '0';
    } else if (field.kind === 'toggle') {
      node.checked = field.value === 'True';
    } else if (field.kind === 'choice') {
      node.value = field.value;
    }
    const lock = host.querySelector(`[data-lock="${field.name}"]`);
    if (lock) showLock(lock, field.locked);
  }
}

/* Shut and open, as two glyphs rather than one that changes colour: the accent
 * contract says colour is never the only channel, and a padlock is a picture
 * of the thing it does. */
function showLock(button, locked) {
  const mark = glyph(locked ? 'locked' : 'unlocked');
  button.replaceChildren(mark || document.createTextNode(locked ? '\u{1F512}' : '\u{1F513}'));
  button.dataset.on = locked ? '1' : '0';
  button.title = locked ? 'Locked — drag will not move it'
                        : 'Unlocked — drag moves it';
}

function buildFields(host, fields) {
  host.innerHTML = '';
  const lengths = fields.filter((f) => f.kind === 'length');
  const commit = () => {
    const value = {};
    for (const f of lengths) {
      value[f.name] = host.querySelector(`input[data-name="${f.name}"]`).value;
    }
    send({ name: 'resize', value });
  };

  // One pass, in the order the frame gave them: a heading belongs above the
  // fields it heads, and drawing all the lengths and then all the choices put
  // every heading at the bottom.
  for (const field of fields) {
    if (field.kind === 'group') { host.append(groupRow(field)); continue; }

    if (field.kind === 'toggle') {
      const row = el('div', 'field toggle-row');
      const label = el('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.dataset.name = field.name;
      box.checked = field.value === 'True';
      box.addEventListener('change', () =>
        send({ name: field.action.name, value: box.checked }));
      label.append(box, document.createTextNode(field.label));
      row.append(label);
      host.append(row);
      continue;
    }

    if (field.kind === 'choice') {
      const row = el('div', 'field');
      row.append(fieldLabel(field));
      const select = document.createElement('select');
      select.dataset.name = field.name;
      for (const choice of field.choices) {
        const option = document.createElement('option');
        option.value = option.textContent = choice;
        option.selected = choice === field.value;
        select.append(option);
      }
      select.addEventListener('change', () =>
        send({ name: field.action.name, value: select.value }));
      row.append(select);
      host.append(row);
      continue;
    }

    if (field.kind === 'text') {
      // A named number: the text somebody wrote, kept as text, because it has
      // its own unit and may be a sum.
      const row = el('div', 'field');
      row.append(fieldLabel(field));
      const input = document.createElement('input');
      input.type = 'text';
      input.value = field.value;
      input.dataset.name = field.name;
      const post = () => send(Object.assign({}, field.action,
                                            { value: typed(field, input.value) }));
      input.addEventListener('change', post);
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
      });
      row.append(input);
      host.append(row);
      continue;
    }

    if (field.kind !== 'length') continue;

    const row = el('div', 'field');
    row.append(fieldLabel(field));
    const input = document.createElement('input');
    input.type = 'text';
    input.value = field.value;
    input.dataset.name = field.name;
    input.dataset.invalid = field.invalid ? '1' : '0';
    // change covers Enter and blur; keydown gives Enter its own commit so the
    // value lands without waiting to lose focus
    input.addEventListener('change', commit);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); input.blur(); commit(); }
    });
    row.append(input);
    // The padlock belongs to this value, so it sits on this row — not three
    // rows below it saying the word "locked" for a third time.
    if (field.locked !== null && field.locked !== undefined) {
      const lock = el('button', 'lock');
      lock.type = 'button';
      lock.dataset.lock = field.name;
      showLock(lock, field.locked);
      lock.addEventListener('click', () =>
        send({ ...field.lock, value: lock.dataset.on !== '1' }));
      row.append(lock);
    }
    host.append(row);
  }
}

function drawTree(rows) {
  const host = $('tree');
  host.innerHTML = '';
  rows.forEach((row) => {
    const li = el('li', 'kind-' + row.kind);
    li.dataset.kind = row.kind;
    li.style.paddingLeft = (12 + row.depth * 14) + 'px';
    li.dataset.selected = row.selected ? '1' : '0';
    li.dataset.also = row.also ? '1' : '0';
    if (row.hidden) li.dataset.hidden = '1';
    li.dataset.tone = row.tone;
    li.tabIndex = 0;
    // The fold arrow — and a blank of the same width where there is nothing
    // to fold, so a column of labels does not shift by a character as zones
    // gain and lose children.
    const twist = el('span', 'twist');
    const arrow = row.collapsible
      ? glyph(row.collapsed ? 'chevron-left' : 'chevron-down', 'twist-mark') : null;
    if (arrow) twist.append(arrow);
    else if (row.collapsible) twist.textContent =
      row.collapsed ? TWIST_CHARS.shut : TWIST_CHARS.open;
    if (row.collapsible) {
      li.dataset.collapsed = row.collapsed ? '1' : '0';
      twist.title = row.collapsed ? 'Show what is inside' : 'Fold away';
      twist.onclick = (event) => {
        event.stopPropagation();            // folding is not selecting
        send({ name: 'toggle_collapse', zone: row.zone });
      };
    }
    const name = el('span', 'name', row.label);
    if (row.kind === 'zone') name.title = 'Double-click to rename';
    li.append(twist, name);
    // The eye goes last, at the right edge of the row — where every tree view
    // with one puts it. That column is a *state* you scan down, not part of
    // the name you read across.
    if (row.kind === 'front' || row.kind === 'face') {
      const eye = glyph(row.hidden ? 'hidden' : 'shown', 'front-mark');
      if (eye) {
        eye.addEventListener('click', (event) => {
          event.stopPropagation();
          // the face row asks for the face alone; the front row for the lot
          send({ name: 'hide_front', zone: row.zone,
                 value: row.kind === 'face' ? 'face' : null });
        });
        eye.setAttribute('title', row.hidden ? 'Hidden — click to show it'
                                             : 'Shown — click to put it away');
        li.append(eye);
      }
    }
    let det = null;
    if (row.kind === 'zone' && row.detail) li.append(el('span', 'front', row.detail));
    else if (row.detail) {
      det = el('span', 'det', row.detail);
      if (row.kind === 'division') det.title = 'Double-click to move it';
      li.append(det);
    }

    li.onclick = (event) => {
      // Ctrl (or Cmd) adds this opening to the selection rather than replacing
      // it: four tiers that all want the same shelf is one edit, not four.
      if (row.kind === 'zone' && (event.ctrlKey || event.metaKey)) {
        send({ name: 'select_zone', zone: row.zone, value: 'add' });
        return;
      }
      // Counted rather than left to the dblclick event: the first click
      // selects, which redraws the tree and replaces this very row, and a
      // browser will not call a row that no longer exists double-clicked.
      const key = JSON.stringify([row.zone || [], row.index]);
      if (row.kind === 'zone' && clickedTwice(key)) {
        editHere(li, name, { name: 'set_name', zone: row.zone });
        return;                              // renaming is not re-selecting
      }
      // the number, edited where it is printed — the same second way in
      if (row.kind === 'division' && det && clickedTwice(key)) {
        editHere(li, det, { name: 'set_position', zone: row.zone, index: row.index });
        return;
      }
      send(row.kind === 'division'
        ? { name: 'select_division', zone: row.zone, index: row.index }
        : { name: 'select_zone', zone: row.zone });
    };
    li.oncontextmenu = (event) => {
      event.preventDefault();
      const where = row.kind === 'division' ? 'division' : 'zone';
      openMenu(event, session.menu(where, row.zone, row.index, null));
    };
    host.append(li);
  });
}

/* Two clicks on the same row, close together. */
const DOUBLE_MS = 450;
let lastRowClick = { key: '', at: -1e9 };

function clickedTwice(key) {
  const now = performance.now();
  const again = key === lastRowClick.key && now - lastRowClick.at < DOUBLE_MS;
  lastRowClick = again ? { key: '', at: -1e9 } : { key, at: now };
  return again;
}

/* Editing a value where it is shown, rather than in a panel across the window.
 * The row keeps its place, so there is never a question of which one is being
 * changed. Enter and clicking away commit; Escape leaves it as it was. The
 * action says what is being edited — a name, or a division's position. */
function editHere(li, span, action) {
  const was = span.textContent;
  const input = el('input', 'rename');
  input.type = 'text';
  input.value = was;
  let closed = false;
  const done = (commit) => {
    if (closed) return;
    closed = true;
    const typed = input.value;
    li.replaceChild(span, input);
    if (commit && typed !== was) send(Object.assign({}, action, { value: typed }));
  };
  input.onkeydown = (event) => {
    event.stopPropagation();               // Delete means a character in here
    if (event.key === 'Enter') done(true);
    else if (event.key === 'Escape') done(false);
  };
  input.onblur = () => done(true);
  input.onclick = (event) => event.stopPropagation();
  input.ondblclick = (event) => event.stopPropagation();
  li.replaceChild(input, span);
  input.focus();
  input.select();
}

/* A window of its own for the things that are documents rather than state.
 * About and the licence used to be written to the status line — the bottom of
 * the properties panel, where state goes and where people stop looking. What
 * it says comes from the view layer; only the shape of the window is ours. */
/* What each list is narrowed to. The matching is the document's — the same one
 * the palette uses — so this only says what was typed and draws how much is not
 * being shown. */
function drawFilters(filters) {
  for (const narrowed of filters) {
    const entry = document.querySelector(`.filter[data-filter="${narrowed.what}"]`);
    const said = $('hidden-' + narrowed.what);
    if (entry && document.activeElement !== entry) entry.value = narrowed.query || '';
    if (said) {
      // Said out loud: a list that quietly stops showing rows is a list
      // somebody counts and then mistrusts.
      said.textContent = narrowed.hidden ? narrowed.hidden + ' hidden' : '';
      said.hidden = !narrowed.hidden;
    }
  }
}

function wireFilters() {
  for (const entry of document.querySelectorAll('.filter')) {
    entry.addEventListener('input', () =>
      send({ name: 'filter_list',
             value: { what: entry.dataset.filter, text: entry.value } }));
  }
}

/* The settings: a window over the config file, with the file still the truth.
 * The rows are the view layer's and are the same kind of row the properties
 * panel holds, so they are drawn with the same builder — this page decides
 * nothing about what a setting is. */
function drawSettings(rows) {
  const host = $('settings');
  if (!host) return;
  // The shape goes with the card. Without that, shutting the window emptied
  // the card but left the shape it was built from on the host — so opening it
  // again with nothing changed matched, skipped the rebuild, and showed an
  // empty settings window. Found by a check that shut it and opened it again.
  if (!rows.length) {
    host.hidden = true;
    host.innerHTML = '';
    delete host.dataset.shape;
    return;
  }

  const shape = rows.map((f) => f.name + ':' + f.kind + ':' + (f.source || '')
                              + (f.kind === 'group' ? ':' + f.value : '')).join(',');
  if (host.dataset.shape !== shape) {
    host.innerHTML = '';
    const card = el('div', 'palette-card settings-card');
    card.append(el('p', 'notice-lead',
                   'Everything a shop can change, over the file that holds it. '
                   + 'Clear a value to hand it back.'));
    const list = el('div', 'settings-list');
    for (const field of rows) {
      if (field.kind === 'group') {
        list.append(groupRow(field));
        // The argument is in the note. The value says shut or open, which is
        // what the chevron is drawn from, and printing it here would have put
        // the word "open" under every heading.
        if (field.note) list.append(el('p', 'settings-note', field.note));
        continue;
      }
      const row = inspectorRow(field);
      if (field.note) row.title = field.note;
      list.append(row);
    }
    const close = el('button', 'cmd', 'Close');
    close.onclick = () => send({ name: 'close_settings' });
    card.append(list, close);
    host.append(card);
    host.dataset.shape = shape;
    host.onclick = (event) => {
      if (event.target === host) send({ name: 'close_settings' });
    };
  }
  for (const field of rows) {
    if (field.kind === 'group') continue;
    const node = host.querySelector(`[data-name="${field.name}"]`);
    if (!node || node === document.activeElement) continue;
    if (field.kind === 'toggle') node.checked = field.value === 'True';
    else node.value = field.value;
  }
  host.hidden = false;
}

/* The palette: one line to type in, and what it found. What matches, and in
 * what order, is the document's — so this window and the desktop's cannot find
 * different things. Which row is highlighted is this page's, because that is
 * not a decision about the cabinet. */
function drawFinder(finder) {
  const host = $('palette');
  if (!host) return;
  if (!finder) { host.hidden = true; host.innerHTML = ''; return; }

  let entry = host.querySelector('input');
  if (!entry) {
    host.innerHTML = '';
    const card = el('div', 'palette-card');
    entry = document.createElement('input');
    entry.type = 'text';
    entry.placeholder = 'Find a command or a part';
    entry.addEventListener('input', () =>
      send({ name: 'find', value: entry.value }));
    entry.addEventListener('keydown', (event) => {
      const rows = host.querySelectorAll('.found[data-can="1"]');
      if (event.key === 'Escape') { send({ name: 'close_palette' }); return; }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const at = Number(host.dataset.at || 0)
          + (event.key === 'ArrowDown' ? 1 : -1);
        host.dataset.at = Math.max(0, Math.min(rows.length - 1, at));
        markFound(host);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        const row = rows[Number(host.dataset.at || 0)];
        if (row) row.click();
      }
    });
    card.append(entry, el('div', 'found-list'));
    host.append(card);
    host.onclick = (event) => {
      if (event.target === host) send({ name: 'close_palette' });
    };
  }
  if (document.activeElement !== entry) entry.value = finder.query || '';

  const list = host.querySelector('.found-list');
  list.innerHTML = '';
  host.dataset.at = host.dataset.at && finder.query ? host.dataset.at : 0;
  for (const row of finder.rows || []) {
    const item = el('div', 'found' + (row.enabled ? '' : ' disabled'));
    item.dataset.can = row.enabled ? '1' : '0';
    item.append(el('span', 'found-label', row.label));
    if (row.hint) item.append(el('span', 'found-hint', row.hint));
    if ((row.keys || []).length) item.append(el('span', 'chord', row.keys[0]));
    if (!row.enabled) item.title = row.why || '';
    else item.onclick = () => { send({ name: 'close_palette' }); send(row.action); };
    list.append(item);
  }
  // Said out loud rather than truncated quietly: a list that stops without
  // saying so reads as the whole answer.
  if (finder.more) list.append(el('div', 'found more',
                                  `…and ${finder.more} more — keep typing`));
  markFound(host);
  host.hidden = false;
  if (document.activeElement !== entry) entry.focus();
}

function markFound(host) {
  const rows = host.querySelectorAll('.found[data-can="1"]');
  const at = Math.max(0, Math.min(rows.length - 1, Number(host.dataset.at || 0)));
  rows.forEach((row, i) => row.dataset.on = i === at ? '1' : '0');
}

function drawNotice(notice) {
  const host = $('notice');
  if (!host) return;
  if (!notice) { host.hidden = true; host.innerHTML = ''; return; }
  if (host.dataset.title === notice.title && !host.hidden) return;
  host.dataset.title = notice.title;
  host.innerHTML = '';
  const card = el('div', 'notice-card');
  card.append(el('h2', '', notice.title));
  if (notice.lead) card.append(el('p', 'notice-lead', notice.lead));
  // facts with their names beside them, read the same way as the properties
  // panel — nothing to pick out of a sentence
  if ((notice.rows || []).length) {
    const facts = el('dl', 'notice-facts');
    for (const [name, value] of notice.rows) {
      facts.append(el('dt', '', name), el('dd', '', value));
    }
    card.append(facts);
  }
  for (const line of notice.lines || []) card.append(el('p', '', line));
  const close = el('button', 'cmd', 'Close');
  close.onclick = () => send({ name: 'dismiss_notice' });
  card.append(close);
  host.append(card);
  host.hidden = false;
  host.onclick = (event) => {           // clicking the dimmed page closes it
    if (event.target === host) send({ name: 'dismiss_notice' });
  };
  close.focus();
}

/* The bottom rail: what is selected, which way we are looking, what unit. */
function drawRail(frame) {
  const sel = frame.selection || {};
  const cam = frame.camera || {};
  const many = (sel.also || []).length;
  const said = sel.index !== null && sel.index !== undefined ? frame.detail.title
    : many ? (many + 1) + ' openings'
    : sel.part ? sel.part
    : sel.zone ? frame.detail.title
    : frame.parts.length + ' parts';
  $('rail-selection').textContent = said;
  $('rail-job').textContent = frame.job || '';
  $('rail-view').textContent = (cam.name || 'Turned')
    + (cam.zoom && cam.zoom !== 1 ? ' · ' + Math.round(cam.zoom * 100) + '%' : '');
  $('rail-unit').textContent = frame.unit;
}

/* The undo history, out where it can be seen. Clicking a step goes there,
 * however far back — and the steps taken back are still listed, because a
 * history that hides them cannot show you the way forward again. */
/* One mark per kind of step. The view layer says what a step *was*; which
 * shape stands for it belongs to the front end, the same way a tone becomes a
 * colour here and not there. Plain glyphs: every font the house ships has
 * them, at every size, in both themes. */
/* One house glyph per kind of step. They were characters — ⌂ + − ↔ ▭ A ⧉ · —
 * which is eight decisions taken in a font somebody else chose, and no other
 * Binnacle project could share them. The characters stay as the fallback for
 * a page whose sprite did not arrive. */
const STEP_GLYPHS = {
  open: 'opened', add: 'added', remove: 'removed', move: 'moved',
  front: 'cover', name: 'label', copy: 'copy', edit: 'edit',
};
const TICK_CHAR = '✓';
const TWIST_CHARS = { shut: '▶', open: '▼' };
const FORWARD_CHAR = '→';
const STEP_CHARS = {
  open: '⌂', add: '+', remove: '−', move: '↔',
  front: '▭', name: 'A', copy: '⧉', edit: '·',
};

/* The history as a timeline along the bottom, left to right, the way every
 * parametric modeller shows the same thing. It was a column of sentences down
 * the side, which says how much has happened only if you read all of it. The
 * words are not gone — they are the hover, and the one you are standing on
 * says itself in full. */
function drawHistory(rows) {
  const host = $('history');
  if (!host) return;
  host.innerHTML = '';
  for (const row of rows) {
    const step = el('li', 'step');
    const mark = glyph(STEP_GLYPHS[row.kind] || STEP_GLYPHS.edit, 'step-mark');
    if (mark) step.append(mark);
    else step.textContent = STEP_CHARS[row.kind] || STEP_CHARS.edit;
    step.dataset.current = row.current ? '1' : '0';
    step.dataset.undone = row.undone ? '1' : '0';
    step.title = row.label;
    step.onclick = () => send({ name: 'go_to_step', value: row.at });
    host.append(step);
  }
  const said = (rows.find((r) => r.current) || {}).label || '';
  const now = $('history-now');
  if (now) now.textContent = said;
  host.scrollLeft = host.scrollWidth;
}

function drawParts(rows) {
  const host = $('parts');
  host.innerHTML = '';
  for (const row of rows) {
    const li = el('li');
    li.dataset.selected = row.selected ? '1' : '0';
    li.tabIndex = 0;
    li.append(el('span', '', row.label), el('span', 'role', row.role),
              el('span', 'size', row.size));
    li.onclick = () => send({ name: 'select_part', value: row.id });
    li.oncontextmenu = (event) => {
      event.preventDefault();
      send({ name: 'select_part', value: row.id });
      openMenu(event, session.menu('part', null, null, row.id));
    };
    host.append(li);
  }
}

function drawCut(rows) {
  const body = $('cut').tBodies[0];
  body.innerHTML = '';
  for (const row of rows) {
    const tr = document.createElement('tr');
    // the row's own cells, in the order its columns are in — decided in the
    // view layer beside the column names, so a ninth column arrives in both
    for (const value of row.cells) {
      tr.append(el('td', '', value));
    }
    body.append(tr);
  }
}

function drawDetail(detail) {
  const host = $('detail');
  host.innerHTML = '';
  // Without its title: the head above says what this is, and a panel that
  // names the selection twice is a panel reporting on itself. The title is
  // still on the frame, because the rail reads it.
  host.hidden = !detail.rows.length;
  for (const [key, value] of detail.rows) {
    host.append(document.createTextNode(key.padEnd(11, ' ') + value + '\n'));
  }
  drawInspector(detail.fields || []);
}

/* The editable half of the properties panel: what can be changed about the
 * selection, without leaving it. Rebuilt only when the *shape* changes — a
 * different selection means different fields — and never over a control the
 * person is currently in. */
function drawInspector(fields) {
  // Created if missing, because a cached index.html beside a new script is a
  // real thing that happens, and it should cost a missing panel rather than a
  // thrown exception that stops the whole frame from being drawn.
  let host = $('inspector');
  if (!host) {
    host = el('div', 'fields');
    host.id = 'inspector';
    ($('detail') || document.body).after(host);
  }
  const shape = fields.map(fieldShape).join(',');
  if (host.dataset.shape !== shape) {
    host.innerHTML = '';
    for (const field of fields) host.append(inspectorRow(field));
    host.dataset.shape = shape;
  }
  for (const field of fields) {
    // A heading holds no value; a nest and a fact hold one but no control to
    // put it in, and asking the DOM for a box that was never made is how a
    // frame stops drawing halfway down.
    if (field.kind === 'group' || field.kind === 'nest'
        || field.kind === 'fact') continue;
    const node = host.querySelector(`[data-name="${field.name}"]`);
    if (!node || node === document.activeElement) continue;
    if (field.kind === 'toggle') node.checked = field.value === 'True';
    else node.value = field.value;
  }
}

/* What makes two panels the same panel. It carries the fold state of anything
 * that folds and the depth of every row, because opening a nest changes what
 * rows exist and a shape blind to it would leave the old ones on screen. */
function fieldShape(f) {
  return f.name + ':' + f.kind + ':' + (f.source || '') + ':' + (f.depth || 0)
       + (f.kind === 'group' ? ':' + f.value : '')
       + (f.kind === 'nest' ? ':' + (f.open ? '1' : '0') : '');
}

function inspectorRow(field) {
  if (field.kind === 'group') return groupRow(field);
  if (field.kind === 'nest') return nestRow(field);
  const row = el('div', 'field' + (field.kind === 'toggle' ? ' toggle-row' : '')
                      + (field.depth ? ' nested' : ''));
  if (field.depth) row.style.setProperty('--depth', field.depth);
  const post = (value) => send(Object.assign({}, field.action, { value: typed(field, value) }));

  if (field.kind === 'toggle') {
    const label = el('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.name = field.name;
    box.checked = field.value === 'True';
    box.addEventListener('change', () => post(box.checked));
    label.append(box, document.createTextNode(field.label));
    row.append(label);
    return row;
  }

  row.append(fieldLabel(field));
  // A fact is not a control. The panel's rule is "if you can edit it, it is
  // yours" — so a value the program has given nobody any way to state is not
  // yours, and a box you can type into that will not accept anything is the
  // page lying about what the program does.
  if (field.kind === 'fact') {
    const said = el('div', 'said mono', field.value);
    said.dataset.name = field.name;
    if (field.note) said.title = field.note;
    row.append(said);
    return row;
  }
  if (field.kind === 'choice') {
    const select = document.createElement('select');
    select.dataset.name = field.name;
    for (const choice of field.choices) {
      const option = document.createElement('option');
      option.value = option.textContent = choice;
      option.selected = choice === field.value;
      select.append(option);
    }
    select.addEventListener('change', () => post(select.value));
    row.append(select);
    return row;
  }

  const input = document.createElement('input');
  input.type = 'text';
  input.dataset.name = field.name;
  input.value = field.value;
  input.addEventListener('change', () => post(input.value));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
  });
  row.append(input);
  return row;
}

/* A value that has parts: its own row, with the word it used to flatten to
 * still beside it, and a chevron that opens it where it stands. A shut nest
 * sends none of its rows, so there is nothing here to hide — the page draws
 * what it was given, the way it does for a folded group. */
function nestRow(field) {
  const row = el('div', 'field nest' + (field.depth ? ' nested' : ''));
  if (field.depth) row.style.setProperty('--depth', field.depth);
  const button = el('button', 'fold');
  button.type = 'button';
  const mark = glyph(field.open ? 'chevron-down' : 'chevron-left');
  if (mark) button.append(mark);
  button.append(el('span', '', field.label));
  button.addEventListener('click', () => send(field.action));
  const said = el('div', 'said mono', field.value);
  said.dataset.name = field.name;
  if (field.note) said.title = field.note;
  row.append(button, said);
  return row;
}

/* The house glyphs. The sprite is fetched once and put in the document, and
 * everything after that is a <use>; colour comes from currentColor, so a
 * theme or a vision profile applies without anything being redrawn.
 *
 * The characters that were here — ■ ▲ ● · — were whatever was to hand in a
 * font, which is not the same as a mark somebody drew. If the sprite does not
 * arrive they come back, because a status line with no mark still says what
 * happened in words. */
const TONE_GLYPHS = { now: 'running', good: 'done', held: 'held', bad: 'failed' };
const TONE_CHARS = { bad: '■', now: '▲', good: '●', held: '·' };

async function loadGlyphs() {
  try {
    const svg = await (await fetch('binnacle-glyphs.svg')).text();
    const holder = document.createElement('div');
    holder.hidden = true;
    holder.innerHTML = svg;
    document.body.prepend(holder);
  } catch (error) {
    console.warn('the house glyphs did not load; falling back to characters');
  }
}

/* One glyph, as an element. Empty where the house has no such glyph, so a
 * caller can fall back to its own text. */
function glyph(name, className) {
  if (!name || !document.getElementById('gl-' + name)) return null;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'gl' + (className ? ' ' + className : ''));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#gl-' + name);
  svg.append(use);
  return svg;
}

function drawStatus(status) {
  const host = $('status');
  host.hidden = !status.text;
  if (!status.text) return;
  host.dataset.tone = status.tone;
  host.innerHTML = '';
  // Binnacle: never colour alone — the glyph carries the same meaning.
  const mark = glyph(TONE_GLYPHS[status.tone]);
  host.append(mark || el('span', 'glyph', TONE_CHARS[status.tone] || '·'),
              document.createTextNode(status.text));
  // The arrow into the remedy is the house's own, for the same reason the tone
  // mark is: a character picked out of whatever font arrived is a shape no
  // other Binnacle project can share.
  if (status.fix) {
    const fix = el('span', 'fix');
    const lead = glyph('forward', 'fix-mark');
    fix.append(lead || el('span', 'glyph', FORWARD_CHAR),
               document.createTextNode(status.fix));
    host.append(fix);
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/* ---- the preview --------------------------------------------------------- */
/* Cabinet oblique: the front face is true and depth recedes up and to the
   right at 45 degrees, half scale — the idiom cabinet drawings have always
   used, and the angle that shows shelves once the fronts are hidden. */

const RECEDE = Math.cos(Math.PI / 4) * 0.5;

/* The faces of a box and its corners arrive **on the frame**. They used to be
 * a table here and another in the desktop renderer, and this copy filtered
 * itself once at load against the view the page opens in — so after an orbit
 * every box was still drawn with its front, top and right faces, which reads
 * as a board floating loose beside the carcass and was reported three times as
 * one. Which faces the eye can see is a fact about a box and a camera, and it
 * is decided in the view layer where both front ends read the same answer. */
function solid() {
  const given = (screen && screen.solid) || {};
  return {
    corners: given.corners && given.corners.length ? given.corners : CORNERS_FALLBACK,
    faces: given.faces || [],
  };
}

/* Only for a frame that has not arrived yet. */
const CORNERS_FALLBACK = [
  [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
  [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
];

/* Meaning to colour, read from the tokens the page already loaded rather than
 * written out again here. A canvas cannot use a CSS variable directly, so it
 * asks for the computed value once and remembers it — which also means a
 * changed token reaches the drawing without anybody editing this file.
 *
 * `held` and `front` are the two the house has no name for: a lit panel in a
 * projection is not a surface the token set describes, and inventing house
 * tokens for them would be worse than owning them here. */
const PANEL_LIT = '#33465A';
const PANEL_FRONT = '#4A6076';
let TONE = null;

function tones() {
  if (TONE) return TONE;
  const has = getComputedStyle(document.documentElement);
  const token = (name, fallback) =>
    (has.getPropertyValue(name) || '').trim() || fallback;
  TONE = {
    now: token('--amber', '#E8A33D'),
    good: token('--cyan-dim', '#2E7E77'),
    line: token('--line', '#26333E'),
    held: PANEL_LIT,
    front: PANEL_FRONT,
  };
  return TONE;
}

/* The camera says which way we are facing; this turns that into pixels. Screen
 * y grows downward, which is a fact about canvases and not about the view — the
 * basis arrives maths-up and is flipped here. */
function basis() {
  const cam = (screen && screen.camera) || { kind: 'oblique' };
  if (cam.kind === 'oblique') {
    return [[1, 0, -RECEDE], [0, 1, -RECEDE], [RECEDE, RECEDE, 1]];
  }
  const a = (cam.yaw || 0) * Math.PI / 180, b = (cam.pitch || 0) * Math.PI / 180;
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
  return [[ca, 0, -sa], [-sa * sb, cb, -ca * sb], [sa * cb, sb, ca * cb]];
}

/* The basis for this frame. Recomputed per *point* before — sixteen times a
 * box, four trig calls each — and it cannot change while one frame is drawn. */
let frameBasis = null;

function project(x, y, z) {
  const [ex, ey] = frameBasis || basis();
  return [x * ex[0] + y * ex[1] + z * ex[2],
          -(x * ey[0] + y * ey[1] + z * ey[2])];
}

function shade(hex, factor) {
  const n = parseInt(hex.slice(1), 16);
  const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    .map((v) => Math.max(0, Math.min(255, Math.round(v * factor))));
  return `rgb(${rgb.join(',')})`;
}

function resizeScene() {
  const canvas = $('scene');
  const ratio = window.devicePixelRatio || 1;
  const box = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.round(box.width * ratio));
  const height = Math.max(1, Math.round(box.height * ratio));
  // Assigning width or height drops and reallocates the backing store, even
  // when the number is the same. This runs on every frame and on every hover
  // move, so it was doing that dozens of times a second to end up with the
  // canvas it already had.
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  paint(box.width, box.height, ratio);
}

function paint(width, height, ratio) {
  const canvas = $('scene');
  const ctx = canvas.getContext('2d');
  frameBasis = basis();          // one camera for the whole frame
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  hits = [];

  const boxes = (screen ? screen.scene : []).map((box) => ({
    box,
    lo: box.lo.map((v) => v / 1e6),
    hi: box.hi.map((v) => v / 1e6),
  }));
  if (!boxes.length) return;

  const points = [];
  for (const { lo, hi } of boxes) {
    for (const x of [lo[0], hi[0]]) {
      for (const y of [lo[1], hi[1]]) {
        for (const z of [lo[2], hi[2]]) points.push(project(x, y, z));
      }
    }
  }
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const margin = 26;
  const cam = (screen && screen.camera) || { zoom: 1, pan: [0, 0] };
  const fit = Math.min((width - 2 * margin) / Math.max(maxX - minX, 1e-6),
                       (height - 2 * margin) / Math.max(maxY - minY, 1e-6));
  const scale = fit * (cam.zoom || 1);
  const pan = cam.pan || [0, 0];
  const offX = (width - (maxX - minX) * scale) / 2 - minX * scale + pan[0] * width;
  const offY = (height - (maxY - minY) * scale) / 2 - minY * scale - pan[1] * height;
  const at = (x, y, z) => {
    const [sx, sy] = project(x, y, z);
    return [sx * scale + offX, sy * scale + offY];
  };
  view = { scale, offX, offY };

  // Already farthest-first: the order arrived with the frame, because which
  // panel covers which is a fact about the model, not about a canvas.

  const mark = screen && screen.opening;

  const shape = solid();
  const paint = tones();
  for (const { box, lo, hi } of boxes) {
    const corners = shape.corners.map(([cx, cy, cz]) =>
      at(cx ? hi[0] : lo[0], cy ? hi[1] : lo[1], cz ? hi[2] : lo[2]));
    hits.push([box, corners]);

    const base = box.tone === 'now' ? paint.now
      : box.tone === 'good' ? paint.good
      : box.is_front ? paint.front : paint.held;

    // hover is its own state: brighter than held, quieter than the selection
    const under = hovering === box.id && !box.selected;
    ctx.lineWidth = box.selected ? 2 : (under ? 1.4 : 0.8);
    ctx.strokeStyle = box.selected ? paint.now : (under ? paint.good : paint.line);
    for (const [indices, lighting] of shape.faces) {
      ctx.fillStyle = shade(base, lighting * (under ? 1.25 : 1));
      ctx.beginPath();
      indices.forEach((i, k) => {
        const [x, y] = corners[i];
        if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }

  ctx.font = '11px ui-monospace, monospace';
  ctx.fillStyle = '#7E8F9F';
  ctx.fillText((cam.name || 'Turned')
    + (cam.zoom && cam.zoom !== 1 ? '  ·  ' + Math.round(cam.zoom * 100) + '%' : ''),
    12, height - 10);

  // The selected opening, over the solids rather than among them: it is a
  // space, not a panel, so it takes no part in the depth ordering. Washed
  // rather than filled, because the point is where it is — not to hide what
  // is inside it.
  if (mark) {
    const lo = mark.lo.map((v) => v / 1e6);
    const hi = mark.hi.map((v) => v / 1e6);
    const corners = shape.corners.map(([cx, cy, cz]) =>
      at(cx ? hi[0] : lo[0], cy ? hi[1] : lo[1], cz ? hi[2] : lo[2]));
    ctx.save();
    ctx.fillStyle = 'rgba(232,163,61,.18)';
    ctx.strokeStyle = 'rgba(232,163,61,.82)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([6, 4]);
    for (const [indices] of shape.faces) {
      ctx.beginPath();
      indices.forEach((i, k) => {
        const [x, y] = corners[i];
        if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }
}

/* The pointer with this canvas's own zoom and pan taken off — which is all a
 * renderer knows. Turning that into cabinet coordinates needs the camera, and
 * the camera belongs to the view layer, which inverts it there for both front
 * ends. This page used to solve it here and answer [0, 0] in Left and Right,
 * where the two screen axes carry the same model axis: the drag snapped to the
 * origin instead of saying it could not tell. */
function onPlane(x, y, z) {
  return { x: (x - view.offX) / view.scale, y: -(y - view.offY) / view.scale, z };
}

/* The plane through the middle of this box. Which axis the pointer is read
 * along is the drag's own business, and the drag is in the view layer. */
function alongAxis(box, x, y) {
  return onPlane(x, y, (box.lo[2] + box.hi[2]) / 2e6);
}

function boxAt(x, y) {
  // nearest first, the reverse of the painting order
  const shape = solid();
  for (let i = hits.length - 1; i >= 0; i--) {
    const [box, corners] = hits[i];
    for (const [indices] of shape.faces) {
      if (inside(x, y, indices.map((k) => corners[k]))) return box;
    }
  }
  return null;
}

function inside(x, y, polygon) {
  let hit = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i], [xj, yj] = polygon[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

/* ---- menus, built from what the view layer describes ---------------------- */

function openMenu(event, described) {
  const items = toJs(described);
  const host = $('menu');
  host.innerHTML = '';
  host.hidden = false;
  build(host, items);
  const width = host.offsetWidth, height = host.offsetHeight;
  host.style.left = Math.min(event.clientX, window.innerWidth - width - 8) + 'px';
  host.style.top = Math.min(event.clientY, window.innerHeight - height - 8) + 'px';
}

function build(host, items) {
  for (const item of items) {
    if (item.kind === 'separator') { host.append(el('div', 'sep')); continue; }
    if (item.kind === 'heading') { host.append(el('div', 'row heading', item.label)); continue; }

    const row = el('div', 'row ' + (usable(item) ? 'item' : 'disabled'));
    row.dataset.label = item.label;      // so a check can name a row exactly
    // What this does goes on the RAIL, not on the row: a command's name is the
    // whole of what the row says, and a tooltip over the work covers the thing
    // being worked on. The rail is where a person can read it or ignore it.
    wireRail(row, item);
    const tick = el('span', 'tick');
    showTick(tick, item.checked);
    row.append(tick);
    /* The same mark the bar carries. A bar of marks is learnable only if a
     * person meets the mark beside the name somewhere, and the menu is where
     * they are already looking. */
    const mark = item.glyph ? glyph(item.glyph, 'row-mark') : null;
    if (mark) row.append(mark);
    row.append(el('span', '', item.label));
    // What presses it, at the end of its own row: a shortcut nobody can find
    // is a shortcut nobody uses, and this is where a person looks for one.
    if (item.keys && item.keys.length) row.append(el('span', 'chord', item.keys[0]));
    // a control greyed with no reason leaves the user guessing
    if (item.why && !item.enabled) row.title = item.why;
    // not a refusal: a warning that the command does more than the label says

    if (item.kind === 'submenu') {
      // The submenu lives *inside* its row, so it can fly out on hover. Listed
      // inline it was honest and unusable: "add several" alone put twenty rows
      // in the menu and pushed the top of it off the screen.
      row.append(el('span', 'arrow', '›'));
      const sub = el('div', 'sub');
      build(sub, item.items);
      row.append(sub);
      // Kept on screen when it opens: a menu near the right edge flies out to
      // the left instead, and a long one slides up rather than off the bottom.
      row.addEventListener('mouseenter', () => {
        sub.classList.remove('flip');
        sub.style.top = '';
        const box = sub.getBoundingClientRect();
        if (box.right > window.innerWidth - 8) sub.classList.add('flip');
        const over = sub.getBoundingClientRect().bottom - (window.innerHeight - 8);
        if (over > 0) sub.style.top = (-5 - over) + 'px';
      });
      host.append(row);
      continue;
    }
    if (item.enabled && item.action) {
      row.onclick = (event) => {
        event.stopPropagation();
        closeMenu();
        closeMenubar();
        run(item.action, item.ask);
      };
    }
    host.append(row);
  }
}

/* Do it — or put the one question it needs first. The question is the view
 * layer's ("how many shelves?"); what asking looks like is the page's. A
 * cancel does nothing at all, which is the only thing a person expects from a
 * prompt they backed out of. */
function run(action, ask) {
  if (!ask) { send(action); return; }
  const said = window.prompt(ask.label, String(ask.default != null ? ask.default : 1));
  if (said === null) return;
  let got = parseInt(said, 10);
  if (!isFinite(got)) return;
  if (ask.least != null) got = Math.max(ask.least, got);
  if (ask.most != null) got = Math.min(ask.most, got);
  let value = got;
  if (ask.field && action.value && typeof action.value === 'object') {
    value = Object.assign({}, action.value);
    value[ask.field] = got;
  }
  send(Object.assign({}, action, { value: value }));
}

function closeMenu() { $('menu').hidden = true; sayOnRail(''); }

/* The rail says what the pointer is over (UI spec §19).
 *
 * One line, at the foot of the window, for the row or the mark under the
 * pointer. Not on the row, which says its name and nothing else, and not in a
 * tooltip over the work. It is the difference between a menu you learn and a
 * menu you guess at — and it costs nothing to ignore, which is why it can
 * afford to be there at all. */
let railHeld = '';

function sayOnRail(text) {
  const cell = $('rail-about');
  if (!cell) return;
  railHeld = text || '';
  cell.textContent = railHeld;
}

function wireRail(node, item) {
  const said = item.about || (!item.enabled && item.why) || '';
  if (!said) return;
  node.addEventListener('pointerenter', () => sayOnRail(said));
  node.addEventListener('pointerleave', () => {
    if (railHeld === said) sayOnRail('');
  });
}

/* What a field sends when somebody types in it. Usually the text is the value;
 * a field whose action already carries a dict carries context with it — which
 * named number this row is — so the text joins it rather than replacing it. */
function typed(field, value) {
  const held = field.action && field.action.value;
  if (held && typeof held === 'object' && !Array.isArray(held)) {
    return Object.assign({}, held, { text: value });
  }
  return value;
}

/* Every field carried a word beside its label saying where its number came
 * from — worked out, set here. It is gone, and the rule that replaced it is
 * shorter: if you can edit it, it is yours. A value the program arrived at is
 * not on loan; typing over one is how this program is used, and captioning
 * that a thousand times over is the interface talking about itself.
 *
 * What still has to be visible is the way back, and the value says it without
 * help: a field that can follow something else offers "As the cabinet" as a
 * choice, so a mount reading that is following, one reading "Overlay" was
 * stated here, and picking the first again is the way back — in the same
 * control that left. Say it in a word only where the value cannot say it
 * itself, which here is the settings window and nowhere else. */

function fieldLabel(field) {
  const label = el('label', '', field.label);
  if (field.nudge) {
    label.classList.add('scrub');
    label.title = (label.title ? label.title + '  ·  ' : '')
      + 'Drag to nudge, a step at a time';
    wireScrub(label, field);
  }
  return label;
}

/* A heading that shuts, with the same chevron the tree folds with — folding is
 * folding wherever it happens. A shut group sends none of its fields, so there
 * is nothing here to hide: the page draws what it was given. */
function groupRow(field) {
  const row = el('div', 'field group');
  const button = el('button', 'fold');
  button.type = 'button';
  const mark = glyph(field.value === 'open' ? 'chevron-down' : 'chevron-left');
  if (mark) button.append(mark);
  button.append(el('span', '', field.label.toUpperCase()));
  button.addEventListener('click', () => send(field.action));
  row.append(button);
  return row;
}

/* Dragging a label nudges the value beside it: a dimension is usually nearly
 * right, and a person wants a sixteenth more rather than to retype a number
 * they cannot quite remember. The step is the shop's own, so a scrub cannot
 * land where the panel would round it. */
const SCRUB_REACH = 6;                 // pixels per step

function wireScrub(label, field) {
  label.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    label.setPointerCapture(event.pointerId);
    const from = event.clientX;
    let sent = 0;
    const move = (moved) => {
      const steps = Math.trunc((moved.clientX - from) / SCRUB_REACH);
      if (steps === sent) return;
      const action = field.action || {};
      send({ name: 'nudge', zone: action.zone ?? null, index: action.index ?? null,
             value: { field: field.name, by: steps - sent } });
      sent = steps;
    };
    const stop = () => {
      label.removeEventListener('pointermove', move);
      label.removeEventListener('pointerup', stop);
      label.removeEventListener('pointercancel', stop);
    };
    label.addEventListener('pointermove', move);
    label.addEventListener('pointerup', stop);
    label.addEventListener('pointercancel', stop);
  });
}

/* ---- what this browser remembers -------------------------------------------
 * A page has one drawer to keep things in, and it is this browser's alone: it
 * never leaves the machine, and it is not a save. Two things go in it — where
 * the panes were left, and a copy of work that has not been downloaded — and
 * every read is guarded, because a browser with storage turned off must give a
 * page that works rather than a page that does not start.
 */
const KEPT = 'joiner.v1';

function remember(key, value) {
  try {
    const all = JSON.parse(localStorage.getItem(KEPT) || '{}');
    all[key] = value;
    localStorage.setItem(KEPT, JSON.stringify(all));
  } catch (error) { /* a page that cannot remember still works */ }
}

function remembered(key) {
  try {
    return JSON.parse(localStorage.getItem(KEPT) || '{}')[key];
  } catch (error) { return undefined; }
}

function forget(key) {
  try {
    const all = JSON.parse(localStorage.getItem(KEPT) || '{}');
    delete all[key];
    localStorage.setItem(KEPT, JSON.stringify(all));
  } catch (error) { /* nothing to do about it */ }
}

/* A copy of unsaved work, kept while there is any. Not a save — the page still
 * downloads when you ask it to — and taken back the moment you do. */
let draftDue = null;

/* What the settings window changed, kept in this browser and handed to the
 * document at boot. The shipped defaults are the house's and are never
 * written; this is the page's equivalent of a shop's own file. */
function keepSettings() {
  if (!screen) return;
  const mine = toJs(session.overrides());
  remember('settings', mine);
}

function keepDraft() {
  if (!screen || !screen.dirty) { forget('draft'); return; }
  clearTimeout(draftDue);
  // Written a moment after the last edit rather than on every one: a drag
  // produces a frame per pointer move, and serialising the project each time
  // is work nobody asked for.
  draftDue = setTimeout(() => {
    remember('draft', { name: screen.name || '', project: session.project_json() });
  }, 400);
}

function offerDraft() {
  const draft = remembered('draft');
  if (!draft || !draft.project) return;
  if (!window.confirm('This browser has cabinet work that was never downloaded.'
                      + '\n\nOpen it back up?')) { forget('draft'); return; }
  draw(toJs(session.open_json(draft.project)));
  // Deliberately unsaved: it has never been downloaded, which is the one thing
  // it is being recovered from.
  draw(toJs(session.unsaved(draft.name || '')));
}

/* ---- resizable panes ------------------------------------------------------
 * Each handle drives one CSS variable on the grid, so the layout stays a
 * layout: the rule says where the panes are, the drag only says how big. A
 * floor on both sides, because a pane dragged to nothing is a pane a person
 * then has to work out how to get back.
 */
const GUTTERS = {
  'col-left': { axis: 'x', anchor: 'start', min: 150 },
  'col-right': { axis: 'x', anchor: 'end', min: 240 },
  'row-left': { axis: 'y', anchor: 'start', min: 90 },
  'row-mid': { axis: 'y', anchor: 'start', min: 120 },
};
const KEEP = 140;                      // room the far side must keep

function wireGutters() {
  const grid = $('grid');
  for (const handle of document.querySelectorAll('.gutter')) {
    const spec = GUTTERS[handle.dataset.drag];
    if (!spec) continue;

    const moveTo = (event) => {
      // measured against whatever the handle divides — the grid for a column,
      // one column's own stack for a row
      const box = handle.parentElement.getBoundingClientRect();
      const span = spec.axis === 'x' ? box.width : box.height;
      const reach = spec.axis === 'x'
        ? (spec.anchor === 'end' ? box.right - event.clientX : event.clientX - box.left)
        : event.clientY - box.top;
      const ceiling = Math.max(spec.min, span - KEEP);
      const size = Math.min(Math.max(reach, spec.min), ceiling);
      grid.style.setProperty('--' + handle.dataset.drag, Math.round(size) + 'px');
      remember('panes', paneSizes());
      resizeScene();                   // the canvas is sized in pixels, not by CSS
    };

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;      // a pane is resized by the left button
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      handle.dataset.dragging = '1';
      const stop = () => {
        handle.removeAttribute('data-dragging');
        handle.removeEventListener('pointermove', moveTo);
        handle.removeEventListener('pointerup', stop);
        handle.removeEventListener('pointercancel', stop);
      };
      handle.addEventListener('pointermove', moveTo);
      handle.addEventListener('pointerup', stop);
      handle.addEventListener('pointercancel', stop);
    });

    // Double-click puts it back where it started, which is the way out of a
    // layout someone has dragged into a corner.
    handle.addEventListener('dblclick', () => {
      grid.style.removeProperty('--' + handle.dataset.drag);
      remember('panes', paneSizes());
      resizeScene();
    });
  }
  restorePanes();
}

/* Where the panes are now, and where they were left. A layout somebody dragged
 * into shape is theirs; opening the same way every morning is not a feature. */
function paneSizes() {
  const grid = $('grid'), out = {};
  for (const name of Object.keys(GUTTERS)) {
    const size = grid.style.getPropertyValue('--' + name);
    if (size) out[name] = size;
  }
  return out;
}

function restorePanes() {
  const sizes = remembered('panes') || {};
  const grid = $('grid');
  for (const [name, size] of Object.entries(sizes)) {
    if (name in GUTTERS) grid.style.setProperty('--' + name, size);
  }
  resizeScene();
}

/* ---- events -------------------------------------------------------------- */

function wire() {
  wireGutters();
  wireFilters();

  const canvas = $('scene');
  canvas.addEventListener('click', (event) => {
    if (dragging) return;            // the drag already said what it meant
    const box = boxAt(...local(canvas, event));
    send({ name: 'select_part', value: box ? box.id : null });
  });

  // Dragging a division moves the division — the cause, never the panel. The
  // page says where the pointer is; the document decides where that lands,
  // what it snaps to, and that the whole drag is one step to undo.
  canvas.addEventListener('pointerdown', (event) => {
    // Left button only. The middle and right buttons already mean pan and
    // orbit here, and a right-press over a division was taking hold of it and
    // turning the cabinet at the same time.
    if (event.button !== 0) return;
    const box = boxAt(...local(canvas, event));
    if (!box) return;
    const moves = box.division !== null && box.division !== undefined;
    if (!moves && !box.resizes) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    dragging = { box, moved: false };
    // A carcass face drags the cabinet itself: the side is the width, the top
    // and bottom the height. Same gesture, same snapping, same one undo step.
    if (moves) {
      send({ name: 'select_part', value: box.id });
      send({ name: 'start_drag', zone: box.zone, index: box.division });
    } else {
      send({ name: 'start_drag',
             value: { resize: box.resizes, from: box.resize_from || '' } });
    }
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    dragging.moved = true;
    send({ name: 'drag_division', value: alongAxis(dragging.box, ...local(canvas, event)) });
  });
  const endDrag = (commit) => {
    if (!dragging) return;
    dragging = null;
    send({ name: commit ? 'drop_division' : 'cancel_drag' });
  };
  canvas.addEventListener('pointerup', () => endDrag(true));
  canvas.addEventListener('pointercancel', () => endDrag(false));

  // The wheel zooms, the middle button slides, the right button turns: the
  // bindings every 3D tool uses, so a hand that has used one knows this one.
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    send({ name: 'zoom_view', value: { notches: -event.deltaY / 100 } });
  }, { passive: false });
  canvas.addEventListener('dblclick', () => send({ name: 'fit_view' }));
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 1 && event.button !== 2) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    navigating = { kind: event.button === 1 ? 'pan' : 'orbit', x: event.clientX, y: event.clientY };
    turned = false;
  });
  canvas.addEventListener('contextmenu', (event) => {
    // the right button turns the view; the menu is on the tree and the parts
    if (navigating) event.preventDefault();
  });
  window.addEventListener('pointermove', (event) => {
    if (!navigating) return;
    const dx = event.clientX - navigating.x, dy = event.clientY - navigating.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) turned = true;
    navigating.x = event.clientX; navigating.y = event.clientY;
    if (navigating.kind === 'orbit') {
      // Pixels. How far that turns the cabinet, and which way, is the
      // camera's to say — both were written here *and* in the desktop view,
      // and the sign had to be flipped in two files to make one change.
      send({ name: 'orbit', value: { dx, dy } });
    } else {
      const box = canvas.getBoundingClientRect();
      send({ name: 'pan_view', value: { x: dx / box.width, y: -dy / box.height } });
    }
  });
  window.addEventListener('pointerup', () => { navigating = null; });

  // hover: say what is under the pointer before it is clicked
  canvas.addEventListener('pointermove', (event) => {
    if (dragging || navigating) return;
    const box = boxAt(...local(canvas, event));
    const name = box ? box.id : null;
    if (name !== hovering) {
      hovering = name;
      canvas.title = name || '';
      canvas.style.cursor = box ? 'pointer' : 'default';
      resizeScene();
    }
  });
  canvas.addEventListener('pointerleave', () => {
    if (hovering) { hovering = null; resizeScene(); }
  });
  canvas.addEventListener('pointermove', (event) => {
    lastPointer = [event.clientX, event.clientY];
  });
  canvas.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    // A press that turned the cabinet is a drag, and a drag is not a request
    // for a menu — but the menu is raised on the release either way.
    if (turned) { turned = false; return; }
    const box = boxAt(...local(canvas, event));
    // Missing is the commonest thing a pointer does. A click that missed used
    // to raise nothing at all, which teaches a person that the right button is
    // unreliable rather than that they missed.
    if (!box) { openMenu(event, session.menu('nothing')); return; }
    send({ name: 'select_part', value: box.id });
    openMenu(event, session.menu('part', null, null, box.id));
  });

  window.__pick = boxAt;      // for web/check.py to aim with
  window.addEventListener('resize', resizeScene);
  // Leaving with work in the page. The browser will not take our words for it
  // — every one shows its own sentence — but it will ask, which is the part
  // that matters.
  window.addEventListener('beforeunload', (event) => {
    if (!screen || !screen.dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });
  window.addEventListener('click', (event) => {
    if (!$('menu').contains(event.target)) closeMenu();
    if (!event.target.closest('#menubar')) closeMenubar();
  });
  window.addEventListener('keydown', (event) => {
    // A number typed while dragging is a position, entered exactly: dragging
    // is for finding a place, typing is for knowing one.
    if (dragging && /^[0-9./]$/.test(event.key)) {
      const box = dragging.box;
      endDrag(false);
      typePosition(box, event.key);
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && dragging) { endDrag(false); return; }
    if (event.key === 'Escape') { closeMenu(); closeMenubar(); }
    // Everything else the keyboard does is a command, and the frame says which
    // key is which. This page used to keep its own list — the number row, F,
    // Delete, undo and redo — and so did the desktop preview, and the menus
    // that offer those commands mentioned no keys at all.
    if (typingSomewhere() || dragging) return;
    const bound = keyFor(event);
    if (bound) { event.preventDefault(); send(bound); }
  });
}

/* How this key press is written down, in the registry's spelling: modifiers in
 * a fixed order, then the key. One spelling for the table and for the event. */
function chordOf(event) {
  const parts = [];
  if (event.ctrlKey || event.metaKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  let key = event.key;
  if (key === 'Del') key = 'Delete';
  if (key.length === 1) key = key.toUpperCase();
  parts.push(key);
  return parts.join('+');
}

/* What this key sends, out of the table the frame carried. */
function keyFor(event) {
  const chord = chordOf(event);
  for (const [bound, action] of (screen && screen.keys) || []) {
    if (bound === chord) return action;
  }
  return null;
}

/* An exact position, typed where the drag was. Ends in the same action the
 * inspector's field sends, so there is one answer to where a division is. */
function typePosition(box, seed) {
  const entry = el('input', 'typed');
  entry.type = 'text';
  entry.value = seed;
  entry.style.left = (lastPointer[0] + 10) + 'px';
  entry.style.top = (lastPointer[1] + 10) + 'px';
  let closed = false;
  const done = (commit) => {
    // Flagged rather than tested for connection: removing a focused element
    // fires blur while it is still in the document, so the handler ran again
    // and tried to remove it twice.
    if (closed) return;
    closed = true;
    const typed = entry.value;
    entry.remove();
    if (commit && typed) {
      send({ name: 'set_position', zone: box.zone, index: box.division, value: typed });
    }
  };
  entry.onkeydown = (event) => {
    event.stopPropagation();
    if (event.key === 'Enter') done(true);
    else if (event.key === 'Escape') done(false);
  };
  entry.onblur = () => done(true);
  document.body.append(entry);
  entry.focus();
  entry.setSelectionRange(seed.length, seed.length);
}

function typingSomewhere() {
  return /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
}

function local(canvas, event) {
  const box = canvas.getBoundingClientRect();
  return [event.clientX - box.left, event.clientY - box.top];
}

boot().catch((error) => {
  $('boot-note').textContent = 'failed: ' + error.message;
  $('boot-note').style.color = '#E06C5A';
  console.error(error);
});
