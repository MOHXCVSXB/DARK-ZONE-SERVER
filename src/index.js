import { DurableObject } from "cloudflare:workers";

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.clients = new Set();
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket connection required", {
        status: 426
      });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (this.clients.size >= 6) {
      server.accept();
      server.send(JSON.stringify({
        type: "error",
        message: "ROOM_FULL"
      }));
      server.close(1008, "Room is full");

      return new Response(null, {
        status: 101,
        webSocket: client
      });
    }

    server.accept();
    this.clients.add(server);

    server.send(JSON.stringify({
      type: "connected",
      players: this.clients.size,
      max_players: 6
    }));

    this.broadcast({
      type: "player_joined",
      players: this.clients.size
    }, server);

    server.addEventListener("message", event => {
      if (typeof event.data !== "string" || event.data.length > 4096) {
        return;
      }

      this.broadcast({
        type: "message",
        data: event.data
      }, server);
    });

    const removeClient = () => {
      this.clients.delete(server);

      this.broadcast({
        type: "player_left",
        players: this.clients.size
      });
    };

    server.addEventListener("close", removeClient);
    server.addEventListener("error", removeClient);

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  broadcast(data, excluded = null) {
    const message = JSON.stringify(data);

    for (const socket of this.clients) {
      if (socket === excluded) continue;

      try {
        socket.send(message);
      } catch {
        this.clients.delete(socket);
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);


    if (url.pathname === "/test") {
      return new Response(`<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DARK ZONE Server Test</title>
</head>
<body style="background:#111;color:#eee;font-family:Arial;padding:25px">
<h2>DARK ZONE</h2>
<p>WebSocket Connection Test</p>
<pre id="status">Connecting...</pre>
<script>
const status = document.getElementById("status");
const ws = new WebSocket(
  "wss://" + location.host + "/room/TEST1"
);
ws.onopen = () => status.textContent = "CONNECTED";
ws.onmessage = e => {
  status.textContent += "\\n" + e.data;
};
ws.onerror = () => status.textContent += "\\nCONNECTION ERROR";
ws.onclose = e => status.textContent += "\\nCLOSED: " + e.code;
</script>
</body>
</html>`, {
        headers: { "Content-Type": "text/html; charset=utf-8" }
      });
    }

    
    if (url.pathname === "/health") {
      return Response.json({
        status: "online",
        server: "DARK ZONE",
        multiplayer: true
      });
    }

    const match = url.pathname.match(/^\/room\/([A-Za-z0-9_-]{4,20})$/);

    if (!match) {
      return Response.json({
        error: "NOT_FOUND"
      }, { status: 404 });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket required", { status: 426 });
    }

    const roomId = env.GAME_ROOMS.idFromName(match[1]);
    const room = env.GAME_ROOMS.get(roomId);

    return room.fetch(request);
  }
};
