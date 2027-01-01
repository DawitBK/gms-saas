/** Visits that still wait for somebody's decision. */
const UNDECIDED: readonly string[] = ["PENDING", "ESCALATED", "RESCHEDULED", "REASSIGNED", "REASSIGNED_RESCHEDULED"];

/**
 * What the Approval box says. A visit that ended or was cancelled before anyone decided is not "awaiting" anything: nobody can decide it now.
 */
export function approvalLabel(
  visit: { status?: string | null; latest_approval?: { status?: string | null } | null } | null | undefined,
  waiting = "Awaiting",
): string {
  return visit?.latest_approval?.status || (!visit?.status || UNDECIDED.includes(visit.status) ? waiting : "No decision recorded");
}
