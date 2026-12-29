
import { DurableObject } from "cloudflare:workers";

const MAX_MESSAGE_SIZE = 4096;
const ROOM_CODE_PATTERN = /^[A-Z0-9]{5}$/;
const MOVEMENT_INTERVAL_MS = 33;

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket required", { status: 426 });
    }

    const url = new URL(request.url);
    const match = url.pathname.match(/^\/room\/([A-Z0-9]{5})$/);

    if (!match) {
      return new Response("INVALID_ROOM_CODE", { status: 400 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  send(ws, data) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(data));
      }
    } catch {}
  }

  sendError(ws, code, message = code) {
    this.send(ws, {
      type: "error",
      code,
      message
    });
  }

  broadcast(data, excluded = null) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excluded) continue;
      this.send(ws, data);
    }
  }

  async getRoom() {
    return await this.ctx.storage.get("room");
  }

  async saveRoom(room) {
    await this.ctx.storage.put("room", room);
  }

  getPlayer(ws) {
    try {
      return ws.deserializeAttachment();
    } catch {
      return null;
    }
  }

  async webSocketMessage(ws, message) {
    if (
      typeof message !== "string" ||
      message.length > MAX_MESSAGE_SIZE
    ) {
      this.sendError(ws, "INVALID_MESSAGE");
      return;
    }

    let data;

    try {
      data = JSON.parse(message);
    } catch {
      this.sendError(ws, "INVALID_JSON");
      return;
    }

    if (!data || typeof data.action !== "string") {
      this.sendError(ws, "INVALID_ACTION");
      return;
    }

    try {
      switch (data.action) {
        case "create_room":
          await this.createRoom(ws, data);
          break;

        case "join_room":
          await this.joinRoom(ws, data);
          break;

        case "leave_room":
          await this.leaveRoom(ws);
          break;

        case "start_match":
          await this.startMatch(ws);
          break;

        case "player_state":
          await this.handlePlayerState(ws, data);
          break;

        default:
          this.sendError(ws, "UNKNOWN_ACTION");
      }
    } catch (error) {
      this.sendError(ws, "SERVER_ERROR");
    }
  }

  validatePlayer(player) {
    if (!player || typeof player !== "object") return false;

    return (
      typeof player.id === "string" &&
      player.id.length >= 1 &&
      player.id.length <= 64 &&
      typeof player.display_name === "string" &&
      player.display_name.trim().length >= 1 &&
      player.display_name.length <= 24
    );
  }

  preparePlayer(player, isHost, slot) {
    return {
      id: player.id,
      display_name: player.display_name.trim(),
      is_host: isHost,
      state: 1,
      slot,
      is_local: false,
      is_bot: false
    };
  }

  async createRoom(ws, data) {
    if (this.getPlayer(ws)) {
      this.sendError(ws, "ALREADY_IN_ROOM");
      return;
    }

    const code = String(data.room_code || "").toUpperCase();

    if (!ROOM_CODE_PATTERN.test(code)) {
      this.sendError(ws, "INVALID_CODE");
      return;
    }

    const roomName = String(data.room_name || "").trim();

    if (roomName.length < 2 || roomName.length > 20) {
      this.sendError(ws, "INVALID_NAME");
      return;
    }

    const maxPlayers = Number(data.max_players);

    if (
      !Number.isInteger(maxPlayers) ||
      maxPlayers < 2 ||
      maxPlayers > 6
    ) {
      this.sendError(ws, "INVALID_PLAYER_COUNT");
      return;
    }

    if (!this.validatePlayer(data.player)) {
      this.sendError(ws, "INVALID_PLAYER");
      return;
    }

    if (await this.getRoom()) {
      this.sendError(ws, "CODE_TAKEN");
      return;
    }

    const host = this.preparePlayer(data.player, true, 0);

    const room = {
      room_id: code,
      room_code: code,
      room_name: roomName,
      host_id: host.id,
      max_players: maxPlayers,
      difficulty: String(data.difficulty || "normal"),
      state: 0,
      players: [host],
      created_at: Date.now(),
      is_demo: false
    };

    await this.saveRoom(room);

    ws.serializeAttachment({
      playerId: host.id,
      lastStateAt: 0
    });

    this.send(ws, {
      type: "room_created",
      room
    });

    this.broadcast({
      type: "room_updated",
      room
    }, ws);
  }

  async joinRoom(ws, data) {
    if (this.getPlayer(ws)) {
      this.sendError(ws, "ALREADY_IN_ROOM");
      return;
    }

    const code = String(data.room_code || "").toUpperCase();

    if (!ROOM_CODE_PATTERN.test(code)) {
      this.sendError(ws, "INVALID_CODE");
      return;
    }

    if (!this.validatePlayer(data.player)) {
      this.sendError(ws, "INVALID_PLAYER");
      return;
    }

    const room = await this.getRoom();

    if (!room) {
      this.sendError(ws, "ROOM_NOT_FOUND");
      return;
    }

    if (room.room_code !== code) {
      this.sendError(ws, "ROOM_NOT_FOUND");
      return;
    }

    if (data.room_name && data.room_name !== room.room_name) {
      this.sendError(ws, "ROOM_NOT_FOUND");
      return;
    }

    if (room.state !== 0) {
      this.sendError(ws, "ROOM_CLOSED");
      return;
    }

    if (room.players.length >= room.max_players) {
      this.sendError(ws, "ROOM_FULL");
      return;
    }

    if (room.players.some(p => p.id === data.player.id)) {
      this.sendError(ws, "PLAYER_ALREADY_EXISTS");
      return;
    }

    const player = this.preparePlayer(
      data.player,
      false,
      room.players.length
    );

    room.players.push(player);

    await this.saveRoom(room);

    ws.serializeAttachment({
      playerId: player.id,
      lastStateAt: 0
    });

    this.send(ws, {
      type: "room_joined",
      room
    });

    this.broadcast({
      type: "room_updated",
      room
    });
  }

  async leaveRoom(ws) {
    const attachment = this.getPlayer(ws);

    if (!attachment) {
      this.sendError(ws, "NO_ROOM");
      return;
    }

    this.send(ws, {
      type: "room_left"
    });

    await this.removePlayer(ws);
  }

  async startMatch(ws) {
    const attachment = this.getPlayer(ws);

    if (!attachment) {
      this.sendError(ws, "NO_ROOM");
      return;
    }

    const room = await this.getRoom();

    if (!room) {
      this.sendError(ws, "ROOM_NOT_FOUND");
      return;
    }

    if (attachment.playerId !== room.host_id) {
      this.sendError(ws, "NOT_HOST");
      return;
    }

    if (room.players.length < 2) {
      this.sendError(ws, "NOT_ENOUGH_PLAYERS");
      return;
    }

    if (room.state !== 0) {
      this.sendError(ws, "ROOM_CLOSED");
      return;
    }

    room.state = 2;

    for (const player of room.players) {
      player.state = 3;
    }

    await this.saveRoom(room);

    this.broadcast({
      type: "game_started",
      room
    });
  }

  async handlePlayerState(ws, data) {
    const attachment = this.getPlayer(ws);

    if (!attachment || !attachment.playerId) {
      this.sendError(ws, "NOT_IN_ROOM");
      return;
    }

    const room = await this.getRoom();

    if (!room || room.state !== 2) {
      this.sendError(ws, "MATCH_NOT_ACTIVE");
      return;
    }

    const playerExists = room.players.some(
      player => player.id === attachment.playerId
    );

    if (!playerExists) {
      this.sendError(ws, "PLAYER_NOT_FOUND");
      return;
    }

    const state = data.state;

    if (!state || typeof state !== "object" || Array.isArray(state)) {
      this.sendError(ws, "INVALID_PLAYER_STATE");
      return;
    }

    const position = state.position;
    const velocity = state.velocity;

    if (
      !Array.isArray(position) ||
      position.length !== 3 ||
      !position.every(Number.isFinite)
    ) {
      this.sendError(ws, "INVALID_POSITION");
      return;
    }

    if (
      !Array.isArray(velocity) ||
      velocity.length !== 3 ||
      !velocity.every(Number.isFinite)
    ) {
      this.sendError(ws, "INVALID_VELOCITY");
      return;
    }

    if (
      Math.abs(position[0]) > 10000 ||
      position[1] < -100 ||
      position[1] > 1000 ||
      Math.abs(position[2]) > 10000 ||
      velocity.some(value => Math.abs(value) > 100)
    ) {
      this.sendError(ws, "POSITION_OUT_OF_RANGE");
      return;
    }

    if (
      !Number.isFinite(state.rotation_y) ||
      Math.abs(state.rotation_y) > 100000
    ) {
      this.sendError(ws, "INVALID_ROTATION");
      return;
    }

    const flags = [
      "moving",
      "running",
      "crouching",
      "jumping"
    ];

    for (const flag of flags) {
      if (typeof state[flag] !== "boolean") {
        this.sendError(ws, "INVALID_PLAYER_FLAGS");
        return;
      }
    }

    const now = Date.now();
    const lastStateAt = attachment.lastStateAt || 0;

    if (now - lastStateAt < MOVEMENT_INTERVAL_MS) {
      return;
    }

    ws.serializeAttachment({
      ...attachment,
      lastStateAt: now
    });

    this.broadcast({
      type: "player_state",
      player_id: attachment.playerId,
      state: {
        position,
        velocity,
        rotation_y: state.rotation_y,
        moving: state.moving,
        running: state.running,
        crouching: state.crouching,
        jumping: state.jumping
      }
    }, ws);
  }

  async removePlayer(ws) {
    const attachment = this.getPlayer(ws);

    if (!attachment) return;

    const room = await this.getRoom();

    if (!room) return;

    const playerId = attachment.playerId;

    room.players = room.players.filter(
      player => player.id !== playerId
    );

    if (room.players.length === 0) {
      await this.ctx.storage.delete("room");
      return;
    }

    if (room.host_id === playerId) {
      room.host_id = room.players[0].id;

      room.players.forEach((player, index) => {
        player.is_host = index === 0;
        player.slot = index;
      });
    } else {
      room.players.forEach((player, index) => {
        player.slot = index;
      });
    }

    await this.saveRoom(room);

    this.broadcast({
      type: "room_updated",
      room
    });
  }

  async webSocketClose(ws) {
    await this.removePlayer(ws);
  }

  async webSocketError(ws) {
    await this.removePlayer(ws);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        status: "online",
        server: "DARK ZONE",
        multiplayer: true,
        room_system: true,
        movement_sync: true
      });
    }

    if (url.pathname === "/test") {
      const html = `<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DARK ZONE Multiplayer</title>
<style>
body {
  background: #111;
  color: #eee;
  font-family: Arial;
  padding: 20px;
}
button {
  padding: 12px;
  margin: 5px;
  background: #b00000;
  color: white;
  border: 0;
  border-radius: 5px;
}
pre {
  background: #222;
  padding: 15px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
</head>
<body>
<h2>DARK ZONE</h2>
<p>Room System Test</p>

<button onclick="connect('create')">CREATE ROOM</button>
<button onclick="connect('join')">JOIN ROOM</button>

<pre id="status">Choose an action...</pre>

<script>
const status = document.getElementById("status");
let ws;

function log(data) {
  status.textContent += "\\n" + (
    typeof data === "string"
      ? data
      : JSON.stringify(data, null, 2)
  );
}

function connect(mode) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.close();
  }

  status.textContent = "CONNECTING...";

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";

  ws = new WebSocket(
    protocol + "//" + location.host + "/room/TEST1"
  );

  ws.onopen = () => {
    log("CONNECTED");

    const player = {
      id: crypto.randomUUID(),
      display_name: mode === "create" ? "Host Test" : "Player Test"
    };

    const message = mode === "create"
      ? {
          action: "create_room",
          room_name: "DARK ZONE TEST",
          room_code: "TEST1",
          difficulty: "normal",
          max_players: 6,
          player
        }
      : {
          action: "join_room",
          room_code: "TEST1",
          player
        };

    ws.send(JSON.stringify(message));
  };

  ws.onmessage = event => {
    try {
      log(JSON.parse(event.data));
    } catch {
      log(event.data);
    }
  };

  ws.onerror = () => log("CONNECTION ERROR");

  ws.onclose = event => {
    log("CLOSED: " + event.code);
  };
}
</script>
</body>
</html>`;

      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store"
        }
      });
    }

    const match = url.pathname.match(
      /^\/room\/([A-Z0-9]{5})$/
    );

    if (!match) {
      return Response.json({
        error: "NOT_FOUND"
      }, { status: 404 });
    }

    if (
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
    ) {
      return new Response("WebSocket required", {
        status: 426
      });
    }

    const roomCode = match[1];

    const roomId = env.GAME_ROOMS.idFromName(roomCode);
    const room = env.GAME_ROOMS.get(roomId);

    return room.fetch(request);
  }
};
