import type { IWorkflowHistoryModel } from "@/app/interfaces/workflow-history";

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
const TERMINAL = new Set(["success", "error", "failed", "failed_to_start", "cancelled", "canceled"]);
const POLL_INTERVAL = 15_000;
const MAX_RETRIES = 3;
const MAX_CHECKS = 240; // About one hour per active ID, independent of other jobs.

export function isTerminal(job: Pick<IWorkflowHistoryModel, "completed" | "status">) {
    return job.completed || TERMINAL.has(job.status);
}

function retryAfter(value: string | null) {
    if (!value) return 0;
    if (/^\d+$/.test(value)) return Number(value) * 1000;
    return Math.max(0, Date.parse(value) - Date.now()) || 0;
}

function wait(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        const cancel = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", cancel);
            resolve();
        }, ms);
        signal.addEventListener("abort", cancel, { once: true });
    });
}

// One retry budget for status reads only. Submissions never enter this path.
export async function readStatus(
    url: string,
    getToken: () => Promise<string | null>,
    signal: AbortSignal,
    sleep = wait,
): Promise<IWorkflowHistoryModel[]> {
    for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const token = await getToken();
        signal.throwIfAborted();
        if (!token) throw new Error("Sign in to check job status.");

        let response: Response | undefined;
        try {
            response = await fetch(url, {
                headers: { Authorization: `Bearer ${token}` },
                signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
                cache: "no-store",
            });
        } catch (error) {
            signal.throwIfAborted();
            if (attempt === MAX_RETRIES || !(error instanceof TypeError ||
                (error instanceof DOMException && error.name === "TimeoutError"))) throw error;
        }
        if (response?.ok) {
            const data: unknown = await response.json();
            if (!Array.isArray(data)) throw new Error("Unexpected workflow status response");
            return data;
        }

        const minimum = retryAfter(response?.headers.get("Retry-After") ?? null);
        if (response && (!RETRYABLE.has(response.status) || attempt === MAX_RETRIES || minimum > 2_147_483_647)) {
            throw Object.assign(new Error("Could not read workflow status"), { status: response.status });
        }
        const jitter = (500 + Math.random() * 500) * 2 ** attempt;
        await sleep(Math.max(minimum, jitter), signal);
    }
}

interface Update {
    running: IWorkflowHistoryModel[];
    completed: IWorkflowHistoryModel[];
    unavailable: number;
    error?: unknown;
}

type ReadBatch = (ids: string[], signal: AbortSignal) => Promise<IWorkflowHistoryModel[]>;

export function createWorkflowPoller(read: ReadBatch, publish: (update: Update) => void) {
    const active = new Map<string, IWorkflowHistoryModel>();
    const checks = new Map<string, number>();
    // A delayed /running snapshot must not requeue an ID that already stopped.
    const retired = new Set<string>();
    let pending: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    function retire(id: string) {
        retired.add(id);
        checks.delete(id);
        return active.delete(id);
    }

    function notify(completed: IWorkflowHistoryModel[] = [], unavailable = 0, error?: unknown) {
        publish({ running: [...active.values()], completed, unavailable, error });
    }

    async function poll() {
        timer = undefined;
        if (disposed || !active.size || pending) return;
        const controller = new AbortController();
        pending = controller;
        const ids = [...active.keys()];
        const completed: IWorkflowHistoryModel[] = [];
        let unavailable = 0;
        let error: unknown;
        try {
            const rows = await read(ids, controller.signal);
            if (controller.signal.aborted) return;
            const found = new Map(rows.map(row => [row.promptId, row]));
            for (const id of ids) {
                // A socket event or cancellation may have retired this ID mid-request.
                if (!active.has(id)) continue;
                const row = found.get(id);
                if (row && isTerminal(row)) {
                    completed.push(row);
                } else if (row) {
                    const count = (checks.get(id) ?? 0) + 1;
                    if (count < MAX_CHECKS) {
                        checks.set(id, count);
                        continue;
                    }
                    unavailable++;
                } else {
                    unavailable++;
                }
                retire(id);
            }
        } catch (cause) {
            if (controller.signal.aborted) return;
            error = cause;
            for (const id of ids) retire(id);
        } finally {
            if (pending === controller) pending = undefined;
        }
        if (completed.length || unavailable || error) notify(completed, unavailable, error);
        if (!disposed && active.size) timer = setTimeout(poll, POLL_INTERVAL);
    }

    return {
        track(rows: IWorkflowHistoryModel[]) {
            if (disposed) return;
            const completed = [];
            for (const row of rows) {
                if (!row.promptId || retired.has(row.promptId)) continue;
                if (isTerminal(row)) {
                    retire(row.promptId);
                    completed.push(row);
                } else {
                    active.set(row.promptId, row);
                }
            }
            notify(completed);
            if (!pending && !timer && active.size) void poll();
        },
        remove(id: string) {
            if (!retire(id)) return;
            if (!active.size) {
                clearTimeout(timer);
                timer = undefined;
                pending?.abort();
                pending = undefined;
            }
            notify();
        },
        dispose() {
            disposed = true;
            clearTimeout(timer);
            pending?.abort();
            active.clear();
            checks.clear();
            retired.clear();
        },
    };
}
