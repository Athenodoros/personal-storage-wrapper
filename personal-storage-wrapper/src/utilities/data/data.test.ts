import { expect, test } from "vitest";
import {
    deepEquals,
    deepEqualsList,
    fingerprint,
    fromKeys,
    maxBy,
    maxByAsync,
    orderByAsc,
    orderByDesc,
    pick,
    uniq,
    uniqBy,
    uniqEquals,
} from ".";

const array = [
    { id: 0, val: 5 },
    { id: 1, val: 7 },
    { id: 2, val: 6 },
    { id: 3, val: 6 },
    { id: 4, val: 4 },
];

test("Check orderByDesc", () => {
    expect(orderByDesc(array, ({ val }) => val)).toEqual([
        { id: 1, val: 7 },
        { id: 2, val: 6 },
        { id: 3, val: 6 },
        { id: 0, val: 5 },
        { id: 4, val: 4 },
    ]);
});

const orderedAscArray = [
    { id: 4, val: 4 },
    { id: 0, val: 5 },
    { id: 3, val: 6 },
    { id: 2, val: 6 },
    { id: 1, val: 7 },
];

test("Check orderByAsc array valuers", () => {
    expect(
        orderByAsc(
            array,
            ({ val }) => val,
            ({ id }) => -id
        )
    ).toEqual(orderedAscArray);
});

test("Check orderBy with undefined", () => {
    const value = { id: -1, val: undefined as number | undefined };

    expect(
        orderByAsc(
            [value].concat(array),
            ({ val }) => val,
            ({ id }) => -id
        )
    ).toEqual((orderedAscArray as { id: number; val: number | undefined }[]).concat([value]));
});

const tiedMaxArray = [
    { id: 0, val: 5 },
    { id: 1, val: 6 },
    { id: 2, val: 7 },
    { id: 3, val: 7 },
    { id: 4, val: 4 },
];

test("Check maxBy value", () => {
    expect(
        maxBy(
            tiedMaxArray,
            ({ val }) => val,
            ({ id }) => id
        )
    ).toEqual({ id: 3, val: 7 });
});

test("Check maxByAsync value", async () => {
    expect(
        await maxByAsync(
            tiedMaxArray,
            async ({ val }) => val,
            async ({ id }) => id
        )
    ).toEqual({ id: 3, val: 7 });
});

test("Check deepEquals", () => {
    expect(
        deepEquals(
            [null, undefined, 0, 7, "", "a", true, false, [], [1, 2, null], {}, { b: [2, 3], a: 1 }],
            [null, undefined, 0, 7, "", "a", true, false, [], [1, 2, null], {}, { a: 1, b: [2, 3] }]
        )
    ).toBe(true);

    expect(deepEquals(null, undefined)).toBe(false);
    expect(deepEquals([], {})).toBe(false);
    expect(deepEquals([] as any, "")).toBe(false);
    expect(deepEquals(1, 2)).toBe(false);
    expect(deepEquals(1, "1" as any)).toBe(false);
    expect(deepEquals(["a", "b"], { 0: "a", 1: "b" })).toBe(false);
    expect(deepEquals({}, null)).toBe(false);

    expect(deepEquals(new Date(1000), new Date(1000))).toBe(true);
    expect(deepEquals(new Date(1000), new Date(2000))).toBe(false);
    expect(deepEquals(new Date(1000), {} as unknown as Date)).toBe(false);
});

/**
 * Anything that is not one of the data structures this is meant for is compared by identity: two
 * instances of a class are not the same value just because their own properties happen to line up.
 */
test("Check deepEquals stops at objects that are not plain", () => {
    class Holder {
        constructor(public value: number) {}
    }

    const holder = new Holder(1);
    expect(deepEquals(holder, holder)).toBe(true);
    expect(deepEquals(holder, new Holder(1))).toBe(false);
    expect(deepEquals({ holder }, { holder })).toBe(true);
    expect(deepEquals({ holder }, { holder: new Holder(1) })).toBe(false);
});

/** A structure that refers back to itself would otherwise be walked until the stack runs out */
test("Check deepEquals terminates on a self-referencing object", () => {
    const build = () => {
        const inner: Record<string, unknown> = {};
        const outer = new (class Cyclic {
            inner = inner;
        })();
        inner.outer = outer;
        return outer;
    };

    expect(deepEquals(build(), build())).toBe(false);
    expect(deepEquals({ a: build() }, { a: build() })).toBe(false);
});

test("Check fingerprint tells values apart as they are saved", () => {
    const value = { name: "A", list: [1, 2, { nested: true }] };
    expect(fingerprint(value)).toBe(fingerprint(JSON.parse(JSON.stringify(value))));
    expect(fingerprint({ ...value, dropped: undefined })).toBe(fingerprint(value));

    expect(fingerprint({ ...value, name: "B" })).not.toBe(fingerprint(value));
    expect(fingerprint({ ...value, list: [1, 2, { nested: false }] })).not.toBe(fingerprint(value));
    expect(fingerprint("1")).not.toBe(fingerprint(1));
    expect(fingerprint(null)).not.toBe(fingerprint(undefined));
});

test("Check deepEqualsList", () => {
    expect(
        deepEqualsList([
            [2, 3, 4],
            [2, 3, 4],
            [2, 3, 4],
        ])
    ).toBe(true);
    expect(
        deepEqualsList([
            [2, 3, 4],
            [2, 3, 4],
            [2, 3, 5],
        ])
    ).toBe(false);
});

test("Check uniq, uniqBy, and uniqEquals", () => {
    const a = { k: 1 };
    const b = { k: 2 };
    const c = { k: 1 };
    const d = { k: 3 };

    const uniqResult = uniq([a, b, c, a, d]);
    expect(uniqResult.length).toBe(4);
    expect(uniqResult[0]).toBe(a);
    expect(uniqResult[1]).toBe(b);
    expect(uniqResult[2]).toBe(c);
    expect(uniqResult[3]).toBe(d);

    const uniqByResult = uniqBy([a, b, c, d], (x) => x.k);
    expect(uniqByResult.length).toBe(3);
    expect(uniqByResult[0]).toBe(a);
    expect(uniqByResult[1]).toBe(b);
    expect(uniqByResult[2]).toBe(d);
    expect(uniqByResult[0]).not.toBe(c);

    const uniqEqualsResult = uniqEquals([a, b, c, d], (x, y) => x.k <= 2 === y.k <= 2);
    expect(uniqEqualsResult.length).toBe(2);
    expect(uniqEqualsResult[0]).toBe(a);
    expect(uniqEqualsResult[1]).toBe(d);
});

test("Check fromKeys", () => {
    expect(fromKeys(["a", "b", "c"], () => 1)).toEqual({ a: 1, b: 1, c: 1 });
});

test("Check pick", () => {
    expect(pick({ a: 1, b: 2, c: "3" }, ["a", "c"])).toEqual({ a: 1, c: "3" });
});
