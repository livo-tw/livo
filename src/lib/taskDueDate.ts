const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Never feed a date-only deadline to Date.parse, which interprets it as UTC. */
export function localTaskDate(value: string): Date {
  return new Date(CALENDAR_DATE.test(value) ? value + 'T00:00:00' : value);
}

export function localDayKey(now: Date): string {
  return [String(now.getFullYear()).padStart(4, '0'), String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')].join('-');
}

export function isTaskOverdue(value?: string | null, now = new Date()): boolean {
  if (!value) return false;
  if (!CALENDAR_DATE.test(value)) return Date.parse(value) < now.getTime();
  // Lexical comparison is unambiguous for the calendar dates stored by task planning.
  return value < localDayKey(now) && localDayKey(localTaskDate(value)) === value;
}

export function taskDaysRemaining(value: string, now = new Date()): number {
  const calendar = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return (calendar(localTaskDate(value)) - calendar(now)) / 86_400_000;
}

export function overdueDays(value: string, now: Date): number {
  if (CALENDAR_DATE.test(value)) return -taskDaysRemaining(value, now);
  return Math.floor((now.getTime() - Date.parse(value)) / 86_400_000);
}
