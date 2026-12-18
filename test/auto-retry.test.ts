import { autoRetry } from "../src/mod.ts";

function assertEquals(actual: unknown, expected: unknown) {
    if (actual !== expected) {
        throw new Error(`Expected ${expected}, got ${actual}`);
    }
}
function assertLess(actual: number, expected: number) {
    if (!(actual < expected)) {
        throw new Error(`Expected ${actual} to be less than ${expected}`);
    }
}

// deno-lint-ignore no-explicit-any
type Prev = (...args: any[]) => Promise<any>;

function rateLimited(retryAfter: number) {
    let calls = 0;
    const prev: Prev = () => {
        calls++;
        return Promise.resolve({
            ok: false,
            error_code: 429,
            description: "Too Many Requests",
            parameters: { retry_after: retryAfter },
        });
    };
    return { prev, calls: () => calls };
}

Deno.test("does not wait when no retry attempts are left", async () => {
    const { prev, calls } = rateLimited(5);
    const start = Date.now();
    // deno-lint-ignore no-explicit-any
    const result: any = await autoRetry({ maxRetryAttempts: 0 })(
        prev,
        "sendMessage",
        { chat_id: 1, text: "hi" },
    );
    assertEquals(result.ok, false);
    assertEquals(calls(), 1);
    assertLess(Date.now() - start, 2000);
});

Deno.test("does not wait after the last retry attempt", async () => {
    const { prev, calls } = rateLimited(1);
    const start = Date.now();
    // deno-lint-ignore no-explicit-any
    const result: any = await autoRetry({ maxRetryAttempts: 1 })(
        prev,
        "sendMessage",
        { chat_id: 1, text: "hi" },
    );
    assertEquals(result.ok, false);
    assertEquals(calls(), 2);
    // One wait of one second, not two
    assertLess(Date.now() - start, 1800);
});

Deno.test("does not back off on server errors without attempts", async () => {
    let calls = 0;
    const prev: Prev = () => {
        calls++;
        return Promise.resolve({
            ok: false,
            error_code: 500,
            description: "Internal Server Error",
        });
    };
    const start = Date.now();
    // deno-lint-ignore no-explicit-any
    const result: any = await autoRetry({ maxRetryAttempts: 0 })(
        prev,
        "sendMessage",
        { chat_id: 1, text: "hi" },
    );
    assertEquals(result.ok, false);
    assertEquals(calls, 1);
    assertLess(Date.now() - start, 2000);
});

Deno.test("stops retrying when the signal is already aborted", async () => {
    const controller = new AbortController();
    let calls = 0;
    const prev: Prev = () => {
        calls++;
        controller.abort();
        return Promise.resolve({
            ok: false,
            error_code: 429,
            description: "Too Many Requests",
            parameters: { retry_after: 5 },
        });
    };
    const start = Date.now();
    let threw = false;
    try {
        await autoRetry()(
            prev,
            "sendMessage",
            { chat_id: 1, text: "hi" },
            controller.signal,
        );
    } catch {
        threw = true;
    }
    assertEquals(threw, true);
    assertEquals(calls, 1);
    assertLess(Date.now() - start, 2000);
});

Deno.test("still retries chat migrations within the limit", async () => {
    const seen: unknown[] = [];
    const prev: Prev = (_method, payload) => {
        seen.push(payload.chat_id);
        if (seen.length === 1) {
            return Promise.resolve({
                ok: false,
                error_code: 400,
                description: "Bad Request",
                parameters: { migrate_to_chat_id: 42 },
            });
        }
        return Promise.resolve({ ok: true, result: true });
    };
    // deno-lint-ignore no-explicit-any
    const result: any = await autoRetry({ maxRetryAttempts: 1 })(
        prev,
        "sendMessage",
        { chat_id: 1, text: "hi" },
    );
    assertEquals(result.ok, true);
    assertEquals(seen.join(","), "1,42");
});
