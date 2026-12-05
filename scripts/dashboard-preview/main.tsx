// Local preview of the signed-in dashboard (example data, simulated engine). See vite.config.ts.
import "../terminal-preview/clock";
import { createRoot } from "react-dom/client";
import { Suspense } from "react";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/index.css";
import { ThemeProvider } from "@/components/ThemeProvider";
import { I18nProvider } from "@/lib/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import PlatformRoutes from "@/PlatformRoutes";
import { ready } from "./gateway-stub";

ready.finally(() => createRoot(document.getElementById("root")!).render(
  <ThemeProvider><I18nProvider><QueryClientProvider client={new QueryClient()}><TooltipProvider><Toaster /><Sonner />
    <BrowserRouter><Suspense fallback={null}><PlatformRoutes /></Suspense></BrowserRouter>
  </TooltipProvider></QueryClientProvider></I18nProvider></ThemeProvider>));
