// Up next: a shared play queue, continuous listening, quick Reader drawer, and "this continues that" offers.
//
// The queue itself is server-side (/api/queue), so it follows the listener across devices.
// Autoplay is the switch on the Up next page and inside the Reader Queue drawer; when a document
// finishes we count down 5 s (cancellable) and open the next item, or offer the next part of the same series.
export default function init(host) {
  const { h, icon, toast, cover, makeSheet, openSheet } = host.ui;

  const api = host.api;
  const COUNTDOWN = 5;
  let sleepAt = 0;
  let queueCount = 0;
  let drawerSheet = null;

  function openQueued(item) {
    if (!item || !item.doc) return;
    if (item.kind === 'audiobook') location.hash = `#/x/listen/${host.enc(item.doc)}`;
    else host.store.go(item.doc);
  }

  function paintTrayChip(btn) {
    const b = btn || document.querySelector('[data-feat="queue-drawer"]');
    if (!b) return;
    const label = queueCount > 0 ? `Queue · ${queueCount}` : 'Queue';
    const sp = b.querySelector('span');
    if (sp) sp.textContent = label;
    const title = queueCount > 0 ? `Up next (${queueCount})` : 'Up next queue';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.dataset.count = String(queueCount);
  }

  async function syncCount() {
    try {
      const q = await api.get('/api/queue');
      queueCount = Number(q && q.count) || 0;
      paintTrayChip();
    } catch { /* ignore while offline */ }
  }

  // ---------------------------------------------------------------- actions

  async function enqueue(doc, position, quiet = false) {
    try {
      const r = await api.post('/api/queue', { doc: doc.id, position });
      if (r && typeof r.count === 'number') {
        queueCount = r.count;
        paintTrayChip();
      } else {
        syncCount();
      }
      if (!quiet) toast(position === 'next' ? 'Playing next' : 'Added to Up next');
      if (drawerSheet && drawerSheet.el.open) renderDrawer();
    } catch (e) {
      toast(e.message || 'Could not add that to the queue.');
    }
  }

  host.add('libraryDocActions', {
    id: 'queue', label: 'Play next', sub: 'Right after the current item', icon: 'next', order: 20,
    when: ({ doc }) => !!doc, run: ({ doc }) => enqueue(doc, 'next'),
  });
  host.add('libraryDocActions', {
    id: 'queue-end', label: 'Add to queue', sub: 'At the end of Up next', icon: 'list', order: 21,
    when: ({ doc }) => !!doc, run: ({ doc }) => enqueue(doc, 'end'),
  });
  host.add('docActions', {
    id: 'queue', label: 'Add to queue', sub: 'Keep listening after this', icon: 'list', order: 20,
    when: ({ doc }) => !!doc, run: ({ doc }) => enqueue(doc, 'end'),
  });

  // ---------------------------------------------------------------- shared queue operations

  async function moveItem(i, delta, refresh) {
    const q = await api.get('/api/queue');
    const docs = (q.items || []).map((it) => it.doc);
    const j = i + delta;
    if (j < 0 || j >= docs.length) return;
    [docs[i], docs[j]] = [docs[j], docs[i]];
    try { await api.put('/api/queue', { docs }); } catch (e) { toast(e.message); }
    await refresh();
  }

  async function removeItem(docId, refresh) {
    try {
      const r = await api.del(`/api/queue/${encodeURIComponent(docId)}`);
      if (r && typeof r.count === 'number') {
        queueCount = r.count;
        paintTrayChip();
      }
    } catch (err) { toast(err.message); }
    await refresh();
  }

  // ---------------------------------------------------------------- the page

  const page = { box: null };

  function rowFor(item, i, total, refresh) {
    const go = () => openQueued(item);
    const up = h('button', { class: 'key queue__move', type: 'button', 'aria-label': `Move ${item.title} up`, title: 'Move up', disabled: i === 0, onclick: (e) => { e.stopPropagation(); moveItem(i, -1, refresh); } }, h('span', { text: 'Up' }));
    const down = h('button', { class: 'key queue__move', type: 'button', 'aria-label': `Move ${item.title} down`, title: 'Move down', disabled: i === total - 1, onclick: (e) => { e.stopPropagation(); moveItem(i, 1, refresh); } }, h('span', { text: 'Down' }));
    const del = h('button', { class: 'key key--icon slip__del', type: 'button', 'aria-label': `Remove ${item.title} from Up next`, onclick: (e) => {
      e.stopPropagation();
      removeItem(item.doc, refresh);
    } }, icon('x'));
    return h('li', { class: 'slip queue__row', dataset: { doc: item.doc } },
      h('button', { class: 'slip__btn', type: 'button', 'aria-label': `Open ${item.title}`, onclick: go }),
      cover(item),
      h('div', { class: 'slip__body' },
        h('p', { class: 'slip__title', text: item.title || 'Untitled' }),
        h('p', { class: 'slip__by' }, h('span', { text: i === 0 ? 'Next up' : (!item.minutes || item.minutes < 1 ? 'Under a minute' : `${Math.round(item.minutes)} min`) })),
        h('p', { class: 'slip__meta small muted', text: item.author || '' })),
      h('div', { class: 'slip__end queue__end' }, up, down, del));
  }

  async function renderPage(box) {
    page.box = box;
    let q;
    try { q = await api.get('/api/queue'); } catch (e) {
      box.replaceChildren(h('p', { class: 'import__err', text: e.message }));
      return;
    }
    queueCount = Number(q.count) || 0;
    paintTrayChip();
    const refresh = () => renderPage(box);
    const list = q.items.length
      ? h('ol', { class: 'stack queue__list' }, q.items.map((it, i) => rowFor(it, i, q.items.length, refresh)))
      : h('p', { class: 'small muted queue__empty', text: 'Nothing queued yet. Use “Play next” or “Add to queue” on any book.' });
    const auto = h('input', { class: 'switch', type: 'checkbox', id: 'queueAutoplay', checked: q.autoplay });
    auto.addEventListener('change', async () => {
      try { await api.put('/api/queue', { autoplay: auto.checked }); } catch (e) { toast(e.message); auto.checked = !auto.checked; }
    });
    const clear = h('button', { class: 'key', type: 'button', onclick: async () => {
      try { await api.del('/api/queue'); } catch (e) { toast(e.message); }
      await refresh();
    } }, icon('trash'), h('span', { text: 'Clear' }));
    box.replaceChildren(
      h('div', { class: 'queue__head' },
        h('div', {},
          h('h2', { class: 'h2', text: 'Up next' }),
          h('p', { class: 'small muted', text: q.count ? `${q.count} ${q.count === 1 ? 'item' : 'items'} waiting` : 'The queue is empty' })),
        q.items.length ? clear : null),
      h('label', { class: 'row queue__auto' },
        h('span', {}, 'Autoplay', h('span', { class: 'small muted', text: 'Start the next item when this one ends' })),
        auto),
      list);
  }

  host.add('views', {
    id: 'queue', title: 'Up next', nav: 'Up next', secondary: true,
    render: (box) => renderPage(box),
  });

  // ---------------------------------------------------------------- quick Reader drawer

  function drawerRowFor(item, i, total, refresh) {
    const play = () => {
      if (drawerSheet && drawerSheet.el.open) drawerSheet.el.close();
      openQueued(item);
    };
    const subParts = [i === 0 ? 'Next up' : (!item.minutes || item.minutes < 1 ? 'Under a min' : `${Math.round(item.minutes)} min`)];
    if (item.author) subParts.push(item.author);

    const up = h('button', {
      class: 'key queue__move queue-drawer__mv', type: 'button',
      'aria-label': `Move ${item.title} up`, title: 'Move up', disabled: i === 0,
      onclick: (e) => { e.stopPropagation(); moveItem(i, -1, refresh); },
    }, h('span', { text: '↑' }));
    const down = h('button', {
      class: 'key queue__move queue-drawer__mv', type: 'button',
      'aria-label': `Move ${item.title} down`, title: 'Move down', disabled: i === total - 1,
      onclick: (e) => { e.stopPropagation(); moveItem(i, 1, refresh); },
    }, h('span', { text: '↓' }));
    const del = h('button', {
      class: 'key key--icon queue-drawer__del', type: 'button',
      'aria-label': `Remove ${item.title} from Up next`, title: 'Remove',
      onclick: (e) => { e.stopPropagation(); removeItem(item.doc, refresh); },
    }, icon('x'));

    return h('li', { class: 'queue-drawer__row', dataset: { doc: item.doc } },
      h('button', { class: 'queue-drawer__open', type: 'button', 'aria-label': `Play ${item.title || 'Untitled'}`, onclick: play },
        cover(item, 'cover queue-drawer__cov'),
        h('span', { class: 'queue-drawer__txt' },
          h('span', { class: 'queue-drawer__t', text: item.title || 'Untitled' }),
          h('span', { class: 'small muted queue-drawer__m', text: subParts.join(' · ') }))),
      h('div', { class: 'queue-drawer__acts' }, up, down, del));
  }

  async function renderDrawer() {
    if (!drawerSheet) return;
    const body = drawerSheet.body;
    body.replaceChildren(h('div', { class: 'sheet-msg' }, h('span', { class: 'spin' }), 'Loading queue'));
    let q;
    try { q = await api.get('/api/queue'); } catch (e) {
      body.replaceChildren(h('p', { class: 'import__err small', text: e.message }));
      return;
    }
    queueCount = Number(q.count) || 0;
    paintTrayChip();
    if (drawerSheet.head) {
      drawerSheet.head.textContent = q.count ? `Up next · ${q.count}` : 'Up next';
    }

    const refresh = async () => {
      await renderDrawer();
      if (page.box && page.box.isConnected) renderPage(page.box).catch(() => {});
    };

    const parts = [];
    const curDoc = host.reader && host.reader.R && host.reader.R.doc;
    if (curDoc) {
      parts.push(h('div', { class: 'queue-drawer__now' },
        cover(curDoc, 'cover queue-drawer__cov'),
        h('div', { class: 'queue-drawer__txt' },
          h('span', { class: 'queue-drawer__kicker', text: 'Now playing' }),
          h('span', { class: 'queue-drawer__t', text: curDoc.title || 'Untitled' }),
          curDoc.author ? h('span', { class: 'small muted queue-drawer__m', text: curDoc.author }) : null)));
    }

    const auto = h('input', { class: 'switch', type: 'checkbox', checked: q.autoplay, 'aria-label': 'Autoplay next item' });
    auto.addEventListener('change', async () => {
      try { await api.put('/api/queue', { autoplay: auto.checked }); } catch (e) { toast(e.message); auto.checked = !auto.checked; }
    });
    const topBar = h('div', { class: 'queue-drawer__bar' },
      h('label', { class: 'row queue-drawer__auto' },
        h('span', {}, 'Autoplay', h('span', { class: 'small muted', text: 'Continue automatically' })),
        auto),
      q.items.length ? h('button', {
        class: 'key chip', type: 'button',
        onclick: async () => {
          try { await api.del('/api/queue'); } catch (e) { toast(e.message); }
          await refresh();
        },
      }, icon('trash'), h('span', { text: 'Clear' })) : null);
    parts.push(topBar);

    if (q.items.length) {
      parts.push(h('ol', { class: 'queue-drawer__list', 'aria-label': 'Up next items' },
        ...q.items.map((it, i) => drawerRowFor(it, i, q.items.length, refresh))));
    } else {
      parts.push(h('p', { class: 'small muted queue-drawer__empty', text: 'Nothing queued yet. Use “Play next” or “Add to queue” on any book in your library.' }));
    }

    parts.push(h('div', { class: 'queue-drawer__foot' },
      h('a', {
        class: 'key chip', href: '#/x/queue',
        onclick: () => { if (drawerSheet && drawerSheet.el.open) drawerSheet.el.close(); },
      }, icon('list'), h('span', { text: 'Open full Up next page' }))));

    body.replaceChildren(...parts);
  }

  function openQueueDrawer() {
    drawerSheet = makeSheet('queueDrawer', 'Up next');
    drawerSheet.el.classList.add('queue-drawer');
    openSheet(drawerSheet.el);
    renderDrawer().catch(() => {});
  }

  host.add('trayButtons', {
    id: 'queue-drawer', label: 'Queue', icon: 'list', order: 15,
    when: ({ doc }) => !!doc,
    paint: paintTrayChip,
    run: () => openQueueDrawer(),
  });

  window.LoreleiQueue = { openDrawer: openQueueDrawer };

  host.bus.addEventListener('opened', () => { syncCount(); });
  syncCount();

  // ---------------------------------------------------------------- continuous listening

  const waitOpened = (ms = 20000) => new Promise((resolve) => {
    let done = false;
    const on = () => { if (done) return; done = true; clearTimeout(timer); host.bus.removeEventListener('opened', on); resolve(true); };
    const timer = setTimeout(() => { if (done) return; done = true; host.bus.removeEventListener('opened', on); resolve(false); }, ms);
    host.bus.addEventListener('opened', on);
  });

  function countdown(label, onDone) {
    let left = COUNTDOWN;
    let done = false;
    let timer = 0;
    const stop = () => { done = true; clearInterval(timer); };
    const paint = () => {
      if (done) return;
      if (left <= 0) { stop(); onDone(); return; }
      toast(`${label} in ${left} s`, { action: 'Cancel', onAction: () => { stop(); toast('Stayed here'); }, ms: (left + 1) * 1000 });
      left -= 1;
    };
    paint();
    timer = setInterval(paint, 1000);
  }

  async function playNext(docId, kind) {
    try {
      if (kind === 'audiobook') {
        location.hash = `#/x/listen/${host.enc(docId)}`;
        return;
      }
      host.store.go(docId);
      const opened = await waitOpened();
      if (!opened) { toast('That item took too long to open.'); return; }
      setTimeout(() => {
        try { host.player.resume(); } catch { /* the reader still offers play */ }
        setTimeout(() => {
          if (host.player.state === 'paused') toast('Tap play to start the next item');
        }, 900);
      }, 120);
    } catch (e) {
      toast(e.message || 'Could not start the next item.');
    }
  }

  host.player.addEventListener('stopped', (e) => {
    if (e && e.detail && e.detail.reason === 'sleep') sleepAt = Date.now();
  });

  host.player.addEventListener('finished', async () => {
    if (Date.now() - sleepAt < 3000) return;                 // the sleep timer ended this
    const sleep = document.querySelector('.js-sleep');
    if (sleep && sleep.getAttribute('aria-pressed') === 'true' && sleep.dataset.mode === 'chapter') return; // end-of-chapter timer stops here
    let q;
    try { q = await api.get('/api/queue'); } catch { return; }
    if (!q.autoplay) return;
    if (q.count) {
      const head = q.items[0];
      const at = host.player.docId;
      countdown(`Playing ${head.title || 'the next item'}`, async () => {
        if (host.player.docId !== at) return;   // the listener moved on during the countdown
        let d;
        try { d = await api.post('/api/queue/advance'); } catch (e) { toast(e.message); return; }
        syncCount();
        if (!d.item) return;
        playNext(d.item.doc, d.item.kind);
      });
      return;
    }
    const docId = host.player.docId;
    if (!docId) return;
    let part;
    try { part = await api.get(`/api/queue/next-part/${encodeURIComponent(docId)}`); } catch { return; }
    if (!part || !part.next) return;
    const at = docId;
    countdown(`Continuing with ${part.next.title}`, () => {
      if (host.player.docId !== at) return;
      playNext(part.next.id, part.next.kind);
    });
  });
}
