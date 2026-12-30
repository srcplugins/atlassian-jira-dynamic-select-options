// One adder per field context: a run that may add an option holds the context's lock, a storage
// key written only if it is absent and never with an expiry (Forge may keep an expired key for up
// to 48 hours, hidden from reads while still refusing this write). App storage has no
// compare-and-set, so a lock that outlives its holder, or that a run kept on purpose after an
// uncertain add, is taken over once its time has passed, by one run at a time: the one whose
// takeover claim is written first. Adapted from Filter History's lease.

export interface Lock {
  token: string;
  until: number;
}
export interface LockStore {
  /** Writes the value only if the key is free; false when it is taken or storage refused it. */
  create(key: string, value: Lock): Promise<boolean>;
  get(key: string): Promise<Lock | undefined>;
  delete(key: string): Promise<void>;
}

/** App storage failed: nothing was decided. */
export class StorageUnavailable extends Error {}

// A run stops within 25 seconds, so a lock this old has no live holder.
export const lockLife = 60_000;
// A takeover's claimant can stop too, and its claim is then taken over in turn: at most this deep.
const claimHops = 8;

export function createLocks({ store, now }: { store: LockStore; now: () => number }) {
  /**
   * Writes `lock` at `key` if the key is free; returns what is there: this lock, or another's.
   * Refused, the key is read: this lock means the write landed and only its answer was lost; an
   * empty key means another released it just between, so the write is tried once more.
   */
  async function place(key: string, lock: Lock) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await store.create(key, lock)) return lock;
      const held = await store.get(key);
      if (held) return held;
    }
    throw new StorageUnavailable();
  }

  /** The claim keys written or found, when this run alone may remove the stopped lock. */
  async function claim(key: string, stopped: string, token: string) {
    const walked: string[] = [];
    let claimKey = `takeover:${key}:${stopped}`;
    for (let hop = 0; hop < claimHops; hop++) {
      walked.push(claimKey);
      const held = await place(claimKey, { token, until: now() + lockLife });
      if (held.token === token) return walked;
      if (!(held.until < now())) return undefined;
      claimKey = `${claimKey}:${held.token}`;
    }
    return undefined;
  }

  /**
   * One try for the lock: whether this run holds it now. A lock whose time has passed is removed
   * by the one run that claims it, which then tries once more as any run does, so no lock is ever
   * written over another. Throws StorageUnavailable when storage fails.
   */
  async function take(key: string, token: string) {
    try {
      const held = await place(key, { token, until: now() + lockLife });
      if (held.token === token) return true;
      if (!(held.until < now())) return false;
      const walked = await claim(key, held.token, token);
      if (!walked) return false;
      if ((await store.get(key))?.token === held.token) await store.delete(key);
      // The claims are spent: the lock they name is gone for good, as tokens are never reused.
      for (const claimKey of walked.reverse()) await store.delete(claimKey).catch(() => undefined);
      return (await place(key, { token, until: now() + lockLife })).token === token;
    } catch (error) {
      if (error instanceof StorageUnavailable) throw error;
      throw new StorageUnavailable();
    }
  }

  /** Frees the lock while it is still this run's; one that fails is taken over once it lapses. */
  async function release(key: string, token: string) {
    try {
      if ((await store.get(key))?.token === token) await store.delete(key);
    } catch {
      // Taken over later.
    }
  }

  return { take, release };
}
