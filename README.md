# Holding Pattern (prototype)

Low-poly 3D arcade dogfight meant to run as a Discord Activity. This covers steps 1, 2, 4 and 5 of the build plan:
the Discord-ready project, one plane you can steer, online play where the server flies every plane, and
combat: guns, health, getting shot down, 3-second respawns with a shield, kills and deaths, and bots that
fight back. The server decides every hit, rewinding targets ~130 ms so shots land where the shooter saw them.
Rounds (step 6's 3-minute timer) come next.

Scenery (trees, rocks, a village, a lighthouse, boats, rock arches) is built in code from simple shapes,
so it's original, costs nothing to download and needs no licence.

When the page can't reach a game server (for example the flight test page on claude.ai) it falls back to
practice mode with local bots.

## Layout

- `shared/flight.ts` – flight model and terrain, no dependencies. The server will run the same file in step 4.
- `shared/sim.ts` – the game rules: bullets, hits, health, shoot-downs, respawns, bots. The server runs it per
  room, and the page runs it for practice when there's no server.
- `shared/protocol.ts` – the wire format: 6-byte inputs, packed snapshots (about 110 bytes with 4 planes).
- `shared/flight.test.ts`, `shared/sim.test.ts` and `server/test/multiplayer.test.ts` – checks (`npm test` runs
  all three; the last starts the server and connects scripted players).
- `client/` – Vite + TypeScript + Three.js. `src/discord.ts` handles Discord login, `src/net.ts` the online play.
- Rooms run a lobby (everyone ticks Ready), a 3-second countdown, a 3-minute match and a 10-second results screen. Late joiners can jump into a running match.
- Mid-air collisions hurt both planes (55 damage each) and knock them apart. Five heal (+45) and shield (6 s) orbs float in the sky and come back 18 s after someone grabs one.
- Killstreaks: a homing missile at 3, 6 and 9 kills in a row (F or the MISSILE button), and 8 seconds of gun overdrive at 5. Bots use missiles too.
- Phones and tablets get a wider aim-assist cone and a gentle pull toward the lead circle.
- Sound and music are generated in the browser with the Web Audio API (`client/src/audio.ts`), so there are no audio files to license.
- `server/` – Express + `ws`: `POST /api/token` (Discord OAuth2 code → access token), the game socket at `/ws`,
  and the built client. `src/game.ts` runs the rooms: 30 steps a second, 20 snapshots a second, up to 10 players,
  bots are off by default; anyone in the room can turn them on in the menu, and then they fill to 4 planes.

Rooms: inside Discord the room is the Activity's instance id, so everyone in the same launch flies together.
In a normal browser it's `lobby`, or whatever you put after `#` in the address (`…/#friday` is a private room).

Note: this uses a plain WebSocket server instead of Colyseus. With binary messages written by hand, Colyseus
wasn't adding much yet; it can come back later if we want its reconnection or matchmaking.

## Run it in a normal browser (practice mode)

```bash
npm install
npm run dev          # http://localhost:5173
```

Phone: drag on the left half to steer, hold FIRE to shoot, hold BOOST, tap 180° to turn around.
Desktop: point the mouse where to fly, or W A S D. Click or Space fires, Shift boosts, E turns around.
Aim at the small red circle in front of an enemy: it shows where to shoot so the bullets meet the plane.

## Play online with friends (host the server)

The server needs to be online for phones to reach it. Render's free plan is enough for testing
(free services can go to sleep when idle, so the first connection may take a minute).

1. Put this folder in a GitHub repository.
2. On render.com: New > Web Service > connect that repository.
3. Build command: `npm install && npm run build`. Start command: `npm start`. Instance type: Free.
4. Open the service's address on two phones (or a phone and a computer). Both land in the `lobby` room.
   The HUD shows "Online as …" with the number of pilots, and the top right shows data use in KB/s.

## Run it inside Discord

1. Discord: User Settings > Advanced > turn on Developer Mode.
2. Developer Portal: New Application. Installation: enable User Install and Guild Install.
   OAuth2: add redirect `https://127.0.0.1`. Copy Client ID and Client Secret.
3. Copy `.env.example` to `.env` in the project root and fill both values.
4. Terminal 1: `npm run dev:server` (token and game server on port 3001).
5. Terminal 2: `TUNNEL=1 npm run dev` (Vite on 5173, proxies `/api` and `/ws` to 3001).
6. Terminal 3: `cloudflared tunnel --url http://localhost:5173` and copy the https URL.
7. Developer Portal > Activities > URL Mappings: prefix `/` → the tunnel host (without https://).
   Activities > Settings: Enable Activities, and turn on iOS and Android. Set the default orientation to landscape.
8. In a test server with fewer than 25 members, open the App Launcher in a voice channel and start the Activity.
   The HUD should read "Flying as <your name> · room …".

The cloudflared URL changes every run, so update the URL Mapping each time.
Once the server is on Render, point the `/` URL Mapping at the Render host instead and skip the tunnel.

## Notes

- Before a public release, the server should confirm each player's room with Discord's Activity Instance API
  (marked TODO in `server/src/index.ts`). Today anyone who knows a room name can join it.

- `npm audit` flags zod inside `@discord/embedded-app-sdk` (no fix published yet). It only validates messages from the Discord client.
- Phones render at 70% resolution and drop to 55% / 45% when Discord reports the phone is hot.
