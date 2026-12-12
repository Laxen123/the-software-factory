// Plan 5604: render-store timestamps share strict ISO shape and calendar validation.
// Naive timestamps mean UTC; compare calendar fields in the original written offset.
export function parseRenderStoreTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  const fields =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?$/i.exec(
      value,
    );
  if (!fields) return NaN;
  const [, year, month, day, hour, minute, second, sign, offsetHour, offsetMinute] = fields;
  if (
    +hour > 23 ||
    +minute > 59 ||
    +(second ?? 0) > 59 ||
    +(offsetHour ?? 0) > 23 ||
    +(offsetMinute ?? 0) > 59
  )
    return NaN;
  const normalized = value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const instant = Date.parse(
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(normalized) ? normalized : `${normalized}Z`,
  );
  if (!Number.isFinite(instant)) return NaN;
  const offset = sign ? (sign === '+' ? 1 : -1) * (+offsetHour * 60 + +offsetMinute) : 0;
  const written = new Date(instant + offset * 60_000);
  if (
    written.getUTCFullYear() !== +year ||
    written.getUTCMonth() + 1 !== +month ||
    written.getUTCDate() !== +day ||
    written.getUTCHours() !== +hour ||
    written.getUTCMinutes() !== +minute ||
    (second !== undefined && written.getUTCSeconds() !== +second)
  )
    return NaN;
  return instant;
}
