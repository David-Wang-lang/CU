/** Baked in at `next build` via NEXT_PUBLIC_* (see deploy.sh). */
export const APP_VERSION =
  process.env.NEXT_PUBLIC_APP_VERSION?.trim() || "dev";

export const BUILD_TIME =
  process.env.NEXT_PUBLIC_BUILD_TIME?.trim() || "";

export function formatBuildStamp(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}
