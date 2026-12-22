import { makeOgImage } from "../../../lib/og";

export const alt = "ProtectedText Alternative — ProtectedShare";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function Image() {
  return makeOgImage(
    "ProtectedText Alternative",
    "An encrypted notepad locked with your password, plus self-destructing notes. Open source, no login."
  );
}
