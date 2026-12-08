// Repeating events are created as individual copies (no editable series object).
import { HttpError } from './util.js';
import { parseDate, addDays, weekdayOf, daysBetween } from './time.js';

export const MAX_WEEKLY_COUNT = 52;
export const MAX_CUSTOM_EVENTS = 96;

/**
 * repeat: undefined | { mode: 'none' }
 *       | { mode: 'weekly', count }               — same weekday, `count` events in total
 *       | { mode: 'days', weekdays: [0..6], until } — chosen weekdays through an end date
 * Returns the list of local dates to create.
 */
export function expandRepeat(date, repeat) {
  if (!repeat || !repeat.mode || repeat.mode === 'none') return [date];

  if (repeat.mode === 'weekly') {
    const count = Number(repeat.count);
    if (!Number.isInteger(count) || count < 1) {
      throw new HttpError(400, 'Enter how many weeks this repeats (1 to 52).');
    }
    if (count > MAX_WEEKLY_COUNT) {
      throw new HttpError(400, `Weekly repeats can run for up to ${MAX_WEEKLY_COUNT} weeks. Enter 52 or fewer.`);
    }
    return Array.from({ length: count }, (_, i) => addDays(date, i * 7));
  }

  if (repeat.mode === 'days') {
    const weekdays = [...new Set((Array.isArray(repeat.weekdays) ? repeat.weekdays : []).map(Number))]
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
    if (!weekdays.length) {
      throw new HttpError(400, 'Choose at least one day of the week for this repeat.');
    }
    if (!parseDate(repeat.until)) {
      throw new HttpError(400, 'Choose the date this repeat ends.');
    }
    if (repeat.until < date) {
      throw new HttpError(400, 'The end date is before the first event. Choose a later end date.');
    }
    if (daysBetween(date, repeat.until) > 366) {
      throw new HttpError(400, 'The end date must be within one year of the first event.');
    }
    const dates = [];
    for (let d = date; d <= repeat.until; d = addDays(d, 1)) {
      if (weekdays.includes(weekdayOf(d))) dates.push(d);
    }
    if (!dates.length) {
      throw new HttpError(400, 'None of the chosen days fall between the start and end dates. Pick different days or a later end date.');
    }
    if (dates.length > MAX_CUSTOM_EVENTS) {
      throw new HttpError(400, `That would create ${dates.length} events; the limit is ${MAX_CUSTOM_EVENTS}. Choose an earlier end date or fewer days.`);
    }
    return dates;
  }

  throw new HttpError(400, 'That repeat option is not supported.');
}
