import {
  getNvidiaApiKey,
  getNvidiaModel,
  setNvidiaModel,
} from "./settings.ts";
import { cancelDeliveryNotifications, sendTaskNotification, scheduleDeliveryNotification } from "./notifications.ts";
import { getSessionToken, getCurrentUser } from "./auth.ts";
import { dailySeriesKey } from "../../../shared/autotask-series.ts";
import { autotaskFetch } from "./api.ts";

export interface SearchSource {
  title: string;
  url: string;
  snippet: string;
}

export interface TaskResult {
  summary: string;
  sources: SearchSource[];
  completedAt: number;
  model: string;
  engine?: "nvidia" | "opencode";
  runner?: "cli" | "api" | "fallback";
}

export interface AutoTask {
  id: string;
  userId?: string;
  title: string;
  prompt: string;
  targetTime: number; // Unix timestamp in ms
  recurrence: "once" | "daily";
  seriesId?: string;
  engine?: "nvidia" | "opencode";
  model?: string;
  status: "queued" | "researching" | "ready" | "delivered" | "failed";
  createdAt: number;
  updatedAt: number;
  readyAt?: number;
  deliveredAt?: number;
  result?: TaskResult;
  error?: string;
  notifiedReady?: boolean;
  notifiedDelivered?: boolean;
  retryCount?: number;
  nextRetryAt?: number;
  googleCalendarEventId?: string;
}

const TASKS_STORAGE = "autotask_calendar_tasks";
const DELETED_IDS_STORAGE = "autotask_deleted_ids";
let deletionVersion = 0;

// =============================================
// LOCAL STORAGE LAYER (offline cache)
// =============================================

export function getTasks(): AutoTask[] {
  try {
    const userId = getCurrentUser()?.id;
    if (!userId) return [];
    const raw = localStorage.getItem(TASKS_STORAGE + ":" + userId);
    if (raw) return JSON.parse(raw);
    const legacy = localStorage.getItem(TASKS_STORAGE);
    return legacy ? (JSON.parse(legacy) as AutoTask[]).filter((task) => task.userId === userId) : [];
  } catch {
    return [];
  }
}

export function saveTasks(tasks: AutoTask[]): void {
  try {
    const userId = getCurrentUser()?.id;
    if (userId) localStorage.setItem(TASKS_STORAGE + ":" + userId, JSON.stringify(tasks));
  } catch (err) {
    console.error("Failed to save tasks", err);
  }
}

function getDeletedIds(): string[] {
  try {
    const userId = getCurrentUser()?.id;
    const raw = userId ? localStorage.getItem(DELETED_IDS_STORAGE + ":" + userId) : null;
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function addDeletedId(id: string): void {
  const userId = getCurrentUser()?.id;
  if (!userId) return;
  const ids = getDeletedIds();
  if (!ids.includes(id)) {
    ids.push(id);
    localStorage.setItem(DELETED_IDS_STORAGE + ":" + userId, JSON.stringify(ids));
  }
}

function clearDeletedIds(): void {
  const userId = getCurrentUser()?.id;
  if (userId) localStorage.removeItem(DELETED_IDS_STORAGE + ":" + userId);
}

// =============================================
// SERVER SYNC LAYER
// =============================================

function getAuthHeaders(): Record<string, string> {
  const token = getSessionToken();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Sync local tasks with server.
 * - Sends all local tasks + deletedIds to server
 * - Server merges by updatedAt timestamp
 * - Returns authoritative merged list
 * - Updates localStorage with server response
 */
export async function syncTasksWithServer(): Promise<AutoTask[]> {
  const token = getSessionToken();
  if (!token) return getTasks(); // Not logged in, use local only

  try {
    const localTasks = getTasks();
    const deletedIds = getDeletedIds();
    const syncDeletionVersion = deletionVersion;

    const res = await autotaskFetch("/api/autotask/tasks/sync", {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({
        tasks: localTasks.map((task) => task.status === "researching" ? { ...task, status: "queued" } : task),
        deletedIds,
      }),
    });

    if (res.ok) {
      const data = await res.json();
      if (data.ok && Array.isArray(data.tasks) && getSessionToken() === token) {
        if (syncDeletionVersion !== deletionVersion) return getTasks();
        const retained = new Set(data.tasks.map((task: AutoTask) => task.id));
        void cancelDeliveryNotifications(localTasks.filter((task) => !retained.has(task.id)).map((task) => task.id));
        saveTasks(data.tasks);
        clearDeletedIds();
        return data.tasks;
      }
    }
  } catch (err) {
    console.debug("[Autotask Sync] Server unreachable, using local cache:", err);
  }

  return getTasks();
}

/**
 * Push a single task update to the server (with local cache and authoritative sync return)
 */
async function pushTaskToServer(task: AutoTask): Promise<AutoTask | null> {
  const token = getSessionToken();
  if (!token) return null;

  try {
    const res = await autotaskFetch("/api/autotask/tasks", {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ task }),
    });

    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && data.ok && data.task) {
        return data.task as AutoTask;
      }
    }
  } catch {
    // Server unreachable — local cache is the fallback
  }
  return null;
}

/**
 * Push a task deletion to the server
 */
async function pushDeleteToServer(taskId: string): Promise<void> {
  const token = getSessionToken();
  if (!token) return;

  try {
    await autotaskFetch(`/api/autotask/tasks/${taskId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    });
  } catch {
    // The pending deletion will be retried during sync.
  }
}

// =============================================
// PUBLIC TASK CRUD (synced)
// =============================================

export function addTask(
  prompt: string,
  targetTime: number,
  recurrence: "once" | "daily" = "once",
  customTitle?: string,
  engine: "nvidia" | "opencode" = "nvidia",
  model?: string
): AutoTask {
  const cleanPrompt = prompt.trim();
  const title = customTitle || (cleanPrompt.length > 40 ? cleanPrompt.slice(0, 37) + "..." : cleanPrompt);
  const user = getCurrentUser();

  const id = "task_" + Math.random().toString(36).slice(2, 10);
  const newTask: AutoTask = {
    id,
    seriesId: recurrence === "daily" ? id : undefined,
    userId: user?.id,
    title,
    prompt: cleanPrompt,
    targetTime,
    recurrence,
    engine,
    model,
    status: "queued",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const current = getTasks();
  current.push(newTask);
  saveTasks(current);

  // Async push to server
  void pushTaskToServer(newTask);

  // Pre-schedule native alarm notification for delivery time (mobile Android background)
  void scheduleDeliveryNotification(newTask);

  return newTask;
}

export function deleteTask(id: string): void {
  const tasks = getTasks();
  const selected = tasks.find((task) => task.id === id);
  const series = selected && dailySeriesKey(selected);
  const cutoff = Math.min(Date.now(), selected?.targetTime ?? Infinity);
  deletionVersion++;
  addDeletedId(id);
  const removed = new Set(tasks.filter((task) => task.id === id ||
    (series && dailySeriesKey(task) === series && (task.status !== "delivered" || task.targetTime >= cutoff)))
    .map((task) => task.id));
  saveTasks(tasks.filter((task) => !removed.has(task.id)));
  void cancelDeliveryNotifications([...removed]);

  // Async push to server
  void pushDeleteToServer(id);
}

/**
 * Play a pleasant, modern chime using the browser's Web Audio API
 */
function playDeliveryChime() {
  try {
    const AudioContextClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;
    const ctx = new AudioContextClass();

    const notes = [523.25, 659.25, 783.99, 1046.50]; // C5, E5, G5, C6 chord arpeggio
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, ctx.currentTime + idx * 0.08);

      gain.gain.setValueAtTime(0, ctx.currentTime + idx * 0.08);
      gain.gain.linearRampToValueAtTime(0.15, ctx.currentTime + idx * 0.08 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + idx * 0.08 + 0.6);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(ctx.currentTime + idx * 0.08);
      osc.stop(ctx.currentTime + idx * 0.08 + 0.7);
    });
  } catch (err) {
    console.debug("Chime playback not allowed before user interaction", err);
  }
}

let isRunnerExecuting = false;

/**
 * Autonomous Task Runner
 * - Inspects tasks and executes research in the background immediately
 * - Delivers ready tasks the exact moment their target time is reached
 * - Rolls over daily recurring tasks automatically
 * - Syncs with server periodically for cross-device consistency
 */
export function startBackgroundRunner(onUpdate: (tasks: AutoTask[]) => void): () => void {
  let active = true;
  let syncCounter = 0;

  // Immediate initial sync with MongoDB
  void syncTasksWithServer().then((synced) => {
    if (synced && synced.length > 0) {
      onUpdate([...synced]);
    }
  });

  const tick = async () => {
    const token = getSessionToken();
    if (!active || !token) return;
    let tasks = getTasks();
    let hasChanges = false;
    const now = Date.now();

    // Fast server sync every ~9 seconds (3 ticks × 3s interval) to keep all devices in instant sync
    syncCounter++;
    if (syncCounter >= 3) {
      syncCounter = 0;
      try {
        const synced = await syncTasksWithServer();
        if (!active || getSessionToken() !== token) return;
        if (synced.length > 0 || tasks.length > 0) {
          tasks = synced;
          onUpdate([...tasks]);
        }
      } catch {
        // sync failed, continue with local
      }
    }

    // 1. Check for tasks ready to be delivered
    for (const task of tasks) {
      if (task.status === "ready" && now >= task.targetTime) {
        task.status = "delivered";
        task.deliveredAt = now;
        task.updatedAt = now;
        hasChanges = true;
        playDeliveryChime();

        // Dispatch notification (Capacitor mobile + Web desktop)
        if (!task.notifiedDelivered) {
          void sendTaskNotification(task, "delivered");
          task.notifiedDelivered = true;
        }

        // Push status update to server
        void pushTaskToServer(task);

        // If daily, schedule the next iteration for tomorrow at the same time
        if (task.recurrence === "daily") {
          let nextTarget = task.targetTime + 24 * 60 * 60 * 1000;
          while (nextTarget <= now) {
            nextTarget += 24 * 60 * 60 * 1000;
          }

          const dailyNext: AutoTask = {
            id: "task_" + Math.random().toString(36).slice(2, 10),
            userId: task.userId,
            title: task.title,
            prompt: task.prompt,
            targetTime: nextTarget,
            recurrence: "daily",
            seriesId: task.seriesId,
            engine: task.engine,
            model: task.model,
            status: "queued",
            createdAt: now,
            updatedAt: now,
          };
          tasks.push(dailyNext);
          void pushTaskToServer(dailyNext);
        }
      }
    }

    // 2. Execute queued tasks in the background (single-device claim & conflict-free)
    // IMPORTANT: Research ONLY starts 30 minutes before the scheduled delivery time,
    // OR immediately if the delivery time has already arrived or passed (late internet reconnection).
    const LEAD_TIME_MS = 30 * 60 * 1000; // 30 minutes
    const queuedTask = tasks.find((t) => {
      if (t.status === "queued" || (t.status === "researching" && now - t.updatedAt >= 90_000)) {
        if (t.nextRetryAt && t.nextRetryAt > now) {
          return false;
        }
        return now >= (t.targetTime - LEAD_TIME_MS);
      }
      return false;
    });

    // Auto-restart any failed tasks if ready for retry and within the 30-minute window
    if (!queuedTask && !isRunnerExecuting) {
      const failedTask = tasks.find(
        (t) => t.status === "failed" && (!t.nextRetryAt || t.nextRetryAt <= now) && (now >= t.targetTime - LEAD_TIME_MS)
      );
      if (failedTask) {
        failedTask.status = "queued";
        failedTask.nextRetryAt = Date.now() + 1000;
        hasChanges = true;
      }
    }

    if (queuedTask && !isRunnerExecuting) {
      const wasOpenCode = queuedTask.engine === "opencode";

      // Mark locally as researching so this client doesn't pick it up again
      isRunnerExecuting = true;
      queuedTask.status = "researching";
      queuedTask.updatedAt = Date.now();
      saveTasks(tasks);
      onUpdate([...tasks]);

      // NVIDIA / Autonomous AI Execution (Server defaults to process.env.NVIDIA_API_KEY from .env)
      const apiKey = getNvidiaApiKey();
      const model = (wasOpenCode ? undefined : queuedTask.model) || getNvidiaModel();
      let result: TaskResult | null = null;
      let executionError = "";

      try {
        const res = await autotaskFetch("/api/autotask/execute", {
          method: "POST",
          signal: AbortSignal.timeout(85_000),
          headers: getAuthHeaders(),
          body: JSON.stringify({
            taskId: queuedTask.id,
            engine: "nvidia",
            apiKey: apiKey || undefined, // Server seamlessly uses .env default if not entered in UI
            model,
            prompt: queuedTask.prompt,
            customSearchQuery: queuedTask.googleCalendarEventId ? queuedTask.title : undefined,
            searchEnabled: true,
          }),
        });

        const data = await res.json().catch(() => null);

        if (res.status === 202 && data?.pending) {
          isRunnerExecuting = false;
          return;
        }

        if (res.ok && data && data.ok) {
          result = {
            summary: data.summary,
            sources: data.sources || [],
            completedAt: data.completedAt || Date.now(),
            model: data.runner === "fallback" ? "" : data.model || model,
            engine: data.engine || "nvidia",
            runner: data.runner,
          };
          if (data.model && data.model !== model) {
            setNvidiaModel(data.model);
          }
        } else {
          executionError = (data && data.error) || `Execution failed (HTTP ${res.status})`;
        }
      } catch (serverErr) {
        executionError = serverErr instanceof Error ? serverErr.message : String(serverErr);
      }

      if (!active || getSessionToken() !== token) {
        isRunnerExecuting = false;
        return;
      }
      tasks = getTasks();
      const target = tasks.find((t) => t.id === queuedTask.id);

      if (target) {
        // If another device already delivered a result while we were running, keep existing ready state
        if ((target.status === "ready" || target.status === "delivered") && target.result) {
          isRunnerExecuting = false;
          return;
        }

        if (result) {
          const isLateOrDue = Date.now() >= target.targetTime;
          target.status = isLateOrDue ? "delivered" : "ready";
          target.engine = "nvidia";
          if (wasOpenCode) target.model = model;
          target.readyAt = Date.now();
          if (isLateOrDue) {
            target.deliveredAt = Date.now();
          }
          target.updatedAt = Date.now();
          target.result = result;
          target.error = undefined;
          target.retryCount = 0;
          target.nextRetryAt = undefined;

          if (isLateOrDue) {
            playDeliveryChime();
            if (!target.notifiedDelivered) {
              void sendTaskNotification(target, "delivered");
              target.notifiedDelivered = true;
            }
            if (target.recurrence === "daily") {
              let nextTarget = target.targetTime + 24 * 60 * 60 * 1000;
              while (nextTarget <= Date.now()) {
                nextTarget += 24 * 60 * 60 * 1000;
              }
              const dailyNext: AutoTask = {
                id: "task_" + Math.random().toString(36).slice(2, 10),
                userId: target.userId,
                title: target.title,
                prompt: target.prompt,
                targetTime: nextTarget,
                recurrence: "daily",
                seriesId: target.seriesId,
                engine: target.engine,
                model: target.model,
                status: "queued",
                createdAt: Date.now(),
                updatedAt: Date.now(),
              };
              tasks.push(dailyNext);
              void pushTaskToServer(dailyNext);
              void scheduleDeliveryNotification(dailyNext);
            }
          } else if (!target.notifiedReady) {
            void sendTaskNotification(target, "completed");
            target.notifiedReady = true;
          }
        } else {
          // Auto-restart on failure with backoff (e.g. offline / internet down)
          const retries = (target.retryCount || 0) + 1;
          target.retryCount = retries;
          target.updatedAt = Date.now();
          const backoffMs = Math.min(30000, 3000 * Math.pow(1.5, Math.min(retries - 1, 4)));
          target.nextRetryAt = Date.now() + backoffMs;
          target.error = `${executionError || "Network offline. AutoTask will research once internet is available."} (Auto-retry #${retries})`;
          target.status = "failed";
        }
        hasChanges = true;
        void pushTaskToServer(target);
      }

      isRunnerExecuting = false;
    }

    if (hasChanges) {
      saveTasks(tasks);
      onUpdate([...tasks]);
    }
  };

  const intervalId = setInterval(tick, 3000);

  // Do an initial server sync immediately on startup
  void syncTasksWithServer().then((synced) => {
    if (synced.length > 0) {
      onUpdate([...synced]);
    }
    void tick();
  });

  return () => {
    active = false;
    clearInterval(intervalId);
  };
}
