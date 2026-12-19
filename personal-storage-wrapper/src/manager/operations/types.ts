import { Target } from "../../targets";
import { PSMConfig, Sync, SyncOperationLogger, Value, ValueUpdateOrigin } from "../types";

export interface OperationRunConfig<V extends Value, T extends Target<any, any>, S = null> {
    args: S[];
    logger: () => SyncOperationLogger<Sync<T>>;
    /** The value when the operation started */
    value: V;
    /** The value now, which the application may have changed while targets were read */
    getValue: () => V;
    /** Fingerprints of the values other contexts have sent lately, which a target may yet be found holding */
    recents: string[];
    /** The value every target last held, as far as this context knows: see `getAgreedValue` */
    agreed: V | null;
    config: PSMConfig<V, T>;
    syncs: Sync<T>[];
}

export interface OperationRunOutput<V extends Value, T extends Target<any, any>> {
    update?: {
        value: V;
        origin: ValueUpdateOrigin;
    };
    writes?: Sync<T>[];
    syncs?: Sync<T>[];
    skipChannel?: boolean;
    /** A sync needs reconciling before it can be written to, so a poll is queued after this operation */
    poll?: boolean;
}

export type OperationRunner<S> = <V extends Value = Value, T extends Target<any, any> = Target<any, any>>(
    config: OperationRunConfig<V, T, S>
) => Promise<OperationRunOutput<V, T>>;
