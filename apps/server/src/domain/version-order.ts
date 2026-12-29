/** Whether an exact version comes before the first release that it leads to. */
export const isPrerelease = (version: string): boolean => version.includes('-');

/** Digits without leading zeros, however many there are. */
const compareNumbers = (a: string, b: string): number =>
  a.length - b.length || (a < b ? -1 : Number(a > b));

/**
 * Orders exact versions by the precedence of SemVer, for a list with the newest first. They are valid and have no
 * build metadata, because `isExactVersion` accepts no others.
 */
export function newestFirst(a: string, b: string): number {
  const parts = (version: string) => {
    const [core = '', ...labels] = version.split('-');
    // A label can contain hyphens itself.
    return {
      core: core.split('.'),
      labels: labels.length === 0 ? [] : labels.join('-').split('.'),
    };
  };
  const [left, right] = [parts(a), parts(b)];
  for (const [index, number] of left.core.entries()) {
    const order = compareNumbers(right.core[index] ?? '', number);
    if (order !== 0) return order;
  }
  // A release is newer than what leads to it.
  if (left.labels.length === 0 || right.labels.length === 0) {
    return left.labels.length - right.labels.length;
  }
  for (const [index, label] of left.labels.entries()) {
    const other = right.labels[index];
    if (other === undefined) return -1;
    if (other === label) continue;
    const [isNumber, isOtherNumber] = [/^\d+$/.test(label), /^\d+$/.test(other)];
    if (isNumber && isOtherNumber) return compareNumbers(other, label);
    // Numbers come before words.
    if (isNumber !== isOtherNumber) return isNumber ? 1 : -1;
    return other < label ? -1 : 1;
  }
  // As far as they go they are equal, and the longer one is newer.
  return right.labels.length - left.labels.length;
}
