import { getUnknownError, Result } from "../result";
import { Deserialiser, Target, TargetValue } from "../types";
import { IndexedDBTargetSerialisationConfig, IndexedDBTargetType } from "./types";

interface StoredIDBFile {
    id: string;
    buffer: ArrayBuffer;
    timestamp: Date;
}

const DB_NAME = "personal-storage-wrapper";
const TABLE_NAME = "stores";

/**
 * Opens whatever version the browser holds, or creates the database if there is none. There is only
 * ever one schema here, so there is nothing to be gained by asking for a version - and asking for
 * one that is behind what the browser holds is an error rather than an open.
 */
const openDatabase = (version?: number) =>
    new Promise<IDBDatabase | null>((resolve) => {
        if (!("indexedDB" in window)) return resolve(null);

        try {
            const request: IDBOpenDBRequest = window.indexedDB.open(DB_NAME, version);
            request.onerror = () => resolve(null);
            // Another tab is holding the database open against the upgrade, and will not let go
            request.onblocked = () => resolve(null);
            request.onsuccess = () => resolve(request.result);
            // `onsuccess` fires once the version change transaction this runs in has finished, and
            // only then can the database be read from - so this does not resolve itself
            request.onupgradeneeded = () => {
                if (!request.result.objectStoreNames.contains(TABLE_NAME))
                    request.result.createObjectStore(TABLE_NAME, { keyPath: "id" });
            };
        } catch {
            // Some private browsing modes define `indexedDB` but throw on any attempt to open it
            resolve(null);
        }
    });

export class IndexedDBTarget implements Target<IndexedDBTargetType, IndexedDBTargetSerialisationConfig> {
    type: IndexedDBTargetType = IndexedDBTargetType;
    readonly local = true;
    private id: string;
    private db: IDBDatabase | null;

    private constructor(db: IDBDatabase | null, id: string | undefined) {
        this.db = db;

        // Quick and dirty random 6-digit alpha-numeric string
        this.id = id ?? Math.random().toString(36).toUpperCase().slice(2, 8);
    }

    // Async constructor
    static create = async (id?: string): Promise<IndexedDBTarget> => {
        let db = await openDatabase();

        /**
         * A database at the current version but without the store in it, which no amount of opening
         * will repair: `onupgradeneeded` only runs for a version it has not seen, so the store is
         * never created and every read and write fails for as long as the browser holds it.
         *
         * It should not happen, and it does: a version change transaction that is interrupted - the
         * tab closed, the disk full, the browser killed - leaves the new version number behind
         * without what it was creating. Opening at the next version up runs the upgrade again.
         */
        if (db !== null && !db.objectStoreNames.contains(TABLE_NAME)) {
            const version = db.version + 1;
            db.close();
            db = await openDatabase(version);
        }

        const target = new IndexedDBTarget(db, id);

        // An open connection blocks another tab from upgrading or deleting the database for as long
        // as it is held, so let go of it and answer OFFLINE from then on instead
        if (db !== null) db.onversionchange = () => target.close();

        return target;
    };

    /**
     * Deletes what is stored under an id, without a target or a manager: for an application that has
     * decided to throw away a value it could not use. Only that row goes - the database is shared by
     * every id, and by every application on the origin.
     */
    static clear = (id: string): Result<null> =>
        new Result(async (resolve) => {
            const db = await openDatabase();
            if (db === null) return resolve({ type: "error", error: "OFFLINE" });

            // The executor is async, so anything thrown here would be lost rather than reported
            try {
                const tx = db.transaction([TABLE_NAME], "readwrite");
                tx.objectStore(TABLE_NAME).delete(id);
                tx.oncomplete = () => {
                    db.close();
                    resolve({ type: "value", value: null });
                };
                tx.onerror = tx.onabort = () => {
                    db.close();
                    resolve({ type: "error", error: "UNKNOWN", detail: tx.error?.message || undefined });
                };
            } catch (thrown) {
                db.close();
                resolve(getUnknownError(thrown));
            }
        });

    /** Closes the connection, after which every operation returns OFFLINE */
    close = () => {
        this.db?.close();
        this.db = null;
    };

    // Data Handlers
    write = (buffer: ArrayBuffer): Result<Date> =>
        new Result((resolve) => {
            if (this.db === null) return resolve({ type: "error", error: "OFFLINE" });

            const timestamp = new Date();
            const file: StoredIDBFile = { id: this.id, buffer, timestamp };
            const request = this.db.transaction(["stores"], "readwrite").objectStore("stores").put(file);
            request.onsuccess = () => resolve({ type: "value", value: timestamp });
            request.onerror = () =>
                resolve({ type: "error", error: "UNKNOWN", detail: request.error?.message || undefined });
        });

    read = (): Result<TargetValue> =>
        new Result((resolve) => {
            if (this.db === null) return resolve({ type: "error", error: "OFFLINE" });

            const request = this.db.transaction(["stores"]).objectStore("stores").get(this.id);
            request.onsuccess = () => {
                const result: StoredIDBFile | undefined = request.result;
                resolve({
                    type: "value",
                    value: result ? { timestamp: result.timestamp, buffer: result.buffer } : null,
                });
            };
            request.onerror = () =>
                resolve({ type: "error", error: "UNKNOWN", detail: request.error?.message || undefined });
        });

    timestamp = (): Result<Date | null> => this.read().map((value) => value?.timestamp ?? null);

    // Serialisation
    static deserialise: Deserialiser<IndexedDBTarget, true> = ({ id }) => IndexedDBTarget.create(id);

    serialise = (): IndexedDBTargetSerialisationConfig => ({ id: this.id });

    // Error Handling
    online = () => true;
    equals = (other: Target<any, any>): boolean => other instanceof IndexedDBTarget && other.id === this.id;
}
