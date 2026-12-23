// Which of the game's live objects are a danger to a Mario put down near them.
//
// Known enemies go by their behaviour script, like the collectibles do. The
// addresses are the US ones, worked out from the decomp's behavior_data.c and
// checked, script by script, against the ROM's own bytes (2026-12-23). Any
// other object goes by what touching it does (oInteractType), so that an enemy
// a hack made itself counts too.
//
// Judged by distance alone: a wall in between, or an enemy that is asleep or
// facing away, makes no difference here.

import type { ObjectsMessage, Vec3 } from "../net/protocol";
import { segmentedBehavior } from "./collectibles";

/** `reach`: how near (world units) it is worth a warning: about where the
 * enemy's own code starts to go after Mario, less for what only hurts to
 * touch. */
interface Danger {
  name: string;
  reach: number;
}

const ENEMIES = new Map<number, Danger>();
const add = (name: string, reach: number, ...behaviors: number[]): void => {
  for (const b of behaviors) ENEMIES.set(b, { name, reach });
};
// Shoot or throw.
add("Snufit", 800, 0x130051e0);
add("Kuromame", 800, 0x1300518c); // bhvFireSpitter: the black ball that spits fire
add("Mr. I", 1500, 0x13000054);
add("Lakitu", 1000, 0x13004918);
add("Fire Piranha Plant", 800, 0x13005120);
add("Mr. Blizzard", 1000, 0x13004dbc);
add("Fly Guy", 1000, 0x130046dc);
add("Monty Mole", 1000, 0x13004a00);
add("Water bombs", 1000, 0x13004f10, 0x13004b8c, 0x13004ba8);
add("Bullet Bill", 1500, 0x13000600, 0x1300179c);
add("Flamethrower", 800, 0x13001108);
// Come after him.
add("Amp", 800, 0x13003354);
add("Amp", 400, 0x13003388); // only circles
add("Bob-omb", 700, 0x13003174);
add("Goomba", 500, 0x1300472c);
add("Bully", 1000, 0x1300362c, 0x13003660, 0x13003694, 0x130036c8, 0x13003700);
add("Boo", 1000, 0x130027e4, 0x13002804, 0x130027f4, 0x13002710, 0x13002768, 0x1300277c, 0x13002790);
add("Chain Chomp", 900, 0x1300478c);
add("Chuckya", 800, 0x13000528);
add("Heave-Ho", 1000, 0x13001548);
add("Scuttlebug", 1000, 0x13002b5c);
add("Swoop", 1000, 0x13004698);
add("Whomp", 600, 0x13002bcc);
add("Pokey", 800, 0x13004634, 0x13004668);
add("Skeeter", 500, 0x13005468);
add("Spindrift", 500, 0x130012b4);
add("Spiny", 500, 0x130049c8);
add("Moneybag", 500, 0x130039a0, 0x130039d4);
add("Piranha Plant", 500, 0x13001fbc);
add("Klepto", 1000, 0x13005310);
add("Tweester", 1500, 0x13002650);
add("Bub", 800, 0x1300220c);
add("Bubba", 1500, 0x130055dc);
add("Sushi", 800, 0x13002338);
add("Unagi", 1000, 0x13004f40);
add("Haunted chair", 500, 0x13004fd4);
add("Mad Piano", 500, 0x13005024);
add("Flying book", 500, 0x1300506c);
// Bosses.
add("King Bob-omb", 1000, 0x130001f4);
add("Whomp King", 1000, 0x13002bb8);
add("Wiggler", 1000, 0x13004898, 0x130048e0);
add("Eyerok", 1000, 0x130052b4, 0x130052d0);
add("Bowser", 1500, 0x13001850);
// Crush him or run him over.
add("Thwomp", 400, 0x13000b8c, 0x13000bc8);
add("Grindel", 400, 0x13000b58, 0x1300525c);
add("Spindel", 500, 0x13003b00);
add("Tox Box", 500, 0x13001f90);
add("Bomp", 400, 0x13003910, 0x13003940);
add("Bowling ball", 700, 0x13003a08, 0x13003a30, 0x13003a58);
add("Boulder", 700, 0x13003d74);
add("Rolling log", 500, 0x13003f40, 0x13003fa4);

/** Their interaction type hurts, but isn't a danger to stand near: the
 * treasure chests (only the wrong one shocks). */
const HARMLESS = new Set([0x130044b8, 0x130044e0]);

/** What touching an object does, by oInteractType bit (interaction.h). */
const HARMFUL: [bits: number, danger: Danger][] = [
  [0x00040000, { name: "Fire", reach: 300 }], // FLAME
  [0x01000000, { name: "A tornado", reach: 1500 }], // TORNADO
  [0x02000000, { name: "A whirlpool", reach: 1000 }], // WHIRLPOOL
  [0x20000000, { name: "Something electric", reach: 400 }], // SHOCK
  // DAMAGE, UNKNOWN_08 (a walking Spiny), BOUNCE_TOP, BULLY, BOUNCE_TOP2,
  // MR_BLIZZARD, HIT_FROM_BELOW, CLAM_OR_BUBBA
  [0x04728000 | 0x00000108, { name: "Something that hurts Mario", reach: 500 }],
];

function dangerOf(bhv: number, interact: number): Danger | null {
  const known = ENEMIES.get(bhv);
  if (known) return known;
  if (HARMLESS.has(bhv)) return null;
  return HARMFUL.find(([bits]) => (interact & bits) !== 0)?.[1] ?? null;
}

/** The names of what could hurt Mario at `pos` (world units), nearest first,
 * each kind once. */
export function dangersNear(msg: ObjectsMessage, pos: Vec3): string[] {
  const found: { name: string; away: number }[] = [];
  for (const [, behavior, x, y, z, , , interact = 0] of msg.objects) {
    const danger = dangerOf(segmentedBehavior(behavior >>> 0, msg.behaviorBase), interact);
    if (!danger) continue;
    const away = Math.hypot(x - pos.x, y - pos.y, z - pos.z);
    if (away <= danger.reach) found.push({ name: danger.name, away });
  }
  found.sort((a, b) => a.away - b.away);
  return [...new Set(found.map((f) => f.name))];
}

/** "Snufit and Kuromame nearby." ("" for none.) */
export function dangerAlert(names: string[]): string {
  if (names.length === 0) return "";
  const shown = names.slice(0, names.length > 3 ? 2 : 3);
  const all = names.length > shown.length ? [...shown, "more"] : shown;
  const lower = all.map((n, i) => (i > 0 && /^(A|Something|Fire$)\b/.test(n) ? n[0].toLowerCase() + n.slice(1) : n));
  const list = lower.length === 1 ? lower[0] : `${lower.slice(0, -1).join(", ")} and ${lower[lower.length - 1]}`;
  return `${list} nearby.`;
}
