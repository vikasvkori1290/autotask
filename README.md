<div align="center">

<img src="public/app-icon.svg" alt="AutoTask Logo" width="128" height="128">

# AutoTask

**Autonomous AI Calendar Agent & Scheduled Research Briefings**

<sub>Powered by NVIDIA NIM Cloud with real-time web search and cross-platform MongoDB synchronization.</sub>

<br>

[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Capacitor](https://img.shields.io/badge/Capacitor-Android-119EFF?logo=capacitor&logoColor=white)](https://capacitorjs.com)
[![MongoDB](https://img.shields.io/badge/MongoDB-Atlas-47A248?logo=mongodb&logoColor=white)](https://cloud.mongodb.com)
[![NVIDIA NIM](https://img.shields.io/badge/NVIDIA-NIM%20Cloud-76B900?logo=nvidia&logoColor=white)](https://build.nvidia.com)
[![Netlify](https://img.shields.io/badge/Deployed-Netlify-00C7B7?logo=netlify&logoColor=white)](https://yourautotask.netlify.app)

<br>

<a href="https://yourautotask.netlify.app">
  <img src="https://img.shields.io/badge/🌐%20Launch%20Web%20App-Netlify-00C7B7?style=for-the-badge" alt="Launch Web App" height="40">
</a>
&nbsp;
<a href="public/autotask.apk">
  <img src="https://img.shields.io/badge/📱%20Download%20Android%20APK-AutoTask-119EFF?style=for-the-badge&logo=android&logoColor=white" alt="Download Android APK" height="40">
</a>

</div>

---

## ⚡ Overview

**AutoTask** is an autonomous AI calendar intelligence platform that bridges time management and real-time deep research. Instead of static calendar reminders, AutoTask proactively researches, analyzes, and synthesizes scheduled tasks ahead of time, delivering complete, high-signal intelligence briefings the exact moment they are due.

Whether accessed via your desktop browser or native Android mobile device, all task schedules, research outputs, and API credentials stay continuously synchronized in real-time through **MongoDB Atlas**.

---

## ✨ Key Features & Business Logic

- ⏱️ **Autonomous 30-Minute Lead-Time Research Window**
  AutoTask autonomously initiates web crawling and AI synthesis exactly **30 minutes before** your scheduled delivery time. When the scheduled time arrives, the completed briefing is delivered instantly.

- 🤖 **Background Execution Even When Closed**
  The autonomous worker runs in the background on the server and via native Android exact alarms. Even if you never open the app or website all day, your tasks are researched ahead of time and delivered on schedule.

- 🔄 **Offline-Resilient & Late Delivery Catch-Up**
  If your internet connection drops or reconnects after the target delivery time, AutoTask gracefully catches up—immediately conducting the research and delivering the report as soon as connectivity is restored.

- 🔁 **Automatic Daily Recurrence Roll-Over**
  Tasks set to `daily` recurrence automatically reschedule the next iteration for tomorrow at the same scheduled time upon delivery.

- 🔑 **Zero-Config Default API Key via `.env`**
  No annoying API key popups or mandatory UI setup. Simply provide `NVIDIA_API_KEY=nvapi-...` in your server `.env` file and the app uses it automatically across background workers. If no key is configured, AutoTask gracefully falls back to real-time search synthesis.

- 🧠 **AI Engine**
  - **NVIDIA NIM Cloud**: Access high-performance inference across `nvidia/llama-3.1-nemotron-70b-instruct`, `mistralai/mistral-large-2-instruct`, `meta/llama-3.1-70b-instruct`, and more.

- 🌐 **Real-Time Live Web Intelligence**
  Autonomous search pipeline discovers and validates live web data feeds before synthesizing the final briefing, citing sources and references.

- 🔒 **Distributed Single-Device Execution Lock**
  Atomic MongoDB claiming ensures only **one** device or worker executes the research pipeline per task. If both desktop and mobile apps are open, they share the single authoritative response from MongoDB—preventing duplicate model calls and differing responses.

- ☁️ **Cloud Account & Cross-Device Sync**
  Secure authentication with scrypt encryption. Accounts, schedules, task histories, and settings sync across Web and Android APK automatically.

- 📱 **Native Android Experience (Capacitor)**
  Standalone signed Android release APK with exact alarms (`SCHEDULE_EXACT_ALARM`), high-priority notification channels (`autotask_deliveries`), custom monochrome launcher icon (`A`), and edge-to-edge UI.

- 🔔 **Chime & Native Notifications**
  Delivers subtle audio cues via Web Audio API alongside native mobile and browser push notifications when tasks are ready and delivered.

---

## 🏗️ Architecture

```mermaid
graph TD
    subgraph Clients
        Web["Web App (Netlify)<br>yourautotask.netlify.app"]
        Mobile["Android App (Capacitor)<br>AutoTask.apk"]
    end

    subgraph Backend ["Autonomous Cloud & Server Worker"]
        API["API Routes (/api/autotask/*)"]
        Worker["Autonomous Background Worker<br>(30-min lead time scheduler)"]
        ClaimLock["Atomic Single-Device Lock"]
        SearchIngress["Live Web Search Pipeline"]
    end

    subgraph Data ["Cloud Database"]
        Mongo[("MongoDB Atlas Cluster<br>Users, Sessions, Tasks, Config")]
    end

    subgraph AI ["Intelligence Providers"]
        Nvidia["NVIDIA NIM Inference<br>(Default from .env)"]
    end

    Web <-->|HTTPS / REST| API
    Mobile <-->|HTTPS / REST| API
    API <-->|State & Auth Sync| Mongo
    Worker <-->|Poll Pending Tasks| Mongo
    Worker --> ClaimLock
    ClaimLock --> SearchIngress
    SearchIngress --> Nvidia
    Nvidia -->|Briefing Result| Mongo
```

---

## 🚀 Quick Start

### 1. Prerequisites
- **Node.js**: v20 or higher
- **pnpm**: `corepack enable && corepack prepare pnpm@latest --activate`
- **MongoDB**: MongoDB Atlas connection URI or local instance

### 2. Clone & Install
```bash
git clone https://github.com/vikasvkori1290/autotask.git
cd autotask
pnpm install
```

### 3. Environment Setup
Create a `.env` file in the root directory:
```env
# MongoDB Atlas Database Connection
MONGODB_URI=mongodb+srv://<username>:<password>@cluster0.xk1w25r.mongodb.net/autotask

# Default NVIDIA NIM API Key (Autonomous Server & Background Research)
NVIDIA_API_KEY=nvapi-your-key-here

# Server URL for Web / Mobile
VITE_AUTOTASK_SERVER_URL=https://autotask-mocha.vercel.app
```

### 4. Run Development Server
```bash
pnpm dev
```
Open [http://localhost:5199](http://localhost:5199) in your browser.

---

## Google Calendar

Enable the Google Calendar API in your Google Cloud project and create a **Web application** OAuth client. Add the AutoTask web URL (including its trailing slash) as an authorized redirect URI. For local development use `http://localhost:5199/`. Add your Google account as a test user if the OAuth app is in testing mode.

Set these variables on the AutoTask **API server**:

```env
GOOGLE_CALENDAR_CLIENT_ID=
GOOGLE_CALENDAR_CLIENT_SECRET=
GOOGLE_CALENDAR_REDIRECT_URI=http://localhost:5199/
GOOGLE_CALENDAR_SECRET=
```

Generate a stable encryption secret with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Keep the secret and OAuth client credentials on the server. A serverless deployment also needs MongoDB to persist each user's encrypted connection.

In AutoTask, open **Connectors → Calendars** and connect your Google account. AutoTask fetches up to 50 events from your primary calendar over the next 30 days and schedules a one-time briefing 30 minutes before each eligible event. An event starting in less than 30 minutes becomes due immediately. AutoTask syncs when the main calendar opens or regains focus, and once per minute while visible. The connector also supports manual refresh. Each event occurrence has a stable task ID, and imports preserve existing tasks and results.

Briefings use the event title for research. All-day, declined, private, confidential, canceled, and AutoTask-published events are skipped. When Google confirms an upcoming event was deleted or canceled, its briefing is hidden in AutoTask. Moving an event does not reschedule an existing briefing. **Publish upcoming tasks** remains manual and excludes imported briefings to avoid creating extra Google events. Disconnecting revokes Calendar access and preserves existing tasks.

## 📱 Building the Android APK

AutoTask is configured with Capacitor for native Android deployment:

1. **Build Production Web Bundle:**
   ```bash
   pnpm vite build
   ```

2. **Sync Web Assets to Android Project:**
   ```bash
   npx cap sync android
   ```

3. **Assemble Release APK:**
   ```bash
   cd android
   ./gradlew assembleRelease
   ```
   The signed release APK will be generated at:
   `android/app/build/outputs/apk/release/app-release.apk`
   Copy the signed release to `public/autotask.apk` to update the website download. Release signing uses the local keystore and the ignored `android/app/autotask-signing.properties` file.

---

## 🔐 MongoDB Atlas Configuration

Set `MONGODB_URI` in the backend environment. AutoTask uses the database named in the URI, or `autotask` when the URI has no database name. In Atlas Network Access, allow the backend's outbound IP. If SRV DNS lookups fail, use the standard `mongodb://` URI generated by Atlas.

On first connection, AutoTask installs validators and indexes for users, sessions, tasks and research results, user settings, Google Calendar credentials, and global configuration. The database user needs permission to create collections and indexes and to run `collMod` on existing collections.

MongoDB is required for account and task APIs. If it is unavailable, those APIs return HTTP 503. The browser can retain an account-scoped cache for offline use. Existing server-side JSON fallback files are left in place and are not imported automatically.

---

## 📄 License

Licensed under the [Apache-2.0 License](LICENSE).
