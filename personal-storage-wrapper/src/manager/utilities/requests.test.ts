/**
 * @vitest-environment jsdom
 */

import { describe, expect, test, vi } from "vitest";
import { MemoryTarget } from "../../targets/memory";
import { Result } from "../../targets/result";
import { compress } from "../../utilities/buffers/compression";
import { encodeToArrayBuffer } from "../../utilities/buffers/encoding";
import { noop } from "../../utilities/data";
import { Sync, toSync, Value } from "../types";
import {
    carryProcessedValue,
    Agreement,
    getAgreement,
    markInStep,
    readFromSync,
    readValueFromTarget,
    runWithLogger,
    timestampFromSync,
    writeToAndUpdateSync,
} from "./requests";
import { getTestSync } from "./test";

/**
 * The point of the timing checks below is that a write is stamped with the time it happened, not
 * some other epoch. A tight bound on that made the compressed test fail whenever the machine was
 * busy enough for gzip to take ten milliseconds.
 */
const RECENT_ENOUGH_MILLIS = 1000;

test("Respects offline behaviour correctly", async () => {
    const { logger, sync } = await runRequestTest(true, () => Result.value("RESULT"));

    expect(logger).toHaveBeenCalledOnce();
    expect(logger).toHaveBeenCalledWith({ sync, operation: "POLL", stage: "OFFLINE" });
});

test("Correctly logs successes", async () => {
    const { logger, sync } = await runRequestTest(false, () => Result.value("RESULT"));

    expect(logger).toHaveBeenCalledTimes(2);
    expect(logger).toHaveBeenCalledWith({ sync, operation: "POLL", stage: "START" });
    expect(logger).toHaveBeenCalledWith({ sync, operation: "POLL", stage: "SUCCESS" });
});

test("Correctly logs failures", async () => {
    const { logger, sync } = await runRequestTest(false, () => Result.error("UNKNOWN"));

    expect(logger).toHaveBeenCalledTimes(2);
    expect(logger).toHaveBeenCalledWith({ sync, operation: "POLL", stage: "START" });
    expect(logger).toHaveBeenCalledWith({ sync, operation: "POLL", stage: "ERROR" });
});

test("Writes and reads uncompressed values correctly", async () => {
    const start = new Date();
    const sync = toSync({ target: new MemoryTarget(), compressed: false });

    await writeToAndUpdateSync(() => noop, sync, 1);

    // Test value written
    expect((await sync.target.read()).value?.buffer).toEqual(encodeToArrayBuffer(JSON.stringify(1)));

    // Test timing
    const timestamp = (await timestampFromSync(() => noop, sync)).value?.valueOf() ?? -1000;
    expect(timestamp - start.valueOf()).greaterThanOrEqual(0);
    expect(timestamp - start.valueOf()).lessThan(RECENT_ENOUGH_MILLIS);

    // Test reads
    expect((await readFromSync(() => noop, sync)).value?.value).toBe(1);
});

test("Writes and reads compressed values correctly", async () => {
    const start = new Date();
    const sync = toSync({ target: new MemoryTarget(), compressed: true });

    await writeToAndUpdateSync(() => noop, sync, 1);

    // Test value written
    expect((await sync.target.read()).value?.buffer).toEqual(await compress(JSON.stringify(1)));

    // Test timing
    const timestamp = (await timestampFromSync(() => noop, sync)).value?.valueOf() ?? -1000;
    expect(timestamp - start.valueOf()).greaterThanOrEqual(0);
    expect(timestamp - start.valueOf()).lessThan(RECENT_ENOUGH_MILLIS);

    // Test reads
    expect((await readFromSync(() => noop, sync)).value?.value).toBe(1);
});

test("Reads a target's value without syncing to it", async () => {
    const target = new MemoryTarget();
    expect((await readValueFromTarget(target)).value).toBe(null);

    await writeToAndUpdateSync(() => noop, toSync({ target, compressed: true }), { some: "value" });

    const read = await readValueFromTarget<{ some: string }, MemoryTarget>(target);
    expect(read.value?.value).toEqual({ some: "value" });
});

test("Reports a target holding something it cannot decode, rather than never returning", async () => {
    const target = new MemoryTarget();
    await writeToAndUpdateSync(() => noop, toSync({ target, compressed: false }), "not compressed");

    // Read as though it were compressed, so decoding it throws
    const result = await readValueFromTarget(target, true);
    expect(result.type).toBe("error");
    expect(result.error).toBe("CORRUPT_VALUE");

    // What went wrong is carried rather than swallowed, so a caller can say more than "unknown"
    expect(result.detail).toBeTruthy();
});

const runRequestTest = async (fails: boolean, runner: (sync: Sync<MemoryTarget>) => Result<any>) => {
    const logger = vi.fn();
    const sync = await getTestSync({ fails });

    await runWithLogger(
        () => logger,
        sync,
        "POLL",
        () => runner(sync)
    );

    return { logger, sync };
};

test("Records a value that didn't reach a sync, and why, until one does", async () => {
    const sync = await getTestSync({ value: "A" });
    const write = vi.spyOn(sync.target, "write");

    (sync.target as MemoryTarget).fails = true;
    expect(await writeToAndUpdateSync(() => noop, sync, "B")).toBe("MISSED");
    expect(sync.status).toEqual({ type: "BEHIND", cause: "OFFLINE" });

    (sync.target as MemoryTarget).fails = false;
    write.mockReturnValueOnce(Result.error("UNKNOWN", "Refused"));
    expect(await writeToAndUpdateSync(() => noop, sync, "C")).toBe("MISSED");
    expect(sync.status).toEqual({ type: "BEHIND", cause: "FAILED" });

    expect(await writeToAndUpdateSync(() => noop, sync, "D")).toBe("SAVED");
    expect(sync.status).toEqual({ type: "IN_STEP" });

    // A sync holding a value that couldn't be read is never written to, and stays that way
    sync.status = { type: "UNREADABLE" };
    expect(await writeToAndUpdateSync(() => noop, sync, "E")).toBe("MISSED");
    expect(sync.status).toEqual({ type: "UNREADABLE" });
});

test("Records that a sync that has missed nothing couldn't be reached, and why, until a request works", async () => {
    const sync = await getTestSync({ value: "A" });

    (sync.target as MemoryTarget).fails = true;
    await timestampFromSync(() => noop, sync);
    expect(sync.status).toEqual({ type: "UNREACHABLE", cause: "OFFLINE" });

    (sync.target as MemoryTarget).fails = false;
    vi.spyOn(sync.target, "read").mockReturnValueOnce(Result.error("INVALID_AUTH", "Refused"));
    await readFromSync(() => noop, sync);
    expect(sync.status).toEqual({ type: "UNREACHABLE", cause: "FAILED" });

    await readFromSync(() => noop, sync);
    expect(sync.status).toEqual({ type: "IN_STEP" });

    // A sync that has missed a write is still behind when a read fails, and a write that fails puts one behind
    sync.status = { type: "BEHIND", cause: "MOVED_ON" };
    (sync.target as MemoryTarget).fails = true;
    await timestampFromSync(() => noop, sync);
    expect(sync.status).toEqual({ type: "BEHIND", cause: "MOVED_ON" });

    sync.status = { type: "UNREACHABLE", cause: "OFFLINE" };
    await writeToAndUpdateSync(() => noop, sync, "B");
    expect(sync.status).toEqual({ type: "BEHIND", cause: "OFFLINE" });
});

test("Expects a target still to hold what was last seen there, and says when it doesn't", async () => {
    const sync = await getTestSync({ value: "A", timestamp: 1000 });
    const logger = vi.fn();

    // Nothing has been seen yet, so the write goes ahead regardless
    const write = vi.spyOn(sync.target, "write");
    expect(await writeToAndUpdateSync(() => logger, sync, "B")).toBe("SAVED");
    expect(write).toHaveBeenLastCalledWith(expect.any(ArrayBuffer), undefined);

    // It expects what its own write left there
    const written = sync.lastProcessedWriteTime!;
    expect(await writeToAndUpdateSync(() => logger, sync, "C")).toBe("SAVED");
    expect(write).toHaveBeenLastCalledWith(expect.any(ArrayBuffer), written);

    // Something else writes after this context last looked: the write is refused, and logged as a conflict
    (sync.target as MemoryTarget).value = { timestamp: new Date(Date.now() + 1000), buffer: new ArrayBuffer(0) };
    logger.mockClear();
    expect(await writeToAndUpdateSync(() => logger, sync, "D")).toBe("CONFLICT");
    expect(sync.status).toEqual({ type: "BEHIND", cause: "MOVED_ON" });
    expect(logger).toHaveBeenCalledWith({ operation: "UPLOAD", stage: "CONFLICT", sync });

    // Once something looks again, it expects what that found
    const seen = await timestampFromSync(() => noop, sync);
    expect(await writeToAndUpdateSync(() => logger, sync, "E")).toBe("SAVED");
    expect(write).toHaveBeenLastCalledWith(expect.any(ArrayBuffer), seen.value);

    // Including an empty target
    (sync.target as MemoryTarget).value = null;
    await readFromSync(() => noop, sync);
    expect(await writeToAndUpdateSync(() => logger, sync, "F")).toBe("SAVED");
    expect(write).toHaveBeenLastCalledWith(expect.any(ArrayBuffer), null);
});

describe("What every target last held in common", () => {
    const processed = async (value: string, time: number) => {
        const sync = await getTestSync();
        markInStep(sync, new Date(time), value);
        return sync;
    };
    const agreedAmong = (syncs: Sync[], previous: Agreement<Value, Sync["target"]> | null = null) =>
        getAgreement(syncs, previous)?.value ?? null;

    test("is the one they all held as of their last processed writes", async () => {
        const syncs = [await processed("A", 1), await processed("A", 2)];
        expect(agreedAmong(syncs)).toBe("A");
        expect(getAgreement(syncs, null)?.held.map(({ target }) => target)).toEqual(syncs.map(({ target }) => target));

        const earlier = [await processed("EARLIER", 1), await processed("EARLIER", 2)];
        const before = getAgreement(earlier, null);
        expect(agreedAmong(syncs, before)).toBe("A");
    });

    test("stays what they held before, where one has since missed a write", async () => {
        const [ahead, behind] = [await processed("A", 1), await processed("A", 2)];
        const before = getAgreement([ahead, behind], null);

        markInStep(ahead, new Date(3), "B");
        expect(agreedAmong([ahead, behind], before)).toBe("A");
        markInStep(ahead, new Date(4), "C");
        expect(agreedAmong([ahead, behind], before)).toBe("A");
    });

    test("isn't what they held before, once every one has processed a write since", async () => {
        // An edit both targets processed, then undone in one of them, between two checks
        const [local, remote] = [await processed("A", 1), await processed("A", 2)];
        const before = getAgreement([local, remote], null);

        markInStep(local, new Date(3), "B");
        markInStep(remote, new Date(4), "B");
        markInStep(local, new Date(5), "A");
        expect(agreedAmong([local, remote], before)).toBeNull();
    });

    test("isn't what the others held before a target was added, which it never held", async () => {
        const existing = await processed("A", 2);
        const before = getAgreement([existing], null);
        const added = await processed("B", 3);
        expect(agreedAmong([existing, added], before)).toBeNull();
    });

    test("is unknown where a target holds something this context hasn't seen", async () => {
        const [one, other] = [await processed("A", 1), await processed("A", 2)];
        const before = getAgreement([one, other], null);
        other.lastProcessedWriteTime = new Date(4); // Another context's write, sent with its syncs
        expect(agreedAmong([one, other], before)).toBeNull();
        expect(agreedAmong([one, await getTestSync()], before)).toBeNull();
        expect(agreedAmong([], before)).toBeNull();
    });

    test("is carried by a copy of a sync, without the copy's own writes changing the original", async () => {
        const sync = await processed("A", 1);
        const copy = { ...sync };
        markInStep(copy, new Date(2), "B");

        expect(agreedAmong([sync])).toBe("A");
        expect(agreedAmong([copy])).toBe("B");
    });

    test("is brought over to another context's copy of a sync, if both have processed the same write", async () => {
        const own = await processed("A", 1);
        const same = { ...(await getTestSync()), lastProcessedWriteTime: new Date(1) };
        const later = { ...(await getTestSync()), lastProcessedWriteTime: new Date(2) };

        carryProcessedValue(own, same);
        carryProcessedValue(own, later);
        expect(agreedAmong([same])).toBe("A");
        expect(agreedAmong([later])).toBeNull();
    });
});
