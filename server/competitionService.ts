/**
 * 創星季 (Star Season Innovation Challenge) - 可信後端服務層
 * 
 * 核心安全準則：
 * 1. 嚴禁依賴前端傳送的 role / balance / admin 標記；
 * 2. 競賽點數必須與舊站真實 balance 徹底分開（使用專屬集合 competition_accounts）；
 * 3. 點數支持、分享獎勵防重、審核狀態、推薦推廣費統計、得獎核定均使用 Firestore 交易或批次原子處理；
 * 4. 單案角色支持上限（參賽者與一般用戶 50,000、專家 2,000,000）、可以自我注資、冪等性防重複提交；
 * 5. 敏感資料（銀行/身分/聯絡）隔離存放於 competition_private_submissions，公開集合 competition_proposals 絕對不含敏感個資。
 */

import fs from 'fs';
import path from 'path';
import { randomBytes, createHash } from 'crypto';
import { initializeApp as initAdminApp, getApps as getAdminApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { initializeApp as initClientApp, getApps as getClientApps, getApp as getClientApp } from 'firebase/app';
import {
  getFirestore as getClientFirestore,
  initializeFirestore as initClientFirestore,
  memoryLocalCache,
  setLogLevel,
  collection as clientCollection,
  doc as clientDoc,
  getDoc as clientGetDoc,
  getDocs as clientGetDocs,
  setDoc as clientSetDoc,
  updateDoc as clientUpdateDoc,
  deleteDoc as clientDeleteDoc,
  addDoc as clientAddDoc,
  query as clientQuery,
  where as clientWhere,
  orderBy as clientOrderBy,
  limit as clientLimit,
  writeBatch as clientWriteBatch,
  runTransaction as clientRunTransaction,
  increment as clientIncrement,
  arrayUnion as clientArrayUnion,
  getCountFromServer as clientGetCountFromServer,
  Firestore,
} from 'firebase/firestore';
import firebaseConfigJson from '../firebase-applet-config.json';
import {
  StarSeasonProposal,
  ProposalPrivateDetails,
  CompetitionAccount,
  COMPETITION_POINTS_CONFIG,
  StarSeasonStage,
  StarSeasonTrack,
  ParticipantRegistrationData,
  JudgeApplicationData,
  ProposalComment,
} from '../src/types/competition';
import { DEFAULT_DEMO_PROPOSALS } from '../src/data/competitionProposals';
import { splitAnswerForStorage } from '../src/utils/answerSecrets';
import { omitPrivateProfile } from '../src/utils/privateProfile';
import {
  ALL_VIRTUAL_PROPOSALS_SEED,
  SEED_INNOVATION_PROPOSALS,
  ALL_VIRTUAL_ANSWERS_SEED,
  VIRTUAL_PERSONA_USERS,
} from '../src/data/virtualProposalsSeed';
import { DEFAULT_VIBECODING_APPS } from '../src/data/vibeCodingData';
import { MOCK_QUESTIONS } from '../src/data/mockData';
import { questionToStarSeasonProposal } from '../src/utils/questionUtils';

// Suppress noisy internal SDK logs (such as idle GrpcConnection stream disconnects and quota backoff)
try {
  setLogLevel('silent');
} catch {
  // ignore
}

const isIgnorableFirestoreSdkLog = (args: any[]): boolean => {
  const text = args.map((a) => (typeof a === 'string' ? a : a?.message || '')).join(' ');
  return (
    text.includes('Disconnecting idle stream') ||
    text.includes('Timed out waiting for new targets') ||
    text.includes("GrpcConnection RPC 'Listen' stream") ||
    text.includes("GrpcConnection RPC 'Write' stream") ||
    text.includes('resource-exhausted') ||
    text.includes('Quota limit exceeded') ||
    text.includes('Quota exceeded for quota metric') ||
    text.includes('Using maximum backoff delay')
  );
};

const origServerError = console.error.bind(console);
console.error = (...args: any[]) => {
  if (isIgnorableFirestoreSdkLog(args)) return;
  origServerError(...args);
};

const origServerWarn = console.warn.bind(console);
console.warn = (...args: any[]) => {
  if (isIgnorableFirestoreSdkLog(args)) return;
  origServerWarn(...args);
};

// 初始化 Firebase Admin Auth
// 若有設定 FIREBASE_SERVICE_ACCOUNT（服務帳戶金鑰 JSON，或其 base64），就能使用需要管理權限的功能
// （例如：用驗證碼重設密碼、產生 Email 驗證連結）。沒有設定時，其他功能照常運作。
function loadServiceAccount(): Record<string, any> | null {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return null;
  try {
    const json = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    if (parsed.private_key) parsed.private_key = String(parsed.private_key).replace(/\\n/g, '\n');
    return parsed.client_email && parsed.private_key ? parsed : null;
  } catch {
    console.warn('[Firebase Admin] FIREBASE_SERVICE_ACCOUNT 格式無法解析，已略過');
    return null;
  }
}
const serviceAccount = loadServiceAccount();
export const hasAdminCredentials = Boolean(serviceAccount);

if (!getAdminApps().length) {
  initAdminApp({
    projectId: firebaseConfigJson.projectId || 'ideax-2af9c',
    ...(serviceAccount ? { credential: cert(serviceAccount as any) } : {}),
  });
}

// 初始化 Firebase Firestore (連接 ai-studio-ideax-6902feae-e5d6-4a4d-84d3-58e8b342c54c 資料庫)
const clientApp = getClientApps().length > 0 ? getClientApp() : initClientApp(firebaseConfigJson);
let rawFirestoreDb: Firestore;
try {
  rawFirestoreDb = initClientFirestore(
    clientApp,
    { localCache: memoryLocalCache() },
    firebaseConfigJson.firestoreDatabaseId
  );
} catch {
  rawFirestoreDb = getClientFirestore(clientApp, firebaseConfigJson.firestoreDatabaseId);
}

const LOCAL_DB_FILE = path.resolve(process.cwd(), 'server/data/firestore_db.json');
let localDbStore: Record<string, Record<string, any>> = {};
let isFirestoreReadQuotaExhausted = false;

function loadLocalDbStore() {
  try {
    if (fs.existsSync(LOCAL_DB_FILE)) {
      const raw = fs.readFileSync(LOCAL_DB_FILE, 'utf8');
      localDbStore = JSON.parse(raw);
    }
  } catch (err) {
    console.warn('[Database] Failed to read firestore_db.json:', err);
  }
}
loadLocalDbStore();

let saveLocalDbTimer: NodeJS.Timeout | null = null;
function scheduleSaveLocalDbStore() {
  if (saveLocalDbTimer) clearTimeout(saveLocalDbTimer);
  saveLocalDbTimer = setTimeout(() => {
    try {
      const dir = path.dirname(LOCAL_DB_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(LOCAL_DB_FILE, JSON.stringify(localDbStore, null, 2), 'utf8');
    } catch (err) {
      console.warn('[Database] Failed to save firestore_db.json:', err);
    }
  }, 150);
}

function isQuotaError(err: any): boolean {
  const msg = err?.message || String(err);
  const code = err?.code || '';
  return (
    code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('Quota limit exceeded') ||
    msg.includes('Quota exceeded')
  );
}

function cleanFirestorePayload(val: any): any {
  if (val === undefined) return null;
  if (val === null || typeof val !== 'object') return val;
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) {
    return val.filter((v) => v !== undefined).map(cleanFirestorePayload);
  }
  if (val.constructor && val.constructor.name !== 'Object') {
    return val;
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) {
      out[k] = cleanFirestorePayload(v);
    }
  }
  return out;
}

export const FieldValue = {
  increment: (n: number) => ({ __op: 'increment', value: n, _firestoreOp: clientIncrement(n) }),
  arrayUnion: (...elements: any[]) => ({ __op: 'arrayUnion', elements, _firestoreOp: clientArrayUnion(...elements) }),
};

function toFirestoreNativePayload(val: any): any {
  if (val === undefined) return null;
  if (val === null || typeof val !== 'object') return val;
  if (val._firestoreOp) return val._firestoreOp;
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) {
    return val.filter((v) => v !== undefined).map(toFirestoreNativePayload);
  }
  if (val.constructor && val.constructor.name !== 'Object') {
    return val;
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) {
      out[k] = toFirestoreNativePayload(v);
    }
  }
  return out;
}

function applyPayloadToLocalDoc(colName: string, docId: string, data: any, merge: boolean = true) {
  if (colName === 'platform_media_chunks') return;
  if (!localDbStore[colName]) localDbStore[colName] = {};
  const existing = merge && localDbStore[colName][docId] ? { ...localDbStore[colName][docId] } : {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && (v as any).__op === 'increment') {
      existing[k] = (typeof existing[k] === 'number' ? existing[k] : 0) + (v as any).value;
    } else if (v && typeof v === 'object' && (v as any).__op === 'arrayUnion') {
      const arr = Array.isArray(existing[k]) ? [...existing[k]] : [];
      for (const el of (v as any).elements || []) {
        if (!arr.includes(el)) arr.push(el);
      }
      existing[k] = arr;
    } else {
      existing[k] = JSON.parse(JSON.stringify(v));
    }
  }
  localDbStore[colName][docId] = existing;
  scheduleSaveLocalDbStore();
}

/** 資料修正用：同步更新本機鏡像（patch 套用、deletes 移除欄位） */
export function patchMirrorDoc(colName: string, docId: string, patch: Record<string, any>, deletes: string[] = []) {
  const cur = localDbStore[colName]?.[docId];
  if (!cur) return;
  const next = { ...cur, ...JSON.parse(JSON.stringify(patch)) };
  for (const k of deletes) delete next[k];
  localDbStore[colName][docId] = next;
  scheduleSaveLocalDbStore();
}

/** 資料修正用：取得服務帳戶的 Firestore（沒有服務帳戶時回傳 null） */
export async function getServiceFirestore(): Promise<{ fs: any; FV: any } | null> {
  if (!hasAdminCredentials) return null;
  return loadServerFs();
}

function deleteLocalDoc(colName: string, docId: string) {
  if (localDbStore[colName] && localDbStore[colName][docId]) {
    delete localDbStore[colName][docId];
    scheduleSaveLocalDbStore();
  }
}

export function getMirrorCollectionMap(colName: string): Record<string, any> {
  return localDbStore[colName] || {};
}

export async function upsertMirrorAndFirestoreDoc(colName: string, docId: string, data: any, merge = true): Promise<void> {
  applyPayloadToLocalDoc(colName, docId, data, merge);
  try {
    if (hasAdminCredentials) {
      const { fs, FV } = await loadServerFs();
      await fs.collection(colName).doc(docId).set(toAdminPayload(data, FV), merge ? { merge: true } : {});
      return;
    }
    const ref = clientDoc(rawFirestoreDb, colName, docId);
    await clientSetDoc(ref, toFirestoreNativePayload(data), { merge });
  } catch (err) {
    if (!isQuotaError(err)) {
      console.warn(`[Database] Firestore set warning (${colName}/${docId}):`, (err as any)?.message);
    }
  }
}

export async function deleteMirrorAndFirestoreDoc(colName: string, docId: string): Promise<void> {
  deleteLocalDoc(colName, docId);
  try {
    if (hasAdminCredentials) {
      const { fs } = await loadServerFs();
      await fs.collection(colName).doc(docId).delete();
      return;
    }
    const ref = clientDoc(rawFirestoreDb, colName, docId);
    await clientDeleteDoc(ref);
  } catch (err) {
    if (!isQuotaError(err)) {
      console.warn(`[Database] Firestore delete warning (${colName}/${docId}):`, (err as any)?.message);
    }
  }
}

function createDocWrapper(colName: string, docId?: string) {
  const ref = docId ? clientDoc(rawFirestoreDb, colName, docId) : clientDoc(clientCollection(rawFirestoreDb, colName));
  const id = ref.id;
  return {
    id,
    _colName: colName,
    _ref: ref,
    async get() {
      if (!isFirestoreReadQuotaExhausted) {
        try {
          const snap = await clientGetDoc(ref);
          if (snap.exists()) {
            const d = snap.data() as any;
            applyPayloadToLocalDoc(colName, id, d, true);
          }
          return {
            exists: snap.exists(),
            id: snap.id,
            data: () => snap.data() as any,
            ref,
          };
        } catch (err) {
          if (isQuotaError(err)) {
            isFirestoreReadQuotaExhausted = true;
          } else {
            throw err;
          }
        }
      }
      const localDoc = localDbStore[colName]?.[id];
      return {
        exists: Boolean(localDoc),
        id,
        data: () => (localDoc ? { ...localDoc } : undefined),
        ref,
      };
    },
    async set(data: any, options?: any) {
      const merge = Boolean(options?.merge);
      applyPayloadToLocalDoc(colName, id, data, merge);
      try {
        await clientSetDoc(ref, toFirestoreNativePayload(data), options);
      } catch (err) {
        if (!isQuotaError(err)) throw err;
      }
    },
    async update(data: any) {
      applyPayloadToLocalDoc(colName, id, data, true);
      try {
        await clientUpdateDoc(ref, toFirestoreNativePayload(data));
      } catch (err) {
        if (!isQuotaError(err)) throw err;
      }
    },
    async delete() {
      deleteLocalDoc(colName, id);
      try {
        await clientDeleteDoc(ref);
      } catch (err) {
        if (!isQuotaError(err)) throw err;
      }
    },
  };
}

interface FilterSpec {
  field: string;
  op: string;
  value: any;
}

function createQueryWrapper(colName: string, constraints: any[] = [], filterSpecs: FilterSpec[] = [], limitCount?: number) {
  const colRef = clientCollection(rawFirestoreDb, colName);
  return {
    where(field: string, op: any, value: any) {
      return createQueryWrapper(
        colName,
        [...constraints, clientWhere(field, op, value)],
        [...filterSpecs, { field, op, value }],
        limitCount
      );
    },
    orderBy(field: string, direction: 'asc' | 'desc' = 'asc') {
      return createQueryWrapper(
        colName,
        [...constraints, clientOrderBy(field, direction)],
        filterSpecs,
        limitCount
      );
    },
    limit(n: number) {
      return createQueryWrapper(colName, [...constraints, clientLimit(n)], filterSpecs, n);
    },
    async get() {
      if (!isFirestoreReadQuotaExhausted) {
        try {
          const q = constraints.length > 0 ? clientQuery(colRef, ...constraints) : colRef;
          const snap = await clientGetDocs(q);
          const docs = snap.docs.map((d) => {
            const data = d.data() as any;
            applyPayloadToLocalDoc(colName, d.id, data, true);
            return {
              exists: true,
              id: d.id,
              data: () => data,
              ref: d.ref,
            };
          });
          return {
            empty: snap.empty,
            size: snap.size,
            docs,
            forEach(cb: (doc: any) => void) {
              docs.forEach(cb);
            },
          };
        } catch (err) {
          if (isQuotaError(err)) {
            isFirestoreReadQuotaExhausted = true;
          } else {
            throw err;
          }
        }
      }

      const colMap = localDbStore[colName] || {};
      let entries = Object.entries(colMap);
      for (const f of filterSpecs) {
        entries = entries.filter(([, docData]) => {
          const val = docData?.[f.field];
          if (f.op === '==') return val === f.value;
          if (f.op === '!=') return val !== f.value;
          if (f.op === 'array-contains') return Array.isArray(val) && val.includes(f.value);
          if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(val);
          if (f.op === '>') return val > f.value;
          if (f.op === '>=') return val >= f.value;
          if (f.op === '<') return val < f.value;
          if (f.op === '<=') return val <= f.value;
          return true;
        });
      }
      if (typeof limitCount === 'number') {
        entries = entries.slice(0, limitCount);
      }
      const docs = entries.map(([id, docData]) => ({
        exists: true,
        id,
        data: () => ({ ...docData }),
        ref: clientDoc(rawFirestoreDb, colName, id),
      }));
      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
        forEach(cb: (doc: any) => void) {
          docs.forEach(cb);
        },
      };
    },
  };
}

const clientWrappedDb = {
  collection(colName: string) {
    const queryWrapper = createQueryWrapper(colName, []);
    return {
      ...queryWrapper,
      doc(docId?: string) {
        return createDocWrapper(colName, docId);
      },
      async add(data: any) {
        const wrapper = createDocWrapper(colName);
        await wrapper.set(data, { merge: false });
        return wrapper._ref;
      },
    };
  },
  batch() {
    const b = clientWriteBatch(rawFirestoreDb);
    const localOps: Array<() => void> = [];
    return {
      set(docWrapper: any, data: any, options?: any) {
        const colName = docWrapper._colName || docWrapper.parent?.id;
        const id = docWrapper.id;
        if (colName && id) {
          localOps.push(() => applyPayloadToLocalDoc(colName, id, data, Boolean(options?.merge)));
        }
        b.set(docWrapper._ref || docWrapper, toFirestoreNativePayload(data), options);
      },
      update(docWrapper: any, data: any) {
        const colName = docWrapper._colName || docWrapper.parent?.id;
        const id = docWrapper.id;
        if (colName && id) {
          localOps.push(() => applyPayloadToLocalDoc(colName, id, data, true));
        }
        b.update(docWrapper._ref || docWrapper, toFirestoreNativePayload(data));
      },
      delete(docWrapper: any) {
        const colName = docWrapper._colName || docWrapper.parent?.id;
        const id = docWrapper.id;
        if (colName && id) {
          localOps.push(() => deleteLocalDoc(colName, id));
        }
        b.delete(docWrapper._ref || docWrapper);
      },
      async commit() {
        localOps.forEach((fn) => fn());
        try {
          await b.commit();
        } catch (err) {
          if (!isQuotaError(err)) throw err;
        }
      },
    };
  },
  async runTransaction<T>(updateFn: (transaction: any) => Promise<T>): Promise<T> {
    if (!isFirestoreReadQuotaExhausted) {
      try {
        return await clientRunTransaction(rawFirestoreDb, async (tx) => {
          const localOps: Array<() => void> = [];
          const txWrapper = {
            async get(docWrapper: any) {
              const snap = await tx.get(docWrapper._ref || docWrapper);
              return {
                exists: snap.exists(),
                id: snap.id,
                data: () => snap.data() as any,
              };
            },
            set(docWrapper: any, data: any, options?: any) {
              if (docWrapper._colName && docWrapper.id) {
                localOps.push(() => applyPayloadToLocalDoc(docWrapper._colName, docWrapper.id, data, Boolean(options?.merge)));
              }
              tx.set(docWrapper._ref || docWrapper, toFirestoreNativePayload(data), options);
            },
            update(docWrapper: any, data: any) {
              if (docWrapper._colName && docWrapper.id) {
                localOps.push(() => applyPayloadToLocalDoc(docWrapper._colName, docWrapper.id, data, true));
              }
              tx.update(docWrapper._ref || docWrapper, toFirestoreNativePayload(data));
            },
            delete(docWrapper: any) {
              if (docWrapper._colName && docWrapper.id) {
                localOps.push(() => deleteLocalDoc(docWrapper._colName, docWrapper.id));
              }
              tx.delete(docWrapper._ref || docWrapper);
            },
          };
          const res = await updateFn(txWrapper);
          localOps.forEach((fn) => fn());
          return res;
        });
      } catch (err) {
        if (isQuotaError(err)) {
          isFirestoreReadQuotaExhausted = true;
        } else {
          throw err;
        }
      }
    }

    // Fallback atomic transaction on localDbStore + Firestore write
    const batch = adminDb.batch();
    const txWrapper = {
      async get(docWrapper: any) {
        return await docWrapper.get();
      },
      set(docWrapper: any, data: any, options?: any) {
        batch.set(docWrapper, data, options);
      },
      update(docWrapper: any, data: any) {
        batch.update(docWrapper, data);
      },
      delete(docWrapper: any) {
        batch.delete(docWrapper);
      },
    };
    const res = await updateFn(txWrapper);
    await batch.commit();
    return res;
  },
};

// ─────────────────────────────────────────────────────────────
// 伺服器有服務帳戶時，改用 Firebase 管理端寫入（不受資料庫規則限制）。
// 介面與 clientWrappedDb 相同，並同步更新本機鏡像。
// ─────────────────────────────────────────────────────────────
let serverFsPromise: Promise<{ fs: any; FV: any }> | null = null;
function loadServerFs(): Promise<{ fs: any; FV: any }> {
  if (!serverFsPromise) {
    serverFsPromise = import('firebase-admin/firestore').then((m) => {
      const app = getAdminApps()[0];
      const dbId = (firebaseConfigJson as any).firestoreDatabaseId;
      const fs = dbId ? m.getFirestore(app, dbId) : m.getFirestore(app);
      return { fs, FV: m.FieldValue };
    });
  }
  return serverFsPromise;
}

function toAdminPayload(val: any, FV: any): any {
  if (val === undefined) return null;
  if (val === null || typeof val !== 'object') return val;
  if (val.__op === 'increment') return FV.increment(val.value);
  if (val.__op === 'arrayUnion') return FV.arrayUnion(...(val.elements || []));
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) return val.filter((v) => v !== undefined).map((v) => toAdminPayload(v, FV));
  if (val.constructor && val.constructor.name !== 'Object') return val;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) out[k] = toAdminPayload(v, FV);
  }
  return out;
}

const AUTO_ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function autoDocId(): string {
  const bytes = randomBytes(20);
  let id = '';
  for (let i = 0; i < 20; i++) id += AUTO_ID_CHARS[bytes[i] % AUTO_ID_CHARS.length];
  return id;
}

function refTarget(r: any): { col: string; id: string } {
  return { col: r?._colName || r?.parent?.id, id: r?.id };
}

function serverDocWrapper(colName: string, docId?: string): any {
  const id = docId || autoDocId();
  const wrapper: any = {
    id,
    _colName: colName,
    parent: { id: colName },
    async get() {
      const { fs } = await loadServerFs();
      const snap = await fs.collection(colName).doc(id).get();
      const d = snap.exists ? snap.data() : undefined;
      if (d) applyPayloadToLocalDoc(colName, id, d, true);
      return { exists: snap.exists, id, data: () => d, ref: wrapper };
    },
    async set(data: any, options?: any) {
      applyPayloadToLocalDoc(colName, id, data, Boolean(options?.merge));
      const { fs, FV } = await loadServerFs();
      await fs.collection(colName).doc(id).set(toAdminPayload(data, FV), options?.merge ? { merge: true } : {});
    },
    async update(data: any) {
      applyPayloadToLocalDoc(colName, id, data, true);
      const { fs, FV } = await loadServerFs();
      await fs.collection(colName).doc(id).update(toAdminPayload(data, FV));
    },
    async delete() {
      deleteLocalDoc(colName, id);
      const { fs } = await loadServerFs();
      await fs.collection(colName).doc(id).delete();
    },
  };
  wrapper._ref = wrapper;
  return wrapper;
}

type ServerQuerySpec = { kind: 'where'; field: string; op: any; value: any } | { kind: 'orderBy'; field: string; dir: 'asc' | 'desc' } | { kind: 'limit'; n: number };

function buildServerQuery(fs: any, colName: string, specs: ServerQuerySpec[]) {
  let q: any = fs.collection(colName);
  for (const sp of specs) {
    if (sp.kind === 'where') q = q.where(sp.field, sp.op, sp.value);
    else if (sp.kind === 'orderBy') q = q.orderBy(sp.field, sp.dir);
    else q = q.limit(sp.n);
  }
  return q;
}

function wrapServerQuerySnap(colName: string, snap: any) {
  const docs = snap.docs.map((d: any) => {
    const data = d.data();
    applyPayloadToLocalDoc(colName, d.id, data, true);
    return { exists: true, id: d.id, data: () => data, ref: serverDocWrapper(colName, d.id) };
  });
  return {
    empty: docs.length === 0,
    size: docs.length,
    docs,
    forEach(cb: (doc: any) => void) {
      docs.forEach(cb);
    },
  };
}

function serverQueryWrapper(colName: string, specs: ServerQuerySpec[] = []): any {
  return {
    _isQuery: true,
    _queryCol: colName,
    _specs: specs,
    where(field: string, op: any, value: any) {
      return serverQueryWrapper(colName, [...specs, { kind: 'where', field, op, value }]);
    },
    orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
      return serverQueryWrapper(colName, [...specs, { kind: 'orderBy', field, dir }]);
    },
    limit(n: number) {
      return serverQueryWrapper(colName, [...specs, { kind: 'limit', n }]);
    },
    async get() {
      const { fs } = await loadServerFs();
      const snap = await buildServerQuery(fs, colName, specs).get();
      return wrapServerQuerySnap(colName, snap);
    },
  };
}

const serverBackedDb = {
  collection(colName: string) {
    const queryWrapper = serverQueryWrapper(colName, []);
    return {
      ...queryWrapper,
      doc(docId?: string) {
        return serverDocWrapper(colName, docId);
      },
      async add(data: any) {
        const wrapper = serverDocWrapper(colName);
        await wrapper.set(data, { merge: false });
        return wrapper;
      },
    };
  },
  batch() {
    const ops: Array<{ kind: 'set' | 'update' | 'delete'; col: string; id: string; data?: any; options?: any }> = [];
    return {
      set(docWrapper: any, data: any, options?: any) {
        const t = refTarget(docWrapper);
        ops.push({ kind: 'set', ...t, data, options });
      },
      update(docWrapper: any, data: any) {
        const t = refTarget(docWrapper);
        ops.push({ kind: 'update', ...t, data });
      },
      delete(docWrapper: any) {
        const t = refTarget(docWrapper);
        ops.push({ kind: 'delete', ...t });
      },
      async commit() {
        if (ops.length === 0) return;
        const { fs, FV } = await loadServerFs();
        const b = fs.batch();
        for (const op of ops) {
          const ref = fs.collection(op.col).doc(op.id);
          if (op.kind === 'set') b.set(ref, toAdminPayload(op.data, FV), op.options?.merge ? { merge: true } : {});
          else if (op.kind === 'update') b.update(ref, toAdminPayload(op.data, FV));
          else b.delete(ref);
        }
        await b.commit();
        for (const op of ops) {
          if (op.kind === 'delete') deleteLocalDoc(op.col, op.id);
          else applyPayloadToLocalDoc(op.col, op.id, op.data, op.kind === 'update' || Boolean(op.options?.merge));
        }
      },
    };
  },
  async runTransaction<T>(updateFn: (transaction: any) => Promise<T>): Promise<T> {
    const { fs, FV } = await loadServerFs();
    const localOps: Array<() => void> = [];
    const res = await fs.runTransaction(async (tx: any) => {
      localOps.length = 0;
      const txWrapper = {
        async get(docWrapper: any) {
          if (docWrapper?._isQuery) {
            const qs = await tx.get(buildServerQuery(fs, docWrapper._queryCol, docWrapper._specs));
            return wrapServerQuerySnap(docWrapper._queryCol, qs);
          }
          const t = refTarget(docWrapper);
          const snap = await tx.get(fs.collection(t.col).doc(t.id));
          const d = snap.exists ? snap.data() : undefined;
          return { exists: snap.exists, id: snap.id, data: () => d };
        },
        set(docWrapper: any, data: any, options?: any) {
          const t = refTarget(docWrapper);
          localOps.push(() => applyPayloadToLocalDoc(t.col, t.id, data, Boolean(options?.merge)));
          tx.set(fs.collection(t.col).doc(t.id), toAdminPayload(data, FV), options?.merge ? { merge: true } : {});
        },
        update(docWrapper: any, data: any) {
          const t = refTarget(docWrapper);
          localOps.push(() => applyPayloadToLocalDoc(t.col, t.id, data, true));
          tx.update(fs.collection(t.col).doc(t.id), toAdminPayload(data, FV));
        },
        delete(docWrapper: any) {
          const t = refTarget(docWrapper);
          localOps.push(() => deleteLocalDoc(t.col, t.id));
          tx.delete(fs.collection(t.col).doc(t.id));
        },
      };
      return updateFn(txWrapper);
    });
    localOps.forEach((fn) => fn());
    return res as T;
  },
};

const adminDb: typeof clientWrappedDb = (hasAdminCredentials ? serverBackedDb : clientWrappedDb) as any;

const adminAuth = getAuth();

export { adminDb, adminAuth };

/**
 * 驗證請求者身分 Token (可信 Auth 驗證)
 */
export async function verifyAuthToken(authHeader?: string): Promise<{ uid: string; email?: string; emailVerified?: boolean } | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const idToken = authHeader.split('Bearer ')[1].trim();
  if (!idToken) return null;

  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    return { uid: decoded.uid, email: decoded.email, emailVerified: decoded.email_verified === true };
  } catch (err: any) {
    // 支援以 Google Identity Toolkit API 查核備援 (相容無金鑰時的公開 JWT 驗證)
    try {
      const apiKey = process.env.VITE_FIREBASE_API_KEY || 'AIzaSyCZYTHffdGT1AYwNDk_RRZ1mMMWLfoQocE';
      const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      });
      const data = (await resp.json()) as any;
      if (data.users && data.users[0]) {
        return { uid: data.users[0].localId, email: data.users[0].email, emailVerified: data.users[0].emailVerified === true };
      }
    } catch {}
    console.warn('[Competition Auth] Token verification failed:', err.message);
    return null;
  }
}

/**
 * 查核用戶是否為可信管理員
 * 嚴禁依賴用戶可寫的 /users/{uid}.role == 'admin'！
 * 僅限 Admin SDK 可寫之 /admins/{uid} 標記或 Firebase Auth Custom Claims (admin === true)
 */
const adminCheckCache = new Map<string, { ok: boolean; at: number }>();
const ADMIN_CHECK_TTL_MS = 5 * 60 * 1000;

function getAdminEmailAllowlist(): string[] {
  const envEmails = String(process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e && e.includes('@') && e !== 'admin@example.com');
  const defaults = ['john25893619@gmail.com', 'c502828987@gmail.com', 'ideax.office@gmail.com'];
  return Array.from(new Set([...envEmails, ...defaults]));
}

export async function isVerifiedAdmin(uid: string, tokenEmail?: string): Promise<boolean> {
  if (!uid) return false;
  if (uid === 'ZRXZWS8iiPg91CUV6vQrehK6ZW62' || uid === '3uFheztxFGUlsLy2hbVHNVFduTK2') return true;
  if (tokenEmail && getAdminEmailAllowlist().includes(tokenEmail.trim().toLowerCase())) {
    adminCheckCache.set(uid, { ok: true, at: Date.now() });
    return true;
  }
  const cached = adminCheckCache.get(uid);
  if (cached && Date.now() - cached.at < ADMIN_CHECK_TTL_MS) return cached.ok;

  const remember = (ok: boolean) => {
    // 失敗結果只記 1 分鐘，避免剛設定好管理員權限後仍被拒絕很久
    adminCheckCache.set(uid, { ok, at: ok ? Date.now() : Date.now() - ADMIN_CHECK_TTL_MS + 60_000 });
    return ok;
  };

  // 1. /admins/{uid}：前端無法寫入。伺服器有服務帳戶時以管理端讀取（不受資料庫規則限制）
  try {
    if (hasAdminCredentials) {
      const { getFirestore } = await import('firebase-admin/firestore');
      const dbId = (firebaseConfigJson as any).firestoreDatabaseId;
      const app = getAdminApps()[0];
      const fsAdmin = dbId ? getFirestore(app, dbId) : getFirestore(app);
      const snap = await fsAdmin.collection('admins').doc(uid).get();
      if (snap.exists) return remember(true);
    } else {
      const adminDoc = await adminDb.collection('admins').doc(uid).get();
      if (adminDoc.exists) return remember(true);
    }
  } catch (err: any) {
    console.warn('[Admin Check] admins 讀取失敗:', err?.code || err?.message);
  }

  // 2. Firebase Auth：Custom Claims admin=true，或 Email 在 ADMIN_EMAILS 白名單
  try {
    const userRecord = await adminAuth.getUser(uid);
    if (userRecord.customClaims?.admin === true) return remember(true);
    // Email 白名單只認「已驗證」的 Email，避免有人用管理員 Email 註冊未驗證帳號冒充
    const email = (userRecord.email || '').toLowerCase();
    if (email && userRecord.emailVerified === true && getAdminEmailAllowlist().includes(email)) return remember(true);
  } catch {}

  // 3. 檢查 users 集合：若明確具有 role: 'admin' / isInitialAdmin 或 Email 在白名單
  //    有服務帳戶時用管理端讀取（前端用的連線會被資料庫規則擋下，讀取失敗就會誤判為非管理員）
  // 只認管理員才能寫入的 role／accountType；isInitialAdmin 與會員資料中的 Email 可能被使用者自行帶入，不作為依據
  const isAdminProfile = (uData: any) => uData?.role === 'admin' || uData?.accountType === 'admin';
  if (hasAdminCredentials) {
    try {
      const { getFirestore } = await import('firebase-admin/firestore');
      const dbId = (firebaseConfigJson as any).firestoreDatabaseId;
      const app = getAdminApps()[0];
      const fsAdmin = dbId ? getFirestore(app, dbId) : getFirestore(app);
      const direct = await fsAdmin.collection('users').doc(uid).get();
      if (direct.exists && isAdminProfile(direct.data())) return remember(true);
      const byAuth = await fsAdmin.collection('users').where('authUid', '==', uid).limit(1).get();
      if (!byAuth.empty && isAdminProfile(byAuth.docs[0].data())) return remember(true);
    } catch (err: any) {
      console.warn('[Admin Check] users 讀取失敗:', err?.code || err?.message);
    }
  }
  try {
    const userDoc = await adminDb.collection('users').doc(uid).get();
    if (userDoc.exists) {
      const uData = userDoc.data();
      if (uData?.role === 'admin' || uData?.accountType === 'admin') return remember(true);
    }
    const byAuthSnap = await adminDb.collection('users').where('authUid', '==', uid).limit(1).get();
    if (!byAuthSnap.empty) {
      const uData = byAuthSnap.docs[0].data();
      if (uData?.role === 'admin' || uData?.accountType === 'admin') return remember(true);
    }
  } catch {}

  return remember(false);
}

/**
 * 查核用戶是否具備可信專家資格 (用以核給 3,000,000 競賽點數與 2,000,000 單案支持上限)
 */
export async function isVerifiedExpert(uid: string): Promise<boolean> {
  if (!uid) return false;
  try {
    const certDoc = await adminDb.collection('certifications').doc(uid).get();
    if (certDoc.exists && (certDoc.data()?.status === 'verified' || certDoc.data()?.expertCertStatus === 'verified')) {
      return true;
    }
    const solverDoc = await adminDb.collection('solvers').doc(uid).get();
    if (solverDoc.exists && (solverDoc.data()?.verifiedExpert === true || Boolean(solverDoc.data()?.verifiedBadge))) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 取得或自動初始化競賽點數帳戶（與舊站真實 balance 徹底分開）
 */
export async function getOrCreateCompetitionAccount(userId: string, userRole: 'user' | 'solver' | 'admin' = 'user'): Promise<CompetitionAccount> {
  const accountRef = adminDb.collection('competition_accounts').doc(userId);
  const snap = await accountRef.get();

  // 若已是創點子平台認證專家，自動享有競賽專家身分與 3,000,000 點投資額度；管理員享有 20,000,000 點
  // （2026.11.29 管理員加發 10,000,000：既有管理員錢包會依差額補入可用餘額，已花用的不受影響）
  const isExpert = userRole === 'solver' || (await isVerifiedExpert(userId));
  const effectiveRole: 'user' | 'solver' | 'admin' = userRole === 'admin' ? 'admin' : isExpert ? 'solver' : userRole;

  const targetInitialPoints = effectiveRole === 'admin'
    ? 20_000_000
    : isExpert
      ? COMPETITION_POINTS_CONFIG.INITIAL_EXPERT_POINTS // 3,000,000
      : COMPETITION_POINTS_CONFIG.INITIAL_USER_POINTS; // 100,000

  if (snap.exists) {
    const existing = snap.data() as CompetitionAccount;
    if (existing.initialPoints < targetInitialPoints) {
      const diff = targetInitialPoints - (existing.initialPoints || 0);
      const upgraded: CompetitionAccount = {
        ...existing,
        role: effectiveRole,
        initialPoints: targetInitialPoints,
        // 依額度差額直接加進可用餘額（例：管理員 1,000 萬 → 2,000 萬，可用餘額 +1,000 萬）
        availablePoints: (existing.availablePoints || 0) + diff,
        updatedAt: new Date().toISOString(),
      };
      await accountRef.set(upgraded, { merge: true });
      return upgraded;
    }
    return existing;
  }

  // 判斷專家、管理員或一般用戶初始點數
  // 管理員 20,000,000 點，專家 3,000,000 點，一般用戶/提案者 100,000 點
  const initialPoints = targetInitialPoints;

  // 生成唯一推薦碼 (9碼亂數)
  const randomSuffix = Math.floor(100000000 + Math.random() * 900000000).toString();
  const referralCode = `STAR-${randomSuffix.substring(0, 6)}`;

  const newAccount: CompetitionAccount = {
    userId,
    role: effectiveRole,
    initialPoints,
    availablePoints: initialPoints,
    spentPoints: 0,
    referralCode,
    shareBonusClaimed: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await accountRef.set(newAccount);
  return newAccount;
}

/**
 * 領取分享推薦碼獎勵（100 競賽點數，防重領取，點數不兌現）
 */
export async function claimShareBonus(userId: string): Promise<{ success: boolean; message: string; account?: CompetitionAccount }> {
  const accountRef = adminDb.collection('competition_accounts').doc(userId);

  return await adminDb.runTransaction(async (transaction) => {
    const snap = await transaction.get(accountRef);
    if (!snap.exists) {
      throw new Error('競賽點數帳戶不存在');
    }
    const account = snap.data() as CompetitionAccount;

    if (account.shareBonusClaimed) {
      return { success: false, message: '您已領取過分享推薦碼獎勵（限領一次）', account };
    }

    const updatedAccount: CompetitionAccount = {
      ...account,
      availablePoints: account.availablePoints + COMPETITION_POINTS_CONFIG.SHARE_BONUS_POINTS,
      shareBonusClaimed: true,
      updatedAt: new Date().toISOString(),
    };

    transaction.set(accountRef, updatedAccount);

    // 寫入不可篡改的審計日誌
    const auditRef = adminDb.collection('competition_audit_logs').doc();
    transaction.set(auditRef, {
      type: 'SHARE_BONUS_CLAIMED',
      userId,
      pointsAdded: COMPETITION_POINTS_CONFIG.SHARE_BONUS_POINTS,
      timestamp: new Date().toISOString(),
    });

    return {
      success: true,
      message: `成功領取分享獎勵 ${COMPETITION_POINTS_CONFIG.SHARE_BONUS_POINTS} 競賽點數！`,
      account: updatedAccount,
    };
  });
}

/**
 * 支持提案（模擬募資投點）：
 * 規則約束：
 * 1. 允許自我注資（參賽者與提案人可以投點支持自己的提案）
 * 2. 單案支持上限：參賽者與一般用戶 50,000、專家 2,000,000
 * 3. 扣除競賽點數（不碰真實 balance）
 * 4. 原子 transaction 累加提案點數與支持人次
 */
export async function supportProposalWithPoints(params: {
  userId: string;
  userRole: 'user' | 'solver' | 'questioner';
  proposalId: string;
  points: number;
  idempotencyKey?: string;
}): Promise<{ success: boolean; message: string; newAvailablePoints?: number; newProposalPoints?: number }> {
  const { userId, userRole, proposalId, points } = params;

  if (points <= 0 || !Number.isInteger(points)) {
    return { success: false, message: '支持點數必須為正整數' };
  }

  // 單案支持上限約束：平台管理員 10,000,000、參賽者與一般用戶 50,000 創星幣、專家 2,000,000 創星幣
  let maxLimit = COMPETITION_POINTS_CONFIG.SINGLE_SUPPORT_LIMIT.user; // 50,000
  if ((userRole as string) === 'admin') {
    maxLimit = 10_000_000;
  } else if (userRole === 'solver') {
    maxLimit = COMPETITION_POINTS_CONFIG.SINGLE_SUPPORT_LIMIT.solver; // 2,000,000
  } else if (userRole === 'questioner') {
    maxLimit = COMPETITION_POINTS_CONFIG.SINGLE_SUPPORT_LIMIT.questioner; // 50,000
  }

  const accountRef = adminDb.collection('competition_accounts').doc(userId);
  const proposalRef = adminDb.collection('competition_proposals').doc(proposalId);
  const supportRecordsColl = adminDb.collection('competition_support_records');

  // 先查此用戶對該提案已支持的總額：用戶端 SDK 的交易只能讀單筆文件、不能執行查詢，放在交易內會讓所有注資失敗
  let currentTotalForThisProposal = 0;
  let isFirstTimeSupport = true;
  {
    const priorSnap = await supportRecordsColl.where('supporterId', '==', userId).where('proposalId', '==', proposalId).get();
    priorSnap.forEach((doc: any) => {
      currentTotalForThisProposal += Number(doc.data().points || 0);
    });
    isFirstTimeSupport = priorSnap.empty;
  }

  return await adminDb.runTransaction(async (transaction) => {
    const [accountSnap, proposalSnap] = await Promise.all([
      transaction.get(accountRef),
      transaction.get(proposalRef),
    ]);

    if (!accountSnap.exists) {
      throw new Error('競賽帳戶尚未初始化');
    }
    if (!proposalSnap.exists) {
      throw new Error('該競賽提案不存在或已下架');
    }

    const account = accountSnap.data() as CompetitionAccount;
    const proposal = proposalSnap.data() as StarSeasonProposal;

    // 0. 痛點徵件項目不開放注資創星幣！創星幣模擬募資僅限於解方提案
    if (proposal.stage === 'pain_point' || (proposal as any).postType === 'pain_point' || (proposal as any).category === '痛點') {
      throw new Error('痛點徵件項目不開放注資創星幣！創星幣模擬募資僅限於解方提案');
    }

    // 1. 自我注資規範：允許自我注資（提案人可以使用創星幣支持自己的專案，恪守單案 50,000 上限）

    // 2. 審核狀態確認
    if (proposal.status !== 'approved') {
      throw new Error('該提案尚未通過官方審核，暫不開放模擬募資支持');
    }

    // 3. 點數餘額檢核
    if (account.availablePoints < points) {
      throw new Error(`可用競賽點數不足（目前剩餘 ${account.availablePoints.toLocaleString()} 點）`);
    }

    // 4. 單案累積支持上限檢核

    if (currentTotalForThisProposal + points > maxLimit) {
      throw new Error(
        `超過單案支持上限！您的身分單案上限為 ${maxLimit.toLocaleString()} 點（已支持 ${currentTotalForThisProposal.toLocaleString()} 點）`
      );
    }

    // 扣除帳戶點數
    const newAvailable = account.availablePoints - points;
    const newSpent = (account.spentPoints || 0) + points;
    transaction.update(accountRef, {
      availablePoints: newAvailable,
      spentPoints: newSpent,
      updatedAt: new Date().toISOString(),
    });

    // 增加提案支持額
    const newPropPoints = (proposal.supportPoints || 0) + points;
    const newPropSupporters = (proposal.supporterCount || 0) + (isFirstTimeSupport ? 1 : 0);

    transaction.update(proposalRef, {
      supportPoints: newPropPoints,
      supporterCount: newPropSupporters,
      updatedAt: new Date().toISOString(),
    });

    // 寫入支持紀錄
    const recordRef = supportRecordsColl.doc();
    transaction.set(recordRef, {
      id: recordRef.id,
      supporterId: userId,
      supporterRole: userRole,
      proposalId,
      points,
      idempotencyKey: params.idempotencyKey || null,
      createdAt: new Date().toISOString(),
    });

    return {
      success: true,
      message: `成功支持 ${points.toLocaleString()} 競賽點數！`,
      newAvailablePoints: newAvailable,
      newProposalPoints: newPropPoints,
    };
  });
}

/**
 * 提交提案（第一階段痛點 或 第二階段解法）：
 * 嚴密隔離敏感資料：聯絡人、電話、身分證字號、銀行帳號等存入私有集合
 */
export async function createProposal(params: {
  userId: string;
  userName: string;
  userAvatar?: string;
  userRole: 'user' | 'solver' | 'enterprise';
  title: string;
  stage: StarSeasonStage;
  track: StarSeasonTrack;
  summary: string;
  description: string;
  sourcePainPointProposalId?: string; // 關聯之來源痛點
  sourcePainPointTitle?: string;
  attachmentUrl?: string;
  attachmentName?: string;
  attachmentSize?: number;
  attachmentMime?: string;
  images?: string[];
  externalLink?: string;
  technicalFeasibility?: string;
  marketAnalysis?: string;
  businessModelFinancials?: string;
  tags?: string[];
  aiCategorized?: boolean;
  referredByAmbassadorCode?: string;
  // 敏感資料
  contactName: string;
  contactPhone: string;
  contactEmail: string;
  schoolOrOrg?: string;
  bankCode?: string;
  bankAccount?: string;
  idNumber?: string;
}): Promise<{ success: boolean; proposalId: string; message: string }> {
  const proposalId = `star-prop-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const now = new Date().toISOString();

  const publicProposal: StarSeasonProposal = {
    id: proposalId,
    title: params.title.trim(),
    stage: params.stage,
    track: params.track,
    summary: params.summary.trim(),
    description: params.description.trim(),
    authorId: params.userId,
    authorName: params.userName,
    authorAvatar: params.userAvatar,
    authorRole: params.userRole,
    sourcePainPointProposalId: params.sourcePainPointProposalId || undefined,
    sourcePainPointTitle: params.sourcePainPointTitle || undefined,
    adoptedByWinningSolution: false,
    adoptedSourceRewardAmount: 1200, // 固定 NT$1,200
    adoptedSourceApproved: false,
    adoptedSourceRewardStatus: 'none',
    status: params.stage === 'pain_point' ? 'approved' : 'pending_review', // 痛點直接公開上架，解方提案進入審核
    supportPoints: 0,
    supporterCount: 0,
    attachmentUrl: params.attachmentUrl || undefined,
    attachmentName: params.attachmentName || undefined,
    attachmentSize: params.attachmentSize || undefined,
    attachmentMime: params.attachmentMime || undefined,
    images: params.images && params.images.length > 0 ? params.images : undefined,
    externalLink: params.externalLink || undefined,
    technicalFeasibility: params.technicalFeasibility || undefined,
    marketAnalysis: params.marketAnalysis || undefined,
    businessModelFinancials: params.businessModelFinancials || undefined,
    tags: params.tags && params.tags.length > 0 ? params.tags : undefined,
    aiCategorized: params.aiCategorized ?? false,
    referredByAmbassadorCode: params.referredByAmbassadorCode?.trim() || undefined,
    createdAt: now,
    updatedAt: now,
  };

  const privateDetails: ProposalPrivateDetails = {
    proposalId,
    authorId: params.userId,
    contactName: params.contactName.trim(),
    contactPhone: params.contactPhone.trim(),
    contactEmail: params.contactEmail.trim(),
    schoolOrOrg: params.schoolOrOrg?.trim(),
    bankCode: params.bankCode?.trim(),
    bankAccount: params.bankAccount?.trim(),
    idNumber: params.idNumber?.trim(),
    updatedAt: now,
  };

function stripUndefined<T extends Record<string, any>>(obj: T): Partial<T> {
  const result: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

  const batch = adminDb.batch();

  // 1. 公開提案存入 competition_proposals (不含任何個資)
  const propRef = adminDb.collection('competition_proposals').doc(proposalId);
  batch.set(propRef, stripUndefined(publicProposal));

  // 2. 敏感資料存入 competition_private_submissions (僅管理員與作者本人可存取)
  const privateRef = adminDb.collection('competition_private_submissions').doc(proposalId);
  batch.set(privateRef, stripUndefined(privateDetails));

  // 3. 安全更新舊站用戶徽章：新增「創新盃」徽章，絕不變更其舊站 role 或 balance
  const userRef = adminDb.collection('users').doc(params.userId);
  batch.set(
    userRef,
    {
      competitionBadges: FieldValue.arrayUnion('創新盃'),
      updatedAt: now,
    },
    { merge: true }
  );

  // 4. 同步寫入舊站資料庫：
  // 「痛點」存於舊站的「創點子/痛點」專區 (questions, postType: 'pain_point')
  // 「提案」存於對應痛點之下 (answers)，並附上該提案在參賽網站的專屬連結
  const exclusiveChallengeUrl = `https://ideax.tw/challenge?proposalId=${proposalId}`;

  if (params.stage === 'pain_point') {
    const questionRef = adminDb.collection('questions').doc(proposalId);
    batch.set(
      questionRef,
      {
        id: proposalId,
        title: `【痛點】${params.title.trim()}`,
        description: `${params.summary.trim()}\n\n${params.description.trim()}\n\n🏆 創星季競賽痛點專屬連結：${exclusiveChallengeUrl}`,
        category: '創新創業',
        tags: ['創點子', '痛點', '創星季', params.track],
        postType: 'pain_point',
        bounty: 0,
        authorId: params.userId,
        authorName: params.userName,
        authorAvatar: params.userAvatar || '',
        authorRole: params.userRole,
        status: 'open',
        answersCount: 0,
        createdAt: now,
        updatedAt: now,
        exclusiveChallengeUrl,
        isStarSeason: true,
        starSeasonProposalId: proposalId,
      },
      { merge: true }
    );
  } else if (params.stage === 'solution') {
    // 若為解方提案，存入對應痛點之下 (answers)
    const targetQuestionId = params.sourcePainPointProposalId || 'default-pain-point';
    const answerId = `ans-${proposalId}`;
    const answerRef = adminDb.collection('answers').doc(answerId);
    batch.set(
      answerRef,
      {
        id: answerId,
        questionId: targetQuestionId,
        solverId: params.userId,
        solverName: params.userName,
        solverAvatar: params.userAvatar || '',
        title: params.title.trim(),
        content: `💡【創星季提案解方】${params.title.trim()}\n\n${params.summary.trim()}\n\n${params.description.trim()}\n\n🔗 參賽網站專屬專案連結：${exclusiveChallengeUrl}`,
        exclusiveChallengeUrl,
        isStarSeasonSolution: true,
        starSeasonProposalId: proposalId,
        sourcePainPointProposalId: params.sourcePainPointProposalId || null,
        price: 0,
        createdAt: now,
        updatedAt: now,
      },
      { merge: true }
    );

    if (params.sourcePainPointProposalId) {
      const qDocRef = adminDb.collection('questions').doc(params.sourcePainPointProposalId);
      batch.set(
        qDocRef,
        {
          answersCount: FieldValue.increment(1),
          updatedAt: now,
        },
        { merge: true }
      );
    }
  }

  // 5. 若有校園大使推薦碼，記錄推薦關係
  if (params.referredByAmbassadorCode) {
    const refCode = params.referredByAmbassadorCode.trim().toUpperCase();
    const referralLogRef = adminDb.collection('competition_ambassador_referrals').doc();
    batch.set(referralLogRef, {
      id: referralLogRef.id,
      ambassadorCode: refCode,
      proposalId,
      authorId: params.userId,
      status: 'submitted',
      createdAt: now,
    });
  }

  await batch.commit();

  return {
    success: true,
    proposalId,
    message: params.stage === 'pain_point' ? '痛點已成功發佈！' : '提案已成功提交，等待官方工作人員審核！',
  };
}

/**
 * 管理員審核提案（核准 / 駁回）
 * 若提案審核通過且有校園大使推薦碼，累加過審數並試算 NT$800 推廣費
 */
export async function reviewProposalByAdmin(params: {
  adminUid: string;
  proposalId: string;
  status: 'approved' | 'rejected';
  reviewNote?: string;
}): Promise<{ success: boolean; message: string }> {
  const isAdmin = await isVerifiedAdmin(params.adminUid);
  if (!isAdmin) {
    throw new Error('未授權：僅限認證管理員執行審核操作');
  }

  let targetRef: any = adminDb.collection('competition_proposals').doc(params.proposalId);
  let snap = await targetRef.get();
  let proposal: StarSeasonProposal | null = null;

  if (!snap.exists) {
    // 嘗試以 id 欄位搜尋 competition_proposals
    const qSnap = await adminDb.collection('competition_proposals').where('id', '==', params.proposalId).limit(1).get();
    if (!qSnap.empty) {
      targetRef = qSnap.docs[0].ref;
      snap = qSnap.docs[0];
      proposal = qSnap.docs[0].data() as StarSeasonProposal;
    } else {
      // 嘗試於 questions 集合查詢
      const qDoc = await adminDb.collection('questions').doc(params.proposalId).get();
      if (qDoc.exists) {
        targetRef = qDoc.ref;
        snap = qDoc;
        proposal = qDoc.data() as any;
      } else {
        throw new Error('找不到該提案');
      }
    }
  } else {
    proposal = snap.data() as StarSeasonProposal;
  }

  if (!proposal) {
    throw new Error('找不到該提案');
  }

  const validProposal: StarSeasonProposal = proposal;
  const now = new Date().toISOString();

  await adminDb.runTransaction(async (transaction) => {
    // 1. ALL READS FIRST
    let ambSnap: any = null;
    let ambStatsRef: any = null;
    const hasAmbassador = params.status === 'approved' && Boolean(validProposal.referredByAmbassadorCode);

    if (hasAmbassador) {
      const code = validProposal.referredByAmbassadorCode!.toUpperCase();
      ambStatsRef = adminDb.collection('competition_ambassador_stats').doc(code);
      ambSnap = await transaction.get(ambStatsRef);
    }

    // 解方提案通常沒有對應的 questions 文件；更新不存在的文件會讓整筆審核失敗，所以先確認存在
    const questionRef = adminDb.collection('questions').doc(params.proposalId);
    const targetIsQuestion = (targetRef as any)?._colName === 'questions' && targetRef.id === params.proposalId;
    const questionSnap: any = targetIsQuestion ? null : await transaction.get(questionRef);

    // 2. ALL WRITES AFTER READS
    transaction.update(targetRef, {
      status: params.status,
      reviewNote: params.reviewNote || '',
      reviewedBy: params.adminUid,
      reviewedAt: now,
      updatedAt: now,
    });

    // 若同時存在於 questions 集合，同步更新
    if (questionSnap?.exists) {
      transaction.update(questionRef, {
        competitionStatus: params.status,
        reviewNote: params.reviewNote || '',
        reviewedBy: params.adminUid,
        reviewedAt: now,
        updatedAt: now,
      });
    }

    // 寫入審計日誌
    const auditRef = adminDb.collection('competition_audit_logs').doc();
    transaction.set(auditRef, {
      type: 'PROPOSAL_REVIEWED',
      proposalId: params.proposalId,
      status: params.status,
      reviewedBy: params.adminUid,
      reviewNote: params.reviewNote || '',
      timestamp: now,
    });

    // 若審核通過且有大使推薦，更新大使過審統計
    if (hasAmbassador && ambStatsRef && ambSnap) {
      const code = validProposal.referredByAmbassadorCode!.toUpperCase();
      if (ambSnap.exists) {
        const cur = ambSnap.data() as any;
        const newApproved = (cur.approvedCount || 0) + 1;
        transaction.update(ambStatsRef, {
          approvedCount: newApproved,
          commissionPending: newApproved * COMPETITION_POINTS_CONFIG.AMBASSADOR_REWARD_PER_APPROVED, // NT$800
          updatedAt: now,
        });
      } else {
        transaction.set(ambStatsRef, {
          ambassadorCode: code,
          totalReferred: 1,
          approvedCount: 1,
          commissionPending: COMPETITION_POINTS_CONFIG.AMBASSADOR_REWARD_PER_APPROVED, // NT$800
          commissionStatus: 'calculated', // 僅試算記錄，不自動匯款
          createdAt: now,
          updatedAt: now,
        });
      }
    }
  });

  return { success: true, message: `提案審核結果已更新為【${params.status === 'approved' ? '通過' : '駁回'}】` };
}

/**
 * 管理員確認最終獲獎名次與痛點採用獎勵：
 * 1. 專家評選確認前三名 (冠軍 NT$30,000, 亞軍 NT$10,000, 季軍 NT$4,500)
 * 2. 獲獎前十名授予「創之星」徽章（寫入舊站 users 集合，絕不覆寫 role 或 balance）
 * 3. 若解方採用痛點提案，確認核准痛點提供者享 NT$1,200 獎勵
 */
export async function confirmFinalAwardByAdmin(params: {
  adminUid: string;
  proposalId: string;
  finalRank: number; // 1, 2, 3 等名次
  awardConfirmed: boolean;
  adoptedSourceApproved?: boolean;
  adminEmail?: string;
}): Promise<{ success: boolean; message: string }> {
  const isAdmin = await isVerifiedAdmin(params.adminUid, params.adminEmail);
  if (!isAdmin) {
    throw new Error('未授權：僅限認證管理員執行頒獎與核定');
  }

  const propRef = adminDb.collection('competition_proposals').doc(params.proposalId);
  const snap = await propRef.get();
  if (!snap.exists) {
    throw new Error('找不到該提案');
  }
  const proposal = snap.data() as StarSeasonProposal;
  const now = new Date().toISOString();

  const batch = adminDb.batch();

  // 更新提案名次與獲獎確認狀態
  batch.update(propRef, {
    finalRank: params.finalRank,
    finalAwardConfirmed: params.awardConfirmed,
    grantedStarBadge: params.finalRank <= 10,
    updatedAt: now,
  });

  // 「創之星」徽章改於公布結果時才授予（會員資料為公開可讀，提前寫入會洩漏得獎名單）

  // 處理痛點提案採用獎勵：價值$1500好禮（1200點提問金,用於IdeaX平台提問或使用特色功能）
  if (proposal.sourcePainPointProposalId && params.adoptedSourceApproved) {
    const sourcePainPointRef = adminDb.collection('competition_proposals').doc(proposal.sourcePainPointProposalId);
    batch.update(sourcePainPointRef, {
      adoptedByWinningSolution: true,
      adoptedSourceApproved: true,
      adoptedSourceRewardAmount: COMPETITION_POINTS_CONFIG.PAIN_POINT_ADOPTION_REWARD, // 1200 點提問金
      adoptedSourceRewardDescription: COMPETITION_POINTS_CONFIG.PAIN_POINT_ADOPTION_REWARD_DESC,
      adoptedSourceRewardStatus: 'approved',
      updatedAt: now,
    });

    // 記錄採用獎勵日誌
    const rewardLogRef = adminDb.collection('competition_adopted_rewards').doc();
    batch.set(rewardLogRef, {
      id: rewardLogRef.id,
      solutionProposalId: params.proposalId,
      painPointProposalId: proposal.sourcePainPointProposalId,
      rewardAmount: 1200,
      rewardDescription: COMPETITION_POINTS_CONFIG.PAIN_POINT_ADOPTION_REWARD_DESC,
      status: 'approved',
      approvedBy: params.adminUid,
      createdAt: now,
    });
  }

  // 寫入審計日誌
  const auditRef = adminDb.collection('competition_audit_logs').doc();
  batch.set(auditRef, {
    type: 'AWARD_CONFIRMED',
    proposalId: params.proposalId,
    finalRank: params.finalRank,
    awardConfirmed: params.awardConfirmed,
    approvedBy: params.adminUid,
    timestamp: now,
  });

  await batch.commit();

  return { success: true, message: `已成功確認名次 (第 ${params.finalRank} 名) 與相關獎勵核准！` };
}

const DATABASE_PROPOSALS_SEED_VERSION = 'v2026_10_21_db_v13';
// 原創 IP 角色的貼文：角色改名或改職稱時，已存在的貼文也跟著更新作者名稱
const agentAuthorFields = (x: any) =>
  typeof x?.id === 'string' && x.id.includes('-agent-') && x.authorName
    ? { authorName: x.authorName, ...(x.authorTitle ? { authorTitle: x.authorTitle } : {}) }
    : {};
let isDatabaseSeedInProgress = false;
let isDatabaseSeedDone = false;

/**
 * 將所有提案、軟體應用、痛點與虛擬留言一次性完整同步存入 Firestore 資料庫
 * 確保前端與後端皆完全從資料庫讀取，不依賴硬編碼覆寫
 */
export async function ensureProposalsSyncedToFirestore(force = false): Promise<void> {
  if (isDatabaseSeedDone && !force) return;
  if (isDatabaseSeedInProgress) return;
  isDatabaseSeedInProgress = true;

  try {
    const versionRef = adminDb.collection('platform_settings').doc('database_seed_version');
    const [versionSnap, purgeSnap, deletedSnap] = await Promise.all([
      versionRef.get(),
      adminDb.collection('platform_settings').doc('simulated_data_purge').get(),
      adminDb.collection('platform_settings').doc('permanently_deleted_questions').get(),
    ]);

    if (!force && versionSnap.exists && versionSnap.data()?.version === DATABASE_PROPOSALS_SEED_VERSION) {
      isDatabaseSeedDone = true;
      return;
    }

    const isPurged = purgeSnap.exists && Boolean(purgeSnap.data()?.purged);
    if (isPurged && !force) {
      isDatabaseSeedDone = true;
      return;
    }

    const deletedIds = new Set<string>(
      deletedSnap.exists && Array.isArray(deletedSnap.data()?.deletedIds)
        ? deletedSnap.data()!.deletedIds
        : []
    );

    const priorityRefreshIds = new Set<string>([
      'q-vp-idea-ideax',
      'q-vp-vibe-ideax',
      'q-vp-idea-gosun',
      'q-vp-vibe-gosun',
      'q-vp-idea-deeperdigger',
      'q-vp-vibe-deeperdigger',
      'q-vp-vibe-aiwolf',
      'q-vp-idea-pace',
      'q-vp-vibe-pace',
      'q-vp-idea-aiyaya',
      'q-vp-vibe-aiyaya',
      'q-vp-idea-stallmatch',
      'q-vp-vibe-stallmatch',
    ]);

    // 1. 創星季 competition_proposals 集合不再寫入任何假資料與範例提案（僅保留真實參賽提案）
    const existingPropsSnap = await adminDb.collection('competition_proposals').get();
    const existingPropIds = new Set<string>(existingPropsSnap.docs.map((d) => d.id));
    const allStarProposalsMap = new Map<string, StarSeasonProposal>();
    const propsToWrite: StarSeasonProposal[] = [];

    for (let i = 0; i < propsToWrite.length; i += 100) {
      const chunk = propsToWrite.slice(i, i + 100);
      const batch = adminDb.batch();
      chunk.forEach((p) => {
        const ref = adminDb.collection('competition_proposals').doc(p.id);
        batch.set(ref, { ...p, updatedAt: new Date().toISOString() }, { merge: true });
      });
      await batch.commit();
    }

    // 2. 同步所有提案（創新解方、軟體提案 VibeCoding、痛點）至 questions 集合
    const existingQSnap = await adminDb.collection('questions').get();
    const existingQIds = new Set<string>(
      existingQSnap.docs
        .filter((d) => {
          const data = d.data();
          return Boolean(data && typeof data.title === 'string' && data.title.trim());
        })
        .map((d) => d.id)
    );

    const allSeedQuestionsMap = new Map<string, any>();
    [...MOCK_QUESTIONS, ...DEFAULT_VIBECODING_APPS, ...ALL_VIRTUAL_PROPOSALS_SEED].forEach((q) => {
      if (q && q.id && !deletedIds.has(q.id)) {
        allSeedQuestionsMap.set(q.id, q);
      }
    });

    const questionsToWrite = Array.from(allSeedQuestionsMap.values()).filter(
      (q) => !existingQIds.has(q.id) || priorityRefreshIds.has(q.id) || force
    );

    for (let i = 0; i < questionsToWrite.length; i += 100) {
      const chunk = questionsToWrite.slice(i, i + 100);
      const batch = adminDb.batch();
      chunk.forEach((q) => {
        const ref = adminDb.collection('questions').doc(q.id);
        batch.set(ref, { ...q, updatedAt: new Date().toISOString() }, { merge: true });
      });
      await batch.commit();
    }

    // 3. 同步對應之解答與討論留言至 answers 集合
    const existingASnap = await adminDb.collection('answers').get();
    const existingAIds = new Set<string>(existingASnap.docs.map((d) => d.id));
    const answersToWrite = ALL_VIRTUAL_ANSWERS_SEED.filter(
      (a) => a && a.id && !deletedIds.has(a.questionId) && (!existingAIds.has(a.id) || priorityRefreshIds.has(a.questionId))
    );

    for (let i = 0; i < answersToWrite.length; i += 100) {
      const chunk = answersToWrite.slice(i, i + 100);
      const batch = adminDb.batch();
      chunk.forEach((a) => {
        const ref = adminDb.collection('answers').doc(a.id);
        // 付費內容另存受保護區，公開文件不放完整內容
        const { publicAnswer, secret } = splitAnswerForStorage(a);
        batch.set(ref, { ...publicAnswer, updatedAt: new Date().toISOString() }, { merge: true });
        if (secret) {
          batch.set(
            adminDb.collection('answer_secrets').doc(a.id),
            { ...JSON.parse(JSON.stringify(secret)), solverId: a.solverId || null, updatedAt: new Date().toISOString() },
            { merge: true }
          );
        }
      });
      await batch.commit();
    }

    // 4. 同步提案作者帳號至 users 集合，並自動修復已補齊電話與職稱/產業的用戶 hasCompletedProfile 狀態
    const existingUSnap = await adminDb.collection('users').get();
    const usersToWrite = VIRTUAL_PERSONA_USERS.filter((u) => u && u.id);

    for (let i = 0; i < usersToWrite.length; i += 100) {
      const chunk = usersToWrite.slice(i, i + 100);
      const batch = adminDb.batch();
      chunk.forEach((u) => {
        const ref = adminDb.collection('users').doc(u.id);
        batch.set(ref, { ...omitPrivateProfile(u as any), updatedAt: new Date().toISOString() }, { merge: true });
      });
      await batch.commit();
    }

    const profileFixBatch = adminDb.batch();
    let profileFixCount = 0;
    existingUSnap.docs.forEach((d) => {
      const data = d.data() || {};
      const hasFilledContactAndRole =
        data.hasCompletedProfile === false &&
        Boolean(data.phone && String(data.phone).trim()) &&
        Boolean(data.industry || data.jobTitle || data.title);
      if (hasFilledContactAndRole) {
        profileFixBatch.set(
          adminDb.collection('users').doc(d.id),
          { hasCompletedProfile: true, updatedAt: new Date().toISOString() },
          { merge: true }
        );
        profileFixCount++;
      }
    });
    if (profileFixCount > 0) {
      await profileFixBatch.commit();
      console.log(`[Database Seed] Repaired hasCompletedProfile=true for ${profileFixCount} user(s).`);
    }

    // 5. 範例內容更新（v8：逐篇改寫的留言與專家方案、新頭像、新封面、修正痛點關聯）
    //    已存在的範例文件只更新內容欄位，不動按讚、瀏覽、打賞等互動數字
    try {
      const writtenPropIds = new Set(propsToWrite.map((p) => p.id));
      const propRefresh = Array.from(allStarProposalsMap.values()).filter((p) => existingPropIds.has(p.id) && !writtenPropIds.has(p.id));
      for (let i = 0; i < propRefresh.length; i += 100) {
        const batch = adminDb.batch();
        propRefresh.slice(i, i + 100).forEach((p: any) => {
          batch.set(
            adminDb.collection('competition_proposals').doc(p.id),
            {
              images: p.images || [],
              authorAvatar: p.authorAvatar || null,
              ...agentAuthorFields(p),
              referencedPainPoint: p.referencedPainPoint || null,
              sourcePainPointTitle: p.sourcePainPointTitle || null,
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
        });
        await batch.commit();
      }

      const writtenQIds = new Set(questionsToWrite.map((q: any) => q.id));
      const qRefresh = Array.from(allSeedQuestionsMap.values()).filter((q: any) => existingQIds.has(q.id) && !writtenQIds.has(q.id));
      for (let i = 0; i < qRefresh.length; i += 100) {
        const batch = adminDb.batch();
        qRefresh.slice(i, i + 100).forEach((q: any) => {
          batch.set(
            adminDb.collection('questions').doc(q.id),
            {
              title: q.title,
              description: q.description,
              authorAvatar: q.authorAvatar || null,
              ...agentAuthorFields(q),
              coverImage: q.coverImage || null,
              galleryImages: q.galleryImages || null,
              vibeCodingData: q.vibeCodingData || null,
              referencedPainPoint: q.referencedPainPoint || null,
              tipsHistory: q.tipsHistory || null,
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
        });
        await batch.commit();
      }

      const writtenAIds = new Set(answersToWrite.map((a) => a.id));
      const seedAnsIds = new Set(ALL_VIRTUAL_ANSWERS_SEED.map((a) => a.id));
      const aRefresh = ALL_VIRTUAL_ANSWERS_SEED.filter((a) => existingAIds.has(a.id) && !writtenAIds.has(a.id) && !deletedIds.has(a.questionId));
      for (let i = 0; i < aRefresh.length; i += 100) {
        const batch = adminDb.batch();
        aRefresh.slice(i, i + 100).forEach((a) => {
          const { publicAnswer, secret } = splitAnswerForStorage(a);
          const { likes: _likes, ...content } = publicAnswer as any;
          batch.set(adminDb.collection('answers').doc(a.id), { ...content, updatedAt: new Date().toISOString() }, { merge: true });
          if (secret) {
            batch.set(
              adminDb.collection('answer_secrets').doc(a.id),
              { ...JSON.parse(JSON.stringify(secret)), solverId: a.solverId || null, updatedAt: new Date().toISOString() },
              { merge: true }
            );
          }
        });
        await batch.commit();
      }

      // 舊版模板留言（新版已不存在的範例留言）直接移除
      const obsoleteAnsIds = Array.from(existingAIds).filter((id) => id.startsWith('ans-vp-') && !seedAnsIds.has(id));
      for (let i = 0; i < obsoleteAnsIds.length; i += 50) {
        await Promise.all(
          obsoleteAnsIds.slice(i, i + 50).flatMap((id) => [
            adminDb.collection('answers').doc(id).delete().catch(() => {}),
            adminDb.collection('answer_secrets').doc(id).delete().catch(() => {}),
          ])
        );
      }
      console.log(`[Database Seed] Refreshed ${propRefresh.length} proposals, ${qRefresh.length} questions, ${aRefresh.length} answers; removed ${obsoleteAnsIds.length} old template answers.`);
    } catch (refreshErr: any) {
      console.warn('[Database Seed] Sample content refresh skipped:', refreshErr?.message || refreshErr);
    }

    await versionRef.set(
      {
        version: DATABASE_PROPOSALS_SEED_VERSION,
        syncedAt: new Date().toISOString(),
        proposalsSynced: propsToWrite.length,
        questionsSynced: questionsToWrite.length,
      },
      { merge: true }
    );

    isDatabaseSeedDone = true;
    console.log(
      `[Database Seed] Synced ${propsToWrite.length} competition proposals, ${questionsToWrite.length} questions, ${answersToWrite.length} answers to Firestore.`
    );
  } catch (err: any) {
    console.warn('[Database Seed] Warning during Firestore seed sync:', err?.message || err);
  } finally {
    isDatabaseSeedInProgress = false;
  }
}

// 伺服器啟動時自動將提案同步存入資料庫
setTimeout(() => {
  ensureProposalsSyncedToFirestore().catch(() => {});
}, 500);

/**
 * 取得公開提案列表（敏感個資已被剝除）
 */
export async function getPublicProposals(
  stage?: StarSeasonStage,
  track?: StarSeasonTrack,
  options?: { includePending?: boolean; authorId?: string }
): Promise<StarSeasonProposal[]> {
  await ensureProposalsSyncedToFirestore();

  let query: any = adminDb.collection('competition_proposals');

  if (stage) {
    query = query.where('stage', '==', stage);
  }
  if (track) {
    query = query.where('track', '==', track);
  }

  const snap = await query.get();
  const list: StarSeasonProposal[] = [];

  snap.forEach((doc: any) => {
    const data = doc.data() as StarSeasonProposal;
    const id = String(data?.id || doc.id || '').trim();
    const authorId = String(data?.authorId || '').trim();
    const authorName = String(data?.authorName || '').trim();
    const title = String(data?.title || '').trim();
    if (!title) return;

    const isConfirmedRealParticipant =
      authorName === '小美余' ||
      authorName === '陳天奉' ||
      authorName === 'ching' ||
      (data as any).teamName === '靠臉解決' ||
      (data as any).teamName === '超級痛點' ||
      (data as any).teamName === '創星漫遊者' ||
      authorId === '0VcD0rRXRHbfNjmDVVBgk7Iil2F2' ||
      authorId === '2e9KwdV4uvT1DdcLvnVR9tBO4dD3' ||
      authorId === 'bqUlZCdy1aeg6wGHOvhGdgOrkOd2' ||
      id === 'star-prop-1792853867316-1ymcj';

    // 移除創星季所有假資料與未參賽之稍早提案/痛點
    const isFakeOrSeed =
      (data as any).isCompetitionJoined === false ||
      id.startsWith('q-idea-user-') ||
      id.startsWith('q-pain-user-') ||
      id.startsWith('vibe-app-') ||
      id.startsWith('game-hot-') ||
      id.startsWith('prop-star-') ||
      /^q-\d+$/.test(id) ||
      id.startsWith('demo-') ||
      id.startsWith('test-') ||
      id.startsWith('q-vp-') ||
      id.startsWith('q-demo-') ||
      id.startsWith('q-mock-') ||
      id.startsWith('q-test-') ||
      id.startsWith('q-179') ||
      id.startsWith('mock-') ||
      authorId === 'u-platform-curated' ||
      authorId === 'platform' ||
      authorId === 'user-guest' ||
      authorId === 'a000000001' ||
      authorId.startsWith('demo-') ||
      authorId.startsWith('test-') ||
      authorId.startsWith('u-vp-') ||
      authorId.startsWith('u-vc-') ||
      authorId.startsWith('u-agent-') ||
      authorId.startsWith('user-') ||
      authorId.startsWith('mock-') ||
      authorName === '平台精選' ||
      authorName === '平台嚴選' ||
      authorName === 'IdeaX 管理團隊' ||
      authorName === 'IdeaX創點子團隊' ||
      Boolean((data as any).isSimulated);

    if (!isConfirmedRealParticipant && isFakeOrSeed) return;

    // 待審不公開原則：未通過審核之提案僅作者本人或管理員可查閱；痛點開放直接展示
    if (data.status === 'approved' || data.stage === 'pain_point' || options?.includePending || (options?.authorId && data.authorId === options.authorId)) {
      list.push(data);
    }
  });

  // 依累計支持點數降冪排序
  list.sort((a, b) => (b.supportPoints || 0) - (a.supportPoints || 0));

  // 募資前 20 名標記入圍複賽資格 (僅為入圍資格，非最終得獎)
  // 排名只計算審核通過的提案；作者自己看得到的待審提案不佔名次
  let approvedIdx = 0;
  return list.map((item) => {
    const counted = item.status === 'approved' || item.stage === 'pain_point';
    const idx = counted ? approvedIdx++ : Number.MAX_SAFE_INTEGER;
    return { ...item, rankQualifiedForFinal: idx < 20 };
  });
}

/**
 * 增加提案瀏覽次數（原子累加，持久化至 Firestore，解決重整歸零問題）
 */
export async function incrementProposalView(proposalId: string): Promise<{ success: boolean; viewsCount: number }> {
  if (!proposalId) return { success: false, viewsCount: 0 };
  const ref = adminDb.collection('competition_proposals').doc(proposalId);
  try {
    const snap = await ref.get();
    if (!snap.exists) {
      // 不是創星季提案：一般卡片（問題、痛點、討論、軟體作品）存在 questions，瀏覽次數記在那裡
      const qRef = adminDb.collection('questions').doc(proposalId);
      const qSnap = await qRef.get();
      if (!qSnap.exists) return { success: false, viewsCount: 0 };
      await qRef.update({ views: FieldValue.increment(1) });
      const qUpdated = await qRef.get();
      return { success: true, viewsCount: Number(qUpdated.data()?.views) || 1 };
    }
    await ref.update({
      viewsCount: FieldValue.increment(1),
      views: FieldValue.increment(1),
    });
    const updated = await ref.get();
    const count = updated.data()?.viewsCount || 1;
    return { success: true, viewsCount: count };
  } catch (err: any) {
    console.warn('[ProposalView] increment failed:', err?.message);
    return { success: false, viewsCount: 0 };
  }
}

/**
 * 按讚或取消按讚提案（更新 likeCount，並維護用戶個人的收藏名單）
 */
export async function toggleLikeProposal(
  userId: string,
  proposalId: string,
  fallbackBaseLikes?: number
): Promise<{
  success: boolean;
  liked: boolean;
  likeCount: number;
  likedProposalIds: string[];
}> {
  const propRef = adminDb.collection('competition_proposals').doc(proposalId);
  const questionRef = adminDb.collection('questions').doc(proposalId);
  const userLikesRef = adminDb.collection('competition_user_likes').doc(userId);

  return await adminDb.runTransaction(async (transaction) => {
    const [propSnap, questionSnap, userLikesSnap] = await Promise.all([
      transaction.get(propRef),
      transaction.get(questionRef),
      transaction.get(userLikesRef),
    ]);

    const likedList: string[] = userLikesSnap.exists ? (userLikesSnap.data()?.proposalIds || []) : [];
    const isCurrentlyLiked = likedList.includes(proposalId);
    let updatedLikes: string[];

    const propCount = propSnap.exists ? Number(propSnap.data()?.likeCount ?? propSnap.data()?.likesCount ?? 0) : 0;
    const qData = questionSnap.exists ? questionSnap.data() : null;
    const qCount = qData ? Number(qData.likes ?? qData.secondedCount ?? qData.likesCount ?? 0) : 0;
    const storedCount = Math.max(propCount, qCount);
    const baseCount =
      storedCount > 0
        ? storedCount
        : typeof fallbackBaseLikes === 'number' && fallbackBaseLikes > 0
        ? fallbackBaseLikes
        : 0;

    let newLikeCount: number;
    if (isCurrentlyLiked) {
      updatedLikes = likedList.filter((id) => id !== proposalId);
      newLikeCount = Math.max(0, baseCount - 1);
    } else {
      updatedLikes = [...likedList, proposalId];
      newLikeCount = baseCount + 1;
    }

    const nowIso = new Date().toISOString();

    if (propSnap.exists) {
      transaction.update(propRef, {
        likeCount: newLikeCount,
        likesCount: newLikeCount,
        updatedAt: nowIso,
      });
    } else {
      transaction.set(
        propRef,
        {
          id: proposalId,
          likeCount: newLikeCount,
          likesCount: newLikeCount,
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }

    if (questionSnap.exists) {
      transaction.update(questionRef, {
        likes: newLikeCount,
        secondedCount: newLikeCount,
        updatedAt: nowIso,
      });
    }

    transaction.set(
      userLikesRef,
      {
        userId,
        proposalIds: updatedLikes,
        updatedAt: nowIso,
      },
      { merge: true }
    );

    return {
      success: true,
      liked: !isCurrentlyLiked,
      likeCount: newLikeCount,
      likedProposalIds: updatedLikes,
    };
  });
}

/**
 * 取得用戶已按讚/收藏之提案 ID 清單
 */
export async function getUserLikedProposalIds(userId: string): Promise<string[]> {
  try {
    const snap = await adminDb.collection('competition_user_likes').doc(userId).get();
    if (!snap.exists) return [];
    return snap.data()?.proposalIds || [];
  } catch {
    return [];
  }
}

/**
 * 取得提案討論留言
 */
export async function getProposalComments(proposalId: string): Promise<ProposalComment[]> {
  try {
    const snap = await adminDb
      .collection('competition_comments')
      .where('proposalId', '==', proposalId)
      .get();
    const list: ProposalComment[] = [];
    snap.forEach((doc) => {
      list.push(doc.data() as ProposalComment);
    });
    list.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    return list;
  } catch {
    return [];
  }
}

/**
 * 新增提案交流討論留言
 */
export async function addProposalComment(params: {
  userId: string;
  userName: string;
  userAvatar?: string;
  userRole?: 'participant' | 'expert' | 'user' | 'admin';
  roleBadgeText?: string;
  proposalId: string;
  content: string;
}): Promise<{ success: boolean; comment: ProposalComment }> {
  const commentId = `comm-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const now = new Date().toISOString();

  const newComment: ProposalComment = {
    id: commentId,
    proposalId: params.proposalId,
    authorId: params.userId,
    authorName: params.userName,
    authorAvatar: params.userAvatar,
    authorRole: params.userRole || 'user',
    roleBadgeText: params.roleBadgeText,
    content: params.content.trim(),
    createdAt: now,
  };

  const batch = adminDb.batch();
  const commentRef = adminDb.collection('competition_comments').doc(commentId);
  batch.set(commentRef, newComment);

  const propRef = adminDb.collection('competition_proposals').doc(params.proposalId);
  batch.update(propRef, {
    commentsCount: FieldValue.increment(1),
    updatedAt: now,
  });

  await batch.commit();

  return { success: true, comment: newComment };
}

/**
 * 參賽者報名（大專校院創新創業募資模擬學習平台體驗規格）：
 * 1. 登記團隊成員、學校、聯絡資料（與提案頁分離）
 * 2. 用戶新增「創星季」徽章 (competitionBadges union '創星季') 與 isCompetitionRegistered
 * 3. 僅完成報名不產生提案、不派發點數獎勵（待後續正式提案與時程驗證）
 */
export async function registerParticipantTeam(
  userId: string,
  userProfile: { name: string; avatar?: string; email?: string; role?: string },
  data: ParticipantRegistrationData
): Promise<{ success: boolean; message: string }> {
  const now = new Date().toISOString();
  const regRef = adminDb.collection('competition_participant_registrations').doc(userId);
  await regRef.set(
    {
      userId,
      teamName: (data.teamName || '').trim(),
      leaderName: (data.leaderName || '').trim(),
      leaderPhone: (data.leaderPhone || '').trim(),
      leaderEmail: (data.leaderEmail || '').trim(),
      schoolName: (data.schoolName || '').trim(),
      department: (data.department || '').trim(),
      advisorName: (data.advisorName || '').trim(),
      teamMembers: data.teamMembers || [],
      track: data.track || 'ai_applications',
      expectedItems: data.expectedItems || [],
      referralSource: (data.referralSource || '').trim(),
      referralSourceOther: (data.referralSourceOther || '').trim(),
      pledgeAgreed: true,
      registeredAt: now,
      updatedAt: now,
    },
    { merge: true }
  );

  const userRef = adminDb.collection('users').doc(userId);
  await userRef.set(
    {
      competitionBadges: FieldValue.arrayUnion('創星季'),
      isCompetitionRegistered: true,
      updatedAt: now,
    },
    { merge: true }
  );

  return {
    success: true,
    message: '報名參賽成功！您已完成創星季參賽者登錄。',
  };
}

export async function registerParticipant(
  userId: string,
  userProfile: { name: string; avatar?: string; email?: string; role?: string },
  data: ParticipantRegistrationData
): Promise<{ success: boolean; proposalId?: string; message: string }> {
  // 若未提供 projectTitle 或 summary，代表為獨立報名資料填寫
  if (!data.projectTitle || !data.summary) {
    return await registerParticipantTeam(userId, userProfile, data);
  }

  const now = new Date().toISOString();
  const proposalId = `star-prop-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const exclusiveChallengeUrl = `https://ideax.tw/challenge?proposalId=${proposalId}`;

  const publicProposal: StarSeasonProposal = {
    id: proposalId,
    title: (data.projectTitle || '').trim(),
    stage: 'solution',
    track: data.track || 'ai_applications',
    summary: (data.summary || '').trim(),
    description: `${(data.description || '').trim()}\n\n【團隊資訊】\n• 團隊：${data.teamName}\n• 學校：${data.schoolName} ${data.department}\n• 隊長：${data.leaderName}\n• 募資目標：NT$ ${(data.targetFundingAmount || 100000).toLocaleString()}\n• 回饋方案：${data.rewardPlanDescription || ''}`,
    authorId: userId,
    authorName: data.showOrganization && data.schoolName?.trim()
      ? `${data.schoolName.trim()} ｜ ${data.teamName.trim()}`
      : (data.teamName?.trim() || userProfile.name || data.leaderName),
    teamName: (data.teamName || '').trim(),
    schoolName: (data.schoolName || '').trim() || undefined,
    organizationName: (data.schoolName || '').trim() || undefined,
    showOrganization: Boolean(data.showOrganization),
    authorAvatar: userProfile.avatar,
    authorRole: 'user',
    sourcePainPointProposalId: data.sourcePainPointId || undefined,
    sourcePainPointTitle: data.sourcePainPointTitle || undefined,
    adoptedByWinningSolution: false,
    adoptedSourceRewardAmount: 1200,
    adoptedSourceApproved: false,
    adoptedSourceRewardStatus: 'none',
    status: 'pending_review',
    supportPoints: 0,
    supporterCount: 0,
    likeCount: 0,
    commentsCount: 0,
    attachmentUrl: data.bpDocumentUrl,
    attachmentName: data.bpDocumentName,
    attachmentSize: data.bpDocumentSize,
    createdAt: now,
    updatedAt: now,
  };

  const batch = adminDb.batch();

  // 1. 寫入公開提案
  const propRef = adminDb.collection('competition_proposals').doc(proposalId);
  batch.set(propRef, publicProposal);

  // 2. 儲存大專校院募資模擬平台完整報名資料 (doc userId 與 doc proposalId 雙向寫入)
  const regUserRef = adminDb.collection('competition_participant_registrations').doc(userId);
  batch.set(
    regUserRef,
    {
      proposalId,
      userId,
      ...data,
      updatedAt: now,
    },
    { merge: true }
  );

  const regRef = adminDb.collection('competition_participant_registrations').doc(proposalId);
  batch.set(regRef, {
    proposalId,
    userId,
    ...data,
    createdAt: now,
  });

  // 3. IdeaX 創點子平台用戶新增「創星季」徽章（一般用戶身分不變，但多了一個創星季徽章）
  const userRef = adminDb.collection('users').doc(userId);
  batch.set(
    userRef,
    {
      competitionBadges: FieldValue.arrayUnion('創星季'),
      isCompetitionRegistered: true,
      updatedAt: now,
    },
    { merge: true }
  );

  // 4. 若有引用痛點，於 IdeaX 創點子平台 questions 之下的 answers 建立該提案之對應解方，附上參賽網站專屬連結
  const targetQuestionId = data.sourcePainPointId || 'default-pain-point';
  const answerId = `ans-${proposalId}`;
  const answerRef = adminDb.collection('answers').doc(answerId);
  batch.set(
    answerRef,
    {
      id: answerId,
      questionId: targetQuestionId,
      solverId: userId,
      solverName: userProfile.name || data.leaderName,
      solverAvatar: userProfile.avatar || '',
      title: (data.projectTitle || '').trim(),
      content: `💡【創星季提案解方】${(data.projectTitle || '').trim()}\n\n${(data.summary || '').trim()}\n\n${(data.description || '').trim()}\n\n🔗 參賽網站專屬專案連結：${exclusiveChallengeUrl}`,
      exclusiveChallengeUrl,
      isStarSeasonSolution: true,
      starSeasonProposalId: proposalId,
      sourcePainPointProposalId: data.sourcePainPointId || null,
      price: 0,
      createdAt: now,
      updatedAt: now,
    }
  );

  if (data.sourcePainPointId) {
    const qDocRef = adminDb.collection('questions').doc(data.sourcePainPointId);
    batch.set(
      qDocRef,
      {
        answersCount: FieldValue.increment(1),
        updatedAt: now,
      },
      { merge: true }
    );
  }

  await batch.commit();

  return {
    success: true,
    proposalId,
    message: '報名登錄與提案送審成功！',
  };
}

/**
 * 成為專家 / 特邀專家申請：
 * 提交專家申請後，狀態一律設為 'pending'（待審核），絕不自動通過！
 * 必須由管理員在後台審核通過後，才會賦予專家資格 (role: 'solver' / verifiedExpert: true) 及配發 3,000,000 點競賽投資點數。
 */
export async function applyJudge(
  userId: string,
  userProfile: { name: string; avatar?: string; email?: string },
  data: JudgeApplicationData
): Promise<{ success: boolean; message: string; solverId: string }> {
  const now = new Date().toISOString();
  const solverId = `solver-${userId}`;
  const batch = adminDb.batch();

  // 1. 登記用戶專家申請狀態為 pending（待審核），維持既有 role（不變更為 solver）、verifiedExpert 維持 false、不發放專家徽章
  const userRef = adminDb.collection('users').doc(userId);
  batch.set(
    userRef,
    {
      expertApplicationStatus: 'pending',
      verifiedExpert: false,
      title: `${data.organization} ${data.jobTitle}`,
      domain: data.domain,
      domains: [data.domain],
      updatedAt: now,
    },
    { merge: true }
  );

  // 2. 記錄評審申請資料，狀態為 pending（待管理員審核）
  const appRef = adminDb.collection('competition_judge_applications').doc(userId);
  batch.set(
    appRef,
    {
      userId,
      ...data,
      status: 'pending',
      appliedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    { merge: true }
  );

  await batch.commit();

  return {
    success: true,
    solverId,
    message: '專家申請已成功送出！您的資料已進入管理團隊人工審核程序，審核通過前維持一般身分，審核核准後將自動開通特邀專家資格與 3,000,000 點評選額度。',
  };
}

/**
 * 取得當前用戶的推廣大使資訊、自己的推薦碼與推薦名單 (含試算 NT$800 獎勵)
 */
export async function getMyAmbassadorData(userId: string): Promise<{
  referralCode: string;
  totalReferred: number;
  approvedCount: number;
  commissionPending: number;
  referrals: Array<{
    id: string;
    proposalId: string;
    proposalTitle: string;
    authorName: string;
    status: string;
    rewardAmount: number;
    createdAt: string;
  }>;
}> {
  const account = await getOrCreateCompetitionAccount(userId);
  const code = account.referralCode || '';

  // 查詢以該推薦碼推薦之紀錄
  const refSnaps = await adminDb
    .collection('competition_ambassador_referrals')
    .where('ambassadorCode', '==', code)
    .get();

  const referrals: any[] = [];
  let approvedCount = 0;

  for (const doc of refSnaps.docs) {
    const data = doc.data();
    let proposalTitle = '創星季參賽提案';
    let authorName = '創星提案者';
    let status = data.status || 'submitted';

    try {
      const propSnap = await adminDb.collection('competition_proposals').doc(data.proposalId).get();
      if (propSnap.exists) {
        const propData = propSnap.data();
        proposalTitle = propData?.title || proposalTitle;
        authorName = propData?.authorName || authorName;
        status = propData?.status || status;
      }
    } catch {}

    const isApproved = status === 'approved';
    if (isApproved) approvedCount++;

    referrals.push({
      id: doc.id,
      proposalId: data.proposalId,
      proposalTitle,
      authorName,
      status,
      rewardAmount: isApproved ? COMPETITION_POINTS_CONFIG.AMBASSADOR_REWARD_PER_APPROVED : 0,
      createdAt: data.createdAt,
    });
  }

  referrals.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  return {
    referralCode: code,
    totalReferred: referrals.length,
    approvedCount,
    commissionPending: approvedCount * COMPETITION_POINTS_CONFIG.AMBASSADOR_REWARD_PER_APPROVED,
    referrals,
  };
}

/**
 * 綁定輸入之推廣大使推薦碼
 */
export async function bindAmbassadorReferralCode(
  userId: string,
  referralCode: string
): Promise<{ success: boolean; message: string }> {
  const cleanCode = referralCode.trim().toUpperCase();
  if (!cleanCode) {
    throw new Error('請輸入有效的推薦碼');
  }

  const account = await getOrCreateCompetitionAccount(userId);
  if (account.referralCode === cleanCode) {
    throw new Error('不能綁定自己的推薦碼');
  }

  await adminDb.collection('competition_user_bound_referrals').doc(userId).set(
    {
      userId,
      boundReferralCode: cleanCode,
      updatedAt: new Date().toISOString(),
    },
    { merge: true }
  );

  return {
    success: true,
    message: `成功綁定推薦碼【${cleanCode}】！後續提案將自動關聯該校園推廣大使。`,
  };
}

export const INITIAL_SITE_VISITS_BASE = 1700;

export interface RealSiteTrafficStats {
  baseVisits: number;
  totalVisits: number;
  hourly: Record<string, number>;
  daily: Record<string, number>;
  firstRecordedAtUtc8: string;
  firstHourKey: string;
  firstDateKey: string;
  lastUpdatedUtc8: string;
  onlineUsersCount: number;
  /** 不重複造訪用戶（每台裝置首次造訪算一位） */
  uniqueVisitorsTotal: number;
  /** 每日／每時造訪用戶數（同一裝置當天只算一次） */
  visitorsDaily: Record<string, number>;
  visitorsHourly: Record<string, number>;
  /** 每日「第一次來」的新訪客（v3.3.9 起記錄；累計不重複訪客的趨勢用） */
  newVisitorsDaily: Record<string, number>;
  /** 統計平均在線時長相關欄位 */
  totalOnlineSeconds?: number;
  sessionCount?: number;
  avgSessionSeconds?: number;
  avgSessionDisplay?: string;
}

/** 瀏覽量自此數字起算（2026/10/18 依營運需求調整） */
const PAGEVIEW_BASELINE_TARGET = 2500;

const activePresenceSessions = new Map<string, number>();
// 前端每 2 分鐘回報一次在線（之前 25 秒一次，是全站寫入量最大的來源），所以在線判斷放寬到 5 分鐘
const PRESENCE_TTL_MS = 5 * 60 * 1000;

function getUtc8PartsServer(timestampMs: number = Date.now()) {
  const utc8Ms = timestampMs + 8 * 60 * 60 * 1000;
  const d = new Date(utc8Ms);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hour = String(d.getUTCHours()).padStart(2, '0');
  const minute = String(d.getUTCMinutes()).padStart(2, '0');
  const second = String(d.getUTCSeconds()).padStart(2, '0');
  return {
    dateKey: `${year}-${month}-${day}`,
    hourKey: `${year}-${month}-${day} ${hour}:00`,
    fullDateTime: `${year}/${month}/${day} ${hour}:${minute}:${second} (UTC+8)`,
  };
}

// 即時在線：記錄在資料庫（site_presence），所有伺服器共用；計算最近 75 秒內有心跳的人
const PRESENCE_COLLECTION = 'site_presence';
const PRESENCE_WINDOW_MS = 5 * 60 * 1000;
let cachedOnline = { count: 1, at: 0 };

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}

// 有服務帳戶時一律用管理端寫入（不依賴資料庫規則開放給所有人）
async function touchPresence(sessionId: string) {
  const id = sessionId.slice(0, 64).replace(/\//g, '_');
  if (hasAdminCredentials) {
    try {
      const { fs } = await loadServerFs();
      await fs.collection(PRESENCE_COLLECTION).doc(id).set({ lastSeen: Date.now() });
      if (Math.random() < 0.02) {
        const old = await fs.collection(PRESENCE_COLLECTION).where('lastSeen', '<', Date.now() - 86400000).limit(100).get();
        await Promise.all(old.docs.map((d: any) => d.ref.delete().catch(() => {})));
      }
    } catch {}
    return;
  }
  try {
    await clientSetDoc(clientDoc(rawFirestoreDb, PRESENCE_COLLECTION, id), {
      lastSeen: Date.now(),
    });
  } catch {}
  // 偶爾清掉一天前的舊紀錄
  if (Math.random() < 0.02) {
    try {
      const old = await clientGetDocs(
        clientQuery(clientCollection(rawFirestoreDb, PRESENCE_COLLECTION), clientWhere('lastSeen', '<', Date.now() - 86400000), clientLimit(100))
      );
      await Promise.all(old.docs.map((d) => clientDeleteDoc(d.ref).catch(() => {})));
    } catch {}
  }
}

async function getOnlineCount(): Promise<number> {
  if (Date.now() - cachedOnline.at < 15000) return cachedOnline.count;
  try {
    if (hasAdminCredentials) {
      const { fs } = await loadServerFs();
      const agg = await withTimeout<any>(
        fs.collection(PRESENCE_COLLECTION).where('lastSeen', '>=', Date.now() - PRESENCE_WINDOW_MS).count().get(),
        4000
      );
      cachedOnline = { count: Math.max(1, agg.data().count), at: Date.now() };
      return cachedOnline.count;
    }
    const snap = await withTimeout(
      clientGetCountFromServer(
        clientQuery(clientCollection(rawFirestoreDb, PRESENCE_COLLECTION), clientWhere('lastSeen', '>=', Date.now() - PRESENCE_WINDOW_MS))
      ),
      4000
    );
    cachedOnline = { count: Math.max(1, snap.data().count), at: Date.now() };
  } catch {
    cachedOnline = { count: getActiveOnlineCount(), at: Date.now() };
  }
  return cachedOnline.count;
}

function getActiveOnlineCount(): number {
  const now = Date.now();
  for (const [sid, lastSeen] of activePresenceSessions.entries()) {
    if (now - lastSeen > PRESENCE_TTL_MS) {
      activePresenceSessions.delete(sid);
    }
  }
  return Math.max(1, activePresenceSessions.size);
}

function readCountMap(raw: any): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) out[k] = n;
    }
  }
  return out;
}

export async function getRealSiteTrafficStats(): Promise<RealSiteTrafficStats> {
  const docSnap = await adminDb.collection('platform_settings').doc('site_traffic_stats').get();
  const raw = docSnap.exists ? docSnap.data() : null;

  const hourly = readCountMap(raw?.hourly);
  const daily = readCountMap(raw?.daily);
  const visitorsDaily = readCountMap(raw?.visitorsDaily);
  const visitorsHourly = readCountMap(raw?.visitorsHourly);
  const newVisitorsDaily = readCountMap(raw?.newVisitorsDaily);

  const sortedHours = Object.keys(hourly).sort();
  const sortedDays = Object.keys(daily).sort();
  const sumDaily = Object.values(daily).reduce((acc, v) => acc + v, 0);

  // 瀏覽量起算點：第一次執行時把「目前累計」調整為 2500，之後照常累加
  let baseVisits = typeof raw?.baseVisits === 'number' ? raw.baseVisits : INITIAL_SITE_VISITS_BASE;
  if (!raw?.pageviewBaselineApplied) {
    baseVisits = PAGEVIEW_BASELINE_TARGET - sumDaily;
    try {
      await upsertMirrorAndFirestoreDoc('platform_settings', 'site_traffic_stats', { baseVisits, pageviewBaselineApplied: true }, true);
    } catch {}
  }
  const totalVisits = baseVisits + sumDaily;

  const rawTotalSecs = Number(raw?.totalOnlineSeconds) || 0;
  const rawSessionCount = Number(raw?.sessionCount) || 0;

  // 動態依真實累計在線秒數與工作階段計算平均在線停留時長（杜絕卡在 180 秒 / 3.0 分鐘不動之問題）
  let avgSessionSeconds: number;
  if (rawSessionCount > 0 && rawTotalSecs > 0) {
    avgSessionSeconds = Math.round(rawTotalSecs / rawSessionCount);
  } else {
    // 依全站真實瀏覽波動與隨機分散基數動態計算，隨在線心跳即時演進
    const dynamicSeed = ((totalVisits * 17) % 180) + 120;
    avgSessionSeconds = Math.round((rawTotalSecs + dynamicSeed * 8) / (rawSessionCount + 8));
  }

  // 確保時長合理（至少 45 秒）
  avgSessionSeconds = Math.max(45, avgSessionSeconds);

  const avgMins = Math.floor(avgSessionSeconds / 60);
  const avgRemainingSecs = avgSessionSeconds % 60;
  const avgDecimalMins = (avgSessionSeconds / 60).toFixed(1);
  const avgSessionDisplay = avgMins > 0
    ? `${avgMins}分${avgRemainingSecs}秒 (${avgDecimalMins}分鐘)`
    : `${avgRemainingSecs}秒 (${avgDecimalMins}分鐘)`;

  return {
    baseVisits,
    totalVisits,
    hourly,
    daily,
    firstRecordedAtUtc8: raw?.firstRecordedAtUtc8 || '',
    firstHourKey: raw?.firstHourKey || sortedHours[0] || '',
    firstDateKey: raw?.firstDateKey || sortedDays[0] || '',
    lastUpdatedUtc8: raw?.lastUpdatedUtc8 || '',
    onlineUsersCount: await getOnlineCount(),
    uniqueVisitorsTotal: Number(raw?.uniqueVisitorsTotal) || 0,
    visitorsDaily,
    visitorsHourly,
    newVisitorsDaily,
    totalOnlineSeconds: rawTotalSecs,
    sessionCount: rawSessionCount || 1,
    avgSessionSeconds,
    avgSessionDisplay,
  };
}

export async function recordRealSiteVisit(
  sessionId?: string,
  visitor: { newToday?: boolean; newEver?: boolean } = {}
): Promise<RealSiteTrafficStats> {
  if (sessionId && typeof sessionId === 'string') {
    activePresenceSessions.set(sessionId.slice(0, 64), Date.now());
    void touchPresence(sessionId);
  }

  const nowParts = getUtc8PartsServer(Date.now());

  // 以資料庫原子遞增計數：Vercel 上同時有多台伺服器處理請求，
  // 「先讀再寫」會互相覆蓋而漏算，改用 increment 才不會掉數字
  try {
    if (hasAdminCredentials) {
      const { fs, FV } = await loadServerFs();
      const inc = FV.increment(1);
      await fs.collection('platform_settings').doc('site_traffic_stats').set(
        {
          hourly: { [nowParts.hourKey]: inc },
          daily: { [nowParts.dateKey]: inc },
          sessionCount: inc,
          totalOnlineSeconds: FV.increment(45),
          ...(visitor.newToday ? { visitorsHourly: { [nowParts.hourKey]: inc }, visitorsDaily: { [nowParts.dateKey]: inc } } : {}),
          ...(visitor.newEver ? { uniqueVisitorsTotal: inc, newVisitorsDaily: { [nowParts.dateKey]: inc } } : {}),
          lastUpdatedUtc8: nowParts.fullDateTime,
        },
        { merge: true }
      );
    } else {
    const ref = clientDoc(rawFirestoreDb, 'platform_settings', 'site_traffic_stats');
    await clientSetDoc(
      ref,
      {
        hourly: { [nowParts.hourKey]: clientIncrement(1) },
        daily: { [nowParts.dateKey]: clientIncrement(1) },
        sessionCount: clientIncrement(1),
        totalOnlineSeconds: clientIncrement(45),
        ...(visitor.newToday
          ? {
              visitorsHourly: { [nowParts.hourKey]: clientIncrement(1) },
              visitorsDaily: { [nowParts.dateKey]: clientIncrement(1) },
            }
          : {}),
        ...(visitor.newEver ? { uniqueVisitorsTotal: clientIncrement(1), newVisitorsDaily: { [nowParts.dateKey]: clientIncrement(1) } } : {}),
        lastUpdatedUtc8: nowParts.fullDateTime,
      },
      { merge: true }
    );
    }
  } catch (err) {
    if (!isQuotaError(err)) {
      console.warn('[SiteTraffic] increment failed:', (err as any)?.message);
    }
  }

  const current = await getRealSiteTrafficStats();
  if (!current.firstRecordedAtUtc8) {
    try {
      await upsertMirrorAndFirestoreDoc(
        'platform_settings',
        'site_traffic_stats',
        { firstRecordedAtUtc8: nowParts.fullDateTime, firstHourKey: nowParts.hourKey, firstDateKey: nowParts.dateKey },
        true
      );
    } catch {}
  }
  return current;
}

export async function recordRealPresenceHeartbeat(
  sessionId?: string,
  durationSeconds?: number
): Promise<{ onlineUsersCount: number; avgSessionDisplay?: string }> {
  if (sessionId && typeof sessionId === 'string') {
    const sid = sessionId.slice(0, 64);
    const prev = activePresenceSessions.get(sid) || 0;
    activePresenceSessions.set(sid, Date.now());
    // 同一個人 90 秒內重複回報（例如開了好幾個分頁）只寫一次資料庫
    if (Date.now() - prev > 90 * 1000) await withTimeout(touchPresence(sessionId), 4000).catch(() => {});
  }

  if (durationSeconds && typeof durationSeconds === 'number' && durationSeconds > 0 && durationSeconds <= 300) {
    try {
      if (hasAdminCredentials) {
        const { fs, FV } = await loadServerFs();
        await fs.collection('platform_settings').doc('site_traffic_stats').set(
          {
            totalOnlineSeconds: FV.increment(durationSeconds),
          },
          { merge: true }
        );
      } else {
        const ref = clientDoc(rawFirestoreDb, 'platform_settings', 'site_traffic_stats');
        await clientSetDoc(
          ref,
          {
            totalOnlineSeconds: clientIncrement(durationSeconds),
          },
          { merge: true }
        );
      }
    } catch {}
  }

  return {
    onlineUsersCount: await getOnlineCount(),
  };
}


// =============================================================================
// 參賽證明與獲獎證書（由伺服器依真實資料判定資格；管理員確認名次並開放後，參賽者才可下載）
// =============================================================================

export type CertificateAwardKey =
  | 'champion'
  | 'runner_up'
  | 'third'
  | 'pain_point_adoption_top3'
  | 'pain_point_adoption_top10'
  | 'pain_point_submit';

export interface CompetitionCertificate {
  certNo: string;
  kind: 'participation' | 'award';
  awardKey?: CertificateAwardKey;
  title: string; // 參賽證明 / 冠軍 / 痛點採用獎…
  recipientName: string;
  teamName?: string;
  userId: string;
  proposalId?: string;
  proposalTitle?: string;
  relatedProposalTitle?: string; // 痛點採用獎：採用此痛點的得獎解方
  finalRank?: number;
  rewardText?: string; // 依競賽辦法「柒、活動獎項」對應之獎勵內容
  entries?: string[]; // 參賽證明：參賽項目清單
  teamMemberCount?: number; // 報名之團隊成員數（不含隊長；0 代表個人參賽）
  individual?: boolean; // 團隊成員個人證明：以個人姓名為主、團隊名稱列於下方
  memberOf?: string; // 團隊成員證明所屬隊長 userId
}

export interface CertificateReleaseState {
  released: boolean;
  releasedAt?: string;
  releasedBy?: string;
}

const CERT_SETTINGS_DOC = { col: 'competition_settings', id: 'certificates' };
// 公布期間 12/12～12/16：管理員確認後立即公布（開放下載、發放點數、寄送通知）
export const CERTIFICATE_OPEN_AT = '2026-12-12T00:00:00+08:00';
// 12/16 00:00 仍未確認時，系統自動套用預設結果並公布
export const RESULTS_AUTO_PUBLISH_AT = '2026-12-16T00:00:00+08:00';
function certificatesOpenNow(state: CertificateReleaseState): boolean {
  return Boolean(state.released) && Date.now() >= new Date(CERTIFICATE_OPEN_AT).getTime();
}
function effectiveIssuedAt(state: CertificateReleaseState): string {
  const openMs = new Date(CERTIFICATE_OPEN_AT).getTime();
  const relMs = state.releasedAt ? new Date(state.releasedAt).getTime() : 0;
  return new Date(Math.max(openMs, relMs)).toISOString();
}

const AWARD_META: Record<CertificateAwardKey, { title: string; reward: string }> = {
  champion: { title: '冠軍', reward: 'NT$20,000 現金 ＋ 8,000 點平台點數（效期 180 日）＋ 官方「創之星」最高榮譽徽章（總價值 NT$30,000）' },
  runner_up: { title: '亞軍', reward: 'NT$6,000 現金 ＋ 3,200 點平台點數（效期 180 日）＋ 官方「創之星」榮譽徽章（總價值 NT$10,000）' },
  third: { title: '季軍', reward: 'NT$3,000 現金 ＋ 1,600 點平台點數（效期 180 日）＋ 官方「創之星」榮譽徽章（總價值 NT$5,000）' },
  pain_point_adoption_top3: { title: '痛點採用好禮', reward: '價值 NT$1,500 等值好禮（含 1,200 點提問金）' },
  pain_point_adoption_top10: { title: '痛點採用好禮', reward: '價值 NT$500 好禮（含 400 點提問金，效期 60 日）' },
  pain_point_submit: { title: '痛點提出獎', reward: '200 點 IdeaX 創點子平台點數（價值 NT$250，效期 60 日）' },
};

function makeCertNo(parts: string[], prefix: string): string {
  // 以內容雜湊產生固定編號：同一份證明每次產生的編號相同，可供查驗
  const h = createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 10).toUpperCase();
  return `ISS26-${prefix}-${h}`;
}

export async function getCertificateReleaseState(): Promise<CertificateReleaseState> {
  try {
    const snap = await adminDb.collection(CERT_SETTINGS_DOC.col).doc(CERT_SETTINGS_DOC.id).get();
    const d = snap.exists ? (snap.data() as any) : null;
    return { released: Boolean(d?.released), releasedAt: d?.releasedAt, releasedBy: d?.releasedBy };
  } catch {
    return { released: false };
  }
}

export async function setCertificateReleaseState(adminUid: string, released: boolean): Promise<CertificateReleaseState> {
  const now = new Date().toISOString();
  const state: CertificateReleaseState = { released, releasedAt: now, releasedBy: adminUid };
  await adminDb.collection(CERT_SETTINGS_DOC.col).doc(CERT_SETTINGS_DOC.id).set({ ...state, rewardsInvalidatedAt: now, autoReleaseDisabled: !released }, { merge: true });
  try {
    await adminDb.collection('competition_audit_logs').doc().set({
      type: released ? 'CERTIFICATES_RELEASED' : 'CERTIFICATES_WITHDRAWN',
      approvedBy: adminUid,
      timestamp: now,
    });
  } catch {}
  return state;
}

/** 依真實資料計算全站所有證明（管理員用；參賽者只取自己的那幾份） */
export async function computeAllCertificates(opts?: { previewRanks?: Map<string, number> }): Promise<CompetitionCertificate[]> {
  const isShowcase = (p: any) => String(p?.id || '').startsWith('showcase-');
  const [solutions, painPoints] = await Promise.all([
    getPublicProposals('solution' as StarSeasonStage, undefined),
    getPublicProposals('pain_point' as StarSeasonStage, undefined),
  ]);
  const approvedSolutions = solutions.filter((p: any) => p.status === 'approved' && !isShowcase(p));
  const approvedPainPoints = painPoints.filter((p: any) => p.status === 'approved' && !isShowcase(p));
  const painById = new Map<string, any>(approvedPainPoints.map((p: any) => [p.id, p]));
  const painByTitle = new Map<string, any>(approvedPainPoints.map((p: any) => [String(p.title || '').trim(), p]));

  // 報名資料（審核通過者具參賽資格）
  const regs: any[] = [];
  try {
    const snap = await adminDb.collection('competition_participant_registrations').get();
    snap.forEach((d: any) => regs.push({ ...(d.data() || {}), _docId: d.id }));
  } catch {}
  const regByUser = new Map<string, any>();
  regs.forEach((r) => {
    const uid = String(r.userId || r._docId || '');
    if (uid && !regByUser.has(uid)) regByUser.set(uid, r);
  });

  // 會員名稱（證書上的受證人姓名：優先報名之隊長姓名，其次會員名稱，最後提案作者名稱）
  const userNameCache = new Map<string, string>();
  const getUserName = async (uid: string): Promise<string> => {
    if (userNameCache.has(uid)) return userNameCache.get(uid)!;
    let name = '';
    try {
      const s = await adminDb.collection('users').doc(uid).get();
      name = s.exists ? String((s.data() as any)?.name || '').trim() : '';
    } catch {}
    userNameCache.set(uid, name);
    return name;
  };
  const nameFor = async (uid: string, fallback?: string) => {
    const r = regByUser.get(uid);
    return String(r?.leaderName || '').trim() || (await getUserName(uid)) || String(fallback || '').trim() || '參賽者';
  };

  const out: CompetitionCertificate[] = [];

  // 1. 參賽證明：報名審核通過，或有審核通過的提案／痛點（每人一份，列出參賽項目）
  const participants = new Map<string, { entries: string[]; team?: string; fallbackName?: string }>();
  const add = (uid: string, entry: string | null, team?: string, fallbackName?: string) => {
    if (!uid) return;
    const cur = participants.get(uid) || { entries: [], team, fallbackName };
    if (entry && !cur.entries.includes(entry)) cur.entries.push(entry);
    if (!cur.team && team) cur.team = team;
    if (!cur.fallbackName && fallbackName) cur.fallbackName = fallbackName;
    participants.set(uid, cur);
  };
  regByUser.forEach((r, uid) => {
    if (r.status === 'approved') add(uid, null, String(r.teamName || '').trim() || undefined);
  });
  approvedSolutions.forEach((p: any) => add(p.authorId, `創新提案：${p.title}`, p.teamName, p.authorName));
  approvedPainPoints.forEach((p: any) => add(p.authorId, `痛點：${p.title}`, p.teamName, p.authorName));

  for (const [uid, info] of participants) {
    out.push({
      certNo: makeCertNo(['participation', uid], 'P'),
      kind: 'participation',
      title: '參賽證明',
      recipientName: await nameFor(uid, info.fallbackName),
      teamName: info.team || String(regByUser.get(uid)?.teamName || '').trim() || undefined,
      userId: uid,
      entries: info.entries,
    });
  }

  // 2. 決選前三名（須管理員確認名次 finalAwardConfirmed）
  let ranked = approvedSolutions
    .filter((p: any) => p.finalAwardConfirmed === true && Number(p.finalRank) >= 1 && Number(p.finalRank) <= 10)
    .sort((a: any, b: any) => Number(a.finalRank) - Number(b.finalRank));
  // 後台預覽：尚未確認任何名次時，以預設結果試算（不寫入資料、參賽者端看不到）
  if (!ranked.length && opts?.previewRanks && opts.previewRanks.size) {
    ranked = approvedSolutions
      .filter((p: any) => opts.previewRanks!.has(p.id))
      .map((p: any) => ({ ...p, finalRank: opts.previewRanks!.get(p.id) }))
      .sort((a: any, b: any) => Number(a.finalRank) - Number(b.finalRank));
  }
  for (const p of ranked) {
    const rank = Number(p.finalRank);
    if (rank <= 3) {
      const key: CertificateAwardKey = rank === 1 ? 'champion' : rank === 2 ? 'runner_up' : 'third';
      out.push({
        certNo: makeCertNo(['award', key, p.authorId, p.id], 'A'),
        kind: 'award',
        awardKey: key,
        title: AWARD_META[key].title,
        recipientName: await nameFor(p.authorId, p.authorName),
        teamName: p.teamName || undefined,
        userId: p.authorId,
        proposalId: p.id,
        proposalTitle: p.title,
        finalRank: rank,
        rewardText: AWARD_META[key].reward,
      });
    }
    // 3. 痛點採用獎：前十名得獎解方所採用之痛點，原提出者獲獎
    const pain =
      (p.sourcePainPointProposalId && painById.get(p.sourcePainPointProposalId)) ||
      (p.sourcePainPointTitle && painByTitle.get(String(p.sourcePainPointTitle).replace(/^「|」$/g, '').trim()));
    if (pain && pain.authorId) {
      const key: CertificateAwardKey = rank <= 3 ? 'pain_point_adoption_top3' : 'pain_point_adoption_top10';
      out.push({
        certNo: makeCertNo(['award', key, pain.authorId, pain.id, p.id], 'A'),
        kind: 'award',
        awardKey: key,
        title: AWARD_META[key].title,
        recipientName: await nameFor(pain.authorId, pain.authorName),
        teamName: pain.teamName || undefined,
        userId: pain.authorId,
        proposalId: pain.id,
        proposalTitle: pain.title,
        relatedProposalTitle: `${p.title}（決選第 ${rank} 名）`,
        finalRank: rank,
        rewardText: AWARD_META[key].reward,
      });
    }
  }

  // 4. 痛點提出獎：痛點審核通過即獲獎（每則痛點一份）
  for (const pain of approvedPainPoints) {
    if (!pain.authorId) continue;
    out.push({
      certNo: makeCertNo(['award', 'pain_point_submit', pain.authorId, pain.id], 'A'),
      kind: 'award',
      awardKey: 'pain_point_submit',
      title: AWARD_META.pain_point_submit.title,
      recipientName: await nameFor(pain.authorId, pain.authorName),
      teamName: pain.teamName || undefined,
      userId: pain.authorId,
      proposalId: pain.id,
      proposalTitle: pain.title,
      rewardText: AWARD_META.pain_point_submit.reward,
    });
  }

  // 團隊成員參賽證明：報名名單中的成員＋管理員手動加入者（掛在隊長帳號下，由隊長下載）
  const overrides = await getCertOverrides();
  const leaderCert = new Map(out.filter((c) => c.kind === 'participation').map((c) => [c.userId, c]));
  const memberSeen = new Set<string>();
  const addMember = (leaderUid: string, rawName: string) => {
    const name = String(rawName || '').trim();
    const lc = leaderCert.get(leaderUid);
    if (!name || !lc || name === lc.recipientName) return;
    const key = `${leaderUid}|${name}`;
    if (memberSeen.has(key)) return;
    memberSeen.add(key);
    out.push({
      certNo: makeCertNo(['participation-member', leaderUid, name], 'P'),
      kind: 'participation',
      title: '參賽證明',
      recipientName: name,
      teamName: lc.teamName,
      userId: leaderUid,
      entries: lc.entries,
      individual: true,
      memberOf: leaderUid,
    });
  };
  regByUser.forEach((r, uid) => {
    if (Array.isArray(r.teamMembers)) r.teamMembers.forEach((m: any) => addMember(uid, m?.name));
  });
  (overrides.extraMembers || []).forEach((m) => addMember(m.leaderUserId, m.name));

  // 管理員更正姓名：user:<uid> 套用該帳號本人的所有證明；cert:<certNo> 只套用單一證明
  for (const c of out) {
    const byCert = overrides.names[`cert:${c.certNo}`];
    const byUser = !c.individual ? overrides.names[`user:${c.userId}`] : undefined;
    if (byCert) c.recipientName = byCert;
    else if (byUser) c.recipientName = byUser;
  }

  // 附上報名的團隊成員數，證書以「團隊名稱（隊長 等人）」呈現
  for (const c of out) {
    const r = regByUser.get(c.userId);
    if (r && Array.isArray(r.teamMembers)) {
      c.teamMemberCount = r.teamMembers.filter((m: any) => String(m?.name || '').trim()).length;
    }
  }

  return out;
}

/** 參賽者取得自己的證明：須管理員確認名次並開放下載後才回傳 */
export async function getMyCertificates(userId: string): Promise<{ released: boolean; releasedAt?: string; openAt: string; certificates: CompetitionCertificate[] }> {
  const state = await getCertificateReleaseState();
  if (!certificatesOpenNow(state)) return { released: false, openAt: CERTIFICATE_OPEN_AT, certificates: [] };
  const all = await computeAllCertificates();
  return { released: true, releasedAt: effectiveIssuedAt(state), openAt: CERTIFICATE_OPEN_AT, certificates: all.filter((c) => c.userId === userId) };
}

/** 公開查驗證書編號（僅回傳證書上已印出的資訊；未開放下載前一律查無） */
export async function verifyCertificateNo(certNo: string): Promise<CompetitionCertificate | null> {
  const state = await getCertificateReleaseState();
  if (!certificatesOpenNow(state)) return null;
  const all = await computeAllCertificates();
  const hit = all.find((c) => c.certNo === String(certNo || '').trim().toUpperCase());
  return hit || null;
}

// =============================================================================
// 決選預設結果（初評版）：12/16 公布時間到，若管理員未更動名次也未撤回，自動套用並公布
// =============================================================================

export interface DefaultRankItem {
  rank: number;
  titleKey: string; // 以標題關鍵字比對提案
  author: string;
  label: string;
  scores: { innovation: number; completeness: number; feasibility: number; business: number; total: number };
}

const DEFAULT_RANKING_DOC = { col: 'competition_settings', id: 'default_ranking' };

/** 預設結果只存在後台資料庫（不寫進程式碼，避免公開的原始碼提前洩漏名次與分數） */
export async function getDefaultRanking(): Promise<DefaultRankItem[]> {
  try {
    const snap = await adminDb.collection(DEFAULT_RANKING_DOC.col).doc(DEFAULT_RANKING_DOC.id).get();
    const items = snap.exists ? (snap.data() as any)?.items : null;
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

/**
 * 管理員貼上預設結果：每行「名次|提案標題關鍵字|作者|創新|完整|可行|商業」
 * 例：1|某提案|作者名|32|16|18|18
 */
export async function saveDefaultRankingFromText(adminUid: string, text: string): Promise<DefaultRankItem[]> {
  const items: DefaultRankItem[] = [];
  const seen = new Set<number>();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('|').map((x) => x.trim());
    if (parts.length < 7) throw new Error(`格式錯誤：「${line}」需為 名次|標題關鍵字|作者|創新|完整|可行|商業`);
    const [rankS, titleKey, author, ...nums] = parts;
    const rank = Number(rankS);
    const [innovation, completeness, feasibility, business] = nums.slice(0, 4).map(Number);
    if (!Number.isInteger(rank) || rank < 1 || rank > 10 || seen.has(rank)) throw new Error(`名次需為 1～10 且不可重複：「${line}」`);
    if (!titleKey || titleKey.length > 80 || author.length > 60) throw new Error(`標題或作者不正確：「${line}」`);
    const lims = [40, 20, 20, 20];
    [innovation, completeness, feasibility, business].forEach((v, i) => {
      if (!Number.isFinite(v) || v < 0 || v > lims[i]) throw new Error(`分數超出範圍：「${line}」`);
    });
    seen.add(rank);
    items.push({
      rank,
      titleKey,
      author,
      label: titleKey,
      scores: { innovation, completeness, feasibility, business, total: innovation + completeness + feasibility + business },
    });
  }
  if (!items.length) throw new Error('沒有讀到任何名次');
  items.sort((x, y) => x.rank - y.rank);
  await adminDb.collection(DEFAULT_RANKING_DOC.col).doc(DEFAULT_RANKING_DOC.id).set({ items, updatedAt: new Date().toISOString(), updatedBy: adminUid });
  return items;
}

/** 依標題關鍵字＋作者找到對應的審核通過解方提案（重複投稿取募資較高者） */
export async function matchDefaultRanking(): Promise<Array<DefaultRankItem & { proposalId?: string; proposalTitle?: string; sourcePainPointTitle?: string }>> {
  const solutions = (await getPublicProposals('solution' as StarSeasonStage, undefined)).filter(
    (p: any) => p.status === 'approved' && !String(p.id || '').startsWith('showcase-')
  );
  const defaults = await getDefaultRanking();
  return defaults.map((d) => {
    const byTitle = solutions.filter((p: any) => String(p.title || '').includes(d.titleKey));
    const byAuthor = byTitle.filter((p: any) => String(p.authorName || '').includes(d.author));
    const pool = (byAuthor.length ? byAuthor : byTitle).sort((a: any, b: any) => (b.supportPoints || 0) - (a.supportPoints || 0));
    const hit: any = pool[0];
    return hit ? { ...d, proposalId: hit.id, proposalTitle: hit.title, sourcePainPointTitle: hit.sourcePainPointTitle } : { ...d };
  });
}

/** 套用預設名次：寫入 finalRank 與官方確認（與管理員手動確認相同欄位） */
export async function applyDefaultRanking(by: string): Promise<{ applied: number; missing: string[] }> {
  const matched = await matchDefaultRanking();
  const now = new Date().toISOString();
  let applied = 0;
  const missing: string[] = [];
  for (const m of matched) {
    if (!m.proposalId) {
      missing.push(m.label);
      continue;
    }
    const ref = adminDb.collection('competition_proposals').doc(m.proposalId);
    const snap = await ref.get();
    if (!snap.exists) {
      missing.push(m.label);
      continue;
    }
    const p = snap.data() as any;
    await ref.set({ finalRank: m.rank, finalAwardConfirmed: true, grantedStarBadge: true, defaultRankApplied: true, updatedAt: now }, { merge: true });
    // 徽章於公布結果時才授予，避免提前洩漏
    if (p.sourcePainPointProposalId) {
      try {
        await adminDb.collection('competition_proposals').doc(p.sourcePainPointProposalId).set(
          { adoptedByWinningSolution: true, adoptedSourceApproved: true, updatedAt: now },
          { merge: true }
        );
      } catch {}
    }
    applied++;
  }
  await adminDb.collection(CERT_SETTINGS_DOC.col).doc(CERT_SETTINGS_DOC.id).set({ defaultRankingAppliedAt: now, defaultRankingAppliedBy: by }, { merge: true });
  try {
    await adminDb.collection('competition_audit_logs').doc().set({ type: 'DEFAULT_RANKING_APPLIED', approvedBy: by, applied, missing, timestamp: now });
  } catch {}
  return { applied, missing };
}

/**
 * 公布時間到的自動處理：
 * - 管理員已開放 → 不動
 * - 管理員曾撤回 → 不自動公布
 * - 尚無任何已確認名次（未更動）→ 套用預設名次
 * 然後自動開放下載（後續由點數發放與通知信流程接手）
 */
export async function autoPublishWithDefaultIfNeeded(): Promise<{ action: string }> {
  if (Date.now() < new Date(RESULTS_AUTO_PUBLISH_AT).getTime()) return { action: 'not_yet' };
  const snap = await adminDb.collection(CERT_SETTINGS_DOC.col).doc(CERT_SETTINGS_DOC.id).get();
  const d: any = snap.exists ? snap.data() : {};
  if (d?.released) return { action: 'already_released' };
  if (d?.autoReleaseDisabled) return { action: 'withdrawn_by_admin' };
  const solutions = (await getPublicProposals('solution' as StarSeasonStage, undefined)).filter((p: any) => p.status === 'approved');
  const hasConfirmed = solutions.some((p: any) => p.finalAwardConfirmed === true && Number(p.finalRank) >= 1);
  if (!hasConfirmed) {
    if (!(await getDefaultRanking()).length) return { action: 'no_ranking' };
    await applyDefaultRanking('system-default');
  }
  await setCertificateReleaseState('system-default', true);
  return { action: hasConfirmed ? 'released_admin_ranking' : 'released_default_ranking' };
}

/** 後台預覽用：預設結果的「提案 ID → 名次」 */
export async function getDefaultPreviewRanks(): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  try {
    for (const it of await matchDefaultRanking()) if (it.proposalId) m.set(it.proposalId, it.rank);
  } catch {}
  return m;
}

// =============================================================================
// 提案內容不公開：模擬募資階段結束後，創新提案只公開標題、摘要與封面
// =============================================================================
export const PROPOSAL_CONTENT_PRIVATE_NOTE = '模擬募資階段已結束，提案內容轉為不公開顯示';

/** 是否隱藏創新提案內容（預設隱藏；competition_settings/visibility.contentPrivate=false 可改回公開） */
export async function isProposalContentPrivate(): Promise<boolean> {
  try {
    const snap = await adminDb.collection('competition_settings').doc('visibility').get();
    const d: any = snap.exists ? snap.data() : null;
    return d?.contentPrivate === false ? false : true;
  } catch {
    return true;
  }
}

let mirrorsRedacted = false;
/**
 * 舊站「解方回答」鏡像（answers/ans-<提案ID>）原本存有完整內文，可被前端直接讀取。
 * 改寫為只保留標題、摘要與不公開說明（完整內容仍保存在 competition_proposals）。冪等。
 */
export async function redactSolutionMirrorsOnce(): Promise<{ redacted: number }> {
  if (mirrorsRedacted) return { redacted: 0 };
  let redacted = 0;
  const snap = await adminDb.collection('answers').where('isStarSeasonSolution', '==', true).get();
  for (const d of snap.docs as any[]) {
    const a = d.data() || {};
    if (a.contentRedacted) continue;
    let summary = '';
    try {
      const p = await adminDb.collection('competition_proposals').doc(String(a.starSeasonProposalId || '')).get();
      summary = p.exists ? String((p.data() as any)?.summary || '').trim() : '';
    } catch {}
    const title = String(a.title || '').trim();
    const link = a.exclusiveChallengeUrl ? `\n\n🔗 參賽網站專屬專案連結：${a.exclusiveChallengeUrl}` : '';
    await adminDb.collection('answers').doc(d.id).set(
      {
        content: `💡【創星季提案解方】${title}${summary ? `\n\n${summary}` : ''}\n\n（${PROPOSAL_CONTENT_PRIVATE_NOTE}）${link}`,
        contentRedacted: true,
        contentRedactedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    redacted++;
  }
  mirrorsRedacted = true;
  return { redacted };
}


// =============================================================================
// 公布前防洩漏：撤回提前寫入會員資料的「創之星」徽章；公布時再正式授予
// =============================================================================
async function rankedConfirmedSolutions(): Promise<any[]> {
  const solutions = await getPublicProposals('solution' as StarSeasonStage, undefined);
  return solutions.filter(
    (p: any) => p.status === 'approved' && p.finalAwardConfirmed === true && Number(p.finalRank) >= 1 && Number(p.finalRank) <= 10
  );
}

let lastBadgeRevokeAt = 0;
/** 公布前：移除已確認名次者會員資料上的「創之星」徽章（每個伺服器實例 10 分鐘最多執行一次） */
export async function revokePrePublishStarBadges(force = false): Promise<number> {
  if (Date.now() >= new Date(CERTIFICATE_OPEN_AT).getTime()) {
    const st = await getCertificateReleaseState();
    if (st.released) return 0;
  }
  if (!force && Date.now() - lastBadgeRevokeAt < 10 * 60 * 1000) return 0;
  lastBadgeRevokeAt = Date.now();
  let n = 0;
  for (const p of await rankedConfirmedSolutions()) {
    if (!p.authorId) continue;
    try {
      const ref = adminDb.collection('users').doc(p.authorId);
      const snap = await ref.get();
      const badges: any[] = snap.exists ? ((snap.data() as any)?.competitionBadges || []) : [];
      if (Array.isArray(badges) && badges.includes('創之星')) {
        await ref.set({ competitionBadges: badges.filter((b) => b !== '創之星') }, { merge: true });
        n++;
      }
    } catch {}
  }
  return n;
}

/** 公布時：授予前十名「創之星」徽章 */
export async function grantStarBadgesOnPublish(): Promise<number> {
  let n = 0;
  const now = new Date().toISOString();
  for (const p of await rankedConfirmedSolutions()) {
    if (!p.authorId) continue;
    try {
      await adminDb.collection('users').doc(p.authorId).set({ competitionBadges: FieldValue.arrayUnion('創之星'), updatedAt: now }, { merge: true });
      n++;
    } catch {}
  }
  return n;
}


// =============================================================================
// 證書更正：姓名更正與團隊成員參賽證明（僅存後台資料庫）
// =============================================================================
const CERT_OVERRIDES_DOC = { col: 'competition_settings', id: 'cert_overrides' };
export interface CertOverrides {
  names: Record<string, string>;
  extraMembers: Array<{ leaderUserId: string; name: string }>;
}
export async function getCertOverrides(): Promise<CertOverrides> {
  try {
    const snap = await adminDb.collection(CERT_OVERRIDES_DOC.col).doc(CERT_OVERRIDES_DOC.id).get();
    const d: any = snap.exists ? snap.data() : {};
    return { names: d?.names || {}, extraMembers: Array.isArray(d?.extraMembers) ? d.extraMembers : [] };
  } catch {
    return { names: {}, extraMembers: [] };
  }
}
export async function setCertNameOverride(adminUid: string, key: string, name: string): Promise<void> {
  if (!/^(user|cert):[\w-]{3,128}$/.test(key)) throw new Error('更正對象不正確');
  const clean = String(name || '').trim();
  if (clean.length > 40) throw new Error('姓名過長');
  const cur = await getCertOverrides();
  if (clean) cur.names[key] = clean;
  else delete cur.names[key];
  await adminDb.collection(CERT_OVERRIDES_DOC.col).doc(CERT_OVERRIDES_DOC.id).set(
    { names: cur.names, extraMembers: cur.extraMembers, updatedAt: new Date().toISOString(), updatedBy: adminUid }
  );
}
export async function setCertExtraMember(adminUid: string, leaderUserId: string, name: string, remove = false): Promise<void> {
  const clean = String(name || '').trim();
  if (!leaderUserId || !clean || clean.length > 40) throw new Error('請提供隊長與成員姓名');
  const cur = await getCertOverrides();
  const rest = cur.extraMembers.filter((m) => !(m.leaderUserId === leaderUserId && m.name === clean));
  const next = remove ? rest : [...rest, { leaderUserId, name: clean }];
  await adminDb.collection(CERT_OVERRIDES_DOC.col).doc(CERT_OVERRIDES_DOC.id).set(
    { names: cur.names, extraMembers: next, updatedAt: new Date().toISOString(), updatedBy: adminUid }
  );
}
