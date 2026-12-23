// Node turns delays above the signed 32-bit limit into a 1 ms timer.
/**
 * @ensures result >= 0 && result <= 2147483647
 * @ensures remaining > 0 || result === 0
 * @ensures remaining < 0 || remaining > 2147483647 || result === remaining
 * @ensures remaining <= 2147483647 || result === 2147483647
 */
export function deadlineDelay(remaining: number): number {
  if (remaining <= 0) return 0;
  if (remaining > 2147483647) return 2147483647;
  return remaining;
}
