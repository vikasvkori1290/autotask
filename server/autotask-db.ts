import { MongoClient, MongoServerError, type Db } from "mongodb";
import { initializeAutotaskSchema } from "./autotask-schema.ts";
import { dailySeriesKey } from "../shared/autotask-series.ts";
import { createHash, scryptSync, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const envPath = resolve(process.cwd(), ".env");
if (!process.env.AUTOTASK_DATA_DIR && existsSync(envPath)) process.loadEnvFile(envPath);

export interface DbUser {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  salt: string;
  createdAt: number;
}

export interface DbSession {
  token: string;
  userId: string;
  email: string;
  createdAt: number;
  expiresAt: number;
}

export interface DbTaskSource {
  title: string;
  url: string;
  snippet: string;
}

export interface DbTaskResult {
  summary: string;
  sources: DbTaskSource[];
  completedAt: number;
  model: string;
  engine?: "nvidia" | "opencode";
  runner?: "cli" | "api" | "fallback";
}

export interface DbTask {
  id: string;
  userId: string;
  title: string;
  prompt: string;
  targetTime: number;
  recurrence: "once" | "daily";
  seriesId?: string;
  engine?: "nvidia" | "opencode";
  model?: string;
  status: "queued" | "researching" | "ready" | "delivered" | "failed";
  createdAt: number;
  updatedAt: number;
  readyAt?: number;
  deliveredAt?: number;
  result?: DbTaskResult;
  error?: string;
  notifiedReady?: boolean;
  notifiedDelivered?: boolean;
  retryCount?: number;
  nextRetryAt?: number;
  googleCalendarEventId?: string;
  googleCalendarRemovedAt?: number;
}

export interface DbUserSettings {
  userId: string;
  nvidiaApiKey?: string;
  nvidiaModel?: string;
  updatedAt: number;
}


const RESEARCH_LEASE_MS = 90_000;
const RETRY_CONNECTION_MS = 15_000;

type TaskDeletion = { _id: string; from: number };

function deletionKey(userId: string, kind: "task" | "series", value: string): string {
  return createHash("sha256").update(JSON.stringify([userId, kind, value])).digest("hex");
}

class AutotaskDatabase {
  private db: Db | null = null;
  private connectPromise: Promise<boolean> | null = null;
  private lastError: string | null = null;
  private retryConnectionAt = 0;

  public async connect(): Promise<boolean> {
    if (this.db) return true;
    if (this.connectPromise) return this.connectPromise;
    const uri = process.env.MONGODB_URI?.trim();
    if (!uri) {
      this.lastError = "MONGODB_URI is not configured.";
      return false;
    }
    if (Date.now() < this.retryConnectionAt) return false;

    this.connectPromise = this.open(uri).finally(() => { this.connectPromise = null; });
    return this.connectPromise;
  }

  private async open(uri: string): Promise<boolean> {
    let client: MongoClient | undefined;
    let connecting = true;
    try {
      client = new MongoClient(uri, {
        serverSelectionTimeoutMS: 6_000,
        connectTimeoutMS: 6_000,
        ignoreUndefined: true,
      });
      await client.connect();
      connecting = false;
      const namesDatabase = /^mongodb(?:\+srv)?:\/\/[^/?]+\/[^?]+/i.test(uri);
      const db = namesDatabase ? client.db() : client.db("autotask");
      await initializeAutotaskSchema(db);
      this.db = db;
      this.lastError = null;
      return true;
    } catch (error) {
      await client?.close().catch(() => {});
      this.retryConnectionAt = Date.now() + RETRY_CONNECTION_MS;
      const failure = error instanceof Error ? error.message : "";
      this.lastError = !connecting
        ? "MongoDB schema setup failed. Check collection permissions and existing indexes."
        : /querySrv|ENOTFOUND|EAI_AGAIN/i.test(failure)
          ? "MongoDB DNS lookup failed. Check the hostname in MONGODB_URI and the server's DNS."
          : "MongoDB connection failed. Check MONGODB_URI and server network access.";
      console.warn("[AutoTask DB]", this.lastError);
      return false;
    }
  }

  public getStatus() {
    return {
      connected: Boolean(this.db),
      mode: "mongodb" as const,
      lastError: this.lastError ?? undefined,
    };
  }

  private async database(): Promise<Db> {
    if (!await this.connect() || !this.db) {
      throw new Error(this.lastError ?? "MongoDB is unavailable.");
    }
    return this.db;
  }

  public hashPassword(password: string, existingSalt?: string): { hash: string; salt: string } {
    const salt = existingSalt || randomBytes(16).toString("hex");
    return { hash: scryptSync(password, salt, 32).toString("hex"), salt };
  }

  public verifyPassword(password: string, hash: string, salt: string): boolean {
    const expected = Buffer.from(hash, "hex");
    return expected.length === 32 && timingSafeEqual(scryptSync(password, salt, 32), expected);
  }

  public async findUserByEmail(email: string): Promise<DbUser | null> {
    const db = await this.database();
    const normalized = email.trim().toLowerCase();
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return db.collection<DbUser>("users").findOne({ email: { $regex: new RegExp(`^${escaped}$`, "i") } });
  }

  public async createUser(name: string, email: string, passwordHash: string, salt: string): Promise<DbUser> {
    const db = await this.database();
    const user: DbUser = {
      id: "usr_" + randomBytes(6).toString("hex"), name: name.trim(), email: email.trim().toLowerCase(),
      passwordHash, salt, createdAt: Date.now(),
    };
    await db.collection<DbUser>("users").insertOne(user);
    return user;
  }

  public async createSession(userId: string, email: string): Promise<string> {
    const db = await this.database();
    const token = randomBytes(32).toString("hex");
    const createdAt = Date.now();
    const expiresAt = createdAt + 30 * 24 * 60 * 60 * 1_000;
    await db.collection<DbSession & { deleteAt: Date }>("sessions").insertOne({
      token, userId, email: email.trim().toLowerCase(), createdAt, expiresAt, deleteAt: new Date(expiresAt),
    });
    return token;
  }

  public async validateSession(token: string): Promise<DbUser | null> {
    if (!token) return null;
    const db = await this.database();
    const session = await db.collection<DbSession>("sessions").findOne({ token, expiresAt: { $gt: Date.now() } });
    return session ? db.collection<DbUser>("users").findOne({ id: session.userId }) : null;
  }

  public async deleteSession(token: string): Promise<void> {
    const db = await this.database();
    await db.collection<DbSession>("sessions").deleteOne({ token });
  }

  public async getTasksByUser(userId: string, includeRemoved = false): Promise<DbTask[]> {
    const db = await this.database();
    const tasks = await db.collection<DbTask>("tasks").find({ userId, ...(includeRemoved ? {} : { googleCalendarRemovedAt: { $exists: false } }) }, { projection: { _id: 0 } }).toArray();
    return this.withoutDeletedTasks(tasks);
  }

  private async withoutDeletedTasks(tasks: DbTask[]): Promise<DbTask[]> {
    if (tasks.length === 0) return tasks;
    const db = await this.database();
    const entries = tasks.map((task) => {
      const series = dailySeriesKey(task);
      return { task, idKey: deletionKey(task.userId, "task", task.id),
        seriesKey: series ? deletionKey(task.userId, "series", series) : undefined };
    });
    const keys = [...new Set(entries.flatMap(({ idKey, seriesKey }) => seriesKey ? [idKey, seriesKey] : [idKey]))];
    const markers = await db.collection<TaskDeletion>("autotask_task_deletions").find({ _id: { $in: keys } }).toArray();
    const cutoffs = new Map(markers.map(({ _id, from }) => [_id, from]));
    return entries.filter(({ task, idKey, seriesKey }) =>
      !cutoffs.has(idKey) && (!seriesKey || !cutoffs.has(seriesKey) ||
        (task.status === "delivered" && task.targetTime < cutoffs.get(seriesKey)!))
    ).map(({ task }) => task);
  }

  public async isTaskDeleted(id: string, userId: string): Promise<boolean> {
    const db = await this.database();
    if (await db.collection<TaskDeletion>("autotask_task_deletions").findOne({ _id: deletionKey(userId, "task", id) })) return true;
    const existing = await this.getTaskById(id, userId);
    return existing !== null && (await this.withoutDeletedTasks([existing])).length === 0;
  }

  public async getTaskById(id: string, userId: string): Promise<DbTask | null> {
    const db = await this.database();
    return db.collection<DbTask>("tasks").findOne({ id, userId }, { projection: { _id: 0 } });
  }

  public async getPendingTasks(leadTimeMs = 30 * 60 * 1_000): Promise<DbTask[]> {
    const db = await this.database();
    const now = Date.now();
    const targetTime = { $lte: now + leadTimeMs };
    const tasks = await db.collection<DbTask>("tasks").find({
      googleCalendarRemovedAt: { $exists: false },
      $or: [
        {
          status: { $in: ["queued", "failed"] }, targetTime,
          $or: [{ nextRetryAt: { $exists: false } }, { nextRetryAt: { $lte: now } }],
        },
        { status: "researching", updatedAt: { $lte: now - RESEARCH_LEASE_MS }, targetTime },
        { status: "ready", targetTime: { $lte: now } },
      ],
    }, { projection: { _id: 0 } }).sort({ targetTime: 1 }).toArray();
    return this.withoutDeletedTasks(tasks);
  }

  public async upsertTask(task: DbTask): Promise<DbTask | null> {
    if ((await this.withoutDeletedTasks([task])).length === 0) return null;
    const db = await this.database();
    const { _id, googleCalendarRemovedAt: _googleCalendarRemovedAt, ...fields } = task as DbTask & { _id?: unknown };
    task.updatedAt = Date.now();
    const set = Object.fromEntries(Object.entries({ ...fields, updatedAt: task.updatedAt }).filter(([, value]) => value !== undefined));
    const unset = Object.fromEntries(Object.entries(fields).filter(([, value]) => value === undefined).map(([key]) => [key, "" as const]));
    await db.collection<DbTask>("tasks").updateOne(
      { id: task.id, userId: task.userId },
      { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      { upsert: true },
    );
    if ((await this.withoutDeletedTasks([task])).length === 0) {
      await db.collection<DbTask>("tasks").deleteOne({ id: task.id, userId: task.userId });
      return null;
    }
    return task;
  }

  public async insertCalendarBriefings(tasks: DbTask[]): Promise<number> {
    const active = await this.withoutDeletedTasks(tasks);
    if (!active.length) return 0;
    const db = await this.database();
    const result = await db.collection<DbTask>("tasks").bulkWrite(active.map((task) => ({
      updateOne: {
        filter: { id: task.id },
        update: { $setOnInsert: task },
        upsert: true,
      },
    })), { ordered: false });
    return result.upsertedCount;
  }

  public async getUpcomingCalendarBriefings(userId: string, now: number): Promise<DbTask[]> {
    const db = await this.database();
    const lead = 30 * 60_000;
    return db.collection<DbTask>("tasks").find({
      userId, googleCalendarEventId: { $type: "string" },
      googleCalendarRemovedAt: { $exists: false },
      targetTime: { $gt: now - lead, $lte: now + 30 * 86_400_000 - lead },
    }, { projection: { _id: 0 } }).toArray();
  }

  public async hideCalendarBriefings(userId: string, eventIds: string[], now: number): Promise<number> {
    if (!eventIds.length) return 0;
    const db = await this.database();
    const result = await db.collection<DbTask>("tasks").updateMany({
      userId, googleCalendarEventId: { $in: eventIds }, googleCalendarRemovedAt: { $exists: false },
    }, { $set: { googleCalendarRemovedAt: now } });
    return result.modifiedCount;
  }

  public async claimTaskForExecution(id: string, userId: string): Promise<{ claimed: boolean; task: DbTask | null }> {
    const db = await this.database();
    if (await this.isTaskDeleted(id, userId)) return { claimed: false, task: null };
    const tasks = db.collection<DbTask>("tasks");
    const now = Date.now();
    const claimed = await tasks.findOneAndUpdate({
      id, userId, googleCalendarRemovedAt: { $exists: false },
      $or: [
        { status: { $in: ["queued", "failed"] } },
        { status: "researching", updatedAt: { $lte: now - RESEARCH_LEASE_MS } },
      ],
    }, { $set: { status: "researching", updatedAt: now } }, { returnDocument: "after", projection: { _id: 0 } });
    if (claimed) return (await this.withoutDeletedTasks([claimed])).length
      ? { claimed: true, task: claimed } : { claimed: false, task: null };
    const existing = await tasks.findOne({ id }, { projection: { _id: 0 } });
    return { claimed: false, task: existing?.userId === userId ? existing : null };
  }

  public async deleteTaskById(id: string, userId: string): Promise<boolean> {
    const db = await this.database();
    const tasks = db.collection<DbTask>("tasks");
    const deleted = db.collection<TaskDeletion>("autotask_task_deletions");
    const task = await this.getTaskById(id, userId);
    const series = task && dailySeriesKey(task);
    const cutoff = Math.min(Date.now(), task?.targetTime ?? Infinity);
    if (series) {
      await deleted.updateOne({ _id: deletionKey(userId, "series", series) },
        { $min: { from: cutoff } }, { upsert: true });
    }
    const candidates = series ? await tasks.find({ userId, recurrence: "daily", $or: [{ targetTime: { $gte: cutoff } }, { status: { $ne: "delivered" } }] }).toArray() : [];
    const ids = [id, ...candidates.filter((candidate) => dailySeriesKey(candidate) === series).map((candidate) => candidate.id)];
    await deleted.bulkWrite([...new Set(ids)].map((taskId) => ({
      updateOne: { filter: { _id: deletionKey(userId, "task", taskId) }, update: { $setOnInsert: { from: 0 } }, upsert: true },
    })));
    const result = await tasks.deleteMany({ userId, id: { $in: ids } });
    return result.deletedCount > 0;
  }

  public async getUserSettings(userId: string): Promise<DbUserSettings | null> {
    const db = await this.database();
    return db.collection<DbUserSettings>("user_settings").findOne({ userId }, { projection: { _id: 0, userId: 1, updatedAt: 1, nvidiaApiKey: 1, nvidiaModel: 1 } });
  }

  public async saveUserSettings(userId: string, partial: Partial<DbUserSettings>): Promise<DbUserSettings> {
    const db = await this.database();
    const settings = db.collection<DbUserSettings>("user_settings");
    const update = { $set: { ...partial, userId, updatedAt: Date.now() } };
    try {
      const saved = await settings.findOneAndUpdate({ userId }, update, { upsert: true, returnDocument: "after", projection: { _id: 0, userId: 1, updatedAt: 1, nvidiaApiKey: 1, nvidiaModel: 1 } });
      if (saved) return saved;
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
      const saved = await settings.findOneAndUpdate({ userId }, update, { returnDocument: "after", projection: { _id: 0, userId: 1, updatedAt: 1, nvidiaApiKey: 1, nvidiaModel: 1 } });
      if (saved) return saved;
    }
    throw new Error("MongoDB did not return the saved settings.");
  }

  public async getGoogleCalendarCredential(userId: string): Promise<string | undefined> {
    const db = await this.database();
    const record = await db.collection<{ _id: string; credential: string }>("google_calendar_credentials").findOne({ _id: userId });
    return record?.credential;
  }

  public async setGoogleCalendarCredential(userId: string, credential?: string): Promise<void> {
    const db = await this.database();
    const collection = db.collection<{ _id: string; credential: string }>("google_calendar_credentials");
    if (credential) await collection.updateOne({ _id: userId }, { $set: { credential } }, { upsert: true });
    else await collection.deleteOne({ _id: userId });
  }

  public async getGlobalConfig(key: string): Promise<string> {
    const db = await this.database();
    const record = await db.collection<{ key: string; value: string }>("global_config").findOne({ key });
    return record?.value ?? "";
  }
}

export const dbService = new AutotaskDatabase();
