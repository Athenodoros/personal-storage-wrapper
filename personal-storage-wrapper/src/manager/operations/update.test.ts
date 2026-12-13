import { expect, test } from "vitest";
import { Sync, SyncStatus } from "../types";
import { getTestSync } from "../utilities/test";
import { getTestOperationConfig } from "./test";
import { UpdateOperationRunner } from "./update";

test("Correctly updates to only most recent operation", async () => {
    const updateA = [await getTestSync(), await getTestSync()];
    const updateB = [await getTestSync(), await getTestSync()];

    const output = await UpdateOperationRunner(getTestOperationConfig({ args: [updateA, updateA, updateB] }));
    expect(output).toEqual({ syncs: updateB, skipChannel: true });
});

test("Takes the syncs another context sent, keeping what this one found out about them itself", async () => {
    const unreadable = await getTestSync();
    unreadable.status = { type: "UNREADABLE" };
    const failing = await getTestSync();
    failing.status = { type: "BEHIND", cause: "FAILED" };
    const caughtUp = await getTestSync();
    caughtUp.status = { type: "BEHIND", cause: "FAILED" };
    caughtUp.lastProcessedWriteTime = new Date(1000);
    const unreachable = await getTestSync();
    unreachable.status = { type: "UNREACHABLE", cause: "OFFLINE" };
    const missedElsewhere = await getTestSync();
    missedElsewhere.status = { type: "UNREACHABLE", cause: "OFFLINE" };

    // Another context's copies of the same targets, which only say whether each is behind
    const behind: SyncStatus = { type: "BEHIND", cause: "INHERITED" };
    const sent: Sync[] = [
        { ...unreadable, status: behind },
        { ...failing, status: behind },
        { ...caughtUp, status: { type: "IN_STEP" }, lastProcessedWriteTime: new Date(2000) },
        { ...unreachable, status: { type: "IN_STEP" } },
        { ...missedElsewhere, status: behind },
    ];

    const output = await UpdateOperationRunner(
        getTestOperationConfig({
            args: [sent],
            syncs: [unreadable, failing, caughtUp, unreachable, missedElsewhere],
        })
    );

    expect(output.syncs?.map(({ status }) => status)).toEqual([
        { type: "UNREADABLE" },
        { type: "BEHIND", cause: "FAILED" },
        { type: "IN_STEP" },
        { type: "UNREACHABLE", cause: "OFFLINE" },
        behind,
    ]);
    expect(output.skipChannel).toBe(true);
});

test.each([
    ["the same write", new Date(2000)],
    ["an earlier write", new Date(1000)],
    ["no write", undefined],
])("Keeps a target behind when another context in step with it has processed %s", async (_, lastProcessedWriteTime) => {
    const sync = await getTestSync();
    sync.status = { type: "BEHIND", cause: "MOVED_ON" };
    sync.lastProcessedWriteTime = new Date(2000);

    const { syncs } = await UpdateOperationRunner(
        getTestOperationConfig({
            args: [[{ ...sync, status: { type: "IN_STEP" }, lastProcessedWriteTime }]],
            syncs: [sync],
        })
    );

    expect(syncs).toEqual([sync]);
});
