const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SIDES = ['scientists', 'aliens'];
const MAX_PLAYERS = 8;
const GUESS_LIMIT = 3;
const ROUNDS_TO_WIN = 3;
const MAX_ROUNDS = 5;

// Three-word messages. Only the aliens see the message during play.
const MESSAGES = [
  'SEND WATER HOME',
  'ALPHA SIGNAL RETURN',
  'ANSWER THE SILENCE',
  'LIGHT ON THE RIM',
  'THE SECOND MOON',
  'FOLD THE SKY',
  'WE ARE LISTENING',
  'BLUE STONE RISING',
  'DO NOT LAND',
  'ECHO IN THE DEEP',
  'ORBIT IS DEAD',
  'GIVE US TIME',
];

// QR codes point phones at this address. Set PUBLIC_URL when hosting online.
function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}
const BASE_URL = process.env.PUBLIC_URL || `http://${lanAddress()}:${PORT}`;

const rooms = new Map();   // code -> room
const streams = new Map(); // code -> Map(playerId -> response)

function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function normalizeCode(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeText(value) {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, ' ');
}

function createRoom(code) {
  const room = {
    code,
    phase: 'lobby', // lobby | clues | guess | reveal | over
    players: [],
    round: 0,
    score: { scientists: 0, aliens: 0 },
    target: null,
    clues: [],
    guesses: [],
    used: [],
    history: [],
    lastResult: null,
    winner: null,
  };
  rooms.set(code, room);
  return room;
}

function startRound(room) {
  const pool = MESSAGES.filter((m) => !room.used.includes(m));
  const source = pool.length ? pool : MESSAGES;
  room.target = source[crypto.randomInt(source.length)];
  room.used.push(room.target);
  room.round += 1;
  room.clues = [];
  room.guesses = [];
  room.lastResult = null;
  room.phase = 'clues';
}

function endRound(room, winnerSide, reason) {
  room.score[winnerSide] += 1;
  room.lastResult = { winnerSide, reason, target: room.target };
  room.history.push({ round: room.round, target: room.target, winnerSide, reason });
  room.phase = 'reveal';
}

function gameOver(room) {
  return (
    room.score.scientists >= ROUNDS_TO_WIN ||
    room.score.aliens >= ROUNDS_TO_WIN ||
    room.round >= MAX_ROUNDS
  );
}

// Returns an error message string, or null when the action worked.
function handleAction(room, player, body) {
  switch (body.type) {
    case 'start': {
      if (room.phase !== 'lobby') return 'The game has already started.';
      const hasScientists = room.players.some((p) => p.side === 'scientists');
      const hasAliens = room.players.some((p) => p.side === 'aliens');
      if (!hasScientists || !hasAliens) return 'Each side needs at least one player.';
      room.score = { scientists: 0, aliens: 0 };
      room.history = [];
      room.winner = null;
      startRound(room);
      return null;
    }

    case 'clue': {
      if (room.phase !== 'clues') return 'Clues are not open right now.';
      if (player.side !== 'aliens') return 'Only aliens send clues.';
      if (room.clues.some((c) => c.playerId === player.id)) return 'You already sent a clue this round.';
      const word = normalizeText(body.text);
      if (!/^[A-Z]{2,15}$/.test(word)) return 'A clue is one word, letters only, 2 to 15 letters.';
      if (room.target.split(' ').includes(word)) return 'Pick a word that is not in the message.';
      room.clues.push({ playerId: player.id, name: player.name, text: word });
      const aliens = room.players.filter((p) => p.side === 'aliens');
      if (aliens.every((a) => room.clues.some((c) => c.playerId === a.id))) {
        room.phase = 'guess';
      }
      return null;
    }

    case 'guess': {
      if (room.phase !== 'guess') return 'Guesses are not open right now.';
      if (player.side !== 'scientists') return 'Only scientists guess.';
      const text = normalizeText(body.text);
      if (!text) return 'Type a guess first.';
      room.guesses.push({ playerId: player.id, name: player.name, text });
      if (text === room.target) {
        endRound(room, 'scientists', 'decoded');
      } else if (room.guesses.length >= GUESS_LIMIT) {
        endRound(room, 'aliens', 'out of guesses');
      }
      return null;
    }

    case 'next': {
      if (room.phase !== 'reveal') return 'The round is not over yet.';
      if (gameOver(room)) {
        room.phase = 'over';
        if (room.score.scientists > room.score.aliens) room.winner = 'scientists';
        else if (room.score.aliens > room.score.scientists) room.winner = 'aliens';
        else room.winner = 'draw';
      } else {
        startRound(room);
      }
      return null;
    }

    default:
      return 'Unknown action.';
  }
}

// What one player is allowed to see. Aliens see the secret message during play.
function viewFor(room, player) {
  const isAlien = player && player.side === 'aliens';
  const showTarget = room.target && (isAlien || room.phase === 'reveal');
  return {
    room: room.code,
    phase: room.phase,
    round: room.round,
    maxRounds: MAX_ROUNDS,
    roundsToWin: ROUNDS_TO_WIN,
    guessLimit: GUESS_LIMIT,
    maxPlayers: MAX_PLAYERS,
    score: room.score,
    winner: room.winner,
    finalRound: gameOver(room),
    players: room.players.map((p) => ({ id: p.id, name: p.name, side: p.side })),
    you: player ? { id: player.id, name: player.name, side: player.side } : null,
    youSubmittedClue: !!(player && room.clues.some((c) => c.playerId === player.id)),
    target: showTarget ? room.target : null,
    clues: room.clues.map((c) => ({ name: c.name, text: c.text })),
    guesses: room.guesses.map((g) => ({ name: g.name, text: g.text })),
    result: room.lastResult,
    history: room.history,
  };
}

function broadcast(code) {
  const room = rooms.get(code);
  const subs = streams.get(code);
  if (!room || !subs) return;
  for (const [playerId, res] of subs) {
    const player = room.players.find((p) => p.id === playerId);
    res.write(`data: ${JSON.stringify(viewFor(room, player))}\n\n`);
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 10000) {
        req.destroy();
        reject(new Error('Request is too large.'));
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('Bad request.'));
      }
    });
  });
}

async function handleJoin(req, res) {
  const body = await readBody(req);
  const name = String(body.name || '').trim().slice(0, 16);
  const side = body.side;
  if (!name) return sendJson(res, 400, { error: 'Enter a name.' });
  if (!SIDES.includes(side)) return sendJson(res, 400, { error: 'Pick a side.' });

  let room;
  if (body.create) {
    room = createRoom(newCode());
  } else {
    const code = normalizeCode(body.room);
    if (!code) return sendJson(res, 400, { error: 'Enter a room code.' });
    room = rooms.get(code);
    if (!room) return sendJson(res, 404, { error: 'No room has that code.' });
    if (room.phase !== 'lobby') return sendJson(res, 409, { error: 'That game has already started.' });
    if (room.players.length >= MAX_PLAYERS) return sendJson(res, 409, { error: 'That room is full.' });
  }

  const taken = room.players.some((p) => p.name.toLowerCase() === name.toLowerCase());
  if (taken) return sendJson(res, 409, { error: 'Someone in this room already uses that name.' });

  const player = { id: crypto.randomUUID(), name, side };
  room.players.push(player);
  broadcast(room.code);
  sendJson(res, 200, { room: room.code, playerId: player.id });
}

async function handleActionRequest(req, res) {
  const body = await readBody(req);
  const code = normalizeCode(body.room);
  const room = rooms.get(code);
  const player = room && room.players.find((p) => p.id === body.playerId);
  if (!player) return sendJson(res, 403, { error: 'Rejoin the room and try again.' });
  const error = handleAction(room, player, body);
  if (error) return sendJson(res, 400, { error });
  broadcast(code);
  sendJson(res, 200, { ok: true });
}

function openStream(req, res, url) {
  const code = normalizeCode(url.searchParams.get('room'));
  const playerId = url.searchParams.get('player');
  const room = rooms.get(code);
  const player = room && room.players.find((p) => p.id === playerId);
  if (!player) {
    res.writeHead(404);
    return res.end();
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  if (!streams.has(code)) streams.set(code, new Map());
  const subs = streams.get(code);
  subs.set(playerId, res);
  res.write(`data: ${JSON.stringify(viewFor(room, player))}\n\n`);

  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    // Only remove this connection; a reconnect may have replaced it already.
    if (subs.get(playerId) === res) subs.delete(playerId);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      const html = await fs.promises.readFile(path.join(PUBLIC_DIR, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (req.method === 'GET' && url.pathname === '/api/info') {
      return sendJson(res, 200, { baseUrl: BASE_URL, maxPlayers: MAX_PLAYERS });
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return openStream(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/join') return await handleJoin(req, res);
    if (req.method === 'POST' && url.pathname === '/api/action') return await handleActionRequest(req, res);
    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    sendJson(res, 400, { error: err.message || 'Something went wrong.' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Signal Room is running on port ${PORT}`);
  console.log(`Players join at ${BASE_URL}`);
});
