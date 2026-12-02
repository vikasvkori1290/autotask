import { MongoServerError, type Db, type Document } from "mongodb";

const text = { bsonType: "string" };
const number = { bsonType: ["int", "long", "double", "decimal"] };
const boolean = { bsonType: "bool" };
const engine = { enum: ["nvidia", "opencode"] };
const source = {
  bsonType: "object",
  required: ["title", "url", "snippet"],
  properties: { title: text, url: text, snippet: text },
};

const schemas: Record<string, { required: string[]; properties: Document }> = {
  users: {
    required: ["id", "name", "email", "passwordHash", "salt", "createdAt"],
    properties: { id: text, name: text, email: text, passwordHash: text, salt: text, createdAt: number },
  },
  sessions: {
    required: ["token", "userId", "email", "createdAt", "expiresAt"],
    properties: { token: text, userId: text, email: text, createdAt: number, expiresAt: number, deleteAt: { bsonType: "date" } },
  },
  tasks: {
    required: ["id", "userId", "title", "prompt", "targetTime", "recurrence", "status", "createdAt", "updatedAt"],
    properties: {
      id: text, userId: text, title: text, prompt: text, targetTime: number, createdAt: number, updatedAt: number,
      seriesId: text,
      recurrence: { enum: ["once", "daily"] },
      status: { enum: ["queued", "researching", "ready", "delivered", "failed"] },
      engine, model: text, error: text, readyAt: number, deliveredAt: number, googleCalendarEventId: text, googleCalendarRemovedAt: number,
      notifiedReady: boolean, notifiedDelivered: boolean, retryCount: number, nextRetryAt: number,
      result: {
        bsonType: "object",
        required: ["summary", "sources", "completedAt"],
        properties: {
          summary: text, sources: { bsonType: "array", items: source }, completedAt: number,
          model: text, engine, runner: { enum: ["api", "cli", "fallback"] },
        },
      },
    },
  },
  autotask_task_deletions: {
    required: ["_id", "from"],
    properties: { _id: text, from: number },
  },
  user_settings: {
    required: ["userId", "updatedAt"],
    properties: {
      userId: text, updatedAt: number, nvidiaApiKey: text, nvidiaModel: text,
    },
  },
  google_calendar_credentials: {
    required: ["_id", "credential"],
    properties: { _id: text, credential: text },
  },
  global_config: {
    required: ["key", "value", "updatedAt"],
    properties: { key: text, value: text, updatedAt: number },
  },
};

export async function initializeAutotaskSchema(db: Db): Promise<void> {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name));
  for (const [name, schema] of Object.entries(schemas)) {
    const options = {
      validator: { $jsonSchema: { bsonType: "object", ...schema } },
      validationLevel: "moderate" as const,
      validationAction: "error" as const,
    };
    if (!existing.has(name)) {
      try {
        await db.createCollection(name, options);
        continue;
      } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 48) throw error;
      }
    }
    await db.command({ collMod: name, ...options });
  }

  await Promise.all([
    db.collection("users").createIndex({ email: 1 }, { unique: true }),
    db.collection("users").createIndex({ id: 1 }, { unique: true }),
    db.collection("sessions").createIndex({ token: 1 }, { unique: true }),
    db.collection("sessions").createIndex({ deleteAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("tasks").createIndex({ id: 1 }, { unique: true }),
    db.collection("tasks").createIndex({ userId: 1 }),
    db.collection("tasks").createIndex({ status: 1, targetTime: 1 }),
    db.collection("user_settings").createIndex({ userId: 1 }, { unique: true }),
    db.collection("global_config").createIndex({ key: 1 }, { unique: true }),
  ]);
}
