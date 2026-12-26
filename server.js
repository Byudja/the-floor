const crypto = require('crypto');
const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.join(__dirname, 'public');

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use(express.static(PUBLIC_DIR));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 15e6,
});

const rooms = new Map();

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
}

function makeDefaultState(timeLimit = 45, penalty = 3) {
  return {
    timeLimit,
    penalty,
    teams: [
      { id: 1, name: 'Команда А', score: 0 },
      { id: 2, name: 'Команда Б', score: 0 },
    ],
    players: {}, // clientId -> { nick, teamId, connected }
    categories: [
      {
        id: 101,
        name: 'Автомобили',
        status: 'available',
        items: [
          { type: 'text', label: 'BMW (пример)', answer: 'BMW' },
          { type: 'text', label: 'ВАЗ-2107 (пример)', answer: 'ВАЗ-2107' },
          { type: 'text', label: 'Toyota (пример)', answer: 'Toyota' },
        ],
      },
      {
        id: 102,
        name: 'Фильмы',
        status: 'available',
        items: [
          { type: 'text', label: 'Матрица (пример)', answer: 'Матрица' },
          { type: 'text', label: 'Начало (пример)', answer: 'Начало' },
        ],
      },
    ],
    duel: {
      catId: null,
      selectedCatId: null,
      catName: '',
      p1Id: 1,
      p2Id: 2,
      p1Name: 'Команда А',
      p2Name: 'Команда Б',
      t1: timeLimit,
      t2: timeLimit,
      turn: 1,
      running: false,
      started: false,
      items: [],
      idx: 0,
      winnerText: '',
    },
    screen: 'lobby',
    version: 1,
  };
}

function genRoomCode() {
  let code = '';
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

function buildInviteUrl(req, code) {
  const hostHeader = req?.headers?.host;
  if (hostHeader && !hostHeader.startsWith('localhost') && !hostHeader.startsWith('127.0.0.1')) {
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return `${proto}://${hostHeader}/?room=${code}`;
  }
  return `http://${getLanIp()}:${PORT}/?room=${code}`;
}

function sanitizePlayerDuelView(state) {
  const duel = state.duel || {};
  const items = Array.isArray(duel.items)
    ? duel.items.map((item) => ({ type: item.type, label: item.label, src: item.src }))
    : [];
  return {
    ...state,
    duel: {
      ...duel,
      items: duel.started ? items : [],
    },
  };
}

function emitRoomState(room) {
  const hostSocket = room.hostSocketId ? io.sockets.sockets.get(room.hostSocketId) : null;
  if (hostSocket) {
    hostSocket.emit('room:state', {
      code: room.code,
      state: room.state,
      hostConnected: true,
      playersCount: room.sockets.size,
    });
  }
  const playerState = sanitizePlayerDuelView(room.state);
  room.sockets.forEach((socketId) => {
    if (socketId === room.hostSocketId) return;
    io.to(socketId).emit('room:state', {
      code: room.code,
      state: playerState,
      hostConnected: Boolean(room.hostSocketId),
      playersCount: room.sockets.size,
    });
  });
}

app.get('/api/info', (req, res) => {
  const ip = getLanIp();
  res.json({ ip, port: PORT, baseUrl: `http://${ip}:${PORT}` });
});

app.post('/api/rooms', (req, res) => {
  const timeLimit = Math.max(10, Math.min(300, Number(req.body?.timeLimit) || 45));
  const penalty = Math.max(0, Math.min(30, Number(req.body?.penalty) || 3));
  const code = genRoomCode();
  const hostToken = crypto.randomBytes(16).toString('hex');
  const room = {
    code,
    hostToken,
    hostSocketId: null,
    sockets: new Set(),
    state: makeDefaultState(timeLimit, penalty),
    updatedAt: Date.now(),
  };
  rooms.set(code, room);

  res.status(201).json({
    code,
    hostToken,
    inviteUrl: buildInviteUrl(req, code),
    state: room.state,
  });
});

app.get('/api/rooms/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: 'Комната не найдена' });
  res.json({
    code,
    inviteUrl: buildInviteUrl(req, code),
    hostConnected: Boolean(room.hostSocketId),
    state: sanitizePlayerDuelView(room.state),
  });
});

io.on('connection', (socket) => {
  socket.on('host:attach', ({ code, hostToken }, cb) => {
    const roomCode = String(code || '').trim().toUpperCase();
    const room = rooms.get(roomCode);
    if (!room || room.hostToken !== hostToken) {
      return cb?.({ ok: false, error: 'Неверный код комнаты или токен хоста' });
    }
    socket.data.code = roomCode;
    socket.data.role = 'host';
    room.hostSocketId = socket.id;
    room.sockets.add(socket.id);
    socket.join(roomCode);
    room.updatedAt = Date.now();

    emitRoomState(room);
    cb?.({
      ok: true,
      code: roomCode,
      inviteUrl: `http://${getLanIp()}:${PORT}/?room=${roomCode}`,
      state: room.state,
    });
  });

  socket.on('player:join', ({ code, clientId, nick, teamId }, cb) => {
    const roomCode = String(code || '').trim().toUpperCase();
    const room = rooms.get(roomCode);
    if (!room) return cb?.({ ok: false, error: 'Комната не найдена' });

    const cid = String(clientId || socket.id).slice(0, 32);
    const safeNick = String(nick || 'Игрок').trim().slice(0, 32) || 'Игрок';

    socket.data.code = roomCode;
    socket.data.role = 'player';
    socket.data.clientId = cid;
    room.sockets.add(socket.id);
    socket.join(roomCode);

    room.state.players[cid] = {
      nick: safeNick,
      teamId: teamId ?? room.state.teams[0]?.id ?? null,
      connected: true,
    };
    room.state.version += 1;
    room.updatedAt = Date.now();

    emitRoomState(room);
    cb?.({ ok: true, code: roomCode, state: sanitizePlayerDuelView(room.state) });
  });

  socket.on('player:profile', ({ nick, teamId }) => {
    const room = rooms.get(socket.data.code);
    if (!room || socket.data.role !== 'player' || !socket.data.clientId) return;

    const prev = room.state.players[socket.data.clientId] || {};
    room.state.players[socket.data.clientId] = {
      nick: nick !== undefined ? (String(nick).trim().slice(0, 32) || 'Игрок') : prev.nick,
      teamId: teamId !== undefined ? teamId : prev.teamId,
      connected: true,
    };
    room.state.version += 1;
    room.updatedAt = Date.now();
    emitRoomState(room);
  });

  socket.on('player:pick_category', ({ catId }) => {
    const room = rooms.get(socket.data.code);
    if (!room || socket.data.role !== 'player') return;

    const cat = room.state.categories.find((c) => c.id === catId);
    if (!cat || cat.status === 'banned') return;

    room.state.duel.selectedCatId = catId;
    room.state.version += 1;
    room.updatedAt = Date.now();
    emitRoomState(room);
  });

  socket.on('host:sync_state', ({ nextState }, cb) => {
    const room = rooms.get(socket.data.code);
    if (!room || socket.data.role !== 'host' || room.hostSocketId !== socket.id) {
      return cb?.({ ok: false, error: 'Недостаточно прав' });
    }
    if (!nextState || typeof nextState !== 'object') {
      return cb?.({ ok: false, error: 'Некорректное состояние' });
    }

    const mergedPlayers = nextState.players || room.state.players;
    room.state = {
      ...room.state,
      ...nextState,
      players: mergedPlayers,
      version: (room.state.version || 0) + 1,
    };
    room.updatedAt = Date.now();
    emitRoomState(room);
    cb?.({ ok: true, version: room.state.version });
  });

  socket.on('host:duel_tick', ({ t1, t2, turn, running, started, idx, winnerText }) => {
    const room = rooms.get(socket.data.code);
    if (!room || socket.data.role !== 'host' || room.hostSocketId !== socket.id) return;

    Object.assign(room.state.duel, {
      ...(typeof t1 === 'number' ? { t1 } : {}),
      ...(typeof t2 === 'number' ? { t2 } : {}),
      ...(turn !== undefined ? { turn } : {}),
      ...(running !== undefined ? { running } : {}),
      ...(started !== undefined ? { started } : {}),
      ...(idx !== undefined ? { idx } : {}),
      ...(winnerText !== undefined ? { winnerText } : {}),
    });
    room.updatedAt = Date.now();
    io.to(room.code).emit('duel:tick', {
      t1: room.state.duel.t1,
      t2: room.state.duel.t2,
      turn: room.state.duel.turn,
      running: room.state.duel.running,
      started: room.state.duel.started,
      idx: room.state.duel.idx,
      winnerText: room.state.duel.winnerText,
    });
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.code);
    if (!room) return;

    room.sockets.delete(socket.id);
    if (room.hostSocketId === socket.id) {
      room.hostSocketId = null;
      room.state.duel.running = false;
      io.to(room.code).emit('host:disconnected');
    } else if (socket.data.role === 'player' && socket.data.clientId) {
      const p = room.state.players[socket.data.clientId];
      if (p) {
        p.connected = false;
        room.state.version += 1;
        emitRoomState(room);
      }
    }
  });
});

setInterval(() => {
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  for (const [code, room] of rooms.entries()) {
    if (room.sockets.size === 0 && room.updatedAt < cutoff) {
      rooms.delete(code);
    }
  }
}, 60 * 60 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanIp();
  console.log('=======================================================');
  console.log('  ВРЕМЯ — ДЕНЬГИ // Socket.io сервер запущен');
  console.log(`  ПК:       http://localhost:${PORT}`);
  console.log(`  Телефоны: http://${lanIp}:${PORT}`);
  console.log('=======================================================');
});
