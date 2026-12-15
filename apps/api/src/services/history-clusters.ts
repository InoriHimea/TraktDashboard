export interface ClusterEntry {
    id: number;
    watchedAt: string;
}

export interface Burst {
    /** Entry ids in this burst, sorted ascending by watchedAt. */
    entryIds: number[];
}

/** Time-proximity candidates only; a cluster does not prove duplicate viewing. */
export function clusterBursts(entries: ClusterEntry[], windowHours: number): Burst[] {
    if (entries.length === 0) return [];

    const sorted = [...entries].sort(
        (a, b) => new Date(a.watchedAt).getTime() - new Date(b.watchedAt).getTime(),
    );
    const windowMs = windowHours * 60 * 60 * 1000;
    const bursts: Burst[] = [];
    let current: ClusterEntry[] = [sorted[0]];

    for (let i = 1; i < sorted.length; i++) {
        const prev = current[current.length - 1];
        const gapMs = new Date(sorted[i].watchedAt).getTime() - new Date(prev.watchedAt).getTime();
        if (gapMs <= windowMs) {
            current.push(sorted[i]);
        } else {
            bursts.push({ entryIds: current.map((e) => e.id) });
            current = [sorted[i]];
        }
    }
    bursts.push({ entryIds: current.map((e) => e.id) });
    return bursts;
}
