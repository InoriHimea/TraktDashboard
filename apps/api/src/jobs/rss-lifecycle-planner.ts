import { runDueRssLifecycleChecks } from "../services/rss-lifecycle-planner.js";
import { isRssLifecycleWorkerEnabled } from "../services/rss-lifecycle-planning-rules.js";

const POLL_MS = 60_000;

export function startRssLifecyclePlanner(): { stop: () => Promise<void> } | null {
    // Default-off must not allocate a timer, open a DB connection or start the sync scheduler.
    if (!isRssLifecycleWorkerEnabled()) return null;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: Promise<unknown> | null = null;
    const schedule = () => {
        if (stopped) return;
        timer = setTimeout(() => {
            timer = null;
            inFlight = runDueRssLifecycleChecks()
                .then((result) => {
                    if (result.failed > 0)
                        console.warn("[rss-lifecycle] 部分本地建议记录失败；未执行NAS动作");
                })
                .catch(() => console.warn("[rss-lifecycle] 本地建议巡检失败；未执行NAS动作"))
                .finally(() => {
                    inFlight = null;
                    schedule();
                });
        }, POLL_MS);
        timer.unref();
    };
    schedule();
    return {
        async stop() {
            stopped = true;
            if (timer !== null) clearTimeout(timer);
            timer = null;
            await inFlight;
        },
    };
}
