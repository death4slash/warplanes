// Server: Discord OAuth2 token exchange, the built client, and the game rooms
// over WebSockets at /ws (the only real-time transport Discord's proxy allows).
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import express from "express";
import { WebSocketServer, type RawData } from "ws";
import { Room } from "./game.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, "../../.env") });

const CLIENT_ID = process.env.VITE_DISCORD_CLIENT_ID;
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const PORT = Number(process.env.PORT ?? 3001);

const app = express();
app.use(express.json());

app.post("/api/token", async (req, res) => {
  const code = typeof req.body?.code === "string" ? req.body.code : "";
  if (!code || !CLIENT_ID || !CLIENT_SECRET) {
    res.status(400).json({ error: "missing code or server credentials" });
    return;
  }
  const discordRes = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
    }),
  });
  if (!discordRes.ok) {
    res.status(502).json({ error: "token exchange failed" });
    return;
  }
  const { access_token } = (await discordRes.json()) as { access_token: string };
  res.json({ access_token });
});

// Production: serve the built client from the same origin
const dist = path.resolve(here, "../../client/dist");
app.use(express.static(dist));

// ---------- game rooms ----------
const rooms = new Map<string, Room>();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });

server.on("upgrade", (req, socket, head) => {
  // Discord's proxy may or may not keep the /.proxy prefix, so accept both
  const pathname = new URL(req.url ?? "/", "http://x").pathname;
  if (pathname !== "/ws" && pathname !== "/.proxy/ws") { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
});

const toBytes = (d: RawData): Uint8Array =>
  Array.isArray(d) ? new Uint8Array(Buffer.concat(d)) : d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);

wss.on("connection", (ws) => {
  let pilot: ReturnType<Room["join"]> = null;
  let room: Room | null = null;
  const joinTimeout = setTimeout(() => ws.close(4000, "join timeout"), 5000);

  ws.on("message", (data, isBinary) => {
    if (pilot && room) {
      if (isBinary) room.onMessage(pilot, toBytes(data));
      else {
        // JSON after joining: bots on/off, ready on/off, jump into a running match
        try {
          const m = JSON.parse(data.toString());
          if (m?.t === "bots" && typeof m.on === "boolean") room.setBots(m.on);
          else if (m?.t === "ready" && typeof m.on === "boolean") room.setReady(pilot, m.on);
          else if (m?.t === "jump_in") room.jumpIn(pilot);
        } catch { /* ignore */ }
      }
      return;
    }
    if (isBinary) return;
    // First message: {"t":"join","room":"<instanceId>","name":"..."}
    // TODO before public release: check the room against Discord's Activity Instance API.
    let msg: { t?: unknown; room?: unknown; name?: unknown; touch?: unknown };
    try { msg = JSON.parse(data.toString()); } catch { ws.close(4001, "bad join"); return; }
    const roomId = typeof msg.room === "string" && /^[\w-]{1,64}$/.test(msg.room) ? msg.room : null;
    const name = typeof msg.name === "string" ? msg.name.replace(/[^\p{L}\p{N} _.-]/gu, "").slice(0, 32) : "";
    if (msg.t !== "join" || !roomId) { ws.close(4001, "bad join"); return; }
    clearTimeout(joinTimeout);
    room = rooms.get(roomId) ?? null;
    if (!room) {
      room = new Room(roomId, (r) => rooms.delete(r.id));
      rooms.set(roomId, room);
    }
    pilot = room.join(ws, name, msg.touch === true);
    if (!pilot) { ws.send(JSON.stringify({ t: "full" })); ws.close(4002, "room full"); }
  });

  ws.on("close", () => {
    clearTimeout(joinTimeout);
    if (pilot && room) room.leave(pilot);
  });
});

server.listen(PORT, () => console.log(`server on http://localhost:${PORT} (game socket at /ws)`));

export { server, rooms };
