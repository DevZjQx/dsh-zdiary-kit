/**
 * Date rules (3.1): strict `YYYY-MM-DD` validation lives in one place.
 *
 * Why a separate layer: the 90-day window in `zk_lint` and noteDate in `zk_dream` check the same thing —
 * "is this string a real day". Duplicating it drifts at the edges (`2026-02-30` accepted by one, rejected by another).
 * This module only contains pure functions and imports nothing: shared by lint / dream / timeline, never depending on them.
 */
/** Strict YYYY-MM-DD (Feb 30 and month 13 are invalid) */
export function isDayString(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
        return false;
    const [year, month, day] = value.split('-').map(Number);
    const at = new Date(year, month - 1, day);
    return at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day;
}
