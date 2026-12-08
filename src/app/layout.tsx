import type { Metadata } from "next";
import "./globals.css";
import "./senko.css";
import "@/components/assistant/thinking-panel.css";
import "@/components/assistant/chat-composition.css";
import "@/components/ui-renderer/dynamic-ui-theme.css";
import "leaflet/dist/leaflet.css";
import "@/components/ui-renderer/place-map.css";
import "@/components/ui-renderer/profile-widget.css";
import "@/components/companion/companion.css";
import Companion from "@/components/companion/companion";
import AuroraBackdrop from "@/components/companion/aurora-backdrop";
import CarryLayer from "@/components/companion/carry-layer";

// Apply the saved theme before first paint, so there's no flash of the wrong one.
const THEME_SCRIPT = `try{var t=localStorage.getItem("senko.theme");document.documentElement.dataset.theme=(t==="light"||t==="system")?t:"dark"}catch(e){}`;

export const metadata: Metadata = {
  title: "Senko AI",
  description: "Agentic AI assistant with web search, browser integration, live embeds, and real-time capabilities. Search the web, open apps, take screenshots, and more — all from chat.",
  metadataBase: new URL("https://senko-ai.vercel.app"),
  openGraph: {
    title: "Senko AI",
    description: "Agentic AI assistant with web search, browser integration, live embeds, and real-time capabilities.",
    siteName: "Senko AI",
    type: "website",
    locale: "en_US",
    url: "https://senko-ai.vercel.app",
    images: [
      {
        url: "/og-image.svg",
        width: 1200,
        height: 630,
        alt: "Senko AI - Agentic AI Assistant",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Senko AI",
    description: "Agentic AI assistant with web search, browser integration, live embeds, and real-time capabilities.",
    images: ["/og-image.svg"],
  },
  icons: {
    icon: [{ url: "/senko-fox.png", type: "image/png" }, { url: "/favicon.ico" }],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />
        <meta name="theme-color" content="#06070b" />
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
      </head>
      <body className="sk-grain antialiased overflow-hidden">
        <AuroraBackdrop />
        <div className="relative z-[1] h-full">{children}</div>
        {/* Lives in the root layout, so it stays alive (same state, same place) across pages. */}
        <CarryLayer />
        <Companion />
      </body>
    </html>
  );
}
