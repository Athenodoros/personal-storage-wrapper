import { expect, test, vi } from "vitest";
import { Result } from "../../targets/result";
import { encodeToArrayBuffer } from "../../utilities/buffers/encoding";
import { getAgreement, markInStep } from "../utilities/requests";
import { getTestSync } from "../utilities/test";
import { PollOperationRunner } from "./poll";
import { getTestOperationConfig } from "./test";

test("Pulls updated value from remote", async () => {
    const syncA = await getTestSync({ value: "VALUE1" });
    const syncB = await getTestSync({ value: "VALUE1" });
    syncB.target.write(encodeToArrayBuffer(JSON.stringify("VALUE2")));

    const output = await PollOperationRunner(
        getTestOperationConfig({
            args: [null],
            value: "VALUE1",
            syncs: [syncA, syncB],
        })
    );

    expect(output).toEqual({ update: { value: "VALUE2", origin: "REMOTE" }, writes: [syncA] });
});

test("Handles failed remotes", async () => {
    const syncA = await getTestSync({ value: "VALUE1", fails: true });
    const syncB = await getTestSync({ value: "VALUE1" });
    syncB.target.write(encodeToArrayBuffer(JSON.stringify("VALUE2")));

    const output = await PollOperationRunner(
        getTestOperationConfig({
            args: [null],
            value: "VALUE1",
            syncs: [syncA, syncB],
        })
    );

    expect(output).toEqual({ update: { value: "VALUE2", origin: "REMOTE" }, writes: [] });
});

test("Handles conflicting remotes and writes selectively", async () => {
    const syncA = await getTestSync({ value: "VALUE1" });
    syncA.target.write(encodeToArrayBuffer(JSON.stringify("VALUEA")));
    const syncB = await getTestSync({ value: "VALUE1" });
    syncB.target.write(encodeToArrayBuffer(JSON.stringify("VALUEB")));
    const syncC = await getTestSync({ fails: true });

    const output = await PollOperationRunner(
        getTestOperationConfig({
            args: [null],
            value: "VALUE1",
            syncs: [syncA, syncB, syncC],
            config: { resolveConflictingSyncsUpdate: async () => "VALUEA" },
        })
    );

    expect(output).toEqual({ update: { value: "VALUEA", origin: "CONFLICT" }, writes: [syncB] });
});

test("Handles conflicting remotes and writes everywhere", async () => {
    const syncA = await getTestSync({ value: "VALUE1" });
    syncA.target.write(encodeToArrayBuffer(JSON.stringify("VALUEA")));
    const syncB = await getTestSync({ value: "VALUE1" });
    syncB.target.write(encodeToArrayBuffer(JSON.stringify("VALUEB")));
    const syncC = await getTestSync({ fails: true });

    const output = await PollOperationRunner(
        getTestOperationConfig({
            args: [null],
            value: "VALUE1",
            syncs: [syncA, syncB, syncC],
            config: { resolveConflictingSyncsUpdate: async () => "VALUEC" },
        })
    );

    expect(output).toEqual({ update: { value: "VALUEC", origin: "CONFLICT" }, writes: [syncA, syncB] });
});

/**
 * Real targets build a fresh Date on every call rather than handing back the one they were given,
 * and a lastProcessedWriteTime read back out of storage is a string until it is revived. Comparing those
 * by identity meant a poll never recognised its own last write, and so downloaded the whole value
 * from every target on every tick.
 */
test("Recognises an unchanged remote whose timestamp is a new object each time", async () => {
    const written = new Date(1000);

    const sync = await getTestSync({ value: "VALUE1", timestamp: written });
    sync.lastProcessedWriteTime = new Date(written.valueOf());
    sync.target.timestamp = () => Result.value<Date | null>(new Date(written.valueOf()));
    const download = vi.spyOn(sync.target, "read");

    const output = await PollOperationRunner(getTestOperationConfig({ args: [null], value: "VALUE1", syncs: [sync] }));

    expect(download).not.toHaveBeenCalled();
    expect(output).toEqual({ writes: [], update: undefined });
});

test("Still reads a remote whose timestamp has moved on", async () => {
    const sync = await getTestSync({ value: "VALUE1", timestamp: new Date(1000) });
    sync.lastProcessedWriteTime = new Date(500);
    sync.target.write(encodeToArrayBuffer(JSON.stringify("VALUE2")));

    const output = await PollOperationRunner(getTestOperationConfig({ args: [null], value: "VALUE1", syncs: [sync] }));

    expect(output).toEqual({ update: { value: "VALUE2", origin: "REMOTE" }, writes: [] });
});

test("Marks a sync in step when a poll finds the manager's value in it", async () => {
    const sync = await getTestSync({ value: "VALUE1" });
    sync.lastProcessedWriteTime = new Date(0);
    sync.status = { type: "BEHIND", cause: "INHERITED" };

    // Something else wrote the value this manager holds
    await sync.target.write(encodeToArrayBuffer(JSON.stringify("VALUE2")));
    const output = await PollOperationRunner(getTestOperationConfig({ args: [null], value: "VALUE2", syncs: [sync] }));

    expect(output).toEqual({ writes: [], update: undefined });
    expect(sync.lastProcessedWriteTime).toEqual((await sync.target.timestamp()).value);
    expect(sync.status).toEqual({ type: "IN_STEP" });
});

/**
 * What replaced a value the manager couldn't read is new to it, so it isn't taken without asking, as a
 * value that every disagreeing target agrees on is when one of them was in step
 */
test("Asks about a value written over one it couldn't read, rather than taking it", async () => {
    const sync = await getTestSync({ value: "VALUE1" });
    sync.status = { type: "UNREADABLE" };
    sync.lastProcessedWriteTime = new Date(0);
    await sync.target.write(encodeToArrayBuffer(JSON.stringify("VALUE2")));
    const resolveConflictingSyncsUpdate = vi.fn(async (value: string) => value);

    const output = await PollOperationRunner(
        getTestOperationConfig({
            args: [null],
            value: "VALUE1",
            syncs: [sync],
            config: { resolveConflictingSyncsUpdate },
        })
    );

    expect(resolveConflictingSyncsUpdate).toHaveBeenCalledOnce();
    expect(output.update).toBeUndefined();
});

/**
 * The application can change the value while a poll is downloading another. Taking the download used to
 * drop that change silently, since no write had failed yet to say that this side had changed too.
 */
test("Asks, rather than taking a remote value over one changed while it was read", async () => {
    const sync = await getTestSync({ value: "VALUE1" });
    sync.target.write(encodeToArrayBuffer(JSON.stringify("REMOTE")));
    const resolveConflictingSyncsUpdate = vi.fn(async (value: string) => value);

    const output = await PollOperationRunner(
        getTestOperationConfig({
            args: [null],
            value: "VALUE1",
            getValue: () => "EDITED",
            syncs: [sync],
            config: { resolveConflictingSyncsUpdate },
        })
    );

    expect(resolveConflictingSyncsUpdate).toHaveBeenCalledWith(
        "EDITED",
        [sync],
        [{ sync, value: expect.objectContaining({ value: "REMOTE" }) }],
        null
    );
    expect(output).toEqual({ update: undefined, writes: [sync] });
    expect(sync.status).toEqual({ type: "BEHIND", cause: "MOVED_ON" });
});

/**
 * A copy read from a target is a whole value of its own, which JavaScript engines don't merge with an equal one,
 * so what a target holds is recorded as the manager's own object wherever the two are equal
 */
test("Records the manager's own object, not the copy it read, for a target that holds the same", async () => {
    const value = { val: "VALUE" };
    const sync = await getTestSync({ value: { val: "VALUE" } });

    await PollOperationRunner(getTestOperationConfig({ args: [null], value, getValue: () => value, syncs: [sync] }));

    expect(getAgreement([sync], null)?.value).toBe(value);
});

test("Records the value it takes, for every target that holds it", async () => {
    const syncA = await getTestSync({ value: { val: "VALUE1" } });
    const syncB = await getTestSync({ value: { val: "VALUE1" } });
    const value = { val: "VALUE1" };
    markInStep(syncA, new Date(0), value);
    markInStep(syncB, new Date(0), value);
    syncA.target.write(encodeToArrayBuffer(JSON.stringify({ val: "VALUE2" })));
    syncB.target.write(encodeToArrayBuffer(JSON.stringify({ val: "VALUE2" })));

    const output = await PollOperationRunner(
        getTestOperationConfig({ args: [null], value, getValue: () => value, syncs: [syncA, syncB] })
    );

    expect(output.update).toEqual({ value: { val: "VALUE2" }, origin: "REMOTE" });
    expect(getAgreement([syncA], null)?.value).toBe(output.update!.value);
    expect(getAgreement([syncB], null)?.value).toBe(output.update!.value);
});

test("Records the value the conflict handler keeps, for a target that holds it", async () => {
    const sync = await getTestSync({ value: { val: "VALUE1" } });
    markInStep(sync, new Date(0), { val: "VALUE1" });
    sync.status = { type: "BEHIND", cause: "OFFLINE" }; // So both have changed, and the handler is asked
    sync.target.write(encodeToArrayBuffer(JSON.stringify({ val: "REMOTE" })));
    const value = { val: "LOCAL" };
    const resolveConflictingSyncsUpdate = vi.fn(async () => ({ val: "REMOTE" }));

    const output = await PollOperationRunner(
        getTestOperationConfig({
            args: [null],
            value,
            getValue: () => value,
            syncs: [sync],
            config: { resolveConflictingSyncsUpdate },
        })
    );

    expect(resolveConflictingSyncsUpdate).toHaveBeenCalledOnce();
    expect(output.update?.value).toEqual({ val: "REMOTE" });
    expect(getAgreement([sync], null)?.value).toBe(output.update!.value);
});

/**
 * A target that has moved on, but whose download then fails, holds something the manager hasn't seen. It is
 * read again on the next poll rather than written over when another target's change is taken or settled.
 */
test("Doesn't write over a target that has moved on but couldn't be read, when taking another's change", async () => {
    const syncA = await getTestSync({ value: "VALUE1" });
    syncA.target.write(encodeToArrayBuffer(JSON.stringify("CHANGE-IN-A")));
    const syncB = await getTestSync({ value: "VALUE1" });
    syncB.target.write(encodeToArrayBuffer(JSON.stringify("CHANGE-IN-B")));
    vi.spyOn(syncB.target, "read").mockReturnValueOnce(Result.error("OFFLINE"));

    const output = await PollOperationRunner(
        getTestOperationConfig({ args: [null], value: "VALUE1", syncs: [syncA, syncB] })
    );

    expect(output).toEqual({ update: { value: "CHANGE-IN-A", origin: "REMOTE" }, writes: [] });
});

test("Doesn't write over a target that has moved on but couldn't be read, when settling a conflict", async () => {
    const syncA = await getTestSync({ value: "VALUE1" });
    syncA.target.write(encodeToArrayBuffer(JSON.stringify("CHANGE-IN-A")));
    const syncB = await getTestSync({ value: "VALUE1" });
    syncB.target.write(encodeToArrayBuffer(JSON.stringify("CHANGE-IN-B")));
    vi.spyOn(syncB.target, "read").mockReturnValueOnce(Result.error("UNKNOWN"));
    const syncC = await getTestSync({ value: "VALUE1" });

    const output = await PollOperationRunner(
        getTestOperationConfig({
            args: [null],
            value: "VALUE2",
            syncs: [syncA, syncB, syncC],
            config: { resolveConflictingSyncsUpdate: async (value: string) => value },
        })
    );

    expect(output.writes).toEqual([syncA, syncC]);
});

/**
 * Taking another target's change leaves one that couldn't be checked or read behind, so that the next poll, which
 * reads it, asks about its own change rather than taking it over the one taken first
 */
for (const failing of ["timestamp", "read"] as const) {
    test(`Asks on the next poll about a change in a target whose ${failing} failed while another's was taken`, async () => {
        const syncA = await getTestSync({ value: "VALUE1" });
        syncA.target.write(encodeToArrayBuffer(JSON.stringify("CHANGE-IN-A")));
        const syncB = await getTestSync({ value: "VALUE1" });
        syncB.target.write(encodeToArrayBuffer(JSON.stringify("CHANGE-IN-B")));
        vi.spyOn(syncB.target, failing as "read").mockReturnValueOnce(Result.error("OFFLINE"));
        const resolveConflictingSyncsUpdate = vi.fn(async (value: string) => value);
        const config = { resolveConflictingSyncsUpdate };

        const first = await PollOperationRunner(
            getTestOperationConfig({ args: [null], value: "VALUE1", syncs: [syncA, syncB], config })
        );
        expect(first).toEqual({ update: { value: "CHANGE-IN-A", origin: "REMOTE" }, writes: [] });
        expect(syncB.status).toEqual({ type: "BEHIND", cause: "OFFLINE" });

        const second = await PollOperationRunner(
            getTestOperationConfig({ args: [null], value: "CHANGE-IN-A", syncs: [syncA, syncB], config })
        );
        expect(resolveConflictingSyncsUpdate).toHaveBeenCalledOnce();
        expect(second.update).toBeUndefined();
    });
}

test("Writes on the next poll to a target that couldn't be checked while another's change was taken", async () => {
    const syncA = await getTestSync({ value: "VALUE1" });
    const syncB = await getTestSync({ value: "VALUE1" });
    await PollOperationRunner(getTestOperationConfig({ args: [null], value: "VALUE1", syncs: [syncA, syncB] }));
    syncA.target.write(encodeToArrayBuffer(JSON.stringify("CHANGE-IN-A")));
    vi.spyOn(syncB.target, "timestamp").mockReturnValueOnce(Result.error("OFFLINE"));

    await PollOperationRunner(getTestOperationConfig({ args: [null], value: "VALUE1", syncs: [syncA, syncB] }));
    const second = await PollOperationRunner(
        getTestOperationConfig({ args: [null], value: "CHANGE-IN-A", syncs: [syncA, syncB] })
    );

    expect(second).toEqual({ update: undefined, writes: [syncB] });
});

test("Keeps why a target that couldn't be checked was already behind, when another's change is taken", async () => {
    const syncA = await getTestSync({ value: "VALUE1" });
    const syncB = await getTestSync({ value: "VALUE1" });
    await PollOperationRunner(getTestOperationConfig({ args: [null], value: "VALUE1", syncs: [syncA, syncB] }));
    syncA.target.write(encodeToArrayBuffer(JSON.stringify("CHANGE-IN-A")));
    syncB.status = { type: "BEHIND", cause: "OFFLINE" };
    vi.spyOn(syncB.target, "timestamp").mockReturnValueOnce(Result.error("OFFLINE"));

    const output = await PollOperationRunner(
        getTestOperationConfig({
            args: [null],
            value: "VALUE1",
            syncs: [syncA, syncB],
            config: { resolveConflictingSyncsUpdate: async () => "CHANGE-IN-A" },
        })
    );

    expect(output.update?.value).toBe("CHANGE-IN-A");
    expect(syncB.status).toEqual({ type: "BEHIND", cause: "OFFLINE" });
});
