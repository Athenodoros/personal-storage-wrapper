import { Target } from "../../targets";
import { deepEquals, deepEqualsList, fingerprint } from "../../utilities/data";
import { ConflictingRemoteBehaviour, MaybeValue, Sync, Value } from "../types";
import {
    clearUnreadable,
    hasMovedOn,
    markBehind,
    markInStep,
    readFromSync,
    timestampFromSync,
} from "../utilities/requests";
import { OperationRunConfig, OperationRunOutput } from "./types";

export const PollOperationRunner = async <V extends Value, T extends Target<any, any>>({
    syncs,
    logger,
    value: startingValue,
    getValue,
    recents,
    agreed,
    config,
}: OperationRunConfig<V, T>): Promise<OperationRunOutput<V, T>> => {
    let writes: Sync<T>[] = [];
    let update: OperationRunOutput<V, T>["update"];

    const movedOn: { sync: Sync<T>; value: MaybeValue<V> }[] = [];
    const failures: Sync<T>[] = [];
    await Promise.all(
        syncs.map(async (sync) => {
            const timestamp = await timestampFromSync(logger, sync);
            if (timestamp.type === "error") {
                failures.push(sync);
                return;
            }
            // An empty target has nothing in it to lose, whatever it held before
            if (timestamp.value === null) {
                clearUnreadable(sync);
                writes.push(sync);
                return;
            }

            // Nothing else has written to it, so it holds the last value written here - unless that
            // write failed, in which case it is sent again
            if (!hasMovedOn(sync, timestamp.value)) {
                if (sync.status.type === "BEHIND") writes.push(sync);
                return;
            }

            // One that has moved on but can't be read holds something unseen, so it isn't written over
            const result = await readFromSync<V, T>(logger, sync, config);
            if (result.type === "value") movedOn.push({ sync, value: result.value });
            else failures.push(sync);
        })
    );

    // Only compared once everything is read, since the application may have changed the value meanwhile
    const value = getValue();
    const conflicts: Parameters<ConflictingRemoteBehaviour<V, T>>[2] = [];
    movedOn.forEach(({ sync, value: held }) => {
        if (held !== null && deepEquals(held.value, value)) markInStep(sync, held.timestamp, value);
        else if (held === null || (recents.length && recents.includes(fingerprint(held.value)))) writes.push(sync);
        else conflicts.push({ sync, value: held });
    });

    // Then both copies have changed, and taking the target's would silently drop the application's
    if (!deepEquals(value, startingValue)) conflicts.forEach(({ sync }) => markBehind(sync, "MOVED_ON"));

    if (
        deepEqualsList(conflicts.map(({ value }) => value.value)) &&
        conflicts.some(({ sync }) => sync.status.type === "IN_STEP")
    ) {
        const taken = conflicts[0].value.value;
        update = { value: taken, origin: "REMOTE" };
        conflicts.forEach(({ sync, value }) => markInStep(sync, value.timestamp, taken));
        writes = syncs.filter(
            (sync) =>
                !conflicts.some((conflict) => conflict.sync.target.equals(sync.target)) && !failures.includes(sync)
        );
    } else if (conflicts.length) {
        const newValue = await config.resolveConflictingSyncsUpdate(value, syncs, conflicts, agreed);

        if (!deepEquals(newValue, value)) {
            update = { value: newValue, origin: "CONFLICT" };
        }

        const kept = update?.value ?? value;
        syncs.forEach((sync) => {
            if (failures.includes(sync)) return;

            const conflict = conflicts.find((conflict) => conflict.sync.target.equals(sync.target));
            if (conflict === undefined || !deepEquals(conflict.value.value, newValue)) writes.push(sync);
            else markInStep(sync, conflict.value.timestamp, kept);
        });
    }

    // One that couldn't be checked or read has missed the value taken on, whatever it holds: left as only
    // unreachable, it would be taken as in step with that value once reached, and its own change taken without asking.
    // One already behind, or unreadable, says so already, and why.
    if (update !== undefined)
        failures.forEach((sync) => {
            if (sync.status.type === "UNREACHABLE") markBehind(sync, sync.status.cause);
        });

    return { writes, update };
};
