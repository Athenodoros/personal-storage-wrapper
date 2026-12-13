import { ErrorResult, getErrorDetail, getUnknownError, Result } from "../result";
import { MAX_RTT_FOR_QUERY_IN_SECONDS } from "../utils";
import { DropboxConnection } from "./types";

/**
 * The connection's access token, refreshed first if it has expired. A refresh that Dropbox refuses
 * because the grant is gone is INVALID_AUTH, and any other answer without a token in it is reported with
 * whatever Dropbox said, rather than leaving the connection holding an access token of `undefined`.
 */
const getDropboxAuthorization = (connection: DropboxConnection): Result<string> =>
    new Result(async (resolve) => {
        try {
            // An expiry that isn't a date at all - a connection deserialised from something odd - is refreshed too
            if (!(connection.expiry.valueOf() > Date.now())) {
                const response = await fetchWithTimeout(
                    `https://api.dropboxapi.com/oauth2/token?grant_type=refresh_token&client_id=${connection.clientId}&refresh_token=${connection.refreshToken}`,
                    {
                        headers: { "Content-Type": "application/json" },
                        method: "POST",
                    }
                );
                const access = await readJSON(response);

                if (
                    access["error"] === "invalid_grant" ||
                    (access["error_summary"] ?? "").startsWith("invalid_access_token")
                )
                    return resolve({ type: "error", error: "INVALID_AUTH", detail: getDropboxErrorDetail(access) });

                if (typeof access.access_token !== "string" || typeof access.expires_in !== "number")
                    return resolve({
                        type: "error",
                        error: "UNKNOWN",
                        detail:
                            getDropboxErrorDetail(access) ?? `Dropbox did not refresh the token (${response.status})`,
                    });

                // Update auth object
                connection.accessToken = access.access_token;

                const expiry = new Date();
                expiry.setSeconds(expiry.getSeconds() + access.expires_in - MAX_RTT_FOR_QUERY_IN_SECONDS);
                connection.expiry = expiry;
            }

            resolve({ type: "value", value: `Bearer ${connection.accessToken}` });
        } catch (thrown) {
            resolve(getRequestError(thrown));
        }
    });

const TIMEOUT_IN_SECONDS = 30;
/** Uploads and downloads can be slow without being stuck */
const TRANSFER_TIMEOUT_IN_SECONDS = 5 * 60;
const TRANSFER_HOST = "https://content.dropboxapi.com/";

/**
 * A connection can stall without ever failing, and everything the manager has queued would wait behind
 * the request. The timeout covers reading the response's body too.
 */
export const fetchWithTimeout = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const seconds = url.startsWith(TRANSFER_HOST) ? TRANSFER_TIMEOUT_IN_SECONDS : TIMEOUT_IN_SECONDS;

    const controller = new AbortController();
    const timeout = setTimeout(
        () => controller.abort(new Error(`Dropbox did not answer within ${seconds} seconds`)),
        seconds * 1000
    );

    try {
        return await fetch(input, { ...init, signal: controller.signal });
    } catch (thrown) {
        clearTimeout(timeout);
        throw thrown;
    }
};

const isInvalidJSON = (thrown: unknown) => thrown instanceof Error && thrown.name === "SyntaxError";

/**
 * A request, or reading its response, only throws when the connection fails or times out, which can
 * happen while the browser says it is online. The exception is a body that arrived but isn't JSON.
 */
export const getRequestError = (thrown: unknown): ErrorResult =>
    isInvalidJSON(thrown)
        ? getUnknownError(thrown)
        : { type: "error", error: "OFFLINE", detail: getErrorDetail(thrown) };

/** Reads a response's body, which the connection can still fail during */
export const readBody = <T>(read: () => Promise<T>): Result<T> =>
    new Result((resolve) =>
        read().then(
            (value) => resolve({ type: "value", value }),
            (thrown) => resolve(getRequestError(thrown))
        )
    );

/** A response's JSON, or an empty object for a body that isn't JSON - an error page from a proxy, say */
export const readJSON = (response: Response): Promise<Record<string, any>> =>
    response.json().then(
        (json) => (json !== null && typeof json === "object" ? json : {}),
        (thrown) => {
            if (isInvalidJSON(thrown)) return {};
            throw thrown;
        }
    );

/**
 * What Dropbox said was wrong, where it said anything. The API's errors carry an `error_summary`,
 * such as `missing_scope/..`, and OAuth's an `error_description`.
 */
export const getDropboxErrorDetail = (json: Record<string, any>): string | undefined =>
    (typeof json["error_summary"] === "string" && json["error_summary"]) ||
    (typeof json["error_description"] === "string" && json["error_description"]) ||
    (typeof json["error"] === "string" && json["error"]) ||
    undefined;

export const runDropboxQuery = (
    connection: DropboxConnection,
    input: RequestInfo | URL,
    init?: RequestInit | undefined,
    // A 401 is worth one forced token refresh, and no more - see below
    retryOnUnauthorized: boolean = true
): Result<Response> =>
    new Result<Response>(async (resolve) => {
        if (!window.navigator.onLine) return resolve({ type: "error", error: "OFFLINE" });

        const authorization = await getDropboxAuthorization(connection);
        if (authorization.type === "error") return resolve(authorization);

        try {
            let result = await fetchWithTimeout(input, {
                ...init,
                headers: { ...init?.headers, authorization: authorization.value },
            });

            if (result.status === 401) {
                /**
                 * The usual reason is an access token that expired earlier than expected, which one
                 * forced refresh fixes. It is not the only reason: an app whose grant is missing a
                 * scope the request needs answers 401 to every attempt, however new the token is.
                 * Retrying unconditionally then loops forever, refreshing and re-requesting, and the
                 * caller simply never hears back - so the second 401 is reported as what it is.
                 */
                if (!retryOnUnauthorized)
                    return resolve({
                        type: "error",
                        error: "INVALID_AUTH",
                        detail: getDropboxErrorDetail(await readJSON(result)),
                    });

                connection.expiry = new Date("1970-01-01");
                return resolve(await runDropboxQuery(connection, input, init, false));
            }

            return resolve({ type: "value", value: result });
        } catch (thrown) {
            return resolve(getRequestError(thrown));
        }
    });

export const runDropboxQueryForJSON = <T>(
    connection: DropboxConnection,
    input: RequestInfo | URL,
    init?: RequestInit
): Result<T> =>
    runDropboxQuery(connection, input, init)
        .flatmap((response) => readBody<any>(() => response.json()))
        .flatmap((json) => {
            const error = json["error"] as string | undefined;
            const summary = json["error_summary"] as string | undefined;

            if (summary === undefined) return Result.value(json as T);

            if (error === "invalid_grant") return Result.error("INVALID_AUTH");
            if (summary.startsWith("path/not_found") || summary.startsWith("path_lookup/not_found"))
                return Result.error("MISSING_FILE");
            if (summary.startsWith("path/malformed_path")) return Result.error("INVALID_FILE_REFERENCE");
            // An upload refused because the file isn't the revision it was meant to replace, or exists already
            if (summary.startsWith("path/conflict")) return Result.error("CONFLICT", summary);

            // Dropbox's own description of what it refused, which is the most useful thing there is
            return Result.error<T>("UNKNOWN", summary);
        });
