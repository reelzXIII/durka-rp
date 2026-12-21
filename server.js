const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname)));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const PORT = process.env.PORT || 3000;

// ===== ИГРОВОЕ СОСТОЯНИЕ =====
const players = {};          // socketId -> playerData
const doors = {};            // doorId -> { open: bool, locked: bool, allowedRoles: [] }
const bloodPuddles = [];     // { id, x, z, time }
const crates = [];           // ящики (оружие / припасы)
const craftStations = {};    // id -> { type, contents }
const worldChat = [];        // последние сообщения РП-чата
const MAX_CHAT = 40;

// Инициализация дверей
function initDoors() {
  const doorDefs = [
    { id: 'cell_1', allowed: ['Тюремщик', 'Главный охранник', 'Менеджер'] },
    { id: 'cell_2', allowed: ['Тюремщик', 'Главный охранник', 'Менеджер'] },
    { id: 'cell_3', allowed: ['Тюремщик', 'Главный охранник', 'Менеджер'] },
    { id: 'karcer', allowed: ['Тюремщик', 'Главный охранник', 'Менеджер'] },
    { id: 'armory_main', allowed: ['Охранник', 'Главный охранник', 'Оружейник', 'Менеджер', 'Снабженец'] },
    { id: 'armory_black', allowed: ['Снабженец', 'Оружейник', 'Менеджер'] },
    { id: 'security', allowed: ['Охранник', 'Главный охранник', 'Менеджер'] },
    { id: 'medblock', allowed: ['Врач', 'Хирург', 'Лаборант', 'Менеджер'] },
    { id: 'manager', allowed: ['Менеджер'] },
    { id: 'cafeteria', allowed: [] },
    { id: 'storage_food', allowed: ['Повар', 'Менеджер'] },
    { id: 'cleaner', allowed: ['Уборщик', 'Менеджер'] },
    { id: 'supply_base', allowed: ['Снабженец', 'Менеджер'] }
  ];
  doorDefs.forEach(d => {
    doors[d.id] = { open: false, locked: true, allowedRoles: d.allowed };
  });
}
initDoors();

// ===== SOCKET.IO =====
io.on('connection', (socket) => {
  console.log('Player connected:', socket.id);

  // Игрок присоединяется
  socket.on('join', (data) => {
    const player = {
      id: socket.id,
      name: data.name || 'Аноним',
      role: data.role || 'Житель',
      rank: data.rank || 'Новенький',
      playTime: data.playTime || 0,
      money: data.money || 500,
      hp: 100,
      maxHp: 100,
      x: data.x || 0,
      y: 1.6,
      z: data.z || 25,
      rotY: 0,
      modelScale: { x: 1, y: 1, z: 1 },
      passport: data.passport || false,
      infected: false,
      inventory: data.inventory || [],
      weapon: null,
      isBot: false
    };
    players[socket.id] = player;
    socket.emit('init', {
      id: socket.id,
      players: players,
      doors: doors,
      bloodPuddles: bloodPuddles,
      crates: crates
    });
    socket.broadcast.emit('playerJoined', player);
    broadcastChat(`[СИСТЕМА] \( {player.name} ( \){player.role}) вошёл в мир.`);
  });

  // Движение
  socket.on('move', (data) => {
    if (!players[socket.id]) return;
    const p = players[socket.id];
    p.x = data.x;
    p.y = data.y;
    p.z = data.z;
    p.rotY = data.rotY;
    socket.broadcast.emit('playerMoved', {
      id: socket.id,
      x: p.x, y: p.y, z: p.z, rotY: p.rotY
    });
  });

  // Обновление роли / звания / масштаба модели
  socket.on('updatePlayer', (data) => {
    if (!players[socket.id]) return;
    Object.assign(players[socket.id], data);
    io.emit('playerUpdated', { id: socket.id, ...data });
  });

  // Двери
  socket.on('toggleDoor', (doorId) => {
    if (!doors[doorId]) return;
    const p = players[socket.id];
    if (!p) return;
    const door = doors[doorId];
    const canOpen = door.allowedRoles.length === 0 ||
                    door.allowedRoles.some(r => p.role.includes(r) || p.rank.includes(r)) ||
                    p.role === 'Менеджер';
    if (canOpen || !door.locked) {
      door.open = !door.open;
      io.emit('doorToggled', { id: doorId, open: door.open });
    } else {
      socket.emit('doorDenied', doorId);
    }
  });

  // РП-чат
  socket.on('chat', (msg) => {
    const p = players[socket.id];
    if (!p || !msg || msg.length > 200) return;
    const entry = {
      id: Date.now(),
      name: p.name,
      role: p.role,
      rank: p.rank,
      passport: p.passport,
      infected: p.infected,
      text: msg,
      time: Date.now()
    };
    worldChat.push(entry);
    if (worldChat.length > MAX_CHAT) worldChat.shift();
    io.emit('chatMessage', entry);
  });

  // Кровь
  socket.on('addBlood', (data) => {
    const puddle = {
      id: 'blood_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      x: data.x,
      z: data.z,
      time: Date.now()
    };
    bloodPuddles.push(puddle);
    if (bloodPuddles.length > 80) bloodPuddles.shift();
    io.emit('bloodAdded', puddle);
  });

  // Уборка крови
  socket.on('cleanBlood', (id) => {
    const idx = bloodPuddles.findIndex(b => b.id === id);
    if (idx !== -1) {
      bloodPuddles.splice(idx, 1);
      io.emit('bloodRemoved', id);
      if (players[socket.id]) {
        players[socket.id].money = (players[socket.id].money || 0) + 50;
        socket.emit('moneyUpdate', players[socket.id].money);
      }
    }
  });

  // Крафт
  socket.on('craft', (data) => {
    // data: { stationId, recipe }
    socket.emit('craftResult', { success: true, item: data.recipe });
    io.emit('craftPerformed', { by: socket.id, recipe: data.recipe });
  });

  // Урон / лечение
  socket.on('damage', (data) => {
    const target = players[data.targetId];
    if (!target) return;
    target.hp = Math.max(0, target.hp - data.amount);
    io.emit('playerDamaged', { id: data.targetId, hp: target.hp });
    if (target.hp <= 0) {
      io.emit('playerDied', data.targetId);
    }
  });

  socket.on('heal', (data) => {
    const target = players[data.targetId];
    if (!target) return;
    target.hp = Math.min(target.maxHp, target.hp + data.amount);
    io.emit('playerHealed', { id: data.targetId, hp: target.hp });
  });

  // Отключение
  socket.on('disconnect', () => {
    if (players[socket.id]) {
      broadcastChat(`[СИСТЕМА] ${players[socket.id].name} покинул мир.`);
      delete players[socket.id];
      io.emit('playerLeft', socket.id);
    }
  });
});

function broadcastChat(text) {
  const entry = {
    id: Date.now(),
    name: 'СИСТЕМА',
    role: '',
    rank: '',
    passport: false,
    infected: false,
    text: text,
    time: Date.now()
  };
  worldChat.push(entry);
  if (worldChat.length > MAX_CHAT) worldChat.shift();
  io.emit('chatMessage', entry);
}

// Простой тик (очистка старых луж и т.д.)
setInterval(() => {
  const now = Date.now();
  for (let i = bloodPuddles.length - 1; i >= 0; i--) {
    if (now - bloodPuddles[i].time > 10 * 60 * 1000) {
      const id = bloodPuddles[i].id;
      bloodPuddles.splice(i, 1);
      io.emit('bloodRemoved', id);
    }
  }
}, 30000);

server.listen(PORT, () => {
  console.log(`Дурка РП сервер запущен на порту ${PORT}`);
});
