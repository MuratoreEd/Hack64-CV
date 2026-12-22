// How the walls drawn inside the game are recognised in its memory: by the
// bridge, which put them there (or finds them back in a savestate), and by
// the viewer, which has its own walls and mustn't take these for the level's.

/** "H64W": right after our graph node, and in the first command of our
 * display lists (the second word of a pipe sync, which nothing looks at). */
export const WALLS_TAG = 0x48363457;
/** Bytes of a GraphNodeDisplayList; the tag follows. */
export const WALLS_TAG_AT = 0x18;
