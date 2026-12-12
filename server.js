'use strict';
/**
 * SyncPlay – Listen Together
 * Room management, host approvals and synchronized playback over Socket.IO.
 *
 * Source of truth for playback lives on the server:
 *   playback = { isPlaying, position (seconds), updatedAt (server ms) }
 * Every client computes "where the song should be right now" from that,
 * corrected by its own measured clock offset to the server.
 */
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_QUEUE = 200;
const MAX_PENDING = 25;
const MAX_MEMBERS = 100;
const ROOM_IDLE_MS = 6 * 60 * 60 * 1000; // empty rooms are removed after 6h

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // YouTube embeds need the origin in the Referer header (error 153 otherwise)
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 20000 });

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
const rooms = new Map();
const now = () => Date.now();
const token = (bytes) => crypto.randomBytes(bytes).toString('base64url');
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const A = Buffer.from(a);
  const B = Buffer.from(b);
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
function cleanText(s, max = 30) {
  if (typeof s !== 'string') return '';
  return s.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
function reply(cb, payload) {
  if (typeof cb === 'function') cb(payload);
}
function currentPosition(room) {
  const pb = room.playback;
  return pb.isPlaying ? pb.position + (now() - pb.updatedAt) / 1000 : pb.position;
}
function setPlayback(room, isPlaying, position) {
  room.playback = { isPlaying: !!isPlaying, position: Math.max(0, position || 0), updatedAt: now() };
}
function numOr(x, fallback) {
  const n = Number(x);
  return Number.isFinite(n) && n >= 0 && n < 60 * 60 * 24 ? n : fallback;
}

/* ------------------------------------------------------------------ */
/* Track metadata (YouTube oEmbed – no API key required)               */
/* ------------------------------------------------------------------ */
const metaCache = new Map();
function parseTitle(raw = '', author = '') {
  let title = String(raw)
    .replace(/\s*[\(\[][^\)\]]*(official|lyric|lyrics|audio|video|visualizer|hd|4k|mv)[^\)\]]*[\)\]]/gi, '')
    .trim();
  let artist = String(author).replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
  const m = title.match(/^(.+?)\s+[-–—|]\s+(.+)$/);
  if (m) {
    artist = m[1].trim();
    title = m[2].trim();
  }
  return { title: (title || raw || 'Unknown track').slice(0, 120), artist: (artist || 'Unknown artist').slice(0, 80) };
}
async function fetchMeta(videoId) {
  if (metaCache.has(videoId)) return metaCache.get(videoId);
  try {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error('oembed ' + r.status);
    const j = await r.json();
    const meta = parseTitle(j.title, j.author_name);
    metaCache.set(videoId, meta);
    return meta;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Room model                                                          */
/* ------------------------------------------------------------------ */
function createRoom(hostName, roomName) {
  let id;
  do id = token(6); while (rooms.has(id)); // 8 URL-safe chars
  const room = {
    id,
    name: roomName || `${hostName}'s room`,
    hostName,
    hostKey: token(24), // secret that proves you are the host
    inviteToken: token(18), // secret embedded in the invite link (rotatable)
    hostSockets: new Set(),
    members: new Map(), // memberId -> { id, name, token, sockets:Set, joinedAt }
    pending: new Map(), // requestId -> { id, name, socketId, at }
    queue: [],
    index: -1,
    playback: { isPlaying: false, position: 0, updatedAt: now() },
    createdAt: now(),
    lastSeen: now(),
  };
  rooms.set(id, room);
  return room;
}

function publicState(room) {
  return {
    room: { id: room.id, name: room.name, hostName: room.hostName },
    queue: room.queue,
    index: room.index,
    playback: room.playback,
    serverTime: now(),
  };
}
function membersList(room) {
  const list = [{ id: 'host', name: room.hostName, role: 'host', online: room.hostSockets.size > 0 }];
  for (const m of room.members.values()) {
    list.push({ id: m.id, name: m.name, role: 'member', online: m.sockets.size > 0, joinedAt: m.joinedAt });
  }
  return list;
}
function pendingList(room) {
  return [...room.pending.values()].map((p) => ({ id: p.id, name: p.name, at: p.at }));
}
const broadcastState = (room) => io.to(`r:${room.id}`).emit('state', publicState(room));
const broadcastMembers = (room) => io.to(`r:${room.id}`).emit('members', membersList(room));
const emitPending = (room) => io.to(`h:${room.id}`).emit('pending', pendingList(room));
const notify = (room, payload) => io.to(`r:${room.id}`).emit('notify', payload);

function advance(room) {
  if (room.index < room.queue.length - 1) {
    room.index += 1;
    setPlayback(room, true, 0);
  } else {
    setPlayback(room, false, 0); // end of queue
  }
}

function closeRoom(room, reason = 'The host closed this room') {
  io.to(`r:${room.id}`).emit('room:closed', { reason });
  for (const p of room.pending.values()) io.to(p.socketId).emit('room:closed', { reason });
  io.in(`r:${room.id}`).socketsLeave(`r:${room.id}`);
  io.in(`h:${room.id}`).socketsLeave(`h:${room.id}`);
  rooms.delete(room.id);
}

/* ------------------------------------------------------------------ */
/* REST API                                                            */
/* ------------------------------------------------------------------ */
const createLimiter = new Map(); // ip -> { count, resetAt }
app.post('/api/rooms', (req, res) => {
  const ip = req.ip || 'x';
  const rec = createLimiter.get(ip) || { count: 0, resetAt: now() + 3600_000 };
  if (now() > rec.resetAt) Object.assign(rec, { count: 0, resetAt: now() + 3600_000 });
  if (++rec.count > 30) return res.status(429).json({ error: 'Too many rooms created. Try again later.' });
  createLimiter.set(ip, rec);

  const hostName = cleanText(req.body && req.body.hostName);
  const roomName = cleanText(req.body && req.body.roomName, 40);
  if (!hostName) return res.status(400).json({ error: 'Please enter your name.' });
  const room = createRoom(hostName, roomName);
  res.json({ roomId: room.id, hostKey: room.hostKey, inviteToken: room.inviteToken, name: room.name });
});

app.get('/api/rooms/:id', (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: 'This room does not exist or has been closed.' });
  if (!safeEqual(String(req.query.t || ''), room.inviteToken)) {
    return res.status(403).json({ error: 'This invite link is invalid or has been replaced by the host.' });
  }
  const online = [...room.members.values()].filter((m) => m.sockets.size).length + (room.hostSockets.size ? 1 : 0);
  res.json({ name: room.name, hostName: room.hostName, online });
});

app.get('/healthz', (req, res) => res.json({ ok: true, rooms: rooms.size }));

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', index: false }));
const sendApp = (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html'));
app.get('/', sendApp);
app.get('/r/:id', sendApp);

/* ------------------------------------------------------------------ */
/* Realtime                                                            */
/* ------------------------------------------------------------------ */
io.on('connection', (socket) => {
  socket.data = {};
  const getRoom = () => rooms.get(socket.data.roomId);
  const isHost = () => socket.data.role === 'host';
  const isInRoom = () => socket.data.role === 'host' || socket.data.role === 'member';

  function detach() {
    const { roomId, role, memberId, requestId } = socket.data || {};
    socket.data = {};
    const room = rooms.get(roomId);
    if (!room) return;
    room.lastSeen = now();
    if (role === 'host') {
      room.hostSockets.delete(socket.id);
      socket.leave(`r:${roomId}`);
      socket.leave(`h:${roomId}`);
      broadcastMembers(room);
    } else if (role === 'member') {
      const m = room.members.get(memberId);
      if (m) m.sockets.delete(socket.id);
      socket.leave(`r:${roomId}`);
      broadcastMembers(room);
    } else if (role === 'pending') {
      if (room.pending.delete(requestId)) emitPending(room);
    }
  }

  // Clock sync: client measures RTT and offset against this
  socket.on('time:ping', (cb) => reply(cb, now()));

  socket.on('host:auth', (data = {}, cb) => {
    const room = rooms.get(data.roomId);
    if (!room || !safeEqual(data.hostKey, room.hostKey)) return reply(cb, { ok: false, error: 'Room not found or access denied.' });
    detach();
    socket.data = { roomId: room.id, role: 'host' };
    room.hostSockets.add(socket.id);
    socket.join(`r:${room.id}`);
    socket.join(`h:${room.id}`);
    room.lastSeen = now();
    reply(cb, {
      ok: true,
      role: 'host',
      name: room.hostName,
      inviteToken: room.inviteToken,
      state: publicState(room),
      members: membersList(room),
      pending: pendingList(room),
    });
    broadcastMembers(room);
  });

  socket.on('join:request', (data = {}, cb) => {
    const room = rooms.get(data.roomId);
    if (!room) return reply(cb, { ok: false, error: 'This room does not exist or has been closed.' });
    if (!safeEqual(data.inviteToken, room.inviteToken)) return reply(cb, { ok: false, error: 'This invite link is invalid or has been replaced by the host.' });
    const name = cleanText(data.name);
    if (!name) return reply(cb, { ok: false, error: 'Please enter your name.' });
    if (room.pending.size >= MAX_PENDING) return reply(cb, { ok: false, error: 'Too many people are waiting. Try again in a moment.' });
    if (room.members.size >= MAX_MEMBERS) return reply(cb, { ok: false, error: 'This room is full.' });
    detach();
    const req = { id: token(9), name, socketId: socket.id, at: now() };
    room.pending.set(req.id, req);
    socket.data = { roomId: room.id, role: 'pending', requestId: req.id };
    reply(cb, { ok: true, requestId: req.id, hostName: room.hostName });
    emitPending(room);
    io.to(`h:${room.id}`).emit('notify', { type: 'request', name });
  });

  socket.on('join:cancel', () => detach());

  socket.on('join:decide', (data = {}, cb) => {
    const room = getRoom();
    if (!room || !isHost()) return reply(cb, { ok: false, error: 'Only the host can do that.' });
    const req = room.pending.get(data.requestId);
    if (!req) return reply(cb, { ok: false, error: 'That request is no longer pending.' });
    room.pending.delete(req.id);
    const target = io.sockets.sockets.get(req.socketId);
    if (data.approve) {
      const m = { id: token(9), name: req.name, token: token(24), sockets: new Set(), joinedAt: now() };
      room.members.set(m.id, m);
      if (target) {
        target.data = {};
        target.emit('join:approved', { roomId: room.id, memberId: m.id, memberToken: m.token, name: m.name });
      }
    } else if (target) {
      target.data = {};
      target.emit('join:rejected', { hostName: room.hostName });
    }
    emitPending(room);
    broadcastMembers(room);
    reply(cb, { ok: true });
  });

  socket.on('member:auth', (data = {}, cb) => {
    const room = rooms.get(data.roomId);
    const m = room && room.members.get(data.memberId);
    if (!m || !safeEqual(data.memberToken, m.token)) return reply(cb, { ok: false, error: 'Your access to this room has ended.' });
    detach();
    socket.data = { roomId: room.id, role: 'member', memberId: m.id };
    const wasOffline = m.sockets.size === 0;
    m.sockets.add(socket.id);
    socket.join(`r:${room.id}`);
    room.lastSeen = now();
    reply(cb, { ok: true, role: 'member', name: m.name, state: publicState(room), members: membersList(room) });
    broadcastMembers(room);
    if (wasOffline) socket.to(`r:${room.id}`).emit('notify', { type: 'joined', name: m.name });
  });

  socket.on('member:leave', (data, cb) => {
    const room = getRoom();
    if (!room || socket.data.role !== 'member') return reply(cb, { ok: false });
    const m = room.members.get(socket.data.memberId);
    detach();
    if (m) {
      room.members.delete(m.id);
      for (const sid of m.sockets) {
        const s = io.sockets.sockets.get(sid);
        if (s) { s.leave(`r:${room.id}`); s.data = {}; s.emit('kicked', { reason: 'You left the room.' }); }
      }
      broadcastMembers(room);
      notify(room, { type: 'left', name: m.name });
    }
    reply(cb, { ok: true });
  });

  socket.on('host:kick', (data = {}, cb) => {
    const room = getRoom();
    if (!room || !isHost()) return reply(cb, { ok: false });
    const m = room.members.get(data.memberId);
    if (!m) return reply(cb, { ok: false });
    room.members.delete(m.id);
    for (const sid of m.sockets) {
      const s = io.sockets.sockets.get(sid);
      if (s) { s.leave(`r:${room.id}`); s.data = {}; s.emit('kicked', { reason: 'The host removed you from the room.' }); }
    }
    broadcastMembers(room);
    notify(room, { type: 'removed', name: m.name });
    reply(cb, { ok: true });
  });

  socket.on('host:rotate-invite', (data, cb) => {
    const room = getRoom();
    if (!room || !isHost()) return reply(cb, { ok: false });
    room.inviteToken = token(18);
    io.to(`h:${room.id}`).emit('invite', { inviteToken: room.inviteToken });
    reply(cb, { ok: true, inviteToken: room.inviteToken });
  });

  socket.on('host:close', (data, cb) => {
    const room = getRoom();
    if (!room || !isHost()) return reply(cb, { ok: false });
    reply(cb, { ok: true });
    closeRoom(room);
  });

  /* ---------------- Playback controls (host only) ---------------- */
  const control = (event, fn) =>
    socket.on(event, (data, cb) => {
      const room = getRoom();
      if (!room || !isHost()) return reply(cb, { ok: false, error: 'Only the host can control playback.' });
      try {
        fn(room, data && typeof data === 'object' ? data : {});
        room.lastSeen = now();
        broadcastState(room);
        reply(cb, { ok: true });
      } catch (e) {
        reply(cb, { ok: false, error: e.message });
      }
    });

  control('ctl:play', (room, d) => {
    if (!room.queue.length) throw new Error('Add a song to the queue first.');
    if (room.index < 0) { room.index = 0; return setPlayback(room, true, 0); }
    setPlayback(room, true, numOr(d.position, currentPosition(room)));
  });
  control('ctl:pause', (room, d) => setPlayback(room, false, numOr(d.position, currentPosition(room))));
  control('ctl:seek', (room, d) => {
    if (room.index < 0) throw new Error('Nothing is playing.');
    setPlayback(room, room.playback.isPlaying, numOr(d.position, currentPosition(room)));
  });
  control('ctl:load', (room, d) => {
    const i = room.queue.findIndex((t) => t.uid === d.uid);
    if (i < 0) throw new Error('Track not found.');
    room.index = i;
    setPlayback(room, true, 0);
  });
  control('ctl:next', (room) => {
    if (room.index >= room.queue.length - 1) throw new Error('This is the last song in the queue.');
    advance(room);
  });
  control('ctl:prev', (room) => {
    if (room.index < 0) throw new Error('Nothing is playing.');
    if (currentPosition(room) > 3 || room.index === 0) return setPlayback(room, room.playback.isPlaying, 0);
    room.index -= 1;
    setPlayback(room, true, 0);
  });
  control('ctl:add', (room, d) => {
    const videoId = String(d.videoId || '');
    if (!VIDEO_ID.test(videoId)) throw new Error('That does not look like a valid YouTube link.');
    if (room.queue.length >= MAX_QUEUE) throw new Error('The queue is full.');
    const cached = metaCache.get(videoId);
    const track = {
      uid: token(6),
      videoId,
      title: cached ? cached.title : 'Loading…',
      artist: cached ? cached.artist : '',
      thumb: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      metaPending: !cached,
    };
    if (d.playNext && room.index >= 0) room.queue.splice(room.index + 1, 0, track);
    else room.queue.push(track);
    if (room.index < 0) {
      room.index = room.queue.indexOf(track);
      setPlayback(room, true, 0);
    }
    if (!cached) {
      fetchMeta(videoId).then((meta) => {
        if (!meta || !rooms.has(room.id)) return;
        for (const t of room.queue) if (t.videoId === videoId && t.metaPending) Object.assign(t, meta, { metaPending: false });
        broadcastState(room);
      });
    }
  });
  control('ctl:remove', (room, d) => {
    const i = room.queue.findIndex((t) => t.uid === d.uid);
    if (i < 0) throw new Error('Track not found.');
    room.queue.splice(i, 1);
    if (i < room.index) room.index -= 1;
    else if (i === room.index) {
      if (!room.queue.length) { room.index = -1; setPlayback(room, false, 0); }
      else {
        if (room.index >= room.queue.length) room.index = room.queue.length - 1;
        setPlayback(room, room.playback.isPlaying, 0);
      }
    }
  });
  control('ctl:move', (room, d) => {
    const from = room.queue.findIndex((t) => t.uid === d.uid);
    const dir = d.dir === 'up' ? -1 : 1;
    const to = from + dir;
    if (from < 0 || to < 0 || to >= room.queue.length) throw new Error('Cannot move there.');
    const current = room.queue[room.index];
    [room.queue[from], room.queue[to]] = [room.queue[to], room.queue[from]];
    room.index = room.queue.indexOf(current);
  });

  // Host's player can fill in title/artist if oEmbed was unavailable
  socket.on('track:meta', (d = {}) => {
    const room = getRoom();
    if (!room || !isHost()) return;
    const t = room.queue.find((x) => x.uid === d.uid);
    if (!t || !t.metaPending) return;
    const meta = parseTitle(cleanText(d.title, 160), cleanText(d.author, 80));
    Object.assign(t, meta, { metaPending: false });
    broadcastState(room);
  });

  // Any connected listener can report the end of the current track (deduped by uid)
  socket.on('track:ended', (d = {}) => {
    const room = getRoom();
    if (!room || !isInRoom()) return;
    const cur = room.queue[room.index];
    if (!cur || cur.uid !== d.uid || !room.playback.isPlaying) return;
    if (currentPosition(room) < 3) return;
    advance(room);
    broadcastState(room);
  });

  // Unplayable video (embedding disabled etc.) – host's report skips it
  socket.on('track:error', (d = {}) => {
    const room = getRoom();
    if (!room || !isHost()) return;
    const cur = room.queue[room.index];
    if (!cur || cur.uid !== d.uid) return;
    cur.error = true;
    notify(room, { type: 'error', name: cur.title });
    advance(room);
    broadcastState(room);
  });

  socket.on('disconnect', detach);
});

/* Remove abandoned rooms */
setInterval(() => {
  const t = now();
  for (const room of rooms.values()) {
    const anyoneOnline = room.hostSockets.size > 0 || [...room.members.values()].some((m) => m.sockets.size > 0);
    if (!anyoneOnline && t - room.lastSeen > ROOM_IDLE_MS) closeRoom(room, 'This room expired.');
  }
  for (const [ip, rec] of createLimiter) if (t > rec.resetAt) createLimiter.delete(ip);
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => console.log(`SyncPlay listening on http://localhost:${PORT}`));
