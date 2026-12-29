from pathlib import Path
import shutil

TARGET = Path('src/index.js')
if not TARGET.is_file():
    raise SystemExit('ERROR: src/index.js not found. Run this script from the DARK-ZONE-SERVER repository root.')

source = TARGET.read_text(encoding='utf-8')
if 'async handlePlayerState(ws, data)' in source or 'case "player_state"' in source:
    raise SystemExit('Patch already appears to be applied. No files changed.')

switch_anchor = '''        case "start_match":
          await this.startMatch(ws);
          break;

        default:'''
switch_replacement = '''        case "start_match":
          await this.startMatch(ws);
          break;

        case "player_state":
          await this.handlePlayerState(ws, data);
          break;

        default:'''
if source.count(switch_anchor) != 1:
    raise SystemExit('ERROR: Could not find the expected action switch block exactly once. No files changed.')

method_anchor = '  async removePlayer(ws) {'
method = r'''  // Relays validated player snapshots during an active match.
  // The server owns player identity and rate limiting; clients cannot spoof another player.
  async handlePlayerState(ws, data) {
    const attachment = this.getPlayer(ws);
    if (!attachment?.playerId) {
      this.sendError(ws, "NO_ROOM");
      return;
    }

    const room = await this.getRoom();
    if (!room || room.state !== 2) {
      this.sendError(ws, "MATCH_NOT_RUNNING");
      return;
    }

    const incoming = data.state;
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
      this.sendError(ws, "INVALID_PLAYER_STATE");
      return;
    }

    const p = incoming.position;
    const numbers = [p?.[0], p?.[1], p?.[2], incoming.yaw, incoming.pitch, incoming.speed, incoming.tall];
    if (!Array.isArray(p) || p.length !== 3 || !numbers.every(v => typeof v === "number" && Number.isFinite(v))) {
      this.sendError(ws, "INVALID_PLAYER_STATE");
      return;
    }

    // Broad world bounds reject corrupt/absurd coordinates without assuming map dimensions.
    if (Math.abs(p[0]) > 10000 || p[1] < -100 || p[1] > 1000 || Math.abs(p[2]) > 10000 ||
        Math.abs(incoming.yaw) > 1000 || Math.abs(incoming.pitch) > 2 ||
        incoming.speed < 0 || incoming.speed > 20 || incoming.tall < 0 || incoming.tall > 1) {
      this.sendError(ws, "INVALID_PLAYER_STATE");
      return;
    }

    const now = Date.now();
    const lastAt = Number(attachment.lastStateAt || 0);
    if (now - lastAt < 33) return; // max ~30 snapshots/second per player
    attachment.lastStateAt = now;
    ws.serializeAttachment(attachment);

    const state = {
      position: [p[0], p[1], p[2]],
      yaw: incoming.yaw,
      pitch: incoming.pitch,
      speed: incoming.speed,
      crouching: incoming.crouching === true,
      sprinting: incoming.sprinting === true,
      grounded: incoming.grounded === true,
      tall: incoming.tall
    };

    this.broadcast({
      type: "player_state",
      player_id: attachment.playerId,
      state
    }, ws);
  }

'''
if source.count(method_anchor) != 1:
    raise SystemExit('ERROR: Could not find removePlayer() insertion point exactly once. No files changed.')

backup = TARGET.with_suffix('.js.before_movement_sync')
if not backup.exists():
    shutil.copy2(TARGET, backup)
source = source.replace(switch_anchor, switch_replacement, 1)
source = source.replace(method_anchor, method + method_anchor, 1)
TARGET.write_text(source, encoding='utf-8')
print('SUCCESS: movement snapshot relay added to src/index.js')
print(f'Backup: {backup.as_posix()}')
print('Next: review git diff, then deploy with npx wrangler deploy')
