import { useState, useEffect } from "react";
import { getCurrentUser, restoreSession, type AutotaskUser } from "../../lib/autotask/auth";
import { syncSettingsFromServer } from "../../lib/autotask/settings";
import { AuthGate } from "./AuthGate";
import { CalendarWorkspace } from "./CalendarWorkspace";
import { Loader2 } from "lucide-react";

export function AutotaskRoot() {
  const [currentUser, setCurrentUser] = useState<AutotaskUser | null>(() => getCurrentUser());
  const [isInitializing, setIsInitializing] = useState<boolean>(true);

  useEffect(() => {
    let mounted = true;

    async function init() {
      try {
        const user = await restoreSession();
        if (!mounted) return;
        setCurrentUser(user);

        if (user) {
          // Sync cloud settings from MongoDB
          await syncSettingsFromServer();
        }
      } finally {
        if (mounted) {
          setIsInitializing(false);
        }
      }
    }

    void init();

    return () => {
      mounted = false;
    };
  }, []);

  const handleAuthenticated = async (user: AutotaskUser) => {
    setCurrentUser(user);
    // Sync settings in case another device saved them
    await syncSettingsFromServer();
  };

  // Initial session & settings loading state
  if (isInitializing) {
    return (
      <div className="min-h-screen w-full flex flex-col items-center justify-center bg-slate-50 text-slate-800 gap-3">
        <Loader2 className="size-8 text-indigo-600 animate-spin" />
        <span className="text-xs font-semibold text-slate-500">Loading your workspace...</span>
      </div>
    );
  }

  // 1. Authentication flow
  if (!currentUser) {
    return <AuthGate onAuthenticated={handleAuthenticated} />;
  }

  // 2. Main Calendar & Connectors Workspace (Default API key is used from .env on server)
  return (
    <CalendarWorkspace
      user={currentUser}
      onSignOut={() => {
        setCurrentUser(null);
      }}
    />
  );
}