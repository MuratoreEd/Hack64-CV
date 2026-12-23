// Which live objects are solid right now.
//
// An object with collision data isn't necessarily loading it: plenty of
// behaviours load their collision only in some states. The dead Whomp King is
// the textbook case: whomp_die hides him and makes him intangible but never
// deletes him, and bhv_whomp_loop only calls load_object_collision_model
// while oAction != 9, so he sits in the object pool for the rest of the
// level with his collision pointer still set. Objects in another room (BBH,
// HMC) skip it too.
//
// The pool is the only witness, and only near Mario: within an object's
// collision distance the game loads its surfaces every frame it's solid. So
// an object seen in range with none of its surfaces in the pool is not solid;
// one with surfaces in the pool is. Out of range nothing is learned, and the
// last verdict stands. Absence has to last a moment before it counts: the
// pool and the object list arrive separately, so an object that has just
// come into range may not be in the pool yet.

/** How long an in-range object must be missing from the pool. */
export const ABSENT_MS = 500;

interface Verdict {
  /** When it was first seen missing in range (this streak), or null. */
  missingSince: number | null;
  notSolid: boolean;
}

export class SolidTracker {
  private verdicts = new Map<string, Verdict>();

  /**
   * Record what the pool shows of object `id` and say whether to treat it as
   * solid. `inPool` null = the pool says nothing now (no object surfaces in
   * it at all, or Mario's position unknown).
   */
  observe(id: string, inRange: boolean, inPool: boolean | null, now: number): boolean {
    let v = this.verdicts.get(id);
    if (!v) {
      v = { missingSince: null, notSolid: false };
      this.verdicts.set(id, v);
    }
    if (inPool === true) {
      v.missingSince = null;
      v.notSolid = false;
    } else if (inPool === false && inRange) {
      v.missingSince ??= now;
      if (now - v.missingSince >= ABSENT_MS) v.notSolid = true;
    } else {
      // Out of range, or no evidence: the streak is broken, the verdict stays.
      v.missingSince = null;
    }
    return !v.notSolid;
  }

  /** Forget everything (another level, another game). */
  reset(): void {
    this.verdicts.clear();
  }
}
