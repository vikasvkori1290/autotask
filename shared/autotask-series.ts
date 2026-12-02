const DAY_MS = 24 * 60 * 60_000;

export function dailySeriesKey(task: {
  recurrence: "once" | "daily";
  seriesId?: string;
  title: string;
  prompt: string;
  targetTime: number;
}): string | undefined {
  if (task.recurrence !== "daily") return;
  return task.seriesId ? `series:${task.seriesId}` :
    `legacy:${JSON.stringify([task.title, task.prompt, task.targetTime % DAY_MS])}`;
}
