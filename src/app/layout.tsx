import type { Metadata, Viewport } from "next";

import "@fontsource/fredoka/600.css";
import "@fontsource/fredoka/700.css";
import "@fontsource/plus-jakarta-sans/400.css";
import "@fontsource/plus-jakarta-sans/600.css";
import "@fontsource/plus-jakarta-sans/700.css";
import "@fontsource/hind-siliguri/400.css";
import "@fontsource/hind-siliguri/600.css";
import "@fontsource/hind-siliguri/700.css";

import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || "https://ekta-deyal.pages.dev"),
  title: "একটা দেয়াল — Ekta Deyal",
  description:
    "একটা অন্তহীন সম্মিলিত আঁকার দেয়াল! কোনো লগইন ছাড়াই আঁকো, বন্ধুদের ডাকো এবং লাইভ দেয়াল দেখো।",
  openGraph: {
    title: "একটা দেয়াল — Ekta Deyal",
    description: "সবাই মিলে আঁকি একটা অন্তহীন দেয়াল! এখনই তোমার আঁচড় দাও।",
    type: "website",
    siteName: "একটা দেয়াল — Ekta Deyal",
    images: ["/icon.svg"],
  },
  twitter: {
    card: "summary_large_image",
    title: "একটা দেয়াল — Ekta Deyal",
    description: "সবাই মিলে আঁকি একটা অন্তহীন দেয়াল!",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-visual",
  themeColor: "#FFF7E8",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="bn">
      <body className="min-h-dvh w-screen overflow-hidden bg-[#FFF7E8] text-[#1F2430] antialiased">
        {children}
      </body>
    </html>
  );
}
