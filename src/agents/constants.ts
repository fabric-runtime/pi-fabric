export const AGENT_STATUS_POLL_INTERVAL_MS = 250;
export const EXTERNAL_TRANSPORT_LIVENESS_POLL_INTERVAL_MS = 2_000;
export const AGENT_STARTUP_MAX_ATTEMPTS = 3;
export const AGENT_STARTUP_RETRY_BASE_DELAY_MS = 500;
/** Relaunch attempts after an unexpected mid-run stop. An explicit stop (tool,
 *  dashboard, or session shutdown) is terminal and never resumed. */
export const AGENT_RESUME_MAX_ATTEMPTS = 3;
export const AGENT_RESUME_RETRY_BASE_DELAY_MS = 1_000;

export const MAX_AGENT_TIMEOUT_MS = 24 * 3_600_000;
/** Default per-run wall-clock budget. It equals the policy ceiling on purpose:
 *  an orchestration program inherits agents.timeoutMs as its own whole-program
 *  deadline floor, so any lower default truncates long participants at a
 *  fraction of the maximum the policy already allows. Narrow one run by setting
 *  agents.timeoutMs explicitly; per-call values can only raise it. */
export const DEFAULT_AGENT_TIMEOUT_MS = MAX_AGENT_TIMEOUT_MS;
export const MAX_AGENT_WAIT_TIMEOUT_MS = MAX_AGENT_TIMEOUT_MS;

export const formatAgentTimeoutDuration = (ms: number): string => {
  if (ms % 3_600_000 === 0) {
    const hours = ms / 3_600_000;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  if (ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  if (ms % 1_000 === 0) {
    const seconds = ms / 1_000;
    return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  }
  return `${ms} ms`;
};

export const assertAgentWaitTimeoutMs = (value: unknown): number | undefined => {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_AGENT_WAIT_TIMEOUT_MS
  ) {
    throw new Error(
      `Invalid agents.wait timeoutMs: expected an integer from 1 to ${MAX_AGENT_WAIT_TIMEOUT_MS}`,
    );
  }
  return value;
};
