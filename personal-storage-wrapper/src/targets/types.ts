import { Result } from "./result";

export type TargetValue = { timestamp: Date; buffer: ArrayBuffer } | null;

export interface Target<Type extends string, SerialisationConfig> {
    type: Type;

    /**
     * Whether the target is on this device, so that a save to it needn't wait for requests to other
     * targets. It must answer its requests in the order they are made.
     */
    local?: boolean;

    // Data handlers
    write: (buffer: ArrayBuffer, expectedValueTimestamp?: Date | null) => Result<Date>;
    read: () => Result<TargetValue>;
    timestamp: () => Result<Date | null>;

    // Serialisation
    serialise: () => SerialisationConfig;

    // Error Handling
    online: () => boolean;
    equals: (other: Target<any, any>) => boolean;
}

export type Deserialiser<T extends Target<any, any>, Async extends boolean = boolean> = (
    config: ReturnType<T["serialise"]>
) => Async extends true ? Promise<T> : T;
