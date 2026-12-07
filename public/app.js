// Maison Lumière – single-page front end (no build step, no dependencies).
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = t => {
  let gal = '';
  const body = esc(t).replace(/\[\[gallery:([^\]]+)\]\]/g, (_, list) => {
    gal = `<div class="gal">${list.split(';').map(x => { const [src, cap] = x.split('|'); return `<a class="gi" href="${src}" target="_blank"><img src="${src}" alt="${cap}" loading="lazy"><span>${cap}</span></a>`; }).join('')}</div>`;
    return '@@GAL@@';
  });
  return body.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>').replace(/(<br>)?@@GAL@@(<br>)?/, () => gal);
};

async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { data: j });
  return j;
}
const GET = u => api('GET', u), POST = (u, b = {}) => api('POST', u, b), PUT = (u, b) => api('PUT', u, b), DEL = u => api('DELETE', u);

function toast(msg, type = '') {
  const el = document.createElement('div'); el.className = 'toast ' + type; el.textContent = msg;
  $('#toasts').append(el); setTimeout(() => el.remove(), 4200);
}
const guard = fn => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, 'err'); } };

// ---------- formatting
const D = ymd => new Date(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10), 12);
const fmtDate = ymd => D(ymd).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtDateLong = ymd => D(ymd).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
const fmtTime = t => { const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`; };
const fmtTs = ms => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const isoDay = ms => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const addDays = (ymd, n) => { const d = D(ymd); d.setDate(d.getDate() + n); return isoDay(d.getTime()); };
const pill = (label, color) => `<span class="pill" style="color:${color}"><i></i>${esc(label)}</span>`;

// ---------- app state
const S = { cfg: null, statuses: [], view: 'chat', date: null, selCall: null, selMail: null, resFilter: { date: '', status: '' }, chat: { sid: null, msgs: [], tools: [], busy: false } };
const stColor = code => S.statuses.find(s => s.code === code)?.color || '#888';
const stLabel = code => S.statuses.find(s => s.code === code)?.label || code;
const today = () => isoDay(S.cfg.clock.now);

// ---------- modal
function modal(html, { wide = false, onMount } = {}) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="overlay"><div class="modal ${wide ? 'wide' : ''}">${html}</div></div>`;
  const close = () => { root.innerHTML = ''; };
  $('.overlay', root).addEventListener('mousedown', e => { if (e.target.classList.contains('overlay')) close(); });
  onMount?.($('.modal', root), close);
  return close;
}
const formData = root => Object.fromEntries([...root.querySelectorAll('[name]')].map(i => [i.name, i.type === 'checkbox' ? i.checked : i.value]));

// ---------- navigation
const NAV = [['chat', '💬', 'Concierge'], ['dashboard', '🍽️', 'Floor'], ['reservations', '📖', 'Reservations'], ['menu', '🍷', 'Menu'], ['calls', '📞', 'Calls'], ['emails', '✉️', 'Emails'], ['guests', '👥', 'Guests'], ['tables', '🪑', 'Tables'], ['settings', '⚙️', 'Settings']];
function paintNav(badges = {}) {
  $('#nav').innerHTML = NAV.map(([k, ic, l]) => `<a href="#/${k}" class="${S.view === k ? 'on' : ''}"><span>${ic}</span><span class="lbl">${l}</span>${badges[k] ? `<span class="badge">${badges[k]}</span>` : ''}</a>`).join('');
}
async function refreshChrome() {
  const [cfg, st] = await Promise.all([GET('/api/config'), GET('/api/stats')]);
  S.cfg = cfg; S.stats = st;
  const warp = cfg.clock.offset_ms !== 0;
  $('#clock').className = 'clock' + (warp ? ' warp' : '');
  $('#clock').innerHTML = `<b>${new Date(cfg.clock.now).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</b>${warp ? '⏩ time-travel active' : 'Restaurant time'}`;
  $('#theme-btn').textContent = document.documentElement.dataset.theme === 'dark' ? '☀️ Light mode' : '🌙 Dark mode';
  $('#brain').innerHTML = `🧠 ${esc(cfg.brain)}<br>📞 ${cfg.realCalls ? 'Real calls (allow-list)' : 'Simulated calls'}<br>✉️ ${cfg.email.mode === 'smtp' ? 'Real email · ' + esc(cfg.email.host) : 'Simulated email'}`;
  paintNav({ calls: st.calls_live || '', reservations: st.awaiting_confirmation || '' });
}

function route() {
  S.view = (location.hash.replace('#/', '') || 'chat').split('?')[0];
  if (!VIEWS[S.view]) S.view = 'chat';
  $('#view').classList.toggle('chatpage', S.view === 'chat');
  paintNav({ calls: S.stats?.calls_live || '', reservations: S.stats?.awaiting_confirmation || '' });
  VIEWS[S.view]();
}
window.addEventListener('hashchange', route);

// =====================================================================  CHAT
const CHIPS = [['🍷', 'Dinner for two', 'A table for 2 tomorrow at 7pm'], ['🥂', 'Celebrate with friends', 'Table for 4 on Saturday at 8pm, it is a birthday'], ['🍽️', 'See the menu', 'Show me the menu'], ['🌱', 'Vegan options', 'Do you have vegan options?'], ['✏️', 'Change my booking', 'I need to change my booking'], ['🕯️', 'Opening hours', 'What are your opening hours?']];

function toolSummary(t) {
  const r = t.result || {};
  if (!r.ok) return `✗ ${r.error || 'failed'}`;
  switch (t.tool) {
    case 'check_availability': return r.available ? `✓ free · ${r.table.name} (${r.table.area})` : `✗ full · ${r.alternatives?.length || 0} alternatives`;
    case 'create_reservation': return `✓ booked ${r.reservation.confirmation_code}${r.duplicate ? ' (duplicate ignored)' : ''}`;
    case 'modify_reservation': return `✓ ${r.changed?.join(', ') || 'no change'}`;
    case 'cancel_reservation': return `✓ cancelled ${r.reservation.confirmation_code}`;
    case 'find_reservations': return `✓ ${r.reservations.length} found`;
    case 'get_menu': return `✓ ${r.total} dish${r.total === 1 ? '' : 'es'}${r.filters && Object.keys(r.filters).length ? ' · ' + Object.entries(r.filters).map(([k, v]) => k + '=' + v).join(', ') : ' · overview'}`;
    case 'get_restaurant_info': return '✓ hours, address & policies';
    default: return '✓ ok';
  }
}
function bookCard(tools = []) {
  const t = tools.find(x => ['create_reservation', 'modify_reservation', 'cancel_reservation'].includes(x.tool) && x.result?.ok);
  if (!t) return '';
  const x = t.result.reservation, cancelled = t.tool === 'cancel_reservation';
  const title = { create_reservation: '✦ Table reserved', modify_reservation: '✦ Reservation updated', cancel_reservation: 'Reservation cancelled' }[t.tool];
  return `<div class="bookcard"><div class="in"><div class="t">${title}<span class="code-big">${esc(x.confirmation_code)}</span></div><div class="kv">
    <span>When</span><span>${esc(x.when)}</span><span>Guests</span><span>${x.party_size}</span><span>Table</span><span>${esc(x.table || '')} · ${esc(x.area || '')}</span>
    ${x.special_requests ? `<span>Notes</span><span>${esc(x.special_requests)}</span>` : ''}</div></div>
    <div class="tear"></div><div class="foot">${cancelled ? 'Table released – confirmation emailed.' : `<span>✉️ Confirmation emailed · 📞 we'll call the day before</span><span class="spacer"></span><button class="btn sm ghost" data-act="ics" data-d="${x.date}" data-t="${x.time}" data-c="${esc(x.confirmation_code)}" data-p="${x.party_size}">📅 Add to calendar</button>`}</div></div>`;
}
function downloadIcs({ d, t, c, p }) {
  const [Y, M, D_] = d.split('-'), [h, m] = t.split(':'), start = new Date(+Y, +M - 1, +D_, +h, +m), end = new Date(start.getTime() + 90 * 60000);
  const f = x => x.getFullYear() + String(x.getMonth() + 1).padStart(2, '0') + String(x.getDate()).padStart(2, '0') + 'T' + String(x.getHours()).padStart(2, '0') + String(x.getMinutes()).padStart(2, '0') + '00';
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Maison Lumiere//EN', 'BEGIN:VEVENT', 'UID:' + c + '@lumiere', 'DTSTAMP:' + f(new Date()), 'DTSTART:' + f(start), 'DTEND:' + f(end), 'SUMMARY:Dinner at Maison Lumière (' + p + ' guests)', 'DESCRIPTION:Reference ' + c, 'LOCATION:12 Rue des Lumières\\, Old Town', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' })); a.download = c + '.ics'; a.click();
}
function paintChat() {
  const c = S.chat, box = $('#msgs');
  if (!box) return;
  const tm = m => (m.at ? new Date(m.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');
  box.innerHTML = c.msgs.map(m => m.role === 'user'
    ? `<div class="mrow me"><div class="mav">You</div><div class="mcol"><div class="msg me">${esc(m.text)}</div><div class="mtime">${tm(m)}</div></div></div>`
    : `<div class="mrow bot"><div class="mav">✦</div><div class="mcol"><div class="msg bot">${md(m.text)}${bookCard(m.tools)}</div><div class="mtime">Lumière Host ${tm(m) ? '· ' + tm(m) : ''}</div></div></div>`).join('') +
    (c.busy ? '<div class="mrow bot"><div class="mav">✦</div><div class="mcol"><div class="msg bot typing"><i></i><i></i><i></i></div></div></div>' : '');
  box.scrollTop = box.scrollHeight;
  $('#tools').innerHTML = c.tools.length ? [...c.tools].reverse().map(t => `<div class="tool"><div class="tn"><span class="${t.result?.ok ? 'ok' : 'no'}">${t.result?.ok ? '●' : '●'}</span>${esc(t.tool)}()</div>
      <div class="ts">${esc(toolSummary(t))}</div><details><summary>arguments &amp; result</summary><pre>${esc(JSON.stringify({ input: t.input, result: t.result }, null, 2))}</pre></details></div>`).join('')
    : '<div class="empty">Tool calls the agent makes will appear here as it works.</div>';
  $('#send').disabled = c.busy;
  $('#chips').style.display = c.msgs.length > 1 ? 'none' : '';
  $('#send').disabled = c.busy;
}
async function sendChat(text) {
  const c = S.chat; text = text.trim();
  if (!text || c.busy) return;
  c.msgs.push({ role: 'user', text, at: Date.now() }); c.busy = true; paintChat();
  try {
    const out = await POST('/api/chat', { session_id: c.sid, message: text });
    c.msgs.push({ role: 'assistant', text: out.reply, tools: out.trace, at: Date.now() });
    c.tools.push(...out.trace);
    if (out.trace.some(t => ['create_reservation', 'modify_reservation', 'cancel_reservation'].includes(t.tool))) refreshChrome();
  } catch (e) {
    c.msgs.push({ role: 'assistant', text: 'Sorry – something went wrong: ' + e.message });
    if (/Unknown session/.test(e.message)) { localStorage.removeItem('sid'); }
  }
  c.busy = false; paintChat(); $('#chat-in')?.focus();
}
async function newChat() {
  const { session_id } = await POST('/api/chat/session');
  localStorage.setItem('sid', session_id);
  S.chat = { sid: session_id, msgs: [{ role: 'assistant', text: `Good evening, and welcome to **Maison Lumière**! I'm your virtual host. I can book a table, change or cancel a reservation, and answer questions about us.\n\nHow can I help?`, tools: [] }], tools: [], busy: false };
}
async function loadChat() {
  const sid = localStorage.getItem('sid');
  if (sid) {
    try {
      const h = await GET(`/api/chat/${sid}/history`);
      S.chat = { sid, msgs: h.length ? h.map(m => ({ ...m })) : [], tools: h.flatMap(m => m.tools || []), busy: false };
      if (!S.chat.msgs.length) throw 0;
      return;
    } catch { /* fall through to new chat */ }
  }
  await newChat();
}
const chatView = guard(async () => {
    if (!S.chat.sid) await loadChat();
    $('#view').innerHTML = `
    <div class="page-head"><div><h1>Concierge</h1><p>Talk to the host exactly as a guest would – bookings, changes and cancellations all happen here.</p></div>
      <button class="btn" data-act="new-chat">↺ New conversation</button></div>
    <div class="chat-layout">
      <section class="card chat">
        <div class="chat-head"><div class="avatar">✦</div><div><b>Lumière Host</b><span class="online">online · replies instantly</span></div></div>
        <div class="msgs" id="msgs"></div>
        <div class="starters" id="chips">${CHIPS.map(([ic, t, q]) => `<button class="starter" data-act="chip" data-t="${esc(q)}"><span class="ic">${ic}</span><div><b>${esc(t)}</b><span>${esc(q)}</span></div></button>`).join('')}</div>
        <form class="composer" id="composer"><input id="chat-in" autocomplete="off" placeholder="Type a message… e.g. “table for 4 on Friday at 8pm”"><button class="send" id="send" title="Send">➤</button></form>
      </section>
      <aside class="card trace"><h3>Agent activity</h3><div class="sub">Live view of the tools the agent chooses and runs for each message.</div><div class="tlist" id="tools"></div></aside>
    </div>`;
    $('#composer').addEventListener('submit', e => { e.preventDefault(); const i = $('#chat-in'); const v = i.value; i.value = ''; sendChat(v); });
    paintChat(); $('#chat-in').focus();
});

// =====================================================================  DASHBOARD (floor)
const HOURS = Array.from({ length: 21 }, (_, i) => { const m = 720 + i * 30; return m % 60 === 0 ? `${m / 60 > 12 ? m / 60 - 12 : m / 60}${m / 60 >= 12 ? 'p' : 'a'}` : ''; });
async function dashboardView() {
  if (!S.date) { // open on the next day that actually has bookings
    const up = await GET('/api/reservations?upcoming=1');
    S.date = up[0]?.date || today();
  }
  const [tables, res, stats] = await Promise.all([GET('/api/tables'), GET(`/api/reservations?date=${S.date}`), GET('/api/stats')]);
  S.stats = stats;
  const live = res.filter(r => r.holds_table);
  const covers = live.reduce((a, r) => a + r.party_size, 0);
  const startMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  $('#view').innerHTML = `
  <div class="page-head"><div><h1>${fmtDateLong(S.date)}</h1><p>${live.length} reservations · ${covers} covers</p></div>
    <div class="row"><button class="btn" data-act="day" data-n="-1">‹</button><input type="date" id="dpick" value="${S.date}" style="width:auto"><button class="btn" data-act="day" data-n="1">›</button>
    <button class="btn" data-act="day-today">Today</button><button class="btn primary" data-act="new-res">＋ New reservation</button></div></div>
  <div class="grid stats">
    ${[['🍽️', 'Reservations today', stats.reservations_today], ['👥', 'Covers today', stats.covers_today], ['✅', 'Confirmed', stats.confirmed], ['⏳', 'Awaiting confirmation', stats.awaiting_confirmation], ['📞', 'Calls scheduled', stats.calls_pending], ['✉️', 'Emails sent', stats.emails_sent]]
      .map(([ic, l, n], i) => `<div class="card stat s${i}"><span class="ico">${ic}</span><div class="n">${n}</div><div class="l">${l}</div></div>`).join('')}</div>
  <div class="card timeline"><div class="legend">${S.statuses.map(s => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('')}</div>
   <div class="tl"><div class="tl-head"><div></div><div class="tl-hours">${HOURS.map(h => `<span>${h}</span>`).join('')}</div></div>
   ${tables.filter(t => t.active).map(t => `<div class="tl-row"><div class="tl-label">${esc(t.name)}<small>${t.capacity} seats · ${esc(t.area)}</small></div>
     <div class="tl-track">${res.filter(r => r.table_id === t.id && r.holds_table).map(r => {
       const l = (startMin(r.time) - 720) / 630 * 100, w = 90 / 630 * 100;
       return `<div class="blk" data-act="open-res" data-id="${r.id}" style="left:${l}%;width:${w}%;background:${stColor(r.status)}" title="${esc(r.customer_name)} · ${r.party_size} · ${esc(stLabel(r.status))}">${esc(r.customer_name.split(' ')[0])} · ${r.party_size}<small>${fmtTime(r.time)}</small></div>`;
     }).join('')}</div></div>`).join('')}</div></div>
  ${res.length ? `<h3 class="section-title">Bookings</h3><div class="card">${resTable(res)}</div>` : '<div class="card empty" style="margin-top:18px">No reservations on this day yet.</div>'}`;
  $('#dpick').addEventListener('change', e => { S.date = e.target.value || today(); dashboardView(); });
}
function resTable(list) {
  return `<table><thead><tr><th>Time</th><th>Guest</th><th>Party</th><th>Table</th><th>Status</th><th>Ref</th></tr></thead><tbody>${list.map(r => `
    <tr class="click" data-act="open-res" data-id="${r.id}"><td><b>${fmtTime(r.time)}</b><div class="muted">${fmtDate(r.date)}</div></td><td>${esc(r.customer_name)}<div class="muted">${esc(r.customer_email || '')}</div></td>
    <td>${r.party_size}</td><td>${esc(r.table_name || '—')}</td><td>${pill(r.status_label, r.status_color)}</td><td class="code">${esc(r.confirmation_code)}</td></tr>`).join('')}</tbody></table>`;
}

// ---- reservation detail
const openRes = guard(async id => {
  const r = await GET(`/api/reservations/${id}`);
  const live = r.holds_table;
  modal(`<div class="row"><h2>${esc(r.customer_name)}</h2><span class="spacer"></span>${pill(r.status_label, r.status_color)}</div>
    <p class="muted" style="margin:0 0 12px"><span class="code">${esc(r.confirmation_code)}</span> · ${fmtDateLong(r.date)} at ${fmtTime(r.time)} · ${r.party_size} guests · ${esc(r.table_name || '')} (${esc(r.table_area || '')})</p>
    ${r.special_requests ? `<p>📝 ${esc(r.special_requests)}</p>` : ''}
    <p class="muted">${esc(r.customer_email || '')} ${esc(r.customer_phone || '')}</p>
    <div class="row">${live ? `${r.status !== 'confirmed' ? '<button class="btn sm" data-act="set-status" data-s="confirmed">✓ Mark confirmed</button>' : ''}<button class="btn sm" data-act="call-now">📞 Run follow-up call now</button><button class="btn sm" data-act="edit-res">✎ Edit / move</button><button class="btn sm danger" data-act="cancel-res">Cancel &amp; release table</button>` : `<button class="btn sm" data-act="set-status" data-s="booked">Re-open booking</button>`}
      ${live ? '<button class="btn sm" data-act="set-status" data-s="no_show">No-show</button><button class="btn sm" data-act="set-status" data-s="completed">Completed</button>' : ''}
      <button class="btn sm danger" data-act="del-res">Delete</button></div>
    <h3 class="section-title" style="margin-top:20px">Timeline</h3>
    <div style="max-height:220px;overflow:auto">${r.events.map(e => `<div class="row" style="padding:5px 0;border-bottom:1px solid var(--line)"><span class="muted" style="width:105px;font-size:12px">${fmtTs(e.at)}</span><span><b>${esc(e.type.replace(/_/g, ' '))}</b> <span class="muted">${esc(e.detail || '')}</span></span></div>`).join('')}</div>
    <div class="actions"><button class="btn" data-act="close">Close</button></div>`,
    { wide: true, onMount: (m, close) => {
      const act = fn => guard(async () => { await fn(); close(); refreshView(); refreshChrome(); });
      m.addEventListener('click', e => {
        const b = e.target.closest('[data-act]'); if (!b) return;
        const a = b.dataset.act;
        if (a === 'close') close();
        if (a === 'set-status') act(() => PUT(`/api/reservations/${id}/status`, { status: b.dataset.s }).then(() => toast('Status updated', 'ok')))();
        if (a === 'cancel-res') act(() => POST(`/api/reservations/${id}/cancel`).then(() => toast('Cancelled – table released, email queued', 'ok')))();
        if (a === 'call-now') act(() => POST(`/api/reservations/${id}/call`).then(() => { toast('Follow-up call placed – see the Calls tab', 'ok'); }))();
        if (a === 'del-res' && confirm('Permanently delete this reservation and its history?')) act(() => DEL(`/api/reservations/${id}`))();
        if (a === 'edit-res') { close(); editRes(r); }
      });
    } });
});

// ---- create / edit reservation
async function timeOptions(date, party, selected) {
  if (!date) return '<option value="">Pick a date</option>';
  const grid = await GET(`/api/availability/day?date=${date}&party_size=${party || 2}`);
  return grid.map(g => `<option value="${g.time}" ${g.free === 0 ? 'disabled' : ''} ${g.time === selected ? 'selected' : ''}>${fmtTime(g.time)} ${g.past ? '· passed' : g.free ? `· ${g.free} table${g.free > 1 ? 's' : ''}` : '· full'}</option>`).join('');
}
const newRes = guard(async (pre = {}) => {
  const [cust] = await Promise.all([GET('/api/customers')]);
  const date = pre.date || addDays(today(), 1);
  const opts = await timeOptions(date, 2, pre.time || '19:00');
  modal(`<h2>New reservation</h2><p class="muted" style="margin:0">Tables are assigned automatically – the smallest free table that fits.</p>
    <label>Guest</label><select name="customer_id"><option value="">＋ New guest…</option>${cust.map(c => `<option value="${c.id}">${esc(c.name)} · ${esc(c.email || c.phone || '')}</option>`).join('')}</select>
    <div id="newg"><div class="two"><div><label>Name</label><input name="name"></div><div><label>Email</label><input name="email" type="email"></div></div><label>Phone</label><input name="phone" placeholder="+1 555 …"></div>
    <div class="two"><div><label>Date</label><input type="date" name="date" value="${date}"></div><div><label>Party size</label><input type="number" name="party_size" min="1" max="10" value="${pre.party_size || 2}"></div></div>
    <label>Time</label><select name="time" id="timesel">${opts}</select>
    <label>Special requests</label><input name="special_requests" placeholder="Birthday, allergies, window seat…">
    <div id="err"></div><div class="actions"><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save">Book table</button></div>`,
    { onMount: (m, close) => {
      const refresh = async () => { const f = formData(m); $('#timesel', m).innerHTML = await timeOptions(f.date, f.party_size, f.time); };
      m.querySelector('[name=date]').onchange = refresh; m.querySelector('[name=party_size]').onchange = refresh;
      m.querySelector('[name=customer_id]').onchange = e => { $('#newg', m).style.display = e.target.value ? 'none' : ''; };
      m.addEventListener('click', async e => {
        const b = e.target.closest('[data-act]'); if (!b) return;
        if (b.dataset.act === 'close') close();
        if (b.dataset.act === 'alt') { m.querySelector('[name=date]').value = b.dataset.d; await refresh(); m.querySelector('[name=time]').value = b.dataset.t; }
        if (b.dataset.act === 'save') {
          const f = formData(m);
          try {
            const body = { date: f.date, time: f.time, party_size: +f.party_size, special_requests: f.special_requests, source: 'staff' };
            if (f.customer_id) body.customer_id = +f.customer_id; else Object.assign(body, { name: f.name, email: f.email, phone: f.phone, consent_calls: true });
            const out = await POST('/api/reservations', body);
            toast(`Booked ${out.reservation.table_name} · ${out.reservation.confirmation_code} – confirmation email queued`, 'ok'); close(); refreshView(); refreshChrome();
          } catch (er) {
            $('#err', m).innerHTML = `<p style="color:var(--bad)">${esc(er.message)}</p>` + (er.data?.alternatives?.length ? `<div class="muted">Try instead:</div><div class="alts">${er.data.alternatives.map(a => `<button class="chip" data-act="alt" data-d="${a.date}" data-t="${a.time}">${fmtDate(a.date)} ${fmtTime(a.time)}</button>`).join('')}</div>` : '');
          }
        }
      });
    } });
});
const editRes = guard(async r => {
  const [tables] = await Promise.all([GET('/api/tables')]);
  const opts = await timeOptions(r.date, r.party_size, r.time);
  modal(`<h2>Edit reservation</h2><p class="muted" style="margin:0"><span class="code">${esc(r.confirmation_code)}</span> · ${esc(r.customer_name)}</p>
    <div class="two"><div><label>Date</label><input type="date" name="date" value="${r.date}"></div><div><label>Party size</label><input type="number" name="party_size" min="1" max="10" value="${r.party_size}"></div></div>
    <div class="two"><div><label>Time</label><select name="time" id="timesel">${opts}</select></div><div><label>Table</label><select name="table_id">${tables.filter(t => t.active).map(t => `<option value="${t.id}" ${t.id === r.table_id ? 'selected' : ''}>${esc(t.name)} · ${t.capacity} seats · ${esc(t.area)}</option>`).join('')}</select></div></div>
    <label>Status</label><select name="status">${S.statuses.map(s => `<option value="${s.code}" ${s.code === r.status ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}</select>
    <label>Special requests</label><input name="special_requests" value="${esc(r.special_requests)}">
    <p class="hint">Time options show free tables for the new party size. The guest gets an “updated” email when time, party or table change.</p>
    <div id="err"></div><div class="actions"><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save">Save changes</button></div>`,
    { onMount: (m, close) => {
      const refresh = async () => { const f = formData(m); $('#timesel', m).innerHTML = await timeOptions(f.date, f.party_size, f.time); };
      m.querySelector('[name=date]').onchange = refresh; m.querySelector('[name=party_size]').onchange = refresh;
      m.addEventListener('click', async e => {
        const b = e.target.closest('[data-act]'); if (!b) return;
        if (b.dataset.act === 'close') close();
        if (b.dataset.act === 'alt') { m.querySelector('[name=date]').value = b.dataset.d; await refresh(); m.querySelector('[name=time]').value = b.dataset.t; }
        if (b.dataset.act === 'save') {
          const f = formData(m);
          try { await PUT(`/api/reservations/${r.id}`, { date: f.date, time: f.time, party_size: +f.party_size, table_id: +f.table_id, status: f.status, special_requests: f.special_requests }); toast('Reservation updated', 'ok'); close(); refreshView(); refreshChrome(); }
          catch (er) { $('#err', m).innerHTML = `<p style="color:var(--bad)">${esc(er.message)}</p>` + (er.data?.alternatives?.length ? `<div class="alts">${er.data.alternatives.map(a => `<button class="chip" data-act="alt" data-d="${a.date}" data-t="${a.time}">${fmtDate(a.date)} ${fmtTime(a.time)}</button>`).join('')}</div>` : ''); }
        }
      });
    } });
});

// =====================================================================  RESERVATIONS list
async function reservationsView() {
  const f = S.resFilter;
  const q = new URLSearchParams(); if (f.date) q.set('date', f.date); if (f.status) q.set('status', f.status); if (!f.date && !f.status) q.set('from', addDays(today(), -1));
  const list = await GET('/api/reservations?' + q);
  $('#view').innerHTML = `<div class="page-head"><div><h1>Reservations</h1><p>${list.length} shown${!f.date && !f.status ? ' · from yesterday onwards' : ''}</p></div>
    <div class="row"><input type="date" id="fdate" value="${f.date}" style="width:auto"><select id="fstat" style="width:auto"><option value="">All statuses</option>${S.statuses.map(s => `<option value="${s.code}" ${f.status === s.code ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}</select>
    <button class="btn" data-act="clear-f">Clear</button><button class="btn primary" data-act="new-res">＋ New reservation</button></div></div>
    <div class="card">${list.length ? resTable(list) : '<div class="empty">Nothing matches.</div>'}</div>`;
  $('#fdate').onchange = e => { S.resFilter.date = e.target.value; reservationsView(); };
  $('#fstat').onchange = e => { S.resFilter.status = e.target.value; reservationsView(); };
}

// =====================================================================  GUESTS
const PERSONAS = { manual: 'Manual – I play the guest in the Calls tab', confirms: 'Confirms attendance', cancels: 'Cancels', reschedules: 'Asks to reschedule', hesitant: 'Unsure → try again later', no_answer: 'Never answers → retries' };
async function guestsView() {
  const list = await GET('/api/customers' + (S.gq ? '?q=' + encodeURIComponent(S.gq) : ''));
  $('#view').innerHTML = `<div class="page-head"><div><h1>Guests</h1><p>${list.length} guests. “Simulated behaviour” decides how the fake guest acts on development calls.</p></div>
    <div class="row"><input id="gq" placeholder="Search…" value="${esc(S.gq || '')}" style="width:220px"><button class="btn primary" data-act="edit-guest" data-id="">＋ New guest</button></div></div>
    <div class="card">${list.length ? `<table><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Call consent</th><th>Simulated behaviour</th><th></th></tr></thead><tbody>${list.map(c => `<tr>
      <td><b>${esc(c.name)}</b>${c.notes ? `<div class="muted">${esc(c.notes)}</div>` : ''}</td><td>${esc(c.email || '—')}</td><td>${esc(c.phone || '—')}</td><td>${c.consent_calls ? '✓ yes' : '— no'}</td><td>${esc(c.sim_persona)}</td>
      <td style="text-align:right;white-space:nowrap"><button class="btn sm" data-act="edit-guest" data-id="${c.id}">Edit</button> <button class="btn sm danger" data-act="del-guest" data-id="${c.id}">Delete</button></td></tr>`).join('')}</tbody></table>` : '<div class="empty">No guests yet.</div>'}</div>`;
  $('#gq').oninput = e => { clearTimeout(S.gt); S.gt = setTimeout(() => { S.gq = e.target.value; guestsView().then(() => { const i = $('#gq'); i.focus(); i.setSelectionRange(99, 99); }); }, 250); };
}
const editGuest = guard(async id => {
  const c = id ? await GET('/api/customers/' + id) : { name: '', email: '', phone: '', notes: '', consent_calls: 1, sim_persona: 'manual' };
  modal(`<h2>${id ? 'Edit guest' : 'New guest'}</h2>
    <div class="two"><div><label>Name</label><input name="name" value="${esc(c.name)}"></div><div><label>Phone</label><input name="phone" value="${esc(c.phone || '')}"></div></div>
    <label>Email</label><input name="email" value="${esc(c.email || '')}"><label>Notes</label><input name="notes" value="${esc(c.notes || '')}">
    <label class="check"><input type="checkbox" name="consent_calls" ${c.consent_calls ? 'checked' : ''}> Guest consents to automated confirmation calls</label>
    <label>Simulated behaviour on dev calls</label><select name="sim_persona">${Object.entries(PERSONAS).map(([k, v]) => `<option value="${k}" ${c.sim_persona === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>
    <p class="hint">Real calls only ever go to guests who consented <b>and</b> are on the test allow-list.</p>
    <div id="err"></div><div class="actions"><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save">Save</button></div>`,
    { onMount: (m, close) => m.addEventListener('click', async e => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      if (b.dataset.act === 'close') close();
      if (b.dataset.act === 'save') {
        try { const f = formData(m); f.consent_calls = f.consent_calls ? 1 : 0; id ? await PUT('/api/customers/' + id, f) : await POST('/api/customers', f); close(); toast('Guest saved', 'ok'); refreshView(); }
        catch (er) { $('#err', m).innerHTML = `<p style="color:var(--bad)">${esc(er.message)}</p>`; }
      }
    }) });
});

// =====================================================================  TABLES
async function tablesView() {
  const list = await GET('/api/tables');
  $('#view').innerHTML = `<div class="page-head"><div><h1>Tables</h1><p>${list.filter(t => t.active).length} active · ${list.filter(t => t.active).reduce((a, t) => a + t.capacity, 0)} seats</p></div><button class="btn primary" data-act="edit-table" data-id="">＋ New table</button></div>
    <div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(210px,1fr))">${list.map(t => `<div class="card pad" style="${t.active ? '' : 'opacity:.55'}">
      <div class="row"><h3>${esc(t.name)}</h3><span class="spacer"></span>${pill(t.active ? 'Active' : 'Inactive', t.active ? '#12a875' : '#8d7b88')}</div>
      <div style="font-family:var(--serif);font-size:34px;color:var(--gold);margin:6px 0 0">${t.capacity}<span class="muted" style="font-size:14px;font-family:var(--sans)"> seats</span></div>
      <div class="muted">${esc(t.area)} · min ${t.min_capacity}</div>
      <div class="row" style="margin-top:12px"><button class="btn sm" data-act="edit-table" data-id="${t.id}">Edit</button><button class="btn sm danger" data-act="del-table" data-id="${t.id}">Delete</button></div></div>`).join('')}</div>`;
}
const editTable = guard(async id => {
  const t = id ? await GET('/api/tables/' + id) : { name: '', capacity: 2, min_capacity: 1, area: 'Main room', active: 1 };
  modal(`<h2>${id ? 'Edit table' : 'New table'}</h2><div class="two"><div><label>Name</label><input name="name" value="${esc(t.name)}"></div><div><label>Area</label><input name="area" value="${esc(t.area)}"></div></div>
    <div class="two"><div><label>Capacity</label><input type="number" name="capacity" min="1" value="${t.capacity}"></div><div><label>Min party</label><input type="number" name="min_capacity" min="1" value="${t.min_capacity}"></div></div>
    <label class="check"><input type="checkbox" name="active" ${t.active ? 'checked' : ''}> Active (can be booked)</label>
    <div id="err"></div><div class="actions"><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save">Save</button></div>`,
    { onMount: (m, close) => m.addEventListener('click', async e => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      if (b.dataset.act === 'close') close();
      if (b.dataset.act === 'save') { try { const f = formData(m); f.capacity = +f.capacity; f.min_capacity = +f.min_capacity; id ? await PUT('/api/tables/' + id, f) : await POST('/api/tables', f); close(); toast('Table saved', 'ok'); refreshView(); } catch (er) { $('#err', m).innerHTML = `<p style="color:var(--bad)">${esc(er.message)}</p>`; } }
    }) });
});

// =====================================================================  CALLS
const OUT = { confirmed: ['Confirmed', '#3fb68b'], cancelled: ['Cancelled', '#d9605a'], rescheduled: ['Rescheduled', '#6b7fd7'], unreachable: ['No answer', '#e0803e'], unclear: ['Try again later', '#e0803e'] };
const callPill = c => c.outcome ? pill(OUT[c.outcome]?.[0] || c.outcome, OUT[c.outcome]?.[1] || '#aaa') : c.status === 'in_progress' ? `<span class="pill" style="color:#d9605a"><span class="live"></span>Live</span>` : pill(c.status, '#a39480');
function paintTranscript(c) {
  return c.transcript.map(t => t.who === 'system' ? `<div class="b system">${esc(t.text)}</div>` : `<div class="b ${t.who}"><span class="who">${t.who === 'agent' ? 'Host (AI)' : 'Guest'}</span>${esc(t.text)}</div>`).join('');
}
async function callsView(soft) {
  const [calls, jobs, upcoming] = await Promise.all([GET('/api/calls'), GET('/api/jobs'), GET('/api/reservations?upcoming=1')]);
  const byId = Object.fromEntries(upcoming.map(r => [r.id, r]));
  const pending = jobs.filter(j => j.status === 'pending' && byId[j.reservation_id]).sort((a, b) => a.run_at - b.run_at);
  S.selCall = calls.find(c => c.id === S.selCall)?.id ?? calls.find(c => c.status === 'in_progress')?.id ?? calls[0]?.id ?? null;
  const sel = calls.find(c => c.id === S.selCall);
  if (soft && $('#calls-list')) { // live refresh without destroying the reply box
    $('#calls-list').innerHTML = callList(calls);
    if (sel && $('#tr')) { $('#tr').innerHTML = paintTranscript(sel); $('#call-head').innerHTML = callHead(sel); if (sel.status !== 'in_progress') $('#reply')?.remove(); }
    $('#pending').innerHTML = pendingList(pending, byId); return;
  }
  $('#view').innerHTML = `<div class="page-head"><div><h1>Follow-up calls</h1><p>The agent phones each guest the day before. Development calls are simulated – in <b>Manual</b> mode you play the guest.</p></div></div>
  <div class="split"><div><div class="card list" id="calls-list">${callList(calls)}</div>
    <h3 class="section-title">Scheduled</h3><div class="card" id="pending">${pendingList(pending, byId)}</div></div>
    <div class="card" id="call-pane">${sel ? callPane(sel) : '<div class="empty">No calls yet. Open a reservation and press “Run follow-up call now”, or use time-travel in Settings.</div>'}</div></div>`;
  $('#reply-form')?.addEventListener('submit', replyHandler);
  $('#tr') && ($('#tr').scrollTop = 1e9);
}
const callList = calls => calls.length ? calls.map(c => `<div class="item ${c.id === S.selCall ? 'on' : ''}" data-act="sel-call" data-id="${c.id}"><div class="top"><b>${esc(c.customer_name)}</b>${callPill(c)}</div>
  <span class="muted">${esc(c.confirmation_code)} · ${fmtDate(c.date)} ${fmtTime(c.time)} · attempt ${c.attempt} · ${fmtTs(c.created_at)}</span></div>`).join('') : '<div class="empty">No calls yet</div>';
const pendingList = (p, byId) => p.length ? `<table><tbody>${p.slice(0, 12).map(j => { const r = byId[j.reservation_id]; return `<tr><td><b>${esc(r.customer_name)}</b><div class="muted">${fmtDate(r.date)} ${fmtTime(r.time)}</div></td><td class="muted">${j.attempt > 1 ? `retry ${j.attempt}<br>` : ''}calls ${fmtTs(j.run_at)}</td></tr>`; }).join('')}</tbody></table>` : '<div class="empty">Nothing scheduled</div>';
const callHead = c => `<div class="row"><div><h3>${esc(c.customer_name)}</h3><span class="muted">${esc(c.phone || '')} · ${esc(c.provider)} · persona: ${esc(c.sim_persona)}</span></div><span class="spacer"></span>${callPill(c)}</div>`;
const callPane = c => `<div class="pad" style="border-bottom:1px solid var(--line)" id="call-head">${callHead(c)}</div><div class="tr" id="tr">${paintTranscript(c)}</div>
  ${c.status === 'in_progress' ? `<form class="composer" id="reply-form"><input id="reply" autocomplete="off" placeholder="Reply as ${esc(c.customer_name.split(' ')[0])}… (e.g. “Yes we’ll be there” / “Can we move it to 8:30pm?” / “Sorry we need to cancel”)"><button class="btn" type="button" data-act="hangup" data-id="${c.id}">Hang up</button><button class="send">➤</button></form>` : ''}`;
const replyHandler = guard(async e => {
  e.preventDefault(); const i = $('#reply'); const text = i.value.trim(); if (!text) return; i.value = '';
  await POST(`/api/calls/${S.selCall}/say`, { text }); await callsView(); refreshChrome();
  $('#reply')?.focus();
});

// =====================================================================  EMAILS
async function emailsView() {
  const list = await GET('/api/emails');
  S.selMail = list.find(m => m.id === S.selMail)?.id ?? list[0]?.id ?? null;
  const mail = S.selMail ? await GET('/api/emails/' + S.selMail) : null;
  $('#view').innerHTML = `<div class="page-head"><div><h1>Email outbox</h1><p>Every message goes through a persistent outbox: retried on failure, de-duplicated, and never lost on a crash. ${S.cfg.email.mode === 'smtp' ? `Delivering for real via <b>${esc(S.cfg.email.host)}</b>.` : '<b>Simulated delivery</b> – nothing is actually sent. Add SMTP settings to <code>.env</code> to send real mail.'}</p></div></div>
  <div class="split"><div class="card list">${list.length ? list.map(m => `<div class="item ${m.id === S.selMail ? 'on' : ''}" data-act="sel-mail" data-id="${m.id}"><div class="top"><b>${esc(m.to_addr)}</b>${m.status === 'sent' && m.provider === 'smtp' ? pill('delivered', '#12a875') : m.status === 'sent' ? pill('not sent · simulated', '#f08a1c') : pill(m.status, m.status === 'failed' ? '#e03a4e' : '#f08a1c')}</div>
    <span>${esc(m.subject)}</span><span class="muted">${esc(m.kind)} · ${fmtTs(m.created_at)}${m.attempts > 1 ? ` · ${m.attempts} attempts` : ''}${m.last_error && m.status !== 'sent' ? ` · ${esc(m.last_error)}` : ''}</span></div>`).join('') : '<div class="empty">No emails yet</div>'}</div>
    <div class="card">${mail ? `<div class="pad" style="border-bottom:1px solid var(--line)"><div class="muted">To: ${esc(mail.to_addr)}</div><h3>${esc(mail.subject)}</h3>${mail.last_error && mail.status !== 'sent' ? `<p style="color:var(--bad);margin:6px 0">${esc(mail.last_error)}</p>` : ''}<button class="btn sm" data-act="retry-mail" data-id="${mail.id}">${mail.status === 'sent' ? 'Resend' : 'Retry delivery'}</button></div><iframe class="mail" sandbox srcdoc="${esc(mail.body_html)}"></iframe>` : '<div class="empty">Select an email</div>'}</div></div>`;
}

// =====================================================================  SETTINGS
async function settingsView() {
  const [cfg, sts] = await Promise.all([GET('/api/config'), GET('/api/statuses')]);
  S.cfg = cfg; S.statuses = sts;
  const R = cfg.restaurant;
  $('#view').innerHTML = `<div class="page-head"><div><h1>Settings</h1><p>Booking statuses, simulation tools and runtime info.</p></div></div>
  <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(360px,1fr))">
   <div class="card pad"><h3>⏩ Time travel</h3><p class="muted">The follow-up call fires 24h before each booking. Jump the restaurant clock forward to watch calls happen without waiting.</p>
     <div class="row"><button class="btn" data-act="warp" data-h="1">+1 hour</button><button class="btn" data-act="warp" data-h="12">+12 hours</button><button class="btn primary" data-act="warp" data-h="24">+24 hours</button><button class="btn" data-act="warp-reset">Reset to real time</button></div>
     <p class="hint">Now: ${new Date(cfg.clock.now).toLocaleString('en-GB')} ${cfg.clock.offset_ms ? `(offset ${(cfg.clock.offset_ms / 3600000).toFixed(1)}h)` : ''}</p></div>
   <div class="card pad"><h3>✉️ Email delivery</h3>
     <p class="muted">${cfg.email.mode === 'smtp' ? `Real email via <b>${esc(cfg.email.host)}</b>.` : '<b style="color:var(--warn)">Simulated</b> – nothing is actually sent. Add <code>SMTP_HOST</code>, <code>SMTP_USER</code>, <code>SMTP_PASS</code> to the <code>.env</code> file and restart the server.'}</p>
     <div class="row"><input id="test-to" type="email" placeholder="your@email.com" style="flex:1"><button class="btn primary" data-act="test-mail">Send test email</button></div><div id="test-res" class="hint"></div></div>
   <div class="card pad"><h3>🧠 Runtime</h3><table><tbody>
     <tr><td class="muted">Agent brain</td><td>${esc(cfg.brain)}</td></tr><tr><td class="muted">Voice calls</td><td>${cfg.realCalls ? 'Real (allow-listed, consented only)' : 'Simulated'}</td></tr>
     <tr><td class="muted">Hours</td><td>${fmtTime(R.open)} – ${fmtTime(R.close)} · last seating ${fmtTime(R.lastSeating)}</td></tr><tr><td class="muted">Table hold</td><td>${R.durationMinutes} min · ${R.slotMinutes}-min grid</td></tr>
     <tr><td class="muted">Call retries</td><td>up to ${cfg.followUp.maxAttempts} attempts, ${cfg.followUp.retryMinutes} min apart</td></tr></tbody></table>
     <p class="hint">Set <code>ANTHROPIC_API_KEY</code> to switch the chat from the offline brain to Claude.</p></div></div>
   <div class="row section-title"><h2>Booking statuses</h2><span class="spacer"></span><button class="btn primary" data-act="edit-status" data-code="">＋ New status</button></div>
   <div class="card"><table><thead><tr><th>Status</th><th>Code</th><th>Holds table</th><th></th></tr></thead><tbody>${sts.map(s => `<tr><td>${pill(s.label, s.color)}</td><td class="code">${esc(s.code)}</td><td>${s.holds_table ? 'Yes' : 'No – releases table'}</td>
     <td style="text-align:right"><button class="btn sm" data-act="edit-status" data-code="${s.code}">Edit</button> <button class="btn sm danger" data-act="del-status" data-code="${s.code}">Delete</button></td></tr>`).join('')}</tbody></table></div>`;
}
const editStatus = guard(async code => {
  const s = code ? S.statuses.find(x => x.code === code) : { code: '', label: '', color: '#d9a441', holds_table: 1, sort: 50 };
  modal(`<h2>${code ? 'Edit status' : 'New status'}</h2><div class="two"><div><label>Code</label><input name="code" value="${esc(s.code)}" ${code ? 'disabled' : ''} placeholder="waitlisted"></div><div><label>Label</label><input name="label" value="${esc(s.label)}"></div></div>
    <div class="two"><div><label>Colour</label><input type="color" name="color" value="${esc(s.color)}"></div><div><label>Sort</label><input type="number" name="sort" value="${s.sort}"></div></div>
    <label class="check"><input type="checkbox" name="holds_table" ${s.holds_table ? 'checked' : ''}> Keeps the table reserved</label>
    <div id="err"></div><div class="actions"><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save">Save</button></div>`,
    { onMount: (m, close) => m.addEventListener('click', async e => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      if (b.dataset.act === 'close') close();
      if (b.dataset.act === 'save') { try { const f = formData(m); f.sort = +f.sort; f.holds_table = f.holds_table ? 1 : 0; if (code) delete f.code; code ? await PUT('/api/statuses/' + code, f) : await POST('/api/statuses', f); close(); refreshView(); } catch (er) { $('#err', m).innerHTML = `<p style="color:var(--bad)">${esc(er.message)}</p>`; } }
    }) });
});

// =====================================================================  MENU
const TAGS = { vegan: '🌱 Vegan', vegetarian: '🥗 Vegetarian', gluten_free: '🌾 Gluten-free', signature: '★ Signature', spicy: '🌶 Spicy' };
const money = n => '$' + (Number.isInteger(+n) ? +n : (+n).toFixed(2));
async function menuView() {
  const [items, info] = await Promise.all([GET('/api/menu?all=1'), GET('/api/info')]);
  S.menuCat ||= 'All'; S.menuDiet ||= '';
  const cats = ['All', ...new Set(items.map(i => i.category))];
  const hasTag = (i, t) => i.tags.includes(t);
  const list = items.filter(i => (S.menuCat === 'All' || i.category === S.menuCat) && (!S.menuDiet || (S.menuDiet === 'vegetarian' ? hasTag(i, 'vegetarian') || hasTag(i, 'vegan') : hasTag(i, S.menuDiet))));
  const groups = [...new Set(list.map(i => i.category))];
  const I = info.info;
  const dish = i => `<div class="card dish ${i.available ? '' : 'off'}"><div class="top"><h3>${esc(i.name)}</h3><span class="price">${money(i.price)}</span></div><p>${esc(i.description)}</p>
    <div class="tags">${i.tags.filter(t => TAGS[t]).map(t => `<span class="tag ${t}">${TAGS[t]}</span>`).join('')}${i.available ? '' : '<span class="tag" style="background:#9ca3af">Unavailable</span>'}</div>
    ${i.allergens.length ? `<div class="al">Contains: ${esc(i.allergens.join(', '))}</div>` : ''}
    <div class="acts"><button class="btn sm" data-act="edit-dish" data-id="${i.id}">Edit</button><button class="btn sm danger" data-act="del-dish" data-id="${i.id}">Delete</button></div></div>`;
  $('#view').innerHTML = `<div class="page-head"><div><h1>Menu &amp; restaurant</h1><p>Everything the chat host knows. Edit a dish here and the host answers with the new details straight away.</p></div><button class="btn primary" data-act="edit-dish" data-id="">＋ Add dish</button></div>
  <div class="card about"><div class="l"><h2>${esc(info.name)}</h2><p>${esc(I.about)}</p><p><b>Chef's special:</b> ${esc(I.specials)}</p><p><b>Tasting menu:</b> ${esc(I.tastingMenu)}</p></div>
    <div class="r">${[['📍', 'Find us', `${info.address}`], ['🕒', 'Open daily', `${fmtTime(info.open)} – ${fmtTime(info.close)} · last seating ${fmtTime(info.lastSeating)}`], ['📞', 'Contact', `${info.phone} · ${info.email}`], ['👗', 'Dress code', I.dressCode], ['🅿️', 'Parking', I.parking], ['🔁', 'Cancellation', I.cancellation]]
      .map(([ic, t, v]) => `<div class="fact"><span class="ic">${ic}</span><div><b>${t}</b><span>${esc(v)}</span></div></div>`).join('')}</div></div>
  <div class="chips-row">${cats.map(c => `<button class="chip ${S.menuCat === c ? 'on' : ''}" data-act="menu-cat" data-c="${esc(c)}">${esc(c)}</button>`).join('')}<span style="width:14px"></span>
    ${[['', 'Any diet'], ['vegan', '🌱 Vegan'], ['vegetarian', '🥗 Vegetarian'], ['gluten_free', '🌾 Gluten-free'], ['signature', '★ Signature']].map(([k, l]) => `<button class="chip ${S.menuDiet === k ? 'on' : ''}" data-act="menu-diet" data-d="${k}">${l}</button>`).join('')}</div>
  ${groups.length ? groups.map(g => `<div class="cat-title"><h2>${esc(g)}</h2></div><div class="dishes">${list.filter(i => i.category === g).map(dish).join('')}</div>`).join('') : '<div class="card empty">No dishes match these filters.</div>'}`;
}
const editDish = guard(async id => {
  const cats = await GET('/api/menu/categories');
  const d = id ? (await GET('/api/menu?all=1')).find(x => x.id === +id) : { category: 'Mains', name: '', description: '', price: '', tags: [], allergens: [], available: 1 };
  modal(`<h2>${id ? 'Edit dish' : 'Add a dish'}</h2>
    <div class="two"><div><label>Name</label><input name="name" value="${esc(d.name)}"></div><div><label>Price ($)</label><input name="price" type="number" step="0.5" min="0" value="${d.price}"></div></div>
    <div class="two"><div><label>Category</label><select name="category">${cats.map(c => `<option ${c === d.category ? 'selected' : ''}>${c}</option>`).join('')}</select></div><div><label>Allergens (comma list)</label><input name="allergens" value="${esc(d.allergens.join(', '))}" placeholder="dairy, gluten, nuts"></div></div>
    <label>Description</label><input name="description" value="${esc(d.description)}">
    <label>Dietary tags</label><div class="row">${Object.entries(TAGS).map(([k, l]) => `<label class="check"><input type="checkbox" data-tag="${k}" ${d.tags.includes(k) ? 'checked' : ''}> ${l}</label>`).join('')}</div>
    <label class="check" style="margin-top:12px"><input type="checkbox" name="available" ${d.available ? 'checked' : ''}> Available tonight</label>
    <div id="err"></div><div class="actions"><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save">Save dish</button></div>`,
    { onMount: (m, close) => m.addEventListener('click', async e => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      if (b.dataset.act === 'close') close();
      if (b.dataset.act === 'save') {
        try {
          const f = formData(m); f.price = +f.price; f.available = f.available ? 1 : 0;
          f.tags = [...m.querySelectorAll('[data-tag]')].filter(c => c.checked).map(c => c.dataset.tag).join(',');
          id ? await PUT('/api/menu/' + id, f) : await POST('/api/menu', f);
          close(); toast('Dish saved', 'ok'); menuView();
        } catch (er) { $('#err', m).innerHTML = `<p style="color:var(--bad)">${esc(er.message)}</p>`; }
      }
    }) });
});

// =====================================================================  wiring
const VIEWS = { chat: () => chatView(), dashboard: guard(dashboardView), reservations: guard(reservationsView), menu: guard(menuView), guests: guard(guestsView), tables: guard(tablesView), calls: guard(() => callsView()), emails: guard(emailsView), settings: guard(settingsView) };
const refreshView = () => VIEWS[S.view]?.();

document.addEventListener('click', guard(async e => {
  const el = e.target.closest('[data-act]'); if (!el || el.closest('.modal')) return;
  const { act, id, t, n, h, code } = el.dataset;
  switch (act) {
    case 'new-chat': await newChat(); chatView(); break;
    case 'chip': sendChat(t); break;
    case 'ics': downloadIcs(el.dataset); break;
    case 'theme': { const d = document.documentElement; d.dataset.theme = d.dataset.theme === 'dark' ? 'light' : 'dark'; localStorage.setItem('theme', d.dataset.theme); $('#theme-btn').textContent = d.dataset.theme === 'dark' ? '☀️ Light mode' : '🌙 Dark mode'; refreshView(); break; }
    case 'day': S.date = addDays(S.date, +n); dashboardView(); break;
    case 'day-today': S.date = today(); dashboardView(); break;
    case 'new-res': newRes(); break;
    case 'open-res': openRes(+id); break;
    case 'clear-f': S.resFilter = { date: '', status: '' }; reservationsView(); break;
    case 'edit-guest': editGuest(id); break;
    case 'menu-cat': S.menuCat = el.dataset.c; menuView(); break;
    case 'menu-diet': S.menuDiet = el.dataset.d; menuView(); break;
    case 'edit-dish': editDish(id); break;
    case 'del-dish': if (confirm('Delete this dish?')) { await DEL('/api/menu/' + id); toast('Dish deleted', 'ok'); menuView(); } break;
    case 'del-guest': if (confirm('Delete this guest and their past reservations?')) { await DEL('/api/customers/' + id); toast('Guest deleted', 'ok'); guestsView(); } break;
    case 'edit-table': editTable(id); break;
    case 'del-table': if (confirm('Delete this table?')) { await DEL('/api/tables/' + id); toast('Table deleted', 'ok'); tablesView(); } break;
    case 'sel-call': S.selCall = +id; callsView(); break;
    case 'hangup': await POST(`/api/calls/${id}/hangup`); callsView(); refreshChrome(); break;
    case 'sel-mail': S.selMail = +id; emailsView(); break;
    case 'retry-mail': await POST(`/api/emails/${id}/retry`); toast('Resending…', 'ok'); setTimeout(emailsView, 800); break;
    case 'warp': { const r = await POST('/api/clock', { advance_hours: +h }); toast(`Clock advanced ${h}h – scheduler ran: ${r.tick.jobs ?? 0} call job(s), ${r.tick.emails ?? 0} email(s)`, 'ok'); await refreshChrome(); settingsView(); break; }
    case 'warp-reset': await POST('/api/clock', { reset: true }); toast('Back to real time', 'ok'); await refreshChrome(); settingsView(); break;
    case 'test-mail': {
      const out = $('#test-res'); out.style.color = ''; out.textContent = 'Sending…';
      try { const r = await POST('/api/emails/test', { to: $('#test-to').value.trim() }); out.style.color = 'var(--good)'; out.textContent = '✓ ' + r.message; }
      catch (er) { out.style.color = 'var(--bad)'; out.textContent = '✗ ' + er.message; }
      break;
    }
    case 'edit-status': editStatus(code); break;
    case 'del-status': if (confirm('Delete this status?')) { await DEL('/api/statuses/' + code); settingsView(); } break;
  }
}));

// live refresh of data-heavy pages (never while a modal is open or the user is typing in them)
setInterval(async () => {
  if ($('#modal-root').innerHTML || document.hidden) return;
  try {
    await refreshChrome();
    if (S.view === 'calls') callsView(true);
    else if (['dashboard', 'emails'].includes(S.view) && !document.activeElement?.matches('input,select,textarea')) refreshView();
  } catch { /* server restarting */ }
}, 3000);

document.documentElement.dataset.theme = localStorage.getItem('theme') || 'light';
(async function init() {
  await refreshChrome();
  S.statuses = await GET('/api/statuses');
  route();
})();
