import { useEffect } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { AuthProvider } from "./auth";
import Navbar from "./components/Navbar";
import i18n from "./i18n";
import FetchPage from "./pages/FetchPage";
import MatchPage from "./pages/MatchPage";
import PlaylistPage from "./pages/PlaylistPage";
import SettingsPage from "./pages/SettingsPage";
import TasksPage from "./pages/TasksPage";
import { TasksProvider } from "./tasks";

export default function App() {
  useEffect(() => {
    const syncLanguage = () => {
      document.documentElement.lang = i18n.resolvedLanguage || "en";
    };
    syncLanguage();
    i18n.on("languageChanged", syncLanguage);
    return () => {
      i18n.off("languageChanged", syncLanguage);
    };
  }, []);

  return (
    <AuthProvider>
      <TasksProvider>
        <BrowserRouter>
          <div className="min-h-screen bg-slate-900 text-slate-100">
            <Navbar />
            <main className="mx-auto max-w-6xl px-4 py-8">
              <Routes>
                <Route path="/" element={<FetchPage />} />
                <Route path="/tasks" element={<TasksPage />} />
                <Route path="/playlist/:id" element={<PlaylistPage />} />
                <Route path="/match/:id" element={<MatchPage />} />
                <Route path="/settings" element={<SettingsPage />} />
              </Routes>
            </main>
          </div>
        </BrowserRouter>
      </TasksProvider>
    </AuthProvider>
  );
}
