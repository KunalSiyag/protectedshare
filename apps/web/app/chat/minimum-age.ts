/**
 * Minimum age for chat rooms, set on 22 Dec 2026. /chat's "For people you already know" section says "Chat rooms
 * are for people aged 18 and over." The Terms (app/terms/page.tsx, "Using ProtectedShare") say you must be 18 or
 * older: change both together. null hides the line on /chat.
 */
export const CHAT_MINIMUM_AGE: number | null = 18;
