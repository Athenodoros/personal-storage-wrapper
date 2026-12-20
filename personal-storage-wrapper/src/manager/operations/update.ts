import { Target } from "../../targets";
import { last } from "../../utilities/data";
import { Sync, Value } from "../types";
import { carryProcessedValue } from "../utilities/requests";
import { OperationRunConfig, OperationRunOutput } from "./types";

/**
 * Takes on the syncs another context has sent, which only say whether each target is behind. Whether a
 * target holds a value this context can't use is this context's own finding - another may validate
 * differently - and so is whether it can reach a target the other has in step, and why a target it
 * also has behind is behind, so all three are carried over rather than lost with the objects being replaced.
 *
 * A target this context has behind is only in step once the other has processed a later write to it. Until
 * then, the other just hasn't heard of the value that this context has yet to write.
 */
export const UpdateOperationRunner = async <V extends Value, T extends Target<any, any>>({
    args,
    syncs,
}: OperationRunConfig<V, T, Sync<T>[]>): Promise<OperationRunOutput<V, T>> => ({
    syncs: last(args)?.map((update) => {
        const own = syncs.find((sync) => sync.target.equals(update.target));
        if (own === undefined) return update;
        carryProcessedValue(own, update);

        const { status } = own;
        if (status.type === "BEHIND" && update.status.type === "IN_STEP")
            return hasProcessedLaterWrite(update, own) ? update : own;

        const keepOwnStatus =
            status.type === "UNREADABLE" ||
            (status.type === "UNREACHABLE" && update.status.type === "IN_STEP") ||
            (status.type === "BEHIND" && update.status.type === "BEHIND");
        return keepOwnStatus ? { ...update, status } : update;
    }),
    skipChannel: true,
});

const hasProcessedLaterWrite = <T extends Target<any, any>>(update: Sync<T>, own: Sync<T>) =>
    (update.lastProcessedWriteTime?.valueOf() ?? 0) > (own.lastProcessedWriteTime?.valueOf() ?? 0);
