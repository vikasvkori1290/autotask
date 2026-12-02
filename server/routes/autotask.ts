import { handleGoogleCalendar } from "../google-calendar.ts";
import { PASS, type RouteHandler } from "./types.ts";
import { dbService, type DbTask, type DbTaskResult } from "../autotask-db.ts";

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

async function searchDuckDuckGo(query: string, maxResults: number): Promise<SearchResult[]> {
  try {
    const res = await fetch("https://html.duckduckgo.com/html/", {
      method: "POST",
      signal: AbortSignal.timeout(8_000),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      body: new URLSearchParams({ q: query.trim() }),
    });

    if (!res.ok) {
      return [];
    }

    const html = await res.text();
    const results: SearchResult[] = [];

    const snippetRegex = /<a[^>]+class=["']result__snippet["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/g;
    let match: RegExpExecArray | null;

    while ((match = snippetRegex.exec(html)) !== null && results.length < maxResults) {
      let rawUrl = match[1] ?? "";
      const rawSnippet = match[2] ?? "";

      if (rawUrl.includes("uddg=")) {
        try {
          const urlParams = new URL(rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl).searchParams;
          rawUrl = urlParams.get("uddg") || rawUrl;
        } catch {
          // ignore URL parse errors
        }
      }

      const cleanSnippet = rawSnippet
        .replace(/<[^>]+>/g, "")
        .replace(/&#x27;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/\s+/g, " ")
        .trim();

      let title = "";
      try {
        const u = new URL(rawUrl);
        title = u.hostname.replace(/^www\./, "");
      } catch {
        title = "Web Source";
      }

      if (cleanSnippet && rawUrl.startsWith("http")) {
        results.push({
          title,
          url: rawUrl,
          snippet: cleanSnippet,
        });
      }
    }

    return results;
  } catch (err) {
    console.error("[Autotask] Web search error:", err);
    return [];
  }
}

function readRssText(item: string, tag: "title" | "link" | "description" | "pubDate"): string {
  const text = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i").exec(item)?.[1] ?? "";
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function searchNewsFeed(url: string | URL, maxResults: number): Promise<SearchResult[]> {
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/rss+xml, application/xml, text/xml" },
      signal: AbortSignal.timeout(7_000),
    });
    if (!response.ok) return [];

    const results: SearchResult[] = [];
    const seen = new Set<string>();
    const xml = await response.text();
    for (const [item] of xml.matchAll(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi)) {
      const title = readRssText(item, "title");
      const link = readRssText(item, "link");
      if (!title || !URL.canParse(link) || !/^https?:\/\//i.test(link) || seen.has(link)) continue;
      const description = readRssText(item, "description").slice(0, 500);
      const published = readRssText(item, "pubDate");
      seen.add(link);
      results.push({ title, url: link, snippet: [published, description || title].filter(Boolean).join(" — ") });
      if (results.length >= maxResults) break;
    }
    return results;
  } catch (error) {
    console.warn("[Autotask] News feed unavailable:", error instanceof Error ? error.message : String(error));
    return [];
  }
}

async function performWebSearch(prompt: string, maxResults = 6): Promise<SearchResult[]> {
  const query = prompt.trim()
    .replace(/^(?:please\s+)?(?:go through|search|browse|check)\s+(?:the\s+)?(?:internet|web|online)\s+(?:and\s+)?/i, "")
    .replace(/^(?:please\s+)?(?:tell me|give me|find me|show me)\s+/i, "")
    .replace(/^(?:the\s+)?(?:latest\s+)?(?:updates?|news)\s+(?:on|about|for)\s+/i, "")
    .trim() || prompt.trim();
  const explicitNews = /\b(?:news|updates?|headlines)\b/i.test(prompt);
  const newsUrl = new URL("https://news.google.com/rss/search");
  newsUrl.search = new URLSearchParams({
    q: query + (explicitNews ? " when:14d" : ""), hl: "en-US", gl: "US", ceid: "US:en",
  }).toString();

  if (explicitNews) {
    const news = await searchNewsFeed(newsUrl, maxResults);
    if (news.length) return news;
    if (/^nvidia[.?!]*$/i.test(query)) {
      const newsroom = await searchNewsFeed("https://nvidianews.nvidia.com/releases.xml", maxResults);
      if (newsroom.length) return newsroom;
    }
  }

  const web = await searchDuckDuckGo(query, maxResults);
  return web.length || explicitNews ? web : searchNewsFeed(newsUrl, maxResults);
}

async function getJsonBody(req: any, readBodyFn: any): Promise<any> {
  try {
    const raw = await readBodyFn(req);
    if (typeof raw === "string") {
      return raw ? JSON.parse(raw) : {};
    }
    return raw || {};
  } catch {
    return {};
  }
}

// Server-level in-flight execution registry to guarantee exactly ONE model call per task
const inFlightExecutions = new Map<string, Promise<any>>();
const NO_RESEARCH_RESULTS = "The AI provider returned no briefing and web search returned no sources. AutoTask will retry.";

export function createAutotaskRoutes(): RouteHandler {
  return async (context) => {
    const { req, res, path, method, json, readBody } = context;
    if (path === "/api/autotask/db-status") {
      const connected = await dbService.connect();
      return json(res, connected ? 200 : 503, { ok: connected, ...dbService.getStatus() });
    }
    const needsDatabase = ["/auth/", "/tasks", "/settings", "/execute", "/worker", "/google-calendar/"]
      .some((route) => path.startsWith("/api/autotask" + route)) || path === "/api/worker";
    if (needsDatabase && !await dbService.connect()) {
      return json(res, 503, { ok: false, error: dbService.getStatus().lastError ?? "MongoDB is unavailable." });
    }
    if (path.startsWith("/api/autotask/google-calendar/")) return handleGoogleCalendar(context);
    // Helper: Authenticate user from Bearer token
    const authenticateUser = async () => {
      let token = "";
      if (req.headers.authorization) {
        token = req.headers.authorization.replace(/^Bearer\s+/i, "").trim();
      }
      if (!token) return null;
      return dbService.validateSession(token);
    };

    // 1. Auth: Sign Up (check existence, hash password, insert to MongoDB)
    if (path === "/api/autotask/auth/signup" && method === "POST") {
      try {
        const body = await getJsonBody(req, readBody);
        const name = String(body.name || "").trim();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");

        if (!name) return json(res, 400, { ok: false, error: "Name is required." });
        if (!email || !email.includes("@")) return json(res, 400, { ok: false, error: "A valid email is required." });
        if (!password || password.length < 4) return json(res, 400, { ok: false, error: "Password must be at least 4 characters." });

        const existing = await dbService.findUserByEmail(email);
        if (existing) {
          return json(res, 400, {
            ok: false,
            code: "USER_EXISTS",
            error: "An account with this email already exists. Please sign in instead.",
          });
        }

        const { hash, salt } = dbService.hashPassword(password);
        const user = await dbService.createUser(name, email, hash, salt);
        const token = await dbService.createSession(user.id, user.email);

        return json(res, 200, {
          ok: true,
          user: { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt },
          token,
        });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // 2. Auth: Sign In (check existence, verify password, issue session)
    if (path === "/api/autotask/auth/signin" && method === "POST") {
      try {
        const body = await getJsonBody(req, readBody);
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");

        if (!email || !password) return json(res, 400, { ok: false, error: "Email and password are required." });

        const user = await dbService.findUserByEmail(email);
        if (!user) {
          return json(res, 404, {
            ok: false,
            code: "USER_NOT_FOUND",
            error: "No account found with this email. Please sign up first.",
          });
        }

        const valid = dbService.verifyPassword(password, user.passwordHash, user.salt);
        if (!valid) {
          return json(res, 401, {
            ok: false,
            code: "INVALID_PASSWORD",
            error: "Incorrect password. Please try again.",
          });
        }

        const token = await dbService.createSession(user.id, user.email);
        const settings = await dbService.getUserSettings(user.id);
        return json(res, 200, {
          ok: true,
          user: { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt },
          token,
          settings: settings || {},
        });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // 3. Auth: Session Validation
    if (path === "/api/autotask/auth/session") {
      try {
        let token = "";
        if (method === "POST") {
          const body = await getJsonBody(req, readBody);
          token = String(body.token || "").trim();
        }
        if (!token && req.headers.authorization) {
          token = req.headers.authorization.replace(/^Bearer\s+/i, "").trim();
        }
        if (!token) return json(res, 401, { ok: false, error: "No token provided." });

        const user = await dbService.validateSession(token);
        if (!user) return json(res, 401, { ok: false, error: "Session invalid or expired." });

        const settings = await dbService.getUserSettings(user.id);
        return json(res, 200, {
          ok: true,
          user: { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt },
          settings: settings || {},
        });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // 4. Auth: Sign Out
    if (path === "/api/autotask/auth/signout" && method === "POST") {
      try {
        const body = await getJsonBody(req, readBody);
        const token = String(body.token || "").trim();
        if (token) await dbService.deleteSession(token);
        return json(res, 200, { ok: true });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // =============================================
    // USER SETTINGS & API KEY PERSISTENCE (MONGODB)
    // =============================================

    // GET /api/autotask/settings — Fetch user configuration & API keys
    if (path === "/api/autotask/settings" && method === "GET") {
      try {
        const user = await authenticateUser();
        if (!user) return json(res, 401, { ok: false, error: "Authentication required." });

        const settings = await dbService.getUserSettings(user.id);
        return json(res, 200, { ok: true, settings: settings || {} });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // POST /api/autotask/settings — Update user configuration & API keys in MongoDB
    if (path === "/api/autotask/settings" && method === "POST") {
      try {
        const user = await authenticateUser();
        if (!user) return json(res, 401, { ok: false, error: "Authentication required." });

        const body = await getJsonBody(req, readBody);
        const saved = await dbService.saveUserSettings(user.id, {
          nvidiaApiKey: body.nvidiaApiKey !== undefined ? String(body.nvidiaApiKey).trim() : undefined,
          nvidiaModel: body.nvidiaModel !== undefined ? String(body.nvidiaModel).trim() : undefined,
        });

        return json(res, 200, { ok: true, settings: saved });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // =============================================
    // TASK SYNC API — Cross-device task management
    // =============================================

    // 5a. GET /api/autotask/tasks — Fetch all tasks for authenticated user
    if (path === "/api/autotask/tasks" && method === "GET") {
      try {
        const user = await authenticateUser();
        if (!user) return json(res, 401, { ok: false, error: "Authentication required." });

        const tasks = await dbService.getTasksByUser(user.id);
        return json(res, 200, { ok: true, tasks });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // Helper: Determine whether incoming client task state should supersede existing server task
    const shouldUpdateTaskState = (existing: any, incoming: any): boolean => {
      if (!existing) return true;

      const isCompleted = existing.status === "ready" || existing.status === "delivered";
      const isIncomingIncomplete = incoming.status === "queued" || incoming.status === "researching" || incoming.status === "failed";
      const isUserEdit = incoming.prompt !== existing.prompt || incoming.targetTime !== existing.targetTime;

      // Rule 1: A completed task (ready/delivered) CANNOT be downgraded to queued, researching, or failed
      // by a background sync unless the user explicitly modified the prompt or target time!
      if (isCompleted && existing.result && isIncomingIncomplete && !isUserEdit) {
        return false;
      }

      // Rule 2: If a task is already researching on server, don't revert to queued
      if (existing.status === "researching" && incoming.status === "queued" && !isUserEdit) {
        return false;
      }

      // Rule 3: Always retain existing result if incoming has none
      if (!incoming.result && existing.result && !isUserEdit) {
        incoming.result = existing.result;
        if (incoming.status === "queued" || incoming.status === "researching") {
          incoming.status = existing.status;
        }
      }

      return (incoming.updatedAt || 0) >= (existing.updatedAt || 0);
    };

    // 5b. POST /api/autotask/tasks — Create or upsert a single task
    if (path === "/api/autotask/tasks" && method === "POST") {
      try {
        const user = await authenticateUser();
        if (!user) return json(res, 401, { ok: false, error: "Authentication required." });

        const body = await getJsonBody(req, readBody);
        const task = body.task;
        if (typeof task?.id !== "string" || !task.id) {
          return json(res, 400, { ok: false, error: "Task with id is required." });
        }

        task.userId = user.id;

        // Check existing server task to prevent clobbering completed results
        const existing = await dbService.getTaskById(task.id, user.id);
        if (existing?.googleCalendarRemovedAt !== undefined) {
          return json(res, 410, { ok: false, error: "This Google Calendar event was removed." });
        }
        if (existing) {
          if (!shouldUpdateTaskState(existing, task)) {
            // Server task is ahead (e.g. already ready or delivered) — return authoritative server state
            return json(res, 200, { ok: true, task: existing });
          }
          if (!task.result && existing.result) {
            task.result = existing.result;
            task.status = existing.status;
          }
        }

        task.updatedAt = task.updatedAt || Date.now();
        const saved = await dbService.upsertTask(task);
        if (!saved) return json(res, 410, { ok: false, error: "This task was deleted." });
        return json(res, 200, { ok: true, task: saved });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // 5c. POST /api/autotask/tasks/sync — Bulk sync: merge client tasks with server
    if (path === "/api/autotask/tasks/sync" && method === "POST") {
      try {
        const user = await authenticateUser();
        if (!user) return json(res, 401, { ok: false, error: "Authentication required." });

        const body = await getJsonBody(req, readBody);
        const clientTasks: any[] = Array.isArray(body.tasks) ? body.tasks : [];
        const deletedIds: string[] = Array.isArray(body.deletedIds) ? body.deletedIds : [];

        // Get current server tasks
        const serverTasks = await dbService.getTasksByUser(user.id, true);
        const serverMap = new Map(serverTasks.map((t) => [t.id, t]));

        // Process deletions
        for (const delId of deletedIds) {
          if (typeof delId !== "string" || !delId) continue;
          if (serverMap.get(delId)?.googleCalendarRemovedAt !== undefined) continue;
          await dbService.deleteTaskById(delId, user.id);
          serverMap.delete(delId);
        }

        // Smart merge: protect completed results from being overwritten by lagging clients
        for (const clientTask of clientTasks) {
          if (typeof clientTask?.id !== "string" || !clientTask.id) continue;
          clientTask.userId = user.id;

          const serverTask = serverMap.get(clientTask.id);
          if (serverTask?.googleCalendarRemovedAt !== undefined) continue;
          if (!serverTask) {
            clientTask.updatedAt = clientTask.updatedAt || Date.now();
            await dbService.upsertTask(clientTask);
            serverMap.set(clientTask.id, clientTask);
          } else if (shouldUpdateTaskState(serverTask, clientTask)) {
            if (!clientTask.result && serverTask.result) {
              clientTask.result = serverTask.result;
            }
            clientTask.updatedAt = clientTask.updatedAt || Date.now();
            await dbService.upsertTask(clientTask);
            serverMap.set(clientTask.id, clientTask);
          }
        }

        // Return full authoritative merged task list
        const mergedTasks = await dbService.getTasksByUser(user.id);
        return json(res, 200, { ok: true, tasks: mergedTasks });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // 5d. DELETE /api/autotask/tasks/:id — Delete a specific task
    if (path.startsWith("/api/autotask/tasks/") && method === "DELETE") {
      try {
        const user = await authenticateUser();
        if (!user) return json(res, 401, { ok: false, error: "Authentication required." });

        const taskId = path.replace("/api/autotask/tasks/", "");
        if (!taskId || taskId === "sync") return json(res, 400, { ok: false, error: "Task ID required." });

        const deleted = await dbService.deleteTaskById(taskId, user.id);
        return json(res, 200, { ok: true, deleted });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // 6. Validate NVIDIA API Key
    if (path === "/api/autotask/validate-key" && method === "POST") {
      try {
        const body = await getJsonBody(req, readBody);
        const apiKey = String(body.apiKey || "").trim();

        if (!apiKey) {
          return json(res, 400, { ok: false, error: "API key is required" });
        }

        const model = String(body.model || "").trim();
        const signal = AbortSignal.timeout(12_000);
        const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
        const probe = model
          ? await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
              method: "POST",
              headers,
              signal,
              body: JSON.stringify({
                model, messages: [{ role: "user", content: "Reply with OK." }],
                max_tokens: 64,
              }),
            })
          : await fetch("https://integrate.api.nvidia.com/v1/models", { headers, signal });

        if (!probe.ok) {
          const status = probe.status;
          const error = status === 401 ? "NVIDIA rejected the API key (401). Check that it is correct and active."
            : status === 403 ? "NVIDIA denied access (403). Check the key permissions and model access."
            : (status === 404 || status === 410) && model ? `The selected NVIDIA model is unavailable (HTTP ${status}). Try a different model.`
            : status === 429 ? "NVIDIA rate limit or quota reached (429). Check your usage and try again."
            : `NVIDIA could not complete the connection test (HTTP ${status}).`;
          return json(res, status, { ok: false, error });
        }

        const data = await probe.json() as { data?: unknown[]; choices?: Array<{ message?: { content?: string } }> };
        if (model && !data.choices?.[0]?.message?.content?.trim()) {
          return json(res, 502, { ok: false, error: "NVIDIA accepted the request, but the selected model returned no text. Try a different model." });
        }
        return json(res, 200, { ok: true, ...(model ? { testedModel: model } : { count: data.data?.length ?? 0 }) });
      } catch (error) {
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        return json(res, timedOut ? 504 : 502, {
          ok: false,
          error: timedOut ? "NVIDIA did not respond in time. Try again." : "The AutoTask backend could not reach NVIDIA or received an invalid response.",
        });
      }
    }

    if (path === "/api/autotask/search" && method === "POST") {
      try {
        const body = await getJsonBody(req, readBody);
        const query = String(body.query || "").trim();

        if (!query) {
          return json(res, 400, { ok: false, error: "Search query is required" });
        }

        const results = await performWebSearch(query);
        return json(res, 200, { ok: true, query, results });
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // 4. Execute Autonomous Task using Web Search & AI Engine (NVIDIA NIM)
    // Server-enforced single-execution guarantee: exactly ONE model request per task
    if (path === "/api/autotask/execute" && method === "POST") {
      try {
        const body = await getJsonBody(req, readBody);
        const taskId = String(body.taskId || "").trim();
        const user = await authenticateUser();
        if (!user) {
          return json(res, 401, { ok: false, error: "Authentication required to execute tasks." });
        }

        const prompt = String(body.prompt || "").trim();
        if (!prompt) return json(res, 400, { ok: false, error: "Task prompt is required" });
        const executionKey = user.id + ":" + taskId;
        if (taskId && inFlightExecutions.has(executionKey)) {
          return json(res, 202, { ok: true, pending: true });
        }

        // 1. If this task is already completed in MongoDB or being researched by another device,
        // NEVER fire a duplicate parallel search or AI request!
        if (taskId) {
          if (await dbService.isTaskDeleted(taskId, user.id)) {
            return json(res, 410, { ok: false, error: "This task was deleted." });
          }
          const claim = await dbService.claimTaskForExecution(taskId, user.id);
          if (claim.task?.googleCalendarRemovedAt !== undefined) {
            return json(res, 410, { ok: false, error: "This Google Calendar event was removed." });
          }
          if (!claim.task) return json(res, 404, { ok: false, error: "This task is unavailable." });
          if (!claim.claimed) {
            // Task has already been completed in MongoDB — return immediately!
            if ((claim.task.status === "ready" || claim.task.status === "delivered") && claim.task.result) {
              return json(res, 200, {
                ok: true,
                cached: true,
                taskId,
                summary: claim.task.result.summary,
                sources: claim.task.result.sources || [],
                completedAt: claim.task.result.completedAt || Date.now(),
                model: claim.task.result.model,
                engine: claim.task.result.engine,
                runner: claim.task.result.runner,
              });
            }

          }
          if (!claim.claimed) return json(res, 202, { ok: true, pending: true });
        }

        const legacyEngine = body.engine === "opencode";
        const apiKey = legacyEngine ? "" : String(body.apiKey || "").trim();
        const model = legacyEngine ? "" : String(body.model || "").trim();
        const searchEnabled = body.searchEnabled !== false;


        // Core single-execution worker
        const executeTaskWork = async (): Promise<any> => {
          const providerDeadline = AbortSignal.timeout(72_000);
          let searchResults: SearchResult[] = [];
          let searchContext = "";

          if (searchEnabled) {
            const searchQuery = body.customSearchQuery || prompt;
            searchResults = await performWebSearch(searchQuery, 8);
            if (searchResults.length > 0) {
              searchContext = searchResults
                .map((r, i) => `[${i + 1}] ${r.title} (${r.url})\n${r.snippet}`)
                .join("\n\n");
            }
          }

          const dateStr = new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
          const engineName = "NVIDIA NIM Cloud";

          const systemMessage = `You are AutoTask AI, an elite autonomous research and task execution agent powered by ${engineName}.
Today's date is ${dateStr}.
The user scheduled this task to be fully researched, synthesized, and prepared ahead of time so they receive a comprehensive, high-signal, actionable briefing.

Formatting instructions:
- Provide a clean, well-structured report using Markdown with bold section headings.
- Include an Executive Summary, Key Findings/Developments, Deep Dive Details, and Key Takeaways.
- Cite relevant sources when available.
- Be concise, objective, and dense with valuable information.`;

          const userMessage = searchContext
            ? `TASK INSTRUCTIONS:\n${prompt}\n\nLATEST REAL-TIME WEB SEARCH DATA:\n${searchContext}\n\nPlease synthesize the information above into a complete, thorough, beautifully formatted briefing.`
            : `TASK INSTRUCTIONS:\n${prompt}\n\nPlease execute and provide a complete, beautifully formatted response for this scheduled task.`;

          let finalResult: any = null;

          // ============================================
          // B. NVIDIA NIM ENGINE EXECUTION (PRESERVED)
          // ============================================
          let effectiveApiKey = apiKey || process.env.NVIDIA_API_KEY || "";
          if (!effectiveApiKey && user) {
            const uSettings = await dbService.getUserSettings(user.id);
            if (uSettings?.nvidiaApiKey) effectiveApiKey = uSettings.nvidiaApiKey;
          }
          if (!effectiveApiKey) {
            effectiveApiKey = await dbService.getGlobalConfig("default_nvidia_api_key");
          }

          if (!effectiveApiKey) {
            // Gracefully synthesize real-time search intelligence without blocking user
            console.log("[Autotask] No NVIDIA API key in request/settings/.env. Using autonomous web synthesis.");
            if (!searchResults.length) throw new Error(NO_RESEARCH_RESULTS);
            const fallbackSummary = `### Executive Summary
AutoTask assembled this source digest because no NVIDIA NIM API key is configured.
Research scope: *"${prompt}"*

### Key Findings & Research Synthesis
${
searchResults.length > 0
  ? searchResults.map((r, i) => `**${i + 1}. ${r.title}**\n${r.snippet}`).join("\n\n")
  : "- No web sources were available for this briefing."
}

### Actionable Takeaways & Next Steps
- Real-time briefing finalized as of **${dateStr}**.
- To enable deep frontier reasoning with NVIDIA NIM, add your key to .env: \`NVIDIA_API_KEY=nvapi-...\`.

*Powered by AutoTask Autonomous Agent*`;

            finalResult = {
              ok: true,
              engine: "nvidia",
              runner: "fallback",
              summary: fallbackSummary,
              sources: searchResults,
              completedAt: Date.now(),
            };
          } else {
            // Query models active for this account
            let accountModels: string[] = [];
            try {
              const probe = await fetch("https://integrate.api.nvidia.com/v1/models", {
                signal: AbortSignal.any([providerDeadline, AbortSignal.timeout(30_000)]),
                headers: {
                  "Authorization": `Bearer ${effectiveApiKey}`,
                  "Accept": "application/json",
                },
              });
              if (probe.ok) {
                const probeData = (await probe.json()) as { data?: Array<{ id: string }> };
                if (Array.isArray(probeData?.data)) {
                  accountModels = probeData.data.map((m) => m.id);
                }
              }
            } catch {
              // ignore
            }

            const modelsToTry: string[] = [];
            if (model && (accountModels.length === 0 || accountModels.includes(model))) {
              modelsToTry.push(model);
            }

            if (accountModels.length > 0) {
              const ranked = [...accountModels].sort((a, b) => {
                const score = (id: string) => {
                  let s = 0;
                  const lower = id.toLowerCase();
                  if (lower.includes("instruct")) s += 10;
                  if (lower.includes("chat")) s += 8;
                  if (lower.includes("llama-3")) s += 6;
                  if (lower.includes("nemotron")) s += 5;
                  if (lower.includes("mistral")) s += 4;
                  if (lower.includes("qwen")) s += 3;
                  if (lower.includes("gemma")) s += 2;
                  return s;
                };
                return score(b) - score(a);
              });

              for (const m of ranked) {
                if (!modelsToTry.includes(m)) {
                  modelsToTry.push(m);
                }
              }
            }

            const defaults = [
              "nvidia/llama-3.1-nemotron-70b-instruct",
              "mistralai/mistral-large-2-instruct",
              "mistralai/mistral-7b-instruct-v0.3",
              "nvidia/nemotron-4-340b-instruct",
            ];
            for (const d of defaults) {
              if (!modelsToTry.includes(d)) {
                modelsToTry.push(d);
              }
            }

            let lastErrorText = "";
            let activeModelUsed = model || modelsToTry[0];
            let nvData: { choices?: Array<{ message?: { content?: string } }> } | null = null;

            for (const currentModel of modelsToTry) {
              if (providerDeadline.aborted) break;
              try {
                const nvResponse = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
                signal: AbortSignal.any([providerDeadline, AbortSignal.timeout(30_000)]),
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${effectiveApiKey}`,
                    "Accept": "application/json",
                  },
                  body: JSON.stringify({
                    model: currentModel,
                    messages: [
                      { role: "system", content: systemMessage },
                      { role: "user", content: userMessage },
                    ],
                    temperature: 0.3,
                    max_tokens: 3000,
                  }),
                });

                if (nvResponse.ok) {
                  nvData = (await nvResponse.json()) as { choices?: Array<{ message?: { content?: string } }> };
                  activeModelUsed = currentModel;
                  break;
                } else {
                  const errText = await nvResponse.text();
                  lastErrorText = `NVIDIA API error (${nvResponse.status}) for ${currentModel}: ${errText.slice(0, 260)}`;
                  if (nvResponse.status === 401) {
                    break;
                  }
                  continue;
                }
              } catch (fetchErr) {
                lastErrorText = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
              }
            }

            if (nvData && nvData.choices?.[0]?.message?.content) {
              finalResult = {
                ok: true,
                engine: "nvidia",
                runner: "api",
                model: activeModelUsed,
                summary: nvData.choices[0].message.content,
                sources: searchResults,
                completedAt: Date.now(),
              };
            } else {
              console.warn("[Autotask] NVIDIA NIM call did not succeed, generating real-time briefing:", lastErrorText);
              if (!searchResults.length) throw new Error(NO_RESEARCH_RESULTS);
              const fallbackSummary = `### Executive Summary\nAutoTask assembled this source digest because NVIDIA NIM did not return a briefing.\nResearch scope: *"${prompt}"*\n\n### Key Findings & Research Synthesis\n${
                searchResults.length > 0
                  ? searchResults.map((r, i) => `**${i + 1}. ${r.title}**\n${r.snippet}`).join("\n\n")
                  : "- No web sources were available for this briefing."
              }\n\n### Actionable Takeaways & Next Steps\n- Briefing finalized as of **${dateStr}**.\n- Status: Autonomous search completed successfully.\n\n*Powered by AutoTask Autonomous Agent*`;

              finalResult = {
                ok: true,
                engine: "nvidia",
                runner: "fallback",
                summary: fallbackSummary,
                sources: searchResults,
                completedAt: Date.now(),
              };
            }
          }

          // 4. SAVE DIRECTLY TO MONGODB IMMEDIATELY!
          // This guarantees that once the model responds, the data is safely persisted
          // in MongoDB for that user and task. Neither device will ever need to search again.
          if (taskId && user && finalResult?.ok) {
            try {
              const taskRecord = await dbService.getTaskById(taskId, user.id);
              if (!taskRecord) return { ok: false, error: "This task is unavailable." };

              const isLateOrDue = Date.now() >= taskRecord.targetTime;
              taskRecord.status = isLateOrDue ? "delivered" : "ready";
              taskRecord.readyAt = Date.now();
              if (isLateOrDue) {
                taskRecord.deliveredAt = Date.now();
              }
              taskRecord.updatedAt = Date.now();
              if (taskRecord.engine === "opencode") {
                taskRecord.engine = "nvidia";
                taskRecord.model = finalResult.model || model || undefined;
              }
              taskRecord.result = {
                summary: finalResult.summary,
                sources: finalResult.sources || [],
                completedAt: finalResult.completedAt || Date.now(),
                model: finalResult.model,
                engine: finalResult.engine,
                runner: finalResult.runner,
              };
              taskRecord.error = undefined;
              await dbService.upsertTask(taskRecord);
            } catch (dbSaveErr) {
              console.error("[Autotask] Failed to save completed result to MongoDB:", dbSaveErr);
            }
          }

          return finalResult;
        };

        // Manage single-flight execution
        if (taskId) {
          const taskExecutionPromise = executeTaskWork();
          inFlightExecutions.set(executionKey, taskExecutionPromise);
          try {
            const resultData = await taskExecutionPromise;
            if (await dbService.isTaskDeleted(taskId, user.id)) {
              return json(res, 410, { ok: false, error: "This task was deleted." });
            }
            return json(res, 200, resultData);
          } catch (error) {
            const task = await dbService.getTaskById(taskId, user.id);
            if (task?.status === "researching") await recordResearchFailure(task, error);
            throw error;
          } finally {
            inFlightExecutions.delete(executionKey);
          }
        } else {
          const resultData = await executeTaskWork();
          return json(res, 200, resultData);
        }
      } catch (err) {
        return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // 8. Autonomous Server Worker ping/cron endpoint
    if (path === "/api/autotask/worker" || path === "/api/worker") {
      const summary = await runServerTaskWorker();
      return json(res, 200, { ok: true, summary, time: new Date().toISOString() });
    }

    return PASS;
  };
}

let isServerWorkerRunning = false;

/**
 * Autonomous Server Worker:
 * Runs in the background (even if user never opens website or mobile app).
 * - Identifies tasks whose delivery time is 30 minutes away (or overdue)
 * - Autonomously conducts web research and AI synthesis
 * - Directly delivers tasks when scheduled delivery time arrives
 * - If internet is down or reconnects late, catches up and delivers late gracefully
 */
export async function runServerTaskWorker(): Promise<{ processed: number; delivered: number; researched: number }> {
  if (isServerWorkerRunning) {
    return { processed: 0, delivered: 0, researched: 0 };
  }
  isServerWorkerRunning = true;
  let delivered = 0;
  let researched = 0;

  try {
    if (!await dbService.connect()) return { processed: 0, delivered: 0, researched: 0 };
    const now = Date.now();
    const pendingTasks = await dbService.getPendingTasks(30 * 60 * 1000);

    for (const task of pendingTasks) {
      // 1. Deliver tasks that finished research and reached scheduled delivery time
      if (task.status === "ready" && now >= task.targetTime) {
        task.status = "delivered";
        task.deliveredAt = now;
        task.updatedAt = now;
        if (!await dbService.upsertTask(task)) continue;
        delivered++;

        // If daily recurrence, schedule tomorrow's iteration in MongoDB
        if (task.recurrence === "daily") {
          let nextTarget = task.targetTime + 24 * 60 * 60 * 1000;
          while (nextTarget <= now) {
            nextTarget += 24 * 60 * 60 * 1000;
          }
          const dailyNext: DbTask = {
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
          await dbService.upsertTask(dailyNext);
        }
        continue;
      }

      // 2. Perform autonomous background research 30 minutes before delivery time (or overdue)
      if (now >= task.targetTime - 30 * 60 * 1000) {
        if (task.nextRetryAt && task.nextRetryAt > now) {
          continue;
        }

        // Claim task atomically
        const claim = await dbService.claimTaskForExecution(task.id, task.userId);
        if (!claim.claimed) {
          continue;
        }

        try {
          const uSettings = await dbService.getUserSettings(task.userId);
          const legacyEngine = task.engine === "opencode";
          const activeApiKey = uSettings?.nvidiaApiKey || process.env.NVIDIA_API_KEY ||
            await dbService.getGlobalConfig("default_nvidia_api_key");
          const activeModel = (!legacyEngine && task.model) || uSettings?.nvidiaModel ||
            "nvidia/llama-3.1-nemotron-70b-instruct";

          // Web research
          const searchResults = await performWebSearch(task.googleCalendarEventId ? task.title : task.prompt, 8);
          const searchContext = searchResults
            .map((r, i) => `[${i + 1}] ${r.title} (${r.url})\n${r.snippet}`)
            .join("\n\n");

          const dateStr = new Date().toLocaleDateString("en-US", {
            weekday: "long",
            year: "numeric",
            month: "long",
            day: "numeric",
          });
          const engineName = "NVIDIA NIM Cloud";

          const systemMessage = `You are AutoTask AI, an elite autonomous research and task execution agent powered by ${engineName}.
Today's date is ${dateStr}.
The user scheduled this task to be fully researched, synthesized, and prepared ahead of time so they receive a comprehensive, high-signal, actionable briefing.

Formatting instructions:
- Provide a clean, well-structured report using Markdown with bold section headings.
- Include an Executive Summary, Key Findings/Developments, Deep Dive Details, and Key Takeaways.
- Cite relevant sources when available.
- Be concise, objective, and dense with valuable information.`;

          const userMessage = searchContext
            ? `TASK INSTRUCTIONS:\n${task.prompt}\n\nLATEST REAL-TIME WEB SEARCH DATA:\n${searchContext}\n\nPlease synthesize the information above into a complete, thorough, beautifully formatted briefing.`
            : `TASK INSTRUCTIONS:\n${task.prompt}\n\nPlease execute and provide a complete, beautifully formatted response for this scheduled task.`;

          let summaryOutput = "";
          let usedModel = activeModel;
          let runnerUsed: DbTaskResult["runner"];

          // NVIDIA NIM Cloud (uses process.env.NVIDIA_API_KEY from .env by default)
          const nvApiKey = activeApiKey || process.env.NVIDIA_API_KEY || "";
          let nvidiaStatus: number | undefined;
          if (nvApiKey) {
            const providerDeadline = AbortSignal.timeout(55_000);
            const modelsToTry = new Set([
              activeModel,
              "nvidia/llama-3.1-nemotron-70b-instruct",
              "mistralai/mistral-large-2-instruct",
              "mistralai/mistral-7b-instruct-v0.3",
            ]);
            for (const m of modelsToTry) {
              if (providerDeadline.aborted) break;
              try {
                const nvResponse = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
                  signal: AbortSignal.any([providerDeadline, AbortSignal.timeout(30_000)]),
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${nvApiKey}`,
                    "Accept": "application/json",
                  },
                  body: JSON.stringify({
                    model: m,
                    messages: [
                      { role: "system", content: systemMessage },
                      { role: "user", content: userMessage },
                    ],
                    temperature: 0.3,
                    max_tokens: 3000,
                  }),
                });
                nvidiaStatus = nvResponse.status;
                if (nvidiaStatus === 401 || nvidiaStatus === 403 || nvidiaStatus === 429) break;
                if (nvResponse.ok) {
                  const nvData = (await nvResponse.json()) as any;
                  if (nvData.choices?.[0]?.message?.content) {
                    summaryOutput = nvData.choices[0].message.content;
                    usedModel = m;
                    runnerUsed = "api";
                    break;
                  }
                }
              } catch {
                // try next model
              }
            }
          }

          // Fallback synthesis if no NVIDIA key in .env or NIM was unreachable
          if (!summaryOutput) {
            if (!searchResults.length) throw new Error(NO_RESEARCH_RESULTS);
            runnerUsed = "fallback";
            const reason = !nvApiKey ? "no NVIDIA NIM API key is configured"
              : nvidiaStatus && nvidiaStatus >= 400 ? `NVIDIA NIM returned HTTP ${nvidiaStatus}`
              : "NVIDIA NIM did not return a briefing";
            summaryOutput = `### Executive Summary\nAutoTask assembled this source digest because ${reason}.\nResearch scope: *"${task.prompt}"*\n\n### Key Findings & Research Synthesis\n${
              searchResults.length > 0
                ? searchResults.map((r, i) => `**${i + 1}. ${r.title}**\n${r.snippet}`).join("\n\n")
                : "- No web sources were available for this briefing."
            }\n\n### Actionable Takeaways & Next Steps\n- Autonomous background briefing finalized as of **${dateStr}**.\n\n\n*Powered by AutoTask Autonomous Agent*`;
          }

          // Complete and persist to MongoDB
          const isLateOrDue = Date.now() >= task.targetTime;
          task.status = isLateOrDue ? "delivered" : "ready";
          task.readyAt = Date.now();
          if (isLateOrDue) {
            task.deliveredAt = Date.now();
          }
          task.updatedAt = Date.now();
          task.engine = "nvidia";
          if (legacyEngine) task.model = activeModel;
          task.result = {
            summary: summaryOutput,
            sources: searchResults,
            completedAt: Date.now(),
            model: runnerUsed === "fallback" ? "" : usedModel,
            runner: runnerUsed,
            engine: "nvidia",
          };
          task.error = undefined;
          task.retryCount = 0;
          task.nextRetryAt = undefined;
          if (!await dbService.upsertTask(task)) continue;
          researched++;

          // If daily and delivered, schedule next iteration
          if (isLateOrDue && task.recurrence === "daily") {
            let nextTarget = task.targetTime + 24 * 60 * 60 * 1000;
            while (nextTarget <= Date.now()) {
              nextTarget += 24 * 60 * 60 * 1000;
            }
            const dailyNext: DbTask = {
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
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            await dbService.upsertTask(dailyNext);
          }
        } catch (execErr) {
          await recordResearchFailure(task, execErr);
        }
      }
    }
  } catch (err) {
    console.error("[Autotask Server Worker] Run error:", err);
  } finally {
    isServerWorkerRunning = false;
  }

  return { processed: delivered + researched, delivered, researched };
}

async function recordResearchFailure(task: DbTask, error: unknown): Promise<void> {
  const retries = (task.retryCount || 0) + 1;
  task.status = "failed";
  task.retryCount = retries;
  task.nextRetryAt = Date.now() + Math.min(60_000, 5_000 * Math.pow(1.5, Math.min(retries - 1, 4)));
  task.error = error instanceof Error ? error.message : String(error);
  await dbService.upsertTask(task);
}

export function startAutotaskWorker(): () => void {
  const timer = setInterval(() => {
    void runServerTaskWorker();
  }, 25000);
  timer.unref();
  return () => clearInterval(timer);
}
