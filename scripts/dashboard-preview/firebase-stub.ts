// Local preview only: stand-in for src/lib/firebase.ts (no Firebase project is contacted).
import { USER_ID } from "./fixtures";
export const isFirebaseConfigured = true;
export const app = null;
export const db = {};
export const functions = {};
export const auth = { currentUser: { uid: USER_ID, email: "preview@example.com", emailVerified: true, getIdToken: async () => "preview-token", reload: async () => undefined } };
export default { app, db, auth, functions };
