// Local preview only: an in-memory stand-in for the Firestore calls the dashboard makes (writes change the in-memory records until reload).
import { collections } from "./fixtures";
type Filter = { field: string; op: string; value: unknown };
type Ref = { name: string; id?: string; filters: Filter[] };
export type DocumentData = Record<string, unknown>;
export type Firestore = object;
export class Timestamp {
  constructor(readonly seconds: number, readonly nanoseconds = 0) {}
  static fromDate(d: Date) { return new Timestamp(Math.floor(d.getTime() / 1000)); }
  static fromMillis(ms: number) { return new Timestamp(Math.floor(ms / 1000)); }
  static now() { return Timestamp.fromMillis(Date.now()); }
  toDate() { return new Date(this.seconds * 1000); }
  toMillis() { return this.seconds * 1000; }
}
export const getFirestore = () => ({});
export const connectFirestoreEmulator = () => undefined;
export const serverTimestamp = () => new Date().toISOString();
export const collection = (_db: unknown, name: string): Ref => ({ name, filters: [] });
export const doc = (base: unknown, nameOrId: string, id?: string): Ref => (id !== undefined ? { name: nameOrId, id, filters: [] } : { name: (base as Ref).name, id: nameOrId, filters: [] });
export const where = (field: string, op: string, value: unknown): Filter => ({ field, op, value });
export const orderBy = () => null;
export const limit = () => null;
export const query = (ref: Ref, ...rest: (Filter | null)[]): Ref => ({ ...ref, filters: [...ref.filters, ...rest.filter((f): f is Filter => Boolean(f && "field" in f))] });
const match = (row: DocumentData, f: Filter) => f.op === "in" ? (f.value as unknown[]).includes(row[f.field]) : row[f.field] === f.value;
const rows = (ref: Ref) => (collections[ref.name] ?? []).filter(row => ref.filters.every(f => match(row, f)));
const snap = (row: DocumentData | undefined, id: string) => ({ id, exists: () => Boolean(row), data: () => (row ? { ...row } : undefined), get: (k: string) => row?.[k] });
const query$ = (ref: Ref) => { const docs = rows(ref).map(r => snap(r, String(r.id))); return { docs, empty: docs.length === 0, size: docs.length, forEach: (fn: (d: unknown) => void) => docs.forEach(fn) }; };
const doc$ = (ref: Ref) => snap((collections[ref.name] ?? []).find(r => r.id === ref.id), ref.id ?? "");
export const getDocs = async (ref: Ref) => query$(ref);
export const getDoc = async (ref: Ref) => doc$(ref);
export function onSnapshot(ref: Ref, next: (s: unknown) => void) {
  const t = setTimeout(() => next(ref.id !== undefined ? doc$(ref) : query$(ref)), 50);
  return () => clearTimeout(t);
}
export const updateDoc = async (ref: Ref, data: DocumentData) => { const row = (collections[ref.name] ?? []).find(r => r.id === ref.id); if (row) Object.assign(row, data); };
export const setDoc = async () => undefined;
export const addDoc = async (ref: Ref, data: DocumentData = {}) => { const id = `${ref.name}-preview-${Date.now()}`; (collections[ref.name] ??= []).push({ ...data, id }); return { id }; };
export type Unsubscribe = () => void;
export const getDocFromServer = getDoc;
export const deleteDoc = async () => undefined;
