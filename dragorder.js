// Dragging a row of a list to a new place, with a finger, a glove or a mouse.
//
// Jonah (31 Dec 2026): "make it so crew can drag and rearrange route in
// snow." The storm's list (storm.js) and the Snow tab's route (snowroute.js)
// both use it; the ▲ ▼ buttons stay beside it for whoever would rather tap.
//
//   <div data-drag-list="name">
//     <div data-drag-row="id"> <span data-drag-grip>⠿</span> ... </div>
//
// Only the grip starts a drag, so the page still scrolls under a thumb
// anywhere else. The list is redrawn from scratch by its own screen, so
// nothing is attached to the rows: one listener on the page finds the list.
// While a row is held that screen must not redraw (YDDragOrder.active).
// A row with no data-drag-row (a stop already started) can be passed but
// never held.

(function () {
  'use strict';

  const lists = {};           // name -> { drop(ids), cancel() }
  let held = null;            // { name, list, row, id, startY, grabY, y, before }
  let frame = 0;

  const rowsOf = list => Array.from(list.querySelectorAll('[data-drag-row]')).filter(r => r.closest('[data-drag-list]') === list);
  const idsOf = list => rowsOf(list).map(r => r.getAttribute('data-drag-row'));

  function follow() {
    if (!held) return;
    const row = held.row;
    row.style.transform = '';
    const top = row.getBoundingClientRect().top;
    row.style.transform = 'translateY(' + (held.y - held.grabY - top) + 'px)';
  }

  // Past the middle of the next row that can move (or the one before): that
  // one goes to the other side of the held one. The held row itself is never
  // taken out of the page -- a phone stops sending the finger's moves to a
  // row that has been.
  function place() {
    const rows = rowsOf(held.list), i = rows.indexOf(held.row);
    const mid = held.y - held.grabY + held.row.offsetHeight / 2;
    const next = rows[i + 1], prev = rows[i - 1];
    const middle = r => { const b = r.getBoundingClientRect(); return b.top + b.height / 2; };
    if (next && mid > middle(next)) { held.row.before(next); return true; }
    if (prev && mid < middle(prev)) { held.row.after(prev); return true; }
    return false;
  }
  function settle() {
    let n = 0;
    while (held && n++ < 60 && place()) { /* a fast finger can pass several */ }
    follow();
  }

  // Held near the top or the foot of the screen, the page scrolls: a route
  // is longer than a phone.
  function tick() {
    frame = 0;
    if (!held) return;
    const edge = 110, h = window.innerHeight;
    const by = held.y < edge ? -Math.ceil((edge - held.y) / 8) : held.y > h - edge ? Math.ceil((held.y - (h - edge)) / 8) : 0;
    if (by) {
      window.scrollBy({ top: by, left: 0, behavior: 'instant' });
      settle();
    }
    frame = requestAnimationFrame(tick);
  }

  function end(ok) {
    if (!held) return;
    const h = held;
    held = null;
    cancelAnimationFrame(frame); frame = 0;
    h.row.style.transform = '';
    h.row.classList.remove('drag-held');
    document.documentElement.classList.remove('dragging-row');
    const on = lists[h.name];
    if (!on) return;
    // Redrawn off the page meanwhile (signed out, storm closed), let go where
    // it was, or taken away by the phone: nothing moves.
    const ids = h.list.isConnected ? idsOf(h.list) : h.before;
    if (ok && ids.join() !== h.before.join()) on.drop(ids);
    else on.cancel();
  }

  document.addEventListener('pointerdown', e => {
    const grip = e.target && e.target.closest ? e.target.closest('[data-drag-grip]') : null;
    if (!grip || held || (e.button != null && e.button > 0) || e.isPrimary === false) return;
    const row = grip.closest('[data-drag-row]'), list = row && row.closest('[data-drag-list]');
    if (!list || !lists[list.getAttribute('data-drag-list')]) return;
    e.preventDefault();
    held = { name: list.getAttribute('data-drag-list'), list: list, row: row, pointer: e.pointerId,
             grabY: e.clientY - row.getBoundingClientRect().top, y: e.clientY, before: idsOf(list) };
    row.classList.add('drag-held');
    document.documentElement.classList.add('dragging-row');
    frame = requestAnimationFrame(tick);
  });
  // On the page, not the grip: a row moved in the page loses its capture.
  document.addEventListener('pointermove', e => {
    if (!held || e.pointerId !== held.pointer) return;
    held.y = e.clientY;
    settle();
  });
  document.addEventListener('pointerup', e => { if (held && e.pointerId === held.pointer) end(true); });
  document.addEventListener('pointercancel', e => { if (held && e.pointerId === held.pointer) end(false); });
  document.addEventListener('keydown', e => { if (held && e.key === 'Escape') { e.stopPropagation(); end(false); } }, true);
  window.addEventListener('blur', () => end(false));
  // A finger moved in the page mid-touch: Safari scrolls unless the touch
  // itself is refused.
  document.addEventListener('touchmove', e => { if (held && e.cancelable) e.preventDefault(); }, { passive: false });

  window.YDDragOrder = {
    on: (name, drop, cancel) => { lists[name] = { drop: drop, cancel: cancel || (() => {}) }; },
    active: name => !!held && (!name || held.name === name),
  };
})();
