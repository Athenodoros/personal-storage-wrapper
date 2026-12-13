export const MAX_RTT_FOR_QUERY_IN_SECONDS = 10;

export const constructURLWithQueryParams = (base: string, params: Record<string, string>) =>
    `${base}?${Object.keys(params)
        .map((key) => encodeURI(key) + "=" + encodeURI(params[key]))
        .join("&")}`;

export const saveToSessionStorage = <T>(key: string, value: T) =>
    window.sessionStorage.setItem(key, JSON.stringify(value));

export const loadFromSessionStorage = <T>(key: string) => {
    const value = window.sessionStorage.getItem(key);
    return value !== null ? (JSON.parse(value) as T) : null;
};

interface PopupURLDetails {
    /** A URL still being worked out opens a blank popup at once, which is sent there once it is ready */
    url: string | Promise<string>;
    height?: number;
    width?: number;
}

/**
 * Not async, so that the popup opens before anything is awaited: Safari only allows one while the click
 * that asked for it is still being handled.
 */
export const getFromPopup = <T>(
    urlDetails: PopupURLDetails,
    callback: (context: Window) => T | null
): Promise<T | null> => {
    const { url, height = 600, width = 480 } = urlDetails;

    const features = `toolbar=false,menubar=false,height=${height},width=${width}`;
    const context = window.open(typeof url === "string" ? url : "", "_blank", features);
    if (context === null) return Promise.resolve(null);

    return typeof url === "string" ? waitForReturn(context, callback) : sendWhenReady(context, url, callback);
};

const sendWhenReady = async <T>(
    context: Window,
    url: Promise<string>,
    callback: (context: Window) => T | null
): Promise<T | null> => {
    let destination: string;
    try {
        destination = await url;
    } catch (error) {
        context.close();
        throw error;
    }

    if (context.closed) return null;
    context.location.replace(destination);
    return waitForReturn(context, callback);
};

const waitForReturn = <T>(context: Window, callback: (context: Window) => T | null): Promise<T | null> =>
    new Promise<T | null>((resolve) => {
        const setPoll = () =>
            setTimeout(() => {
                try {
                    if (context.closed) {
                        resolve(null);
                    } else if (isBackOnThisOrigin(context)) {
                        resolve(callback(context));
                        context.close();
                    } else {
                        setPoll();
                    }
                } catch {
                    setPoll();
                }
            }, 50);

        setPoll();
    });

// The blank page a popup opens on can share this page's origin until the popup has left it
const isBackOnThisOrigin = (context: Window) =>
    context.location.href !== "about:blank" && context.location.origin === window.location.origin;
