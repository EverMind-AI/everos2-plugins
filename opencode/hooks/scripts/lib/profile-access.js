// Limit business code to snapshot reads and atomic, lock-protected updates.
// Electron and old packages continue to load the original CJS entry directly.
import store from "./profile-store.cjs";

export const { approve, fingerprint, hasLegacyProfile, load, select, update, withJoinLock, withSubmission, write } = store;

export const selectLocal = (file, assistant) =>
  select(file, assistant, { EVEROS_AUTH__CLIENT_CONFIG:file }, false);
