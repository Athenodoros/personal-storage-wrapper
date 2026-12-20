import { expect, test, vi } from "vitest";
import { getAgreement } from "../utilities/requests";
import { getTestSync } from "../utilities/test";
import { AdditionOperationRunner } from "./addition";
import { getTestOperationConfig } from "./test";

test("Handles duplicate and redundant additions and writes to empty remotes", async () => {
    const syncA = await getTestSync();
    const syncB = await getTestSync();
    const syncC = await getTestSync();
    const syncD = { ...syncA };

    const output = await AdditionOperationRunner(
        getTestOperationConfig({ syncs: [syncA, syncB], args: [{ sync: syncC }, { sync: syncC }, { sync: syncD }] })
    );
    expect(output).toEqual({ syncs: [syncA, syncB, syncC], update: undefined, writes: [syncC] });
});

test("Calls conflict handler and writes locally", async () => {
    const syncA = await getTestSync({ value: { val: "VALUE1" } });
    const syncB = await getTestSync({ value: { val: "VALUE2" } });

    const output = await AdditionOperationRunner(
        getTestOperationConfig({
            syncs: [syncA],
            args: [{ sync: syncB }],
            value: { val: "VALUE1" },
            config: { resolveConflictingSyncsUpdate: async () => ({ val: "VALUE2" }) },
        })
    );

    expect(output).toEqual({
        syncs: [syncA, syncB],
        update: { value: { val: "VALUE2" }, origin: "CONFLICT" },
        writes: [syncA],
    });
});

test("Calls conflict handler and writes remotely", async () => {
    const syncA = await getTestSync({ value: { val: "VALUE1" } });
    const syncB = await getTestSync({ value: { val: "VALUE2" } });

    const output = await AdditionOperationRunner(
        getTestOperationConfig({
            syncs: [syncA],
            args: [{ sync: syncB }],
            value: { val: "VALUE1" },
            config: { resolveConflictingSyncsUpdate: async () => ({ val: "VALUE1" }) },
        })
    );

    expect(output).toEqual({
        syncs: [syncA, syncB],
        update: undefined,
        writes: [syncB],
    });
});

test("Calls conflict handler and writes everywhere", async () => {
    const syncA = await getTestSync({ value: { val: "VALUE1" } });
    const syncB = await getTestSync({ value: { val: "VALUE2" } });

    const output = await AdditionOperationRunner(
        getTestOperationConfig({
            syncs: [syncA],
            args: [{ sync: syncB }],
            value: { val: "VALUE1" },
            config: { resolveConflictingSyncsUpdate: async () => ({ val: "VALUE3" }) },
        })
    );

    expect(output).toEqual({
        syncs: [syncA, syncB],
        update: { value: { val: "VALUE3" }, origin: "CONFLICT" },
        writes: [syncA, syncB],
    });
});

test("Does nothing with consistent state in remote sync", async () => {
    const syncA = await getTestSync({ value: { val: "VALUE1" } });
    const syncB = await getTestSync({ value: { val: "VALUE1" } });

    const output = await AdditionOperationRunner(
        getTestOperationConfig({
            syncs: [syncA],
            args: [{ sync: syncB }],
            value: { val: "VALUE1" },
            config: { resolveConflictingSyncsUpdate: async () => ({ val: "VALUE2" }) },
        })
    );

    expect(output).toEqual({
        syncs: [syncA, syncB],
        update: undefined,
        writes: [],
    });
});

test("Writes over the value it was told to replace without asking, and asks about any other", async () => {
    const syncA = await getTestSync({ value: { val: "VALUE1" } });
    const syncB = await getTestSync({ value: { val: "VALUE2" }, timestamp: 1000 });
    const resolveConflictingSyncsUpdate = vi.fn(async () => ({ val: "VALUE1" }));

    const replaced = await AdditionOperationRunner(
        getTestOperationConfig({
            syncs: [syncA],
            args: [{ sync: syncB, replacing: { val: "VALUE2" } }],
            value: { val: "VALUE1" },
            config: { resolveConflictingSyncsUpdate },
        })
    );

    expect(replaced).toEqual({ syncs: [syncA, syncB], update: undefined, writes: [syncB] });
    expect(resolveConflictingSyncsUpdate).not.toHaveBeenCalled();
    // Should the write fail, nothing else has written to the target since: the rules can tell
    expect(syncB.lastProcessedWriteTime).toEqual(new Date(1000));

    const syncC = await getTestSync({ value: { val: "VALUE3" } });
    await AdditionOperationRunner(
        getTestOperationConfig({
            syncs: [syncA],
            args: [{ sync: syncC, replacing: { val: "VALUE2" } }],
            value: { val: "VALUE1" },
            config: { resolveConflictingSyncsUpdate },
        })
    );
    expect(resolveConflictingSyncsUpdate).toHaveBeenCalledOnce();
});

test("Handles failed network with remote sync", async () => {
    const syncA = await getTestSync();
    const syncB = await getTestSync({ fails: true });

    const output = await AdditionOperationRunner(getTestOperationConfig({ syncs: [syncA], args: [{ sync: syncB }] }));

    expect(output).toEqual({ syncs: [syncA, syncB], update: undefined, writes: [] });
    expect(syncB.status).toEqual({ type: "BEHIND", cause: "OFFLINE" });
});

test("Tells the conflict handler that a target being added has held nothing in common with the others", async () => {
    const syncA = await getTestSync({ value: { val: "VALUE1" } });
    const syncB = await getTestSync({ value: { val: "VALUE2" } });
    const resolveConflictingSyncsUpdate = vi.fn(async () => ({ val: "VALUE1" }));

    await AdditionOperationRunner(
        getTestOperationConfig({
            syncs: [syncA],
            args: [{ sync: syncB }],
            value: { val: "VALUE1" },
            agreed: { val: "VALUE1" },
            config: { resolveConflictingSyncsUpdate },
        })
    );

    expect(resolveConflictingSyncsUpdate).toHaveBeenCalledWith(
        { val: "VALUE1" },
        [syncA],
        [{ sync: syncB, value: expect.objectContaining({ value: { val: "VALUE2" } }) }],
        null
    );
});

test("Records the manager's own object, not the copy it read, for a target being added that holds the same", async () => {
    const value = { val: "VALUE1" };
    const syncA = await getTestSync({ value: { val: "VALUE1" } });
    const syncB = await getTestSync({ value: { val: "VALUE1" } });

    await AdditionOperationRunner(getTestOperationConfig({ syncs: [syncA], args: [{ sync: syncB }], value }));

    expect(getAgreement([syncB], null)?.value).toBe(value);
});

test("Records the value the conflict handler kept, not the copy read, for a target being added that holds it", async () => {
    const syncA = await getTestSync({ value: { val: "VALUE1" } });
    const syncB = await getTestSync({ value: { val: "VALUE2" } });
    const kept = { val: "VALUE2" };

    await AdditionOperationRunner(
        getTestOperationConfig({
            syncs: [syncA],
            args: [{ sync: syncB }],
            value: { val: "VALUE1" },
            config: { resolveConflictingSyncsUpdate: async () => kept },
        })
    );

    expect(getAgreement([syncB], null)?.value).toBe(kept);
});

test("Records nothing in common for a target being added that holds what it replaces, until it is written", async () => {
    const syncA = await getTestSync({ value: { val: "MINE" } });
    const syncB = await getTestSync({ value: { val: "THEIRS" }, timestamp: 1000 });

    const output = await AdditionOperationRunner(
        getTestOperationConfig({
            syncs: [syncA],
            args: [{ sync: syncB, replacing: { val: "THEIRS" } }],
            value: { val: "MINE" },
        })
    );

    expect(output.writes).toEqual([syncB]);
    expect(syncB.lastProcessedWriteTime).toEqual(new Date(1000));
    expect(getAgreement([syncB], null)).toBeNull();
});
