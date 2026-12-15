import "./load-env.js";

// Import this before routes and workers so rejected configuration never reaches startup.
const mode = process.env.API_STARTUP_MODE || "normal";
if (mode !== "normal" && mode !== "health-only") {
    throw new Error("Invalid API_STARTUP_MODE: expected normal or health-only");
}

export const healthOnly = mode === "health-only";

const worker = process.env.API_QUEUE_WORKER_ENABLED || "true";
if (worker !== "true" && worker !== "false") {
    throw new Error("Invalid API_QUEUE_WORKER_ENABLED: expected true or false");
}

export const queueWorkerEnabled = worker === "true";
