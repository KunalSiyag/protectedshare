import type { MetadataRoute } from "next";
import { BLOG_POSTS } from "../lib/blog";
import { SITE_URL } from "../lib/seo";

type ChangeFrequency = MetadataRoute.Sitemap[number]["changeFrequency"];

/**
 * Last content change per route (YYYY-MM-DD): what the page itself says, not the shared header,
 * footer or styling. Vercel builds from a shallow clone, so these are kept here rather than read from
 * git at build time. Set a route's date in the same commit that changes its content.
 * `git log -1 --format=%cs -- apps/web/app/<route>` shows the last commit that touched a route
 * (ignore commits that only change code or its opengraph-image.tsx).
 */
const STATIC_ROUTES: { path: string; lastModified: string; changeFrequency: ChangeFrequency; priority: number }[] = [
  { path: "", lastModified: "2026-10-13", changeFrequency: "weekly", priority: 1 },

  // Sharing tools
  { path: "/notes", lastModified: "2026-12-17", changeFrequency: "weekly", priority: 0.9 },
  { path: "/secrets", lastModified: "2026-10-13", changeFrequency: "weekly", priority: 0.9 },
  { path: "/files", lastModified: "2026-10-13", changeFrequency: "weekly", priority: 0.9 },
  { path: "/request", lastModified: "2026-10-13", changeFrequency: "weekly", priority: 0.8 },
  { path: "/chat", lastModified: "2026-12-22", changeFrequency: "weekly", priority: 0.8 },
  { path: "/notepad", lastModified: "2026-12-17", changeFrequency: "weekly", priority: 0.8 },

  // Free tools (run in the browser)
  { path: "/tools", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.7 },
  { path: "/tools/password-generator", lastModified: "2026-10-10", changeFrequency: "monthly", priority: 0.7 },
  { path: "/tools/encrypt-text", lastModified: "2026-10-10", changeFrequency: "monthly", priority: 0.6 },
  { path: "/tools/password-strength-checker", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.7 },
  { path: "/tools/breached-password-checker", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.7 },
  { path: "/tools/secret-key-generator", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.7 },
  { path: "/tools/jwt-decoder", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/tools/wifi-qr-code-generator", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },

  // Trust and product
  { path: "/security", lastModified: "2026-12-22", changeFrequency: "monthly", priority: 0.8 },
  { path: "/self-host", lastModified: "2026-10-15", changeFrequency: "monthly", priority: 0.7 },
  { path: "/pricing", lastModified: "2026-12-17", changeFrequency: "monthly", priority: 0.6 },

  // Comparisons
  { path: "/vs", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.7 },
  { path: "/vs/privnote", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/vs/onetimesecret", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/vs/envshare", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/vs/protectedtext", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/vs/bitwarden-send", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/vs/yopass", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/vs/password-pusher", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/vs/privatebin", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/vs/firefox-send", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },
  { path: "/vs/wetransfer", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.6 },

  // Company and legal
  { path: "/about", lastModified: "2026-12-17", changeFrequency: "monthly", priority: 0.5 },
  { path: "/contact", lastModified: "2026-12-17", changeFrequency: "yearly", priority: 0.4 },
  { path: "/privacy", lastModified: "2026-12-17", changeFrequency: "monthly", priority: 0.4 },
  { path: "/terms", lastModified: "2026-10-13", changeFrequency: "yearly", priority: 0.3 },
  { path: "/integrations", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.5 },
  { path: "/integrations/claude", lastModified: "2026-10-13", changeFrequency: "monthly", priority: 0.7 },
  { path: "/authors/kunal-siyag", lastModified: "2026-12-22", changeFrequency: "monthly", priority: 0.4 },
];

/** The blog index changes whenever a post does; this is the last change to the index page itself. */
const BLOG_INDEX_UPDATED = "2026-12-22";

export default function sitemap(): MetadataRoute.Sitemap {
  const latestPost = BLOG_POSTS.reduce(
    (latest, post) => (post.updatedAt > latest ? post.updatedAt : latest),
    BLOG_INDEX_UPDATED
  );

  return [
    ...STATIC_ROUTES.map((route) => ({
      url: `${SITE_URL}${route.path}`,
      lastModified: route.lastModified,
      changeFrequency: route.changeFrequency,
      priority: route.priority,
    })),
    {
      url: `${SITE_URL}/blog`,
      lastModified: latestPost,
      changeFrequency: "weekly",
      priority: 0.8,
    },
    ...BLOG_POSTS.map((post) => ({
      url: `${SITE_URL}/blog/${post.slug}`,
      lastModified: post.updatedAt,
      changeFrequency: "monthly" as const,
      priority: 0.6,
    })),
  ];
}
