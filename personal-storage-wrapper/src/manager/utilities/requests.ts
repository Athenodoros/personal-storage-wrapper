import { Target } from "../../targets";
import { deepEquals } from "../../utilities/data";
import { ErrorResult, getErrorDetail, Result } from "../../targets/result";
import {
    BehindCause,
    MaybeValue,
    RequestFailure,
    Sync,
    SyncOperation,
    SyncOperationLogger,
    UnreadableValueSource,
    Value,
} from "../types";
import { getBufferFromValue, getValueFromBuffer } from "./serialisation";

// Exported only for tests
export const runWithLogger = <S, T extends Target<any, any>>(
    logger: () => SyncOperationLogger<Sync<T>>,
    sync: Sync<T>,
    operation: SyncOperation,
    runner: () => Result<S>
): Result<S> => {
    if (!sync.target.online()) {
        logger()({ sync, operation, stage: "OFFLINE" });
        return Result.error("OFFLINE");
    }

    logger()({ sync, operation, stage: "START" });
    const promise = runner();

    promise.then(({ type, error }) =>
        logger()({
            sync,
            operation,
            stage: type === "value" ? "SUCCESS" : error === "CONFLICT" ? "CONFLICT" : "ERROR",
        })
    );

    return promise;
};

/**
 * Whether something else has written to a target since this sync last wrote to or read from it. Times
 * are compared rather than Dates: targets build a fresh Date on every call, and a lastProcessedWriteTime
 * restored from storage is a string until it is revived. An empty target has not moved on.
 */
export const hasMovedOn = <T extends Target<any, any>>(sync: Sync<T>, timestamp: Date | null) =>
    timestamp !== null &&
    (sync.lastProcessedWriteTime === undefined ||
        timestamp.valueOf() !== new Date(sync.lastProcessedWriteTime).valueOf());

export const timestampFromSync = <T extends Target<any, any>>(
    logger: () => SyncOperationLogger<Sync<T>>,
    sync: Sync<T>
): Result<Date | null> =>
    new Result((resolve) =>
        runWithLogger(logger, sync, "POLL", () => sync.target.timestamp()).then((result) => {
            if (result.type === "value") {
                markReached(sync);
                sync.lastSeenValueTimestamp = result.value;
            } else markUnreachable(sync, result.error);

            resolve(result);
        })
    );

/**
 * What a read checks a value against once it is decoded, and who to tell when it is refused. Both are
 * optional, so that a read with neither accepts anything that decodes.
 */
export interface ReadChecks<T extends Target<any, any>> {
    validate?: (value: unknown) => string | null;
    onUnreadableValue?: (error: ErrorResult, source: UnreadableValueSource<T>) => void;
}

/**
 * Reads a target without adding it to anything, for an application that wants to know what is
 * already in a target before it decides whether to sync to it at all.
 *
 * `addTarget` reconciles the target with the value the manager is holding, and by the time the
 * conflict handler runs the decision to sync is already made. Somewhere like a "link this account"
 * button, the answer is sometimes that the two should not be joined up at all - and that has to be
 * settled before anything is written anywhere.
 */
export const readValueFromTarget = <V extends Value, T extends Target<any, any>>(
    target: T,
    compressed: boolean = true,
    validate?: (value: unknown) => string | null
): Result<MaybeValue<V>> => decodeTargetValue(target.read(), compressed, validate);

/**
 * Reads a sync, and records on it whether what it holds can be used: a value that won't decode or
 * fails validation makes it `UNREADABLE`, so that nothing is written over it, and a usable value
 * leaves it behind until the manager has dealt with it. One that can't be reached is `UNREACHABLE`,
 * unless it is behind already.
 *
 * An unreadable value has still been seen, so its timestamp is recorded as one: polls then leave the
 * target alone, rather than reading and reporting the same value again each time, until something
 * writes to it.
 */
export const readFromSync = <V extends Value, T extends Target<any, any>>(
    logger: () => SyncOperationLogger<Sync<T>>,
    sync: Sync<T>,
    checks: ReadChecks<T> = {}
): Result<MaybeValue<V>> =>
    new Result((resolve) =>
        runWithLogger(logger, sync, "DOWNLOAD", () =>
            decodeTargetValue<V>(sync.target.read(), sync.compressed, checks.validate)
        ).then((result) => {
            if (result.type === "value") {
                clearUnreadable(sync);
                markReached(sync);
                sync.lastSeenValueTimestamp = result.value?.timestamp ?? null;
            } else if (result.error !== "CORRUPT_VALUE") markUnreachable(sync, result.error);
            else {
                sync.status = { type: "UNREADABLE" };
                // `hasMovedOn` reads this as the last write from here, so an unreadable sync looks
                // untouched and may be picked for a write - which is only safe because
                // `writeToAndUpdateSync` refuses every write to an unreadable sync
                if (result.timestamp) {
                    sync.lastProcessedWriteTime = result.timestamp;
                    sync.lastSeenValueTimestamp = result.timestamp;
                }
                reportUnreadableValue(checks.onUnreadableValue, result, { type: "SYNC", sync });
            }

            resolve(result);
        })
    );

/**
 * The handler is application code, and can throw. Anything it throws is logged rather than passed
 * on: a read that threw here would never resolve, and startup or the operation queue would wait on
 * it for good.
 */
export const reportUnreadableValue = <T extends Target<any, any>>(
    onUnreadableValue: ReadChecks<T>["onUnreadableValue"],
    error: ErrorResult,
    source: UnreadableValueSource<T>
) => {
    try {
        onUnreadableValue?.(error, source);
    } catch (thrown) {
        console.error("PersonalStorageManager: onUnreadableValue threw", thrown);
    }
};

/** A successful target read and a failed decode are distinct from a target that could not be reached. */
const decodeTargetValue = <V extends Value>(
    read: ReturnType<Target<any, any>["read"]>,
    compressed: boolean,
    validate?: (value: unknown) => string | null
) =>
    new Result<MaybeValue<V>>((resolve) => {
        read.then(async (result) => {
            if (result.type === "error") return resolve(result);
            if (result.value === null) return resolve({ type: "value", value: null });

            const { buffer, timestamp } = result.value;

            let value: V;
            try {
                value = await getValueFromBuffer<V>(buffer, compressed);
            } catch (thrown) {
                return resolve({
                    type: "error",
                    error: "CORRUPT_VALUE",
                    detail: getErrorDetail(thrown),
                    buffer,
                    timestamp,
                });
            }

            const problem = getValidationProblem(value, validate);
            if (problem !== null)
                return resolve({
                    type: "error",
                    error: "CORRUPT_VALUE",
                    detail: problem,
                    buffer,
                    decoded: value,
                    timestamp,
                });

            resolve({ type: "value", value: { timestamp, value } });
        });
    });

/** Why a value fails validation, or null if it passes. A validator that throws is taken as a refusal. */
export const getValidationProblem = (value: unknown, validate?: (value: unknown) => string | null) => {
    if (!validate) return null;

    try {
        return validate(value);
    } catch (thrown) {
        return getErrorDetail(thrown) ?? "The value failed validation";
    }
};

/**
 * What a target held as of its `lastProcessedWriteTime`, as far as this context saw: the value written there, or
 * read from there when it was marked processed. Kept on the sync under a symbol, which a copy of the sync carries
 * but serialising it and `deepEquals` leave out, so that another context's syncs never bring it. The values are
 * ones the manager has held anyway, so this keeps little alive beyond them.
 */
const PROCESSED_VALUE = Symbol("processed value");
type ProcessedRecord = { time: number; value: Value };
type WithProcessedValue = { [PROCESSED_VALUE]?: ProcessedRecord };

/**
 * Records that the manager has written a target's value, or read it, as of the target's timestamp for it. Given
 * the manager's own object for it wherever there is one, rather than a copy read from the target, so that the
 * record keeps nothing alive that the manager doesn't hold or hasn't held already.
 */
export const markProcessed = <V extends Value, T extends Target<any, any>>(
    sync: Sync<T>,
    timestamp: Date,
    value: V
) => {
    sync.lastProcessedWriteTime = timestamp;
    (sync as WithProcessedValue)[PROCESSED_VALUE] = { time: timestamp.valueOf(), value };
};

/** What a target held as of its `lastProcessedWriteTime`, where this context knows it */
const getProcessedRecord = <T extends Target<any, any>>(sync: Sync<T>): ProcessedRecord | undefined => {
    const processed = (sync as WithProcessedValue)[PROCESSED_VALUE];
    if (processed === undefined || processed.time !== sync.lastProcessedWriteTime?.valueOf()) return undefined;
    return processed;
};

/** Brings what a target held over to another context's copy of its sync, if both have processed the same write */
export const carryProcessedValue = <T extends Target<any, any>>(from: Sync<T>, to: Sync<T>) => {
    if (to.lastProcessedWriteTime?.valueOf() === from.lastProcessedWriteTime?.valueOf())
        (to as WithProcessedValue)[PROCESSED_VALUE] = (from as WithProcessedValue)[PROCESSED_VALUE];
};

/**
 * A value every target held as of its last write this context processed, and each target's record of it. A record is
 * replaced with each write processed there, so a target that still has the same one has held the value since.
 */
export interface Agreement<V extends Value, T extends Target<any, any>> {
    value: V;
    held: { target: T; record: object }[];
}

/**
 * What every target last held in common, as far as this context knows. Where each holds what this context last
 * processed there and they all hold the same, that. Where they differ because some have missed a write since, the
 * agreement they had before, `previous`, as long as it was among every one of these targets - one added since has
 * never held it - and one of them has held nothing else since. Otherwise every target may have processed a later
 * value, all of them the same, between two of these checks: the operations run one at a time, but a local target is
 * written as soon as the value changes. Null where this context hasn't processed some target's latest known write, or
 * can't say what they last held in common.
 */
export const getAgreement = <V extends Value, T extends Target<any, any>>(
    syncs: Sync<T>[],
    previous: Agreement<V, T> | null
): Agreement<V, T> | null => {
    const records = syncs.map((sync) => getProcessedRecord(sync));
    if (records.length === 0 || records.some((record) => record === undefined)) return null;

    const [first, ...rest] = records as ProcessedRecord[];
    if (rest.every(({ value }) => deepEquals(value, first.value)))
        return {
            value: first.value as V,
            held: syncs.map(({ target }, index) => ({ target, record: records[index]! })),
        };

    const before = (target: T) => previous?.held.find((held) => held.target.equals(target));
    const coversEvery = syncs.every(({ target }) => before(target) !== undefined);
    const heldSince = syncs.some(({ target }, index) => before(target)?.record === records[index]);
    return coversEvery && heldSince ? previous : null;
};

/**
 * Records that a target holds the manager's value, with the timestamp it has for it, as a write of it
 * would. Nothing has written to the target since, and nothing the manager saved is missing from it.
 */
export const markInStep = <V extends Value, T extends Target<any, any>>(sync: Sync<T>, timestamp: Date, value: V) => {
    markProcessed(sync, timestamp, value);
    sync.status = { type: "IN_STEP" };
    sync.lastSeenValueTimestamp = timestamp;
};

/** Records that a target has missed the manager's value. One that can't be read is behind already. */
export const markBehind = <T extends Target<any, any>>(sync: Sync<T>, cause: BehindCause) => {
    if (sync.status.type !== "UNREADABLE") sync.status = { type: "BEHIND", cause };
};

/** Why a request that failed leaves a target behind */
export const getBehindCause = (error: ErrorResult["error"]): BehindCause =>
    error === "OFFLINE" ? "OFFLINE" : error === "CONFLICT" ? "MOVED_ON" : "FAILED";

/** Records that a request to a target failed, on one that has missed nothing, which a failed read doesn't change */
const markUnreachable = <T extends Target<any, any>>(sync: Sync<T>, error: ErrorResult["error"]) => {
    const cause: RequestFailure = error === "OFFLINE" ? "OFFLINE" : "FAILED";
    if (sync.status.type === "IN_STEP" || sync.status.type === "UNREACHABLE")
        sync.status = { type: "UNREACHABLE", cause };
};

/** Records that a request to a target worked, which puts one that only couldn't be reached back in step */
const markReached = <T extends Target<any, any>>(sync: Sync<T>) => {
    if (sync.status.type === "UNREACHABLE") sync.status = { type: "IN_STEP" };
};

/** A target that held a value that couldn't be read holds something else now, which the manager hasn't seen */
export const clearUnreadable = <T extends Target<any, any>>(sync: Sync<T>) => {
    if (sync.status.type === "UNREADABLE") sync.status = { type: "BEHIND", cause: "MOVED_ON" };
};

/** CONFLICT: refused because something else wrote to the target since this manager looked */
export type WriteOutcome = "SAVED" | "MISSED" | "CONFLICT";

/**
 * Writes the value, expecting the target still to hold what this context last saw there. A sync
 * holding a value that couldn't be read is never written to, so that the value is still there for the
 * application to deal with - and so it has missed this value, as much as one whose write failed.
 */
export const writeToAndUpdateSync = async <V extends Value, T extends Target<any, any>>(
    logger: () => SyncOperationLogger<Sync<T>>,
    sync: Sync<T>,
    value: V
): Promise<WriteOutcome> => {
    if (sync.status.type === "UNREADABLE") return "MISSED";

    const buffer = await getBufferFromValue(value, sync.compressed);
    const result = await runWithLogger(logger, sync, "UPLOAD", () =>
        sync.target.write(buffer, sync.lastSeenValueTimestamp)
    );

    if (result.type === "value") {
        markInStep(sync, result.value, value);
        return "SAVED";
    }

    markBehind(sync, getBehindCause(result.error));
    if (result.error !== "CONFLICT") return "MISSED";

    sync.lastSeenValueTimestamp = undefined; // Unknown until something looks again
    return "CONFLICT";
};
