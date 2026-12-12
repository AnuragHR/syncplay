/* SyncPlay – Listen Together (client) */
(() => {
  'use strict';

  /* ---------------- tiny helpers ---------------- */
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (t) => {
    t = Math.max(0, Math.floor(t || 0));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = String(t % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  };
  const hue = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const initials = (n) => String(n || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
  const avatar = (name, cls = '') => `<div class="avatar ${cls}" style="--h:${hue(name)}">${esc(initials(name))}</div>`;
  const store = {
    get: (k) => { try { return JSON.parse(localStorage.getItem('syncplay:' + k)); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem('syncplay:' + k, JSON.stringify(v)); } catch {} },
    del: (k) => { try { localStorage.removeItem('syncplay:' + k); } catch {} },
  };

  function parseVideoId(input) {
    const s = String(input || '').trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    try {
      const u = new URL(s.startsWith('http') ? s : 'https://' + s);
      const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
      if (host === 'youtu.be') return u.pathname.slice(1, 12);
      if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
        if (u.searchParams.get('v')) return u.searchParams.get('v').slice(0, 11);
        const m = u.pathname.match(/\/(embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
        if (m) return m[2];
      }
    } catch {}
    return null;
  }

  function toast(text, icon = 'i-info', err = false) {
    const el = document.createElement('div');
    el.className = 'toast' + (err ? ' err' : '');
    el.innerHTML = `<span class="t-ic"><svg><use href="#${icon}"/></svg></span><span>${esc(text)}</span>`;
    $('#toasts').appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, 3200);
  }

  function show(view) {
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
    window.scrollTo(0, 0);
  }
  function message(title, text, icon = 'i-info') {
    $('#msgTitle').textContent = title;
    $('#msgText').textContent = text;
    $('#msgIcon').innerHTML = `<svg><use href="#${icon}"/></svg>`;
    show('msg');
  }

  /* ---------------- app state ---------------- */
  const S = {
    roomId: null,
    role: null, // 'host' | 'member'
    name: '',
    creds: null,
    state: null,
    members: [],
    pending: [],
    inviteToken: null,
    unlocked: false,
  };
  const inviteUrl = () => `${location.origin}/r/${S.roomId}#${S.inviteToken}`;

  /* ---------------- socket + clock sync ---------------- */
  let socket = null;
  let clockOffset = 0; // serverTime ≈ Date.now() + clockOffset
  const serverNow = () => Date.now() + clockOffset;

  function emit(ev, data) {
    return new Promise((resolve) => {
      if (!socket || !socket.connected) return resolve({ ok: false, error: 'Not connected – reconnecting…' });
      socket.timeout(8000).emit(ev, data, (err, res) => resolve(err ? { ok: false, error: 'Server did not respond.' } : res || { ok: true }));
    });
  }

  async function measureClock(samples = 6) {
    let best = null;
    for (let i = 0; i < samples; i++) {
      const t0 = Date.now();
      const st = await new Promise((r) => socket.timeout(3000).emit('time:ping', (e, t) => r(e ? null : t)));
      const t1 = Date.now();
      if (st == null) continue;
      const rtt = t1 - t0;
      if (!best || rtt < best.rtt) best = { rtt, offset: st - (t0 + t1) / 2 };
    }
    if (best) clockOffset = best.offset;
  }

  function getSocket() {
    if (socket) return socket;
    socket = io({ transports: ['websocket', 'polling'] });
    socket.on('connect', async () => {
      $('#connState').textContent = '';
      await measureClock();
      if (S.creds) authenticate(true);
    });
    socket.on('disconnect', () => { $('#connState').textContent = '· reconnecting…'; });
    socket.on('state', (st) => applyState(st));
    socket.on('members', (m) => { S.members = m; renderPeople(); });
    socket.on('pending', (p) => {
      const grew = p.length > S.pending.length;
      S.pending = p; renderRequests(grew);
    });
    socket.on('invite', ({ inviteToken }) => { S.inviteToken = inviteToken; $('#inviteLink').value = inviteUrl(); });
    socket.on('notify', (n) => {
      if (n.type === 'request') toast(`${n.name} wants to join`, 'i-headphones');
      if (n.type === 'joined') toast(`${n.name} joined the room`, 'i-check');
      if (n.type === 'left') toast(`${n.name} left the room`, 'i-exit');
      if (n.type === 'removed') toast(`${n.name} was removed`, 'i-x');
      if (n.type === 'error') toast(`Skipped "${n.name}" – it can't be played outside YouTube`, 'i-info', true);
    });
    socket.on('join:approved', (d) => {
      S.creds = { role: 'member', memberId: d.memberId, memberToken: d.memberToken, name: d.name };
      store.set(d.roomId, S.creds);
      authenticate();
    });
    socket.on('join:rejected', (d) => message('Request declined', `${d.hostName || 'The host'} didn't approve your request this time.`, 'i-x'));
    socket.on('kicked', (d) => leaveLocal(d.reason || 'You are no longer in this room.', 'Removed from room'));
    socket.on('room:closed', (d) => leaveLocal(d.reason || 'This room was closed.', 'Room closed'));
    setInterval(() => socket.connected && measureClock(3), 30000);
    return socket;
  }

  async function authenticate(isReconnect = false) {
    const c = S.creds;
    const res = c.role === 'host'
      ? await emit('host:auth', { roomId: S.roomId, hostKey: c.hostKey })
      : await emit('member:auth', { roomId: S.roomId, memberId: c.memberId, memberToken: c.memberToken });
    if (!res.ok) {
      store.del(S.roomId);
      S.creds = null;
      const t = location.hash.slice(1);
      if (!isReconnect && t) return startJoin(t);
      return message('Can’t open this room', res.error || 'Access denied.', 'i-lock');
    }
    S.role = res.role;
    S.name = res.name;
    S.members = res.members || [];
    if (res.pending) S.pending = res.pending;
    if (res.inviteToken) S.inviteToken = res.inviteToken;
    enterRoom(isReconnect);
    applyState(res.state);
  }

  /* ---------------- routing ---------------- */
  function boot() {
    const m = location.pathname.match(/^\/r\/([A-Za-z0-9_-]{4,32})\/?$/);
    S.name = store.get('name') || '';
    $('#hostName').value = S.name;
    $('#joinName').value = S.name;
    if (!m) return show('home');
    S.roomId = m[1];
    S.creds = store.get(S.roomId);
    if (S.creds) { getSocket(); return; } // authenticate on connect
    const t = location.hash.slice(1);
    if (!t) return message('Invite link incomplete', 'This link is missing its secure invite code. Ask the host to send it again.', 'i-link');
    startJoin(t);
  }

  /* ---------------- create room ---------------- */
  $('#createForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.submitter || $('#createForm button');
    const hostName = $('#hostName').value.trim();
    if (!hostName) return;
    btn.disabled = true;
    try {
      const r = await fetch('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hostName, roomName: $('#roomName').value.trim() }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Could not create room');
      store.set('name', hostName);
      S.roomId = d.roomId;
      S.creds = { role: 'host', hostKey: d.hostKey, name: hostName };
      store.set(d.roomId, S.creds);
      history.pushState(null, '', `/r/${d.roomId}`);
      const s = getSocket();
      if (s.connected) authenticate();
      S._openInviteOnEnter = true;
    } catch (err) {
      toast(err.message, 'i-info', true);
    } finally {
      btn.disabled = false;
    }
  });

  /* ---------------- join flow ---------------- */
  let joinToken = null;
  async function startJoin(t) {
    joinToken = t;
    try {
      const r = await fetch(`/api/rooms/${encodeURIComponent(S.roomId)}?t=${encodeURIComponent(t)}`);
      const d = await r.json();
      if (!r.ok) return message(r.status === 404 ? 'Room not found' : 'Invite not valid', d.error, 'i-link');
      $('#joinHostAvatar').outerHTML = `<div class="avatar xl" id="joinHostAvatar" style="--h:${hue(d.hostName)}">${esc(initials(d.hostName))}</div>`;
      $('#joinTitle').textContent = d.name;
      $('#joinSub').textContent = `${d.hostName} invited you to listen together · ${d.online} listening now`;
      show('join');
      getSocket();
    } catch {
      message('Connection problem', 'Could not reach SyncPlay. Check your internet and try again.');
    }
  }
  $('#joinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('#joinName').value.trim();
    if (!name) return;
    store.set('name', name);
    const s = getSocket();
    if (!s.connected) await new Promise((r) => s.once('connect', r));
    const res = await emit('join:request', { roomId: S.roomId, inviteToken: joinToken, name });
    if (!res.ok) return toast(res.error, 'i-info', true);
    $('#waitAvatar').outerHTML = `<div class="avatar xl" id="waitAvatar" style="--h:${hue(name)}">${esc(initials(name))}</div>`;
    $('#waitText').textContent = `Asking ${res.hostName} to let you in…`;
    show('wait');
  });
  $('#cancelJoin').addEventListener('click', () => { socket && socket.emit('join:cancel'); show('join'); });

  /* ---------------- room ---------------- */
  function enterRoom(isReconnect) {
    document.body.classList.toggle('is-host', S.role === 'host');
    $('#seek').disabled = S.role !== 'host';
    ['#prevBtn', '#playBtn', '#nextBtn'].forEach((s) => ($(s).disabled = S.role !== 'host'));
    $('#inviteLink').value = S.inviteToken ? inviteUrl() : '';
    if ($('#view-room').classList.contains('active') && isReconnect) return;
    show('room');
    renderPeople(); renderRequests(false);
    ensurePlayer();
    if (!S.unlocked) {
      $('#unlockTitle').textContent = S.role === 'host' ? 'Your room is ready' : 'You’re in!';
      $('#unlockText').textContent = S.role === 'host'
        ? 'Tap below to turn on sound on this device. Then invite friends and add songs.'
        : 'Tap below so this device can play the music in sync with everyone.';
      $('#unlock').classList.add('show');
    }
  }

  function leaveLocal(text, title) {
    store.del(S.roomId);
    S.creds = null;
    try { player && player.stopVideo(); } catch {}
    $('#unlock').classList.remove('show');
    closeModal();
    message(title, text, 'i-exit');
  }

  $('#leaveBtn').addEventListener('click', async () => {
    if (S.role === 'host') {
      if (!confirm('Leave this room? It keeps running – reopen this link on this device to return as host. To end it for everyone, use "Close room" in Invite.')) return;
      location.href = '/';
      return;
    }
    if (!confirm('Leave the room?')) return;
    await emit('member:leave');
    leaveLocal('You left the room. Ask the host for a new invite to come back.', 'You left');
  });

  /* ---------- tabs ---------- */
  $$('.tab').forEach((t) => t.addEventListener('click', () => {
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
    $$('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + t.dataset.tab));
  }));

  /* ---------- rendering ---------- */
  const currentTrack = () => (S.state && S.state.index >= 0 ? S.state.queue[S.state.index] : null);
  function expectedPos() {
    const pb = S.state && S.state.playback;
    if (!pb) return 0;
    return pb.isPlaying ? pb.position + (serverNow() - pb.updatedAt) / 1000 : pb.position;
  }

  let lastUidShown = null;
  function renderTrack() {
    const st = S.state;
    const tr = currentTrack();
    const playing = !!(tr && st.playback.isPlaying);
    document.body.classList.toggle('playing', playing);
    document.body.classList.toggle('has-track', !!tr);
    document.body.classList.toggle('has-art', !!tr);
    $('#roomName2').textContent = st.room.name;
    document.title = tr ? `${tr.title} · SyncPlay` : `${st.room.name} · SyncPlay`;
    $('#trackTitle').textContent = tr ? tr.title : 'Nothing playing';
    $('#trackArtist').textContent = tr ? tr.artist || ' ' : (S.role === 'host' ? 'Add a song to get started' : 'Waiting for the host');
    if (tr && tr.uid !== lastUidShown) {
      const mt = $('.meta-text'); mt.classList.remove('swap'); void mt.offsetWidth; mt.classList.add('swap');
    }
    lastUidShown = tr ? tr.uid : null;
    const art = tr ? `url("${tr.thumb}")` : '';
    $('#bgArt').style.backgroundImage = art; $('#bgArt').classList.toggle('on', !!tr);
    $('#artGlow').style.backgroundImage = art; $('#artGlow').classList.toggle('on', !!tr);
    $('#playIcon').innerHTML = `<use href="#${playing ? 'i-pause' : 'i-play'}"/>`;
    $('#playBtn').classList.toggle('is-playing', playing);
    $('#playBtn').setAttribute('aria-label', playing ? 'Pause' : 'Play');
    if (S.role === 'host') {
      $('#prevBtn').disabled = !tr;
      $('#nextBtn').disabled = !tr || st.index >= st.queue.length - 1;
      $('#playBtn').disabled = !st.queue.length;
    }
    updateMediaSession(tr, playing);
  }

  function renderQueue() {
    const st = S.state;
    $('#queueCount').textContent = st.queue.length;
    const host = S.role === 'host';
    if (!st.queue.length) {
      $('#queueList').innerHTML = `<li class="empty">${host ? 'Your queue is empty. Paste a YouTube link above — try a song everyone knows.' : 'The host hasn’t added any songs yet.'}</li>`;
      return;
    }
    $('#queueList').innerHTML = st.queue.map((t, i) => `
      <li class="${i === st.index ? 'current' : ''} ${t.error ? 'error' : ''}" data-uid="${t.uid}">
        <div class="thumb ${host ? 'clickable' : ''}" data-act="load" style="background-image:url('${esc(t.thumb)}')"></div>
        <div class="li-text ${host ? 'clickable' : ''}" data-act="load"><b>${esc(t.title)}</b><small>${t.error ? 'Unavailable' : esc(t.artist || '')}</small></div>
        ${host ? `<div class="li-actions">
          <button class="icon-btn" data-act="up" aria-label="Move up" ${i === 0 ? 'disabled' : ''}><svg><use href="#i-up"/></svg></button>
          <button class="icon-btn" data-act="down" aria-label="Move down" ${i === st.queue.length - 1 ? 'disabled' : ''}><svg><use href="#i-down"/></svg></button>
          <button class="icon-btn no" data-act="remove" aria-label="Remove"><svg><use href="#i-x"/></svg></button>
        </div>` : ''}
      </li>`).join('');
  }
  $('#queueList').addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || S.role !== 'host') return;
    const uid = el.closest('li').dataset.uid;
    const act = el.dataset.act;
    const res = act === 'load' ? await emit('ctl:load', { uid })
      : act === 'remove' ? await emit('ctl:remove', { uid })
      : await emit('ctl:move', { uid, dir: act });
    if (!res.ok) toast(res.error, 'i-info', true);
  });

  function renderPeople() {
    const list = S.members || [];
    const online = list.filter((m) => m.online).length;
    $('#peopleCount').textContent = list.length;
    $('#onlineCount').textContent = `${online} listening`;
    const host = S.role === 'host';
    const myId = S.creds && S.creds.memberId;
    $('#peopleList').innerHTML = list.map((m) => {
      const isMe = (m.role === 'host' && host) || (m.id === myId);
      return `<li class="${m.online ? '' : 'offline'}" data-id="${m.id}">
        ${avatar(m.name)}
        <div class="li-text"><b>${esc(m.name)} ${isMe ? '<span class="you">(you)</span>' : ''}</b>
          <small>${m.role === 'host' ? '<span class="tag"><svg><use href="#i-crown"/></svg>Host</span>' : (m.online ? 'Listening' : 'Away')}</small></div>
        <span class="status-dot ${m.online ? '' : 'off'}"></span>
        ${host && m.role !== 'host' ? `<div class="li-actions"><button class="icon-btn no" data-kick="${m.id}" aria-label="Remove ${esc(m.name)}"><svg><use href="#i-x"/></svg></button></div>` : ''}
      </li>`;
    }).join('');
  }
  $('#peopleList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-kick]');
    if (!b) return;
    const m = S.members.find((x) => x.id === b.dataset.kick);
    if (m && confirm(`Remove ${m.name} from the room?`)) await emit('host:kick', { memberId: m.id });
  });

  function renderRequests(grew) {
    const p = S.pending || [];
    const badge = $('#reqCount');
    badge.textContent = p.length;
    badge.classList.toggle('hot', p.length > 0);
    if (grew) { badge.classList.remove('hot'); void badge.offsetWidth; badge.classList.add('hot'); }
    $('#reqList').innerHTML = p.length ? p.map((r) => `
      <li data-id="${r.id}">${avatar(r.name)}
        <div class="li-text"><b>${esc(r.name)}</b><small>Wants to join</small></div>
        <div class="li-actions">
          <button class="icon-btn no" data-decide="0" aria-label="Reject"><svg><use href="#i-x"/></svg></button>
          <button class="icon-btn ok" data-decide="1" aria-label="Approve"><svg><use href="#i-check"/></svg></button>
        </div></li>`).join('')
      : '<li class="empty">No one is waiting. Share your invite link and requests will show up here instantly.</li>';
  }
  $('#reqList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-decide]');
    if (!b) return;
    const id = b.closest('li').dataset.id;
    const res = await emit('join:decide', { requestId: id, approve: b.dataset.decide === '1' });
    if (!res.ok) toast(res.error || 'Could not update request', 'i-info', true);
  });

  /* ---------- host controls ---------- */
  $('#playBtn').addEventListener('click', async () => {
    unlockAudio();
    const pb = S.state && S.state.playback;
    const res = pb && pb.isPlaying && currentTrack()
      ? await emit('ctl:pause', { position: expectedPos() })
      : await emit('ctl:play', { position: expectedPos() });
    if (!res.ok) toast(res.error, 'i-info', true);
  });
  $('#nextBtn').addEventListener('click', async () => { unlockAudio(); const r = await emit('ctl:next'); if (!r.ok) toast(r.error, 'i-info', true); });
  $('#prevBtn').addEventListener('click', async () => { unlockAudio(); const r = await emit('ctl:prev'); if (!r.ok) toast(r.error, 'i-info', true); });

  let seeking = false;
  const seekEl = $('#seek');
  seekEl.addEventListener('input', () => { seeking = true; paintRange(seekEl); $('#tCur').textContent = fmt(seekEl.value); });
  seekEl.addEventListener('change', async () => {
    const r = await emit('ctl:seek', { position: Number(seekEl.value) });
    seeking = false;
    if (!r.ok) toast(r.error, 'i-info', true);
  });

  $('#addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = $('#addInput').value;
    const id = parseVideoId(v);
    if (!id) return toast('Paste a YouTube or YouTube Music song link', 'i-info', true);
    unlockAudio();
    const r = await emit('ctl:add', { videoId: id });
    if (!r.ok) return toast(r.error, 'i-info', true);
    $('#addInput').value = '';
    toast('Added to queue', 'i-check');
  });

  /* ---------- invite modal ---------- */
  function openModal() { $('#inviteLink').value = inviteUrl(); $('#inviteModal').classList.add('show'); }
  function closeModal() { $('#inviteModal').classList.remove('show'); }
  $('#inviteBtn').addEventListener('click', openModal);
  $('#inviteModal').addEventListener('click', (e) => { if (e.target.id === 'inviteModal' || e.target.closest('[data-close]')) closeModal(); });
  $('#copyLink').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(inviteUrl()); }
    catch { $('#inviteLink').select(); document.execCommand('copy'); }
    $('#copyLink').textContent = 'Copied!';
    setTimeout(() => ($('#copyLink').textContent = 'Copy'), 1600);
  });
  $('#shareLink').addEventListener('click', async () => {
    const data = { title: 'SyncPlay – Listen Together', text: `Join "${S.state?.room.name}" on SyncPlay and listen with me 🎧`, url: inviteUrl() };
    if (navigator.share) { try { await navigator.share(data); } catch {} }
    else { $('#copyLink').click(); toast('Link copied – paste it in WhatsApp or anywhere', 'i-link'); }
  });
  $('#rotateLink').addEventListener('click', async () => {
    if (!confirm('Create a new invite link? The old link will stop working for new people.')) return;
    const r = await emit('host:rotate-invite');
    if (r.ok) { S.inviteToken = r.inviteToken; $('#inviteLink').value = inviteUrl(); toast('New invite link created', 'i-sync'); }
  });
  $('#closeRoomBtn').addEventListener('click', async () => {
    if (!confirm('Close this room for everyone? This cannot be undone.')) return;
    await emit('host:close');
    leaveLocal('You closed the room. Everyone has been disconnected.', 'Room closed');
  });

  /* =================================================================
     YouTube player + synchronization
     ================================================================= */
  let player = null, playerReady = false, ytLoading = false;
  let loadedUid = null, lastSeekAt = 0, playAttemptAt = 0;
  let primeOnly = false;
  const DRIFT = 0.6; // seconds of tolerated drift before re-seeking

  function ensurePlayer() {
    if (player || ytLoading) return;
    ytLoading = true;
    window.onYouTubeIframeAPIReady = () => {
      player = new YT.Player('yt', {
        width: '100%', height: '100%',
        playerVars: { controls: 0, disablekb: 1, playsinline: 1, rel: 0, modestbranding: 1, iv_load_policy: 3, fs: 0, autoplay: 0, origin: location.origin },
        events: {
          onReady: () => {
            playerReady = true;
            player.setVolume(Number($('#volume').value));
            $('#unlockBtn').disabled = false;
            $('#unlockBtn').textContent = 'Tap to start listening';
            syncPlayer(true);
          },
          onStateChange: onPlayerState,
          onError: onPlayerError,
        },
      });
    };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => toast('Could not load the YouTube player. Check your connection.', 'i-info', true);
    setTimeout(() => {
      if (playerReady) return;
      $('#unlockBtn').disabled = false;
      $('#unlockBtn').textContent = 'Continue';
      toast('The music player is slow to load – it will connect automatically.', 'i-info');
    }, 10000);
    document.head.appendChild(s);
  }

  // Must be called from a user gesture (tap) – mobile browsers require it for sound.
  function unlockAudio() {
    if (!playerReady) { $('#unlock').classList.remove('show'); return; }
    const firstTime = !S.unlocked;
    S.unlocked = true;
    $('#unlock').classList.remove('show');
    try {
      player.unMute();
      const tr = currentTrack();
      const pb = S.state && S.state.playback;
      if (tr && pb && pb.isPlaying) {
        if (loadedUid !== tr.uid) { loadedUid = tr.uid; player.loadVideoById({ videoId: tr.videoId, startSeconds: expectedPos() }); }
        else { player.seekTo(expectedPos(), true); player.playVideo(); }
        lastSeekAt = Date.now(); playAttemptAt = Date.now();
      } else if (tr && firstTime) {
        // prime the media element so later remote "play" commands are allowed (iOS)
        primeOnly = true;
        player.playVideo();
      }
    } catch {}
  }
  $('#unlockBtn').addEventListener('click', unlockAudio);

  function onPlayerState(e) {
    const tr = currentTrack();
    if (e.data === YT.PlayerState.PLAYING) {
      if (primeOnly) { primeOnly = false; const pb = S.state.playback; if (!pb.isPlaying) { player.pauseVideo(); player.seekTo(expectedPos(), true); } }
      if (S.role === 'host' && tr && tr.metaPending && tr.uid === loadedUid) {
        const d = player.getVideoData() || {};
        if (d.title) socket.emit('track:meta', { uid: tr.uid, title: d.title, author: d.author });
      }
    }
    if (e.data === YT.PlayerState.ENDED && tr && tr.uid === loadedUid && S.state.playback.isPlaying) {
      socket.emit('track:ended', { uid: tr.uid });
    }
  }
  function onPlayerError(e) {
    const tr = currentTrack();
    if (!tr) return;
    if (S.role === 'host') socket.emit('track:error', { uid: tr.uid, code: e.data });
  }

  function applyState(st) {
    if (!st) return;
    // Re-base the state on the local clock estimate of when the server sent it
    S.state = st;
    lastSeekAt = 0;
    renderTrack();
    renderQueue();
    syncPlayer(true);
  }

  function syncPlayer() {
    if (!playerReady || !S.state) return;
    const tr = currentTrack();
    const pb = S.state.playback;
    if (!tr) {
      if (loadedUid) { try { player.stopVideo(); } catch {} loadedUid = null; }
      return;
    }
    let target = expectedPos();

    if (loadedUid !== tr.uid) {
      loadedUid = tr.uid;
      if (pb.isPlaying && S.unlocked) { player.loadVideoById({ videoId: tr.videoId, startSeconds: target }); playAttemptAt = Date.now(); }
      else player.cueVideoById({ videoId: tr.videoId, startSeconds: target });
      lastSeekAt = Date.now();
      return;
    }

    const ps = player.getPlayerState();
    const cur = player.getCurrentTime() || 0;
    const dur = player.getDuration() || 0;
    if (dur && target > dur) target = dur;
    const sinceSeek = Date.now() - lastSeekAt;

    if (pb.isPlaying) {
      if (!S.unlocked || ps === YT.PlayerState.ENDED) return;
      if (ps !== YT.PlayerState.PLAYING && ps !== YT.PlayerState.BUFFERING) {
        if (Date.now() - playAttemptAt > 4000 && playAttemptAt && ps === YT.PlayerState.PAUSED) {
          // The browser blocked autoplay – ask for one more tap.
          $('#unlockTitle').textContent = 'Tap to resume';
          $('#unlockText').textContent = 'Your browser paused the audio. Tap to jump back in sync.';
          $('#unlockBtn').textContent = 'Resume in sync';
          $('#unlock').classList.add('show');
          S.unlocked = false;
          return;
        }
        if (Math.abs(cur - target) > DRIFT) player.seekTo(target, true);
        player.playVideo();
        if (!playAttemptAt || Date.now() - playAttemptAt > 6000) playAttemptAt = Date.now();
        lastSeekAt = Date.now();
        return;
      }
      if (ps === YT.PlayerState.PLAYING) playAttemptAt = 0;
      if (Math.abs(cur - target) > DRIFT && sinceSeek > 2500) {
        player.seekTo(target + 0.08, true); // small lead to cover seek latency
        lastSeekAt = Date.now();
      }
    } else {
      playAttemptAt = 0;
      if (ps === YT.PlayerState.PLAYING || ps === YT.PlayerState.BUFFERING) {
        if (primeOnly) return;
        player.pauseVideo();
      }
      if (ps !== YT.PlayerState.CUED && Math.abs(cur - target) > 0.5 && sinceSeek > 600) {
        player.seekTo(target, true);
        lastSeekAt = Date.now();
      }
    }
  }
  setInterval(syncPlayer, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { lastSeekAt = 0; syncPlayer(); } });

  /* ---------- progress UI ---------- */
  function paintRange(el) {
    const max = Number(el.max) || 1;
    el.style.setProperty('--p', `${(Number(el.value) / max) * 100}%`);
  }
  function tick() {
    if (S.state && !seeking) {
      const tr = currentTrack();
      const dur = playerReady && tr && loadedUid === tr.uid ? player.getDuration() || 0 : 0;
      const pos = tr ? Math.min(expectedPos(), dur || Infinity) : 0;
      seekEl.max = dur || 100;
      seekEl.value = dur ? pos : 0;
      paintRange(seekEl);
      $('#tCur').textContent = fmt(tr ? pos : 0);
      $('#tDur').textContent = fmt(dur);
    }
    setTimeout(tick, 250);
  }
  tick();

  /* ---------- local volume (each device controls its own) ---------- */
  const vol = $('#volume');
  vol.value = store.get('volume') ?? 100;
  paintRange(vol);
  vol.addEventListener('input', () => {
    paintRange(vol);
    store.set('volume', Number(vol.value));
    if (playerReady) { player.setVolume(Number(vol.value)); Number(vol.value) ? player.unMute() : player.mute(); }
    $('#volIcon').innerHTML = `<use href="#${Number(vol.value) ? 'i-vol' : 'i-mute'}"/>`;
  });
  $('#muteBtn').addEventListener('click', () => {
    if (!playerReady) return;
    if (player.isMuted()) { player.unMute(); $('#volIcon').innerHTML = '<use href="#i-vol"/>'; }
    else { player.mute(); $('#volIcon').innerHTML = '<use href="#i-mute"/>'; }
  });

  /* ---------- lock-screen metadata ---------- */
  function updateMediaSession(tr, playing) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = tr
        ? new MediaMetadata({ title: tr.title, artist: tr.artist || '', album: S.state.room.name, artwork: [{ src: tr.thumb, sizes: '480x360', type: 'image/jpeg' }] })
        : null;
      navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    } catch {}
  }

  window.addEventListener('popstate', () => location.reload());
  boot();

  // When a host creates a room, open the invite sheet once they've unlocked audio
  $('#unlockBtn').addEventListener('click', () => {
    if (S._openInviteOnEnter && S.role === 'host') { S._openInviteOnEnter = false; setTimeout(openModal, 350); }
  });
})();
