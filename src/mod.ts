import {
    type AbortSignal,
    debug as d,
    HttpError,
    type Transformer,
} from "./platform.deno.ts";
const debug = d("grammy:auto-retry");

const ONE_HOUR = 3600; // seconds
const INITIAL_LAST_DELAY = 3; // seconds

function pause(seconds: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error("Request aborted while waiting between retries"));
            return;
        }
        const handle = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
        }, 1000 * seconds);
        signal?.addEventListener("abort", abort);
        function abort() {
            clearTimeout(handle);
            signal?.removeEventListener("abort", abort);
            reject(new Error("Request aborted while waiting between retries"));
        }
    });
}

/**
 * Options that can be specified when creating an auto retry transformer
 * function.
 */
export interface AutoRetryOptions {
    /**
     * Determines the maximum number of seconds that should be regarded from the
     * `retry_after` parameter. If the `retry_after` value exceeds this
     * threshold, the error will be passed on, hence failing the request. For
     * instance, this is useful if you don't want your bot to retry sending
     * messages that are too old.
     *
     * The default value is `Infinity`. This means that the threshold is
     * disabled. The plugin will wait any number of seconds.
     */
    maxDelaySeconds: number;
    /**
     * Determines the maximum number of times that an API request should be
     * retried. If the request has been retried the specified number of times
     * but still fails, the error will be rethrown, eventually failing the
     * request.
     *
     * The default value is `Infinity`. This means that the threshold is
     * disabled. The plugin will attempt to retry requests indefinitely.
     */
    maxRetryAttempts: number;
    /**
     * Requests to the Telegram servers can sometimes encounter internal server
     * errors (error with status code >= 500). Those are usually not something
     * you can fix in your code. They often are temporary issues, but even if
     * they persist, they require a fix by the web server or any potential
     * proxies. It is therefore the best strategy to retry such errors
     * automatically, which is what this plugin does by default.
     *
     * Set this option to `true` if the plugin should rethrow internal server
     * errors rather than retrying the respective requests automatically.
     *
     * (https://en.m.wikipedia.org/wiki/List_of_HTTP_status_codes#5xx_server_errors)
     */
    rethrowInternalServerErrors: boolean;
    /**
     * Network requests can sometimes fail, especially when the network
     * connection is flaky or unstable, or when intermediate hops are rebooting
     * or are unreliable. When a network request fails in this way, grammY
     * throws an `HttpError`. If these errors only happen occasionally, it is
     * usually not something that you can fix in your code. It is therefore the
     * best strategy to retry such errors automatically, which is what this
     * plugin does by default.
     *
     * Set this option to `true` if the plugin should rethrow networking errors
     * (`HttpError` instances) rather than retrying the respective requests
     * automatically.
     */
    rethrowHttpErrors: boolean;
    /**
     * When a chat migrates from a group to a supergroup, any attempt to send a
     * message to the old chat will error with `migrate_to_chat_id`. This plugin
     * will automatically retry the request and substitute the `chat_id`
     * parameter by the value received in the error message.
     *
     * Set this option to `true` if the plugin should rethrow chat migration
     * errors rather than retrying the respective requests automatically.
     */
    rethrowChatMigrationErrors: boolean;
}

/**
 * Creates an [API transformer
 * function](https://grammy.dev/advanced/transformers.html) that will check
 * failed API requests for a `retry_after` value, and attempt to perform them
 * again after waiting the specified number of seconds.
 *
 * You can set an option to only retry requests a number of times, or only retry
 * those that to not demand your bot to wait too long.
 *
 * @param options Configuration options
 * @returns The created API transformer function
 */
export function autoRetry(options?: Partial<AutoRetryOptions>): Transformer {
    const maxDelay = options?.maxDelaySeconds ?? Infinity;
    const maxRetries = options?.maxRetryAttempts ?? Infinity;
    const rethrowInternalServerErrors = options?.rethrowInternalServerErrors ??
        false;
    const rethrowHttpErrors = options?.rethrowHttpErrors ?? false;
    const rethrowChatMigrationErrors = options?.rethrowChatMigrationErrors ??
        false;
    return async (prev, method, payload, signal) => {
        let remainingAttempts = maxRetries;
        let nextDelay = INITIAL_LAST_DELAY;

        async function backoff() {
            await pause(nextDelay, signal);
            // exponential backoff, capped at one hour
            nextDelay = Math.min(ONE_HOUR, nextDelay + nextDelay);
        }
        async function call() {
            let res: ReturnType<typeof prev> | undefined = undefined;
            while (res === undefined) {
                try {
                    res = await prev(method, payload, signal);
                } catch (e) {
                    if (
                        (signal === undefined || !signal.aborted) &&
                        !rethrowHttpErrors && e instanceof HttpError
                    ) {
                        if (remainingAttempts <= 0) throw e;

                        remainingAttempts--;

                        debug(
                            `HttpError thrown, will retry '${method}' after ${nextDelay} seconds (${e.message})`,
                        );
                        await backoff();
                        continue;
                    } else {
                        throw e;
                    }
                }
            }
            return res;
        }

        while (true) {
            const result = await call();
            if (result.ok) return result;
            const willRetry =
                (typeof result.parameters?.retry_after === "number" &&
                    result.parameters.retry_after <= maxDelay) ||
                (typeof result.parameters?.migrate_to_chat_id === "number" &&
                    typeof payload === "object" && payload !== null &&
                    "chat_id" in payload &&
                    typeof payload.chat_id === "number" &&
                    !rethrowChatMigrationErrors) ||
                (result.error_code >= 500 && !rethrowInternalServerErrors);
            if (!willRetry) return result;
            // Do not wait between retries when no attempt is left, and do
            // not retry a request that was aborted in the meantime. The
            // pause below rejects right away for an aborted signal.
            if (remainingAttempts <= 0) return result;
            remainingAttempts--;

            if (
                typeof result.parameters?.retry_after === "number" &&
                result.parameters.retry_after <= maxDelay
            ) {
                debug(
                    `Hit rate limit, will retry '${method}' after ${result.parameters.retry_after} seconds`,
                );
                await pause(result.parameters.retry_after, signal);
                nextDelay = INITIAL_LAST_DELAY;
            } else if (
                typeof result.parameters?.migrate_to_chat_id === "number" &&
                typeof payload === "object" && payload !== null &&
                "chat_id" in payload && typeof payload.chat_id === "number" &&
                !rethrowChatMigrationErrors
            ) {
                debug(
                    `Hit chat migration error from chat_id ${payload.chat_id} to ${result.parameters.migrate_to_chat_id}, will retry '${method}' immediately with new chat_id`,
                );
                payload = {
                    ...payload,
                    chat_id: result.parameters.migrate_to_chat_id,
                };
                nextDelay = INITIAL_LAST_DELAY;
                if (signal?.aborted) {
                    throw new Error(
                        "Request aborted while waiting between retries",
                    );
                }
            } else if (
                result.error_code >= 500 &&
                !rethrowInternalServerErrors
            ) {
                debug(
                    `Hit internal server error, will retry '${method}' after ${nextDelay} seconds`,
                );
                await backoff();
            }
        }
    };
}
