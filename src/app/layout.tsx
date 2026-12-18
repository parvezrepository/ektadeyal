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

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://ektadeyal.site";

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  manifest: "/manifest.webmanifest",
  title: {
    default: "একটা দেয়াল — Ekta Deyal | অনন্ত আঁকার ও লেখার দেয়াল",
    template: "%s | একটা দেয়াল — Ekta Deyal",
  },
  description:
    "একটা দেয়াল (Ekta Deyal / Ekta Dewal) — কোনো লগইন ছাড়াই অনন্ত সম্মিলিত দেয়ালে ছবি আঁকো, মনের কথা লেখো, পেন্সিল হয়ে ঘোরো এবং বন্ধুদের সাথে লাইভ আড্ডা দাও।",
  keywords: [
    "একটা দেয়াল",
    "একটা দেয়াল",
    "Ekta Deyal",
    "Ekta Dewal",
    "ektadeyal",
    "ektadeyal.site",
    "collaborative drawing wall",
    "infinite canvas bangla",
    "online drawing board bangladesh",
  ],
  alternates: {
    canonical: "/",
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
    },
  },
  openGraph: {
    url: "/",
    title: "একটা দেয়াল — Ekta Deyal (ektadeyal.site)",
    description: "সবাই মিলে আঁকি ও লিখি একটা অন্তহীন দেয়াল! কোনো লগইন ছাড়াই এখনই তোমার আঁচড় দাও।",
    type: "website",
    siteName: "একটা দেয়াল — Ekta Deyal",
    locale: "bn_BD",
    images: ["/icon.svg"],
  },
  twitter: {
    card: "summary_large_image",
    title: "একটা দেয়াল — Ekta Deyal",
    description: "সবাই মিলে আঁকি ও লিখি একটা অন্তহীন দেয়াল! ektadeyal.site",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-content",
  themeColor: "#FFF7E8",
};

const structuredData = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: "একটা দেয়াল — Ekta Deyal",
  alternateName: ["Ekta Deyal", "Ekta Dewal", "ektadeyal", "ektadeyal.site", "একটা দেয়াল"],
  url: siteUrl,
  description:
    "An infinite, borderless real-time collaborative drawing and writing wall where anyone can draw, write notes, walk as pencil avatars, and chat live with zero login.",
  applicationCategory: "EntertainmentApplication",
  operatingSystem: "Any",
  inLanguage: ["bn", "en"],
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="bn">
      <body className="min-h-dvh w-screen overflow-hidden bg-[#FFF7E8] text-[#1F2430] antialiased">
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
        />
        {children}
      </body>
    </html>
  );
}
