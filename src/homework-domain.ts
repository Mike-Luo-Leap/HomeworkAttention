import type { HomeworkItem } from "./types";

export function todayPlusOne(): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function localDateKey(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function isHomeworkExpired(item: HomeworkItem): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(item.DueAt) && item.DueAt <= localDateKey();
}

export function removeExpiredHomeworkPastRetention(
  homework: Record<string, HomeworkItem>,
): Record<string, HomeworkItem> | null {
  const retentionLimit = new Date();
  retentionLimit.setDate(retentionLimit.getDate() - 1);
  const oldestRetainedDate = localDateKey(retentionLimit);
  const retainedEntries = Object.entries(homework).filter(([, item]) => (
    !/^\d{4}-\d{2}-\d{2}$/.test(item.DueAt) || item.DueAt >= oldestRetainedDate
  ));
  if (retainedEntries.length === Object.keys(homework).length) return null;
  return Object.fromEntries(retainedEntries);
}
