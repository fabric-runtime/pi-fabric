export const countNewlines = (value: string): number => {
  let count = 0;
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) === 10) count++;
  }
  return count;
};

/** Levenshtein distance, for "did you mean" suggestions over short names. */
export const editDistance = (left: string, right: string): number => {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const above = row[j]!;
      row[j] = Math.min(above + 1, row[j - 1]! + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[right.length]!;
};

const isHighSurrogate = (value: string, index: number): boolean => {
  const code = value.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
};

const isLowSurrogate = (value: string, index: number): boolean => {
  const code = value.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

/** Clamp a slice end index so it never splits a UTF-16 surrogate pair. */
export const safeSliceEnd = (value: string, end: number): number => {
  const clamped = Math.max(0, Math.min(value.length, end));
  return clamped > 0 && clamped < value.length && isHighSurrogate(value, clamped - 1) && isLowSurrogate(value, clamped)
    ? clamped - 1
    : clamped;
};

/** Clamp a slice start index so it never splits a UTF-16 surrogate pair. */
export const safeSliceStart = (value: string, start: number): number => {
  const clamped = Math.max(0, Math.min(value.length, start));
  return clamped > 0 && clamped < value.length && isHighSurrogate(value, clamped - 1) && isLowSurrogate(value, clamped)
    ? clamped + 1
    : clamped;
};

export const truncateMiddle = (value: string, maxChars: number): string => {
  if (!Number.isFinite(maxChars)) return maxChars > 0 ? value : "";
  const limit = Math.max(0, Math.floor(maxChars));
  if (value.length <= limit) return value;
  if (limit === 0) return "";
  let omitted = value.length - limit;
  let marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  for (let pass = 0; pass < 3; pass++) {
    const nextOmitted = value.length - Math.max(0, limit - marker.length);
    if (nextOmitted === omitted) break;
    omitted = nextOmitted;
    marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  }
  const available = limit - marker.length;
  if (available <= 0) return value.slice(0, safeSliceEnd(value, limit));
  let headEnd = safeSliceEnd(value, Math.ceil(available / 2));
  let tailStart = safeSliceStart(value, value.length - Math.floor(available / 2));
  if (headEnd > tailStart) tailStart = headEnd;
  let kept = headEnd + (value.length - tailStart);
  omitted = value.length - kept;
  marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  while (kept + marker.length > limit) {
    if (headEnd > 0) headEnd = safeSliceEnd(value, headEnd - 1);
    else if (tailStart < value.length) tailStart = safeSliceStart(value, tailStart + 1);
    else return value.slice(0, safeSliceEnd(value, limit));
    kept = headEnd + (value.length - tailStart);
    omitted = value.length - kept;
    marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  }
  if (kept <= 0) return value.slice(0, safeSliceEnd(value, limit));
  return `${value.slice(0, headEnd)}${marker}${value.slice(tailStart)}`;
};
