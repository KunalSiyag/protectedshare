import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import AppShell from "./app-shell";
import Analytics from "../components/analytics";
import StandaloneServiceWorker from "../components/standalone-sw";
import JsonLd from "../components/json-ld";
import { DEFAULT_DESCRIPTION, organizationJsonLd, websiteJsonLd } from "../lib/seo";
import "./globals.css";

const geistSans = Geist({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F6F7F7" },
    { media: "(prefers-color-scheme: dark)", color: "#0B0D0D" },
  ],
};

export const metadata: Metadata = {
  title: {
    default: "Zero-Knowledge Secure Note Sharing | ProtectedShare",
    template: "%s | ProtectedShare",
  },
  description: DEFAULT_DESCRIPTION,
  keywords: [
    "zero-knowledge",
    "secure note sharing",
    "encrypted notepad",
    "envshare",
    "self-destructing link",
    "protectedtext alternative",
  ],
  authors: [{ name: "ProtectedShare Team" }],
  creator: "ProtectedShare",
  metadataBase: new URL("https://protectedshare.me"),
  // No canonical here: routes that don't set one (404s, the share target) would inherit it and point at
  // the homepage. Every indexable page sets its own.
  // No images here: app/opengraph-image.tsx (or a route's own opengraph-image.tsx) supplies
  // og:image, and Next copies it to twitter:image.
  openGraph: {
    type: "website",
    locale: "en_US",
    url: "https://protectedshare.me",
    title: "Zero-Knowledge Secure Note Sharing | ProtectedShare",
    description: DEFAULT_DESCRIPTION,
    siteName: "ProtectedShare",
  },
  twitter: {
    card: "summary_large_image",
    title: "Zero-Knowledge Secure Note Sharing | ProtectedShare",
    description: DEFAULT_DESCRIPTION,
    creator: "@ProtectedShare",
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-video-preview": -1,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
  verification: {
    // Add your Google Search Console verification code here after setup
    google: process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION,
  },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning className={`${geistSans.variable} ${geistMono.variable}`}>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){var t=null;try{t=window.localStorage.getItem("theme")}catch(e){}var d=t==="dark"||(t!=="light"&&window.matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.classList.toggle("dark",d);})();`,
          }}
        />
      </head>
      <body className="min-h-screen bg-bg font-sans text-ui text-ink-2 antialiased flex flex-col">
        <JsonLd data={organizationJsonLd()} />
        <JsonLd data={websiteJsonLd()} />
        <AppShell>{children}</AppShell>
        <Analytics />
        <StandaloneServiceWorker />
      </body>
    </html>
  );
}
