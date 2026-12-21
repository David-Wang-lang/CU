"use client";

import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bookmark, BookmarkCheck, Download, Loader2 } from "lucide-react";

import { AppShell } from "@/components/layout/app-shell";
import { useToast } from "@/components/toast";
import { apiFetch, getAccessToken, getApiBase } from "@/lib/api";
import {
  downloadShotsZip,
  downloadSingleShot,
  shouldConfirmLargeExport,
  zipFileName,
  type DownloadProgress,
  type DownloadShot,
} from "@/lib/download-shots";

type Device = { id: string; name: string };
type Shot = {
  id: string;
  device_id: string;
  captured_at: string;
  is_mock: boolean;
  image_url: string;
  mouse_x?: number | null;
  mouse_y?: number | null;
  mouse_buttons?: number | null;
  mouse_action?: string | null;
  is_saved?: boolean;
  saved_at?: string | null;
};
type Stats = {
  active_seconds: number;
  idle_seconds: number;
  keystroke_count: number;
  event_count: number;
};
type VideoSegment = {
  id: string;
  device_id: string;
  start_at: string;
  end_at: string;
  duration_seconds: number;
  frame_count: number;
  screenshot_ids: string[];
  video_url?: string | null;
};

type ViewMode = "screenshot" | "video";

type BucketGroup = {
  key: string;
  label: string;
  timeRange: string;
  deviceLabel?: string;
  coverId: string;
  shots: Shot[];
  startAt: string;
  endAt: string;
};

export default function ActivityPage() {
  return (
    <Suspense
      fallback={
        <AppShell title="Activity">
          <p className="text-sm text-muted">Loading activity…</p>
        </AppShell>
      }
    >
      <ActivityInner />
    </Suspense>
  );
}

function ActivityInner() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const deviceId = params.get("device") ?? "";
  const mode: ViewMode = params.get("mode") === "video" ? "video" : "screenshot";
  const displayEvery = Math.max(1, Number(params.get("every") ?? "1") || 1);
  const groupMinutes = Number(params.get("group") ?? params.get("clip") ?? "3") || 3;
  const segmentMinutes = Number(params.get("clip") ?? "3") || 3;
  const fps = Number(params.get("fps") ?? "3") || 3;
  const dayParam = params.get("day") ?? "today";
  const openBucket = params.get("bucket") ?? params.get("minute") ?? "";
  const savedOnly = params.get("saved") === "1";
  const [selectedSegmentId, setSelectedSegmentId] = useState<string | null>(null);
  const [filmIndex, setFilmIndex] = useState(0);
  const [dlBusy, setDlBusy] = useState<string | null>(null);
  const [dlProgress, setDlProgress] = useState<DownloadProgress | null>(null);
  const [saveBusy, setSaveBusy] = useState<string | null>(null);
  const dlAbortRef = useRef<AbortController | null>(null);
  const filmEdgeRef = useRef<"start" | "end">("start");
  const qc = useQueryClient();
  const toast = useToast();

  function setParams(updates: Record<string, string>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(updates)) {
      if (!value) next.delete(key);
      else next.set(key, value);
    }
    if ("bucket" in updates) next.delete("minute");
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }

  const dayKey = resolveDayKey(dayParam);
  const dayInputValue = dayKey;
  const dayRange = useMemo(() => localDayBounds(dayKey), [dayKey]);

  const devices = useQuery({
    queryKey: ["devices"],
    queryFn: () => apiFetch<Device[]>("/devices"),
  });

  const deviceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of devices.data ?? []) map.set(d.id, d.name);
    return map;
  }, [devices.data]);

  const shots = useQuery({
    queryKey: ["screenshots", deviceId, dayKey, savedOnly],
    queryFn: () =>
      savedOnly
        ? fetchSavedScreenshots(deviceId)
        : fetchAllDayScreenshots(dayRange, deviceId),
    refetchInterval: mode === "screenshot" ? 20_000 : false,
    staleTime: 10_000,
  });

  const segments = useQuery({
    queryKey: ["video-segments", deviceId, segmentMinutes],
    queryFn: () =>
      apiFetch<VideoSegment[]>(
        `/activity/video-segments?segment_minutes=${segmentMinutes}${
          deviceId ? `&device_id=${encodeURIComponent(deviceId)}` : ""
        }`,
      ),
    enabled: mode === "video",
  });

  const stats = useQuery({
    queryKey: ["activity-stats", deviceId],
    queryFn: () =>
      apiFetch<Stats>(
        `/activity/stats${deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : ""}`,
      ),
  });

  const dayFrames = useMemo(() => {
    let list = (shots.data ?? []).filter((s) => !s.is_mock);
    if (deviceId) list = list.filter((s) => s.device_id === deviceId);
    if (savedOnly) {
      // All permanently saved frames (survive retention); optional day chip still filters.
      if (dayParam !== "all") {
        list = list.filter((s) => localDayKey(new Date(s.captured_at)) === dayKey);
      }
      return list;
    }
    // Keep a local-day guard in case API timezone parsing drifts.
    return list.filter((s) => localDayKey(new Date(s.captured_at)) === dayKey);
  }, [shots.data, deviceId, dayKey, savedOnly, dayParam]);

  const bucketGroups = useMemo(
    () => groupShotsByBucket(dayFrames, groupMinutes, deviceNameById),
    [dayFrames, groupMinutes, deviceNameById],
  );

  const hourSections = useMemo(
    () => groupBucketsByHour(bucketGroups),
    [bucketGroups],
  );

  const activeGroup = useMemo(
    () => bucketGroups.find((g) => g.key === openBucket) ?? null,
    [bucketGroups, openBucket],
  );

  const displayed = useMemo(() => {
    if (!activeGroup) return [];
    const stride = Math.max(1, displayEvery);
    return activeGroup.shots.filter((_, i) => i % stride === 0);
  }, [activeGroup, displayEvery]);

  const segmentList = useMemo(() => {
    const list = segments.data ?? [];
    return list.filter((seg) => localDayKey(new Date(seg.start_at)) === dayKey);
  }, [segments.data, dayKey]);

  const videoCards = useMemo(
    () =>
      segmentList.map((seg) => ({
        id: seg.id,
        coverId: seg.screenshot_ids[Math.floor(seg.screenshot_ids.length / 2)] ?? seg.screenshot_ids[0] ?? "",
        timeRange: formatTimeRange(seg.start_at, seg.end_at),
        deviceLabel: deviceNameById.get(seg.device_id),
        frameCount: seg.frame_count,
        segment: seg,
      })),
    [segmentList, deviceNameById],
  );

  const activeSegment =
    segmentList.find((s) => s.id === selectedSegmentId) ?? segmentList[0] ?? null;

  useEffect(() => {
    setSelectedSegmentId(null);
  }, [deviceId, segmentMinutes, dayKey]);

  useEffect(() => {
    if (mode === "video" && segmentList.length && !selectedSegmentId) {
      setSelectedSegmentId(segmentList[0].id);
    }
  }, [mode, segmentList, selectedSegmentId]);

  useEffect(() => {
    const edge = filmEdgeRef.current;
    filmEdgeRef.current = "start";
    const len = displayed.length;
    setFilmIndex(edge === "end" ? Math.max(0, len - 1) : 0);
    // Only when the open batch (or stride) changes — not when a refetch
    // changes the frame count while the viewer is already open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openBucket, displayEvery]);

  const selectedShot = displayed[filmIndex] ?? null;

  const deviceFilterLabel = deviceId
    ? deviceNameById.get(deviceId) ?? "device"
    : "all";

  function toDownloadShots(list: Shot[]): DownloadShot[] {
    return list.map((s) => ({
      id: s.id,
      captured_at: s.captured_at,
      deviceLabel: deviceNameById.get(s.device_id) ?? deviceFilterLabel,
    }));
  }

  async function runZipDownload(
    key: string,
    shots: Shot[],
    label: string,
  ) {
    if (!shots.length || dlBusy) return;
    if (
      shouldConfirmLargeExport(shots.length) &&
      !window.confirm(
        `Download ${shots.length.toLocaleString()} frames as a ZIP?\n\n` +
          `Large exports stream from the server (much faster than per-frame downloads). ` +
          `Chrome/Edge will ask where to save the file.`,
      )
    ) {
      return;
    }
    dlAbortRef.current?.abort();
    const ac = new AbortController();
    dlAbortRef.current = ac;
    setDlBusy(key);
    setDlProgress({ done: 0, total: shots.length });
    try {
      await downloadShotsZip(toDownloadShots(shots), zipFileName({
        deviceLabel: deviceFilterLabel,
        dayKey,
        label,
      }), {
        signal: ac.signal,
        onProgress: setDlProgress,
      });
      toast.success(
        `Downloaded ${shots.length.toLocaleString()} frame${shots.length === 1 ? "" : "s"}`,
      );
    } catch (e) {
      if ((e as DOMException)?.name !== "AbortError") {
        toast.error(e instanceof Error ? e.message : "Download failed.");
      }
    } finally {
      if (dlAbortRef.current === ac) dlAbortRef.current = null;
      setDlBusy(null);
      setDlProgress(null);
    }
  }

  async function runSingleDownload(shot: Shot | null) {
    if (!shot || dlBusy) return;
    const key = `frame:${shot.id}`;
    dlAbortRef.current?.abort();
    const ac = new AbortController();
    dlAbortRef.current = ac;
    setDlBusy(key);
    setDlProgress(null);
    try {
      await downloadSingleShot(
        {
          id: shot.id,
          captured_at: shot.captured_at,
          deviceLabel: deviceNameById.get(shot.device_id) ?? deviceFilterLabel,
        },
        ac.signal,
      );
      toast.success("Frame downloaded");
    } catch (e) {
      if ((e as DOMException)?.name !== "AbortError") {
        toast.error(e instanceof Error ? e.message : "Download failed.");
      }
    } finally {
      if (dlAbortRef.current === ac) dlAbortRef.current = null;
      setDlBusy(null);
    }
  }

  function cancelDownload() {
    dlAbortRef.current?.abort();
    dlAbortRef.current = null;
    setDlBusy(null);
    setDlProgress(null);
  }

  async function runSaveFilter(
    key: string,
    saved: boolean,
    range: { fromIso: string; toIso: string },
    opts?: { deviceId?: string; label?: string },
  ) {
    if (saveBusy) return;
    setSaveBusy(key);
    try {
      const result = await apiFetch<{ updated: number; saved: boolean }>(
        "/screenshots/save-filter",
        {
          method: "POST",
          body: JSON.stringify({
            saved,
            from_ts: range.fromIso,
            to_ts: range.toIso,
            device_id: opts?.deviceId || deviceId || null,
            include_mock: false,
          }),
        },
      );
      await qc.invalidateQueries({ queryKey: ["screenshots"] });
      const verb = saved ? "Saved" : "Unsaved";
      const scope = opts?.label ? ` ${opts.label}` : "";
      toast.success(
        result.updated > 0
          ? `${verb}${scope}: ${result.updated.toLocaleString()} frame${result.updated === 1 ? "" : "s"}`
          : `No frames to ${saved ? "save" : "unsave"}${scope}`,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed.");
    } finally {
      setSaveBusy(null);
    }
  }

  async function runSaveShots(key: string, shots: Shot[], saved: boolean) {
    if (!shots.length || saveBusy) return;
    // Large sets: filter by min/max capture time (one SQL UPDATE on server).
    if (shots.length >= 40) {
      const ordered = [...shots].sort((a, b) =>
        a.captured_at < b.captured_at ? -1 : 1,
      );
      const onlyDevice = new Set(ordered.map((s) => s.device_id));
      await runSaveFilter(
        key,
        saved,
        {
          fromIso: ordered[0].captured_at,
          toIso: ordered[ordered.length - 1].captured_at,
        },
        {
          deviceId:
            onlyDevice.size === 1
              ? [...onlyDevice][0]
              : deviceId || undefined,
          label: `(${shots.length.toLocaleString()} selected)`,
        },
      );
      return;
    }

    setSaveBusy(key);
    try {
      const result = await apiFetch<{ updated: number; saved: boolean }>(
        "/screenshots/save-batch",
        {
          method: "POST",
          body: JSON.stringify({
            screenshot_ids: shots.map((s) => s.id),
            saved,
          }),
        },
      );
      await qc.invalidateQueries({ queryKey: ["screenshots"] });
      const verb = saved ? "Saved" : "Unsaved";
      toast.success(
        result.updated > 0
          ? `${verb} ${result.updated.toLocaleString()} frame${result.updated === 1 ? "" : "s"}`
          : `No frames to ${saved ? "save" : "unsave"}`,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed.");
    } finally {
      setSaveBusy(null);
    }
  }

  async function runSaveOne(shot: Shot | null, saved: boolean) {
    if (!shot || saveBusy) return;
    setSaveBusy(`frame:${shot.id}`);
    try {
      await apiFetch(
        `/screenshots/${encodeURIComponent(shot.id)}/save`,
        { method: saved ? "POST" : "DELETE" },
      );
      await qc.invalidateQueries({ queryKey: ["screenshots"] });
      toast.success(saved ? "Frame saved" : "Frame unsaved");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed.");
    } finally {
      setSaveBusy(null);
    }
  }

  return (
    <AppShell
      title="Activity"
      mainClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-6"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <select
            className="rounded-md border border-border bg-surface px-3 py-2 text-sm"
            value={deviceId}
            onChange={(e) =>
              setParams({
                device: e.target.value,
                bucket: "",
              })
            }
          >
            <option value="">All devices</option>
            {(devices.data ?? []).map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>

          <div className="inline-flex rounded-md border border-border bg-surface p-0.5">
            <ModeTab
              active={mode === "screenshot"}
              onClick={() => setParams({ mode: "screenshot", bucket: "" })}
              label="Screenshot"
            />
            <ModeTab
              active={mode === "video"}
              onClick={() => setParams({ mode: "video", bucket: "" })}
              label="Video"
            />
          </div>

          <div className="inline-flex rounded-md border border-border bg-surface p-0.5">
            <ModeTab
              active={dayParam === "today" || dayKey === todayKey()}
              onClick={() => setParams({ day: "today", bucket: "" })}
              label="Today"
            />
            <ModeTab
              active={dayParam === "yesterday" || dayKey === yesterdayKey()}
              onClick={() => setParams({ day: "yesterday", bucket: "" })}
              label="Yesterday"
            />
          </div>

          <input
            type="date"
            className="rounded-md border border-border bg-surface px-2 py-1.5 text-sm"
            value={dayInputValue}
            onChange={(e) => {
              const value = e.target.value;
              if (!value) return;
              const today = todayKey();
              const yday = yesterdayKey();
              const day =
                value === today ? "today" : value === yday ? "yesterday" : value;
              setParams({ day, bucket: "" });
            }}
          />

          <label className="flex items-center gap-2 text-sm text-muted">
            Batch
            <select
              className="rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-foreground"
              value={mode === "video" ? segmentMinutes : groupMinutes}
              onChange={(e) => {
                const value = e.target.value;
                setSelectedSegmentId(null);
                setParams({
                  group: value,
                  clip: value,
                  bucket: "",
                });
              }}
            >
              <option value={3}>3 min</option>
              <option value={5}>5 min</option>
              <option value={10}>10 min</option>
              <option value={15}>15 min</option>
            </select>
          </label>

          {mode === "screenshot" ? (
            <label className="flex items-center gap-2 text-sm text-muted">
              Every
              <select
                className="rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-foreground"
                value={displayEvery}
                onChange={(e) => setParams({ every: e.target.value })}
              >
                {[1, 2, 5, 10].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="flex items-center gap-2 text-sm text-muted">
              FPS
              <select
                className="rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-foreground"
                value={fps}
                onChange={(e) => setParams({ fps: e.target.value })}
              >
                <option value={1}>1</option>
                <option value={2}>2</option>
                <option value={3}>3</option>
                <option value={5}>5</option>
                <option value={8}>8</option>
              </select>
            </label>
          )}

          {mode === "screenshot" ? (
            <ModeTab
              active={savedOnly}
              onClick={() =>
                setParams({
                  saved: savedOnly ? "" : "1",
                  bucket: "",
                })
              }
              label="Saved"
            />
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <p className="text-xs text-muted">
            Active {stats.data?.active_seconds ?? "—"}s · Idle{" "}
            {stats.data?.idle_seconds ?? "—"}s · Keys{" "}
            {stats.data?.keystroke_count ?? "—"} ·{" "}
            {mode === "screenshot"
              ? `${bucketGroups.length} batches · ${dayFrames.length} frames${
                  savedOnly ? " (saved)" : ""
                }`
              : `${segmentList.length} clips`}
          </p>
          {mode === "screenshot" && dayFrames.length > 0 && !openBucket ? (
            <>
              <button
                type="button"
                disabled={!!dlBusy}
                onClick={() => runZipDownload("day", dayFrames, "day")}
                className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:border-accent disabled:opacity-50"
              >
                {dlBusy === "day" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Download className="h-3 w-3" />
                )}
                {dlBusy === "day" ? "Downloading…" : "Download day"}
              </button>
              <button
                type="button"
                disabled={!!saveBusy}
                onClick={() => {
                  const allSaved = dayFrames.every((s) => s.is_saved);
                  void runSaveFilter("day", !allSaved, dayRange, {
                    label: "day",
                  });
                }}
                className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:border-accent disabled:opacity-50"
                title="Keep permanently — skipped by retention cleanup until unsaved"
              >
                {saveBusy === "day" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : dayFrames.every((s) => s.is_saved) ? (
                  <BookmarkCheck className="h-3 w-3" />
                ) : (
                  <Bookmark className="h-3 w-3" />
                )}
                {saveBusy === "day"
                  ? "Saving…"
                  : dayFrames.every((s) => s.is_saved)
                    ? "Unsave day"
                    : "Save day"}
              </button>
            </>
          ) : null}
          {dlBusy || saveBusy ? (
            <ActionBusyBar
              mode={dlBusy ? "download" : "save"}
              progress={dlBusy ? dlProgress : null}
              onCancel={dlBusy ? cancelDownload : undefined}
            />
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          {mode === "screenshot" ? (
            <ScreenshotMode
              groups={bucketGroups}
              hourSections={hourSections}
              openBucket={openBucket}
              frames={displayed}
              selectedShot={selectedShot}
              filmIndex={filmIndex}
              loading={shots.isFetching && !shots.data}
              error={
                shots.isError
                  ? "Could not load screenshots for this device."
                  : null
              }
              dlBusy={dlBusy}
              dlProgress={dlProgress}
              saveBusy={saveBusy}
              onCancelDownload={cancelDownload}
              onOpenBucket={(key, edge) => {
                filmEdgeRef.current = edge ?? "start";
                setParams({ bucket: key });
              }}
              onCloseBucket={() => setParams({ bucket: "" })}
              onSelectFrame={setFilmIndex}
              onDownloadFrame={(shot) =>
                runSingleDownload(shot ?? selectedShot)
              }
              onDownloadBatch={() => {
                const group = bucketGroups.find((g) => g.key === openBucket);
                if (!group) return;
                // Filmstrip respects Every stride (displayed frames).
                void runZipDownload(
                  `batch:${group.key}`,
                  displayed.length ? displayed : group.shots,
                  `batch-${group.timeRange}`,
                );
              }}
              onDownloadHour={(section) => {
                const list = section.groups.flatMap((g) => g.shots);
                void runZipDownload(
                  `hour:${section.key}`,
                  list,
                  `hour-${section.label}`,
                );
              }}
              onSaveFrame={(shot, saved) => {
                void runSaveOne(shot ?? selectedShot, saved);
              }}
              onSaveBatch={(saved) => {
                const group = bucketGroups.find((g) => g.key === openBucket);
                if (!group) return;
                void runSaveShots(
                  `batch:${group.key}`,
                  displayed.length ? displayed : group.shots,
                  saved,
                );
              }}
              onSaveHour={(section, saved) => {
                const from = new Date(section.key);
                if (Number.isNaN(from.getTime())) {
                  const list = section.groups.flatMap((g) => g.shots);
                  void runSaveShots(`hour:${section.key}`, list, saved);
                  return;
                }
                const to = new Date(from.getTime() + 60 * 60 * 1000 - 1);
                void runSaveFilter(
                  `hour:${section.key}`,
                  saved,
                  { fromIso: from.toISOString(), toIso: to.toISOString() },
                  { label: section.label },
                );
              }}
            />
          ) : (
            <VideoMode
              cards={videoCards}
              activeSegment={activeSegment}
              onSelectSegment={(id) => setSelectedSegmentId(id)}
              fps={fps}
              loading={segments.isFetching && !segments.data}
            />
          )}
        </div>
      </div>
    </AppShell>
  );
}

type HourSection = {
  key: string;
  label: string;
  frameCount: number;
  groups: BucketGroup[];
};

function groupShotsByBucket(
  frames: Shot[],
  minutes: number,
  deviceNames: Map<string, string>,
): BucketGroup[] {
  const bucketMs = Math.max(3, minutes) * 60 * 1000;
  const map = new Map<string, Shot[]>();
  for (const shot of frames) {
    const at = new Date(shot.captured_at);
    if (Number.isNaN(at.getTime())) continue;
    const start = Math.floor(at.getTime() / bucketMs) * bucketMs;
    const key = `${shot.device_id}|${new Date(start).toISOString()}`;
    const list = map.get(key);
    if (list) list.push(shot);
    else map.set(key, [shot]);
  }
  return [...map.entries()]
    .sort((a, b) => {
      const aTime = a[0].slice(a[0].indexOf("|") + 1);
      const bTime = b[0].slice(b[0].indexOf("|") + 1);
      return aTime < bTime ? -1 : aTime > bTime ? 1 : 0;
    })
    .map(([key, shots]) => {
      const ordered = [...shots].sort((a, b) =>
        a.captured_at < b.captured_at ? -1 : 1,
      );
      const startAt = ordered[0].captured_at;
      const endAt = ordered[ordered.length - 1].captured_at;
      const cover = ordered[Math.floor(ordered.length / 2)] ?? ordered[0];
      const deviceLabel = deviceNames.get(ordered[0].device_id);
      return {
        key,
        deviceLabel,
        coverId: cover.id,
        startAt,
        endAt,
        timeRange: formatTimeRange(startAt, endAt),
        label: new Date(startAt).toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        }),
        shots: ordered,
      };
    });
}

function groupBucketsByHour(groups: BucketGroup[]): HourSection[] {
  const map = new Map<string, BucketGroup[]>();
  for (const group of groups) {
    const at = new Date(group.startAt);
    if (Number.isNaN(at.getTime())) continue;
    const hour = new Date(
      at.getFullYear(),
      at.getMonth(),
      at.getDate(),
      at.getHours(),
      0,
      0,
      0,
    );
    const key = hour.toISOString();
    const list = map.get(key);
    if (list) list.push(group);
    else map.set(key, [group]);
  }
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key, sectionGroups]) => {
      const hourDate = new Date(key);
      const frameCount = sectionGroups.reduce((n, g) => n + g.shots.length, 0);
      return {
        key,
        label: hourDate.toLocaleTimeString(undefined, {
          hour: "numeric",
        }),
        frameCount,
        groups: sectionGroups,
      };
    });
}

function groupVideoCardsByHour(
  cards: {
    id: string;
    coverId: string;
    timeRange: string;
    deviceLabel?: string;
    frameCount: number;
    segment: VideoSegment;
  }[],
): { key: string; label: string; frameCount: number; cards: typeof cards }[] {
  const map = new Map<string, typeof cards>();
  for (const card of cards) {
    const at = new Date(card.segment.start_at);
    if (Number.isNaN(at.getTime())) continue;
    const hour = new Date(
      at.getFullYear(),
      at.getMonth(),
      at.getDate(),
      at.getHours(),
      0,
      0,
      0,
    );
    const key = hour.toISOString();
    const list = map.get(key);
    if (list) list.push(card);
    else map.set(key, [card]);
  }
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key, sectionCards]) => {
      const hourDate = new Date(key);
      return {
        key,
        label: hourDate.toLocaleTimeString(undefined, { hour: "numeric" }),
        frameCount: sectionCards.reduce((n, c) => n + c.frameCount, 0),
        cards: sectionCards,
      };
    });
}

function ModeTab({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded px-3 py-1.5 text-sm font-medium ${
        active
          ? "bg-accent text-accent-fg"
          : "text-muted hover:text-foreground"
      }`}
    >
      {label}
    </button>
  );
}

function formatProgressLabel(progress: DownloadProgress): string {
  if (progress.unit === "bytes") {
    const mb = (n: number) => (n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1);
    if (progress.total > 1 && progress.done <= progress.total) {
      return `${mb(progress.done)} / ${mb(progress.total)} MB`;
    }
    return `${mb(progress.done)} MB`;
  }
  return `${progress.done}/${progress.total}`;
}

function ActionBusyBar({
  mode,
  progress,
  onCancel,
}: {
  mode: "download" | "save";
  progress: DownloadProgress | null;
  onCancel?: () => void;
}) {
  const pct =
    progress && progress.total > 0 && progress.done <= progress.total
      ? Math.min(100, Math.round((progress.done / progress.total) * 100))
      : null;
  return (
    <div className="inline-flex min-w-[11rem] max-w-xs flex-col gap-1 rounded-md border border-border bg-muted-bg px-2.5 py-1.5 shadow-sm">
      <div className="flex items-center gap-2 text-xs text-foreground">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
        <span className="truncate font-medium">
          {mode === "download"
            ? progress
              ? `Downloading ${formatProgressLabel(progress)}`
              : "Downloading…"
            : "Saving…"}
          {pct != null ? ` · ${pct}%` : ""}
        </span>
        {onCancel ? (
          <button
            type="button"
            className="ml-auto shrink-0 text-muted underline hover:text-foreground"
            onClick={onCancel}
          >
            Cancel
          </button>
        ) : null}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-border">
        {pct != null ? (
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-200 ease-out"
            style={{ width: `${pct}%` }}
          />
        ) : (
          <div className="h-full w-2/5 animate-pulse rounded-full bg-accent/80" />
        )}
      </div>
    </div>
  );
}

function ScreenshotMode({
  groups,
  hourSections,
  openBucket,
  frames,
  selectedShot,
  filmIndex,
  loading,
  error,
  dlBusy,
  dlProgress,
  saveBusy,
  onCancelDownload,
  onOpenBucket,
  onCloseBucket,
  onSelectFrame,
  onDownloadFrame,
  onDownloadBatch,
  onDownloadHour,
  onSaveFrame,
  onSaveBatch,
  onSaveHour,
}: {
  groups: BucketGroup[];
  hourSections: HourSection[];
  openBucket: string;
  frames: Shot[];
  selectedShot: Shot | null;
  filmIndex: number;
  loading: boolean;
  error: string | null;
  dlBusy: string | null;
  dlProgress: DownloadProgress | null;
  saveBusy: string | null;
  onCancelDownload: () => void;
  onOpenBucket: (key: string, edge?: "start" | "end") => void;
  onCloseBucket: () => void;
  onSelectFrame: (index: number) => void;
  onDownloadFrame: (shot?: Shot | null) => void;
  onDownloadBatch: () => void;
  onDownloadHour: (section: HourSection) => void;
  onSaveFrame: (shot: Shot | null | undefined, saved: boolean) => void;
  onSaveBatch: (saved: boolean) => void;
  onSaveHour: (section: HourSection, saved: boolean) => void;
}) {
  const batchKey = openBucket ? `batch:${openBucket}` : "";
  const frameDlKey = selectedShot ? `frame:${selectedShot.id}` : "";
  const frameSaveKey = selectedShot ? `frame:${selectedShot.id}` : "";
  const frameDownloading = !!selectedShot && dlBusy === frameDlKey;
  const frameSaving = !!selectedShot && saveBusy === frameSaveKey;
  const batchDownloading = !!batchKey && dlBusy === batchKey;
  const batchSaving = !!batchKey && saveBusy === batchKey;
  const listRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const savedScroll = useRef(0);
  const pendingRestore = useRef(false);
  const lastBucket = useRef("");

  const flatGroups = useMemo(
    () => hourSections.flatMap((section) => section.groups),
    [hourSections],
  );
  const bucketIndex = flatGroups.findIndex((g) => g.key === openBucket);
  const prevGroup = bucketIndex > 0 ? flatGroups[bucketIndex - 1] : null;
  const nextGroup =
    bucketIndex >= 0 && bucketIndex < flatGroups.length - 1
      ? flatGroups[bucketIndex + 1]
      : null;

  function openGroup(key: string) {
    if (listRef.current) savedScroll.current = listRef.current.scrollTop;
    lastBucket.current = key;
    pendingRestore.current = true;
    onOpenBucket(key);
  }

  useLayoutEffect(() => {
    if (openBucket || !pendingRestore.current) return;
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = savedScroll.current;
    const card = lastBucket.current
      ? el.querySelector(`[data-bucket="${CSS.escape(lastBucket.current)}"]`)
      : null;
    card?.scrollIntoView({ block: "nearest" });
    pendingRestore.current = false;
  }, [openBucket]);

  useEffect(() => {
    if (!openBucket) return;
    const thumb = stripRef.current?.querySelector('[data-active="true"]');
    thumb?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [openBucket, filmIndex]);

  useEffect(() => {
    if (!openBucket || frames.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape") {
        onCloseBucket();
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (filmIndex <= 0) {
          if (prevGroup) onOpenBucket(prevGroup.key, "end");
          return;
        }
        onSelectFrame(filmIndex - 1);
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        if (filmIndex >= frames.length - 1) {
          if (nextGroup) onOpenBucket(nextGroup.key, "start");
          return;
        }
        onSelectFrame(filmIndex + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    openBucket,
    frames.length,
    filmIndex,
    onCloseBucket,
    onSelectFrame,
    onOpenBucket,
    prevGroup,
    nextGroup,
  ]);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-border bg-surface text-sm text-muted">
        Loading screenshots…
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-border bg-surface p-6 text-sm text-red-600">
        {error}
      </div>
    );
  }
  if (groups.length === 0) {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-border bg-surface p-8 text-center text-sm text-muted">
        No screenshots for this day.
        <br />
        <span className="mt-1 block text-xs">
          Use Save on a frame/batch to keep images past retention.
        </span>
      </div>
    );
  }

  if (openBucket) {
    const group = groups.find((g) => g.key === openBucket);
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-surface">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div>
            <h2 className="text-sm font-semibold">
              {group?.timeRange ?? "Batch"}
              {group?.deviceLabel ? ` · ${group.deviceLabel}` : ""}
            </h2>
            <p className="text-xs text-muted">
              {frames.length} frame{frames.length === 1 ? "" : "s"}
              {bucketIndex >= 0
                ? ` · batch ${bucketIndex + 1} of ${flatGroups.length}`
                : ""}
              {" · ← → frames, then the next batch"}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {dlBusy || saveBusy ? (
              <ActionBusyBar
                mode={dlBusy ? "download" : "save"}
                progress={dlBusy ? dlProgress : null}
                onCancel={dlBusy ? onCancelDownload : undefined}
              />
            ) : null}
            <button
              type="button"
              disabled={!selectedShot || !!dlBusy}
              onClick={() => onDownloadFrame(selectedShot)}
              className="inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {frameDownloading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              {frameDownloading ? "Downloading…" : "Download"}
            </button>
            <button
              type="button"
              disabled={!selectedShot || !!saveBusy}
              onClick={() =>
                onSaveFrame(selectedShot, !selectedShot?.is_saved)
              }
              className="inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm disabled:opacity-50"
              title="Keep on server permanently (not deleted by retention)"
            >
              {frameSaving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : selectedShot?.is_saved ? (
                <BookmarkCheck className="h-3.5 w-3.5" />
              ) : (
                <Bookmark className="h-3.5 w-3.5" />
              )}
              {frameSaving
                ? "Saving…"
                : selectedShot?.is_saved
                  ? "Unsave"
                  : "Save"}
            </button>
            <button
              type="button"
              disabled={!frames.length || !!dlBusy}
              onClick={onDownloadBatch}
              className="inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {batchDownloading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              {batchDownloading ? "Downloading…" : "Download batch ZIP"}
            </button>
            <button
              type="button"
              disabled={!frames.length || !!saveBusy}
              onClick={() =>
                onSaveBatch(frames.every((s) => s.is_saved) ? false : true)
              }
              className="inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm disabled:opacity-50"
              title="Keep batch permanently until unsaved"
            >
              {batchSaving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : frames.every((s) => s.is_saved) ? (
                <BookmarkCheck className="h-3.5 w-3.5" />
              ) : (
                <Bookmark className="h-3.5 w-3.5" />
              )}
              {batchSaving
                ? "Saving…"
                : frames.every((s) => s.is_saved)
                  ? "Unsave batch"
                  : "Save batch"}
            </button>
            <button
              type="button"
              disabled={!prevGroup}
              onClick={() => prevGroup && onOpenBucket(prevGroup.key, "end")}
              className="rounded-md border border-border px-2.5 py-1.5 text-sm disabled:opacity-40"
              title={prevGroup ? prevGroup.timeRange : "No previous batch"}
            >
              ‹ Prev batch
            </button>
            <button
              type="button"
              disabled={!nextGroup}
              onClick={() => nextGroup && onOpenBucket(nextGroup.key, "start")}
              className="rounded-md border border-border px-2.5 py-1.5 text-sm disabled:opacity-40"
              title={nextGroup ? nextGroup.timeRange : "No next batch"}
            >
              Next batch ›
            </button>
            <button
              type="button"
              className="rounded-md border border-border px-3 py-1.5 text-sm"
              onClick={onCloseBucket}
            >
              Back
            </button>
          </div>
        </div>

        <div className="relative flex min-h-0 flex-1 items-center justify-center bg-slate-950 p-3">
          <button
            type="button"
            aria-label="Previous"
            disabled={filmIndex <= 0}
            onClick={() => onSelectFrame(Math.max(0, filmIndex - 1))}
            className="absolute left-3 z-10 rounded-full bg-black/50 px-3 py-2 text-lg text-white disabled:opacity-30"
          >
            ‹
          </button>
          {selectedShot ? (
            <div className="relative h-full max-h-full w-full max-w-5xl">
              <AuthImage
                shotId={selectedShot.id}
                alt="Screenshot"
                className="h-full w-full"
                contain
                eager
              />
              <MouseOverlay shot={selectedShot} />
              {frameDownloading || frameSaving || batchDownloading || batchSaving ? (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/45">
                  <div className="flex items-center gap-2 rounded-full bg-black/70 px-4 py-2 text-sm text-white shadow-lg">
                    <Loader2 className="h-4 w-4 animate-spin text-teal-300" />
                    {frameSaving || batchSaving
                      ? "Saving…"
                      : batchDownloading && dlProgress
                        ? `Downloading ${dlProgress.done}/${dlProgress.total}`
                        : "Downloading…"}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-slate-400">No frames in this batch.</p>
          )}
          <button
            type="button"
            aria-label="Next"
            disabled={filmIndex >= frames.length - 1}
            onClick={() =>
              onSelectFrame(Math.min(frames.length - 1, filmIndex + 1))
            }
            className="absolute right-3 z-10 rounded-full bg-black/50 px-3 py-2 text-lg text-white disabled:opacity-30"
          >
            ›
          </button>
        </div>

        <div className="shrink-0 border-t border-border bg-surface px-3 py-2">
          <div ref={stripRef} className="flex gap-2 overflow-x-auto pb-1">
            {frames.map((shot, index) => {
              const active = index === filmIndex;
              return (
                <div
                  key={shot.id}
                  data-active={active ? "true" : "false"}
                  className={`relative h-16 w-28 shrink-0 overflow-hidden rounded border ${
                    active
                      ? "border-accent ring-1 ring-accent"
                      : "border-border"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectFrame(index)}
                    className="absolute inset-0"
                  >
                    <AuthImage
                      shotId={shot.id}
                      alt=""
                      className="h-full w-full"
                    />
                  </button>
                  <span className="pointer-events-none absolute bottom-0 left-0 right-0 bg-black/55 px-1 text-[10px] text-white">
                    {new Date(shot.captured_at).toLocaleTimeString(undefined, {
                      hour: "numeric",
                      minute: "2-digit",
                      second: "2-digit",
                    })}
                  </span>
                  <button
                    type="button"
                    title="Download frame"
                    disabled={!!dlBusy}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDownloadFrame(shot);
                    }}
                    className="absolute right-0.5 top-0.5 rounded bg-black/60 p-0.5 text-white hover:bg-black/80 disabled:opacity-40"
                  >
                    {dlBusy === `frame:${shot.id}` ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Download className="h-3 w-3" />
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-surface">
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="flex flex-col gap-5">
          {hourSections.map((section) => (
            <section key={section.key}>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-1.5">
                <h2 className="text-sm font-semibold text-foreground">
                  {section.label}
                </h2>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs text-muted">
                    {section.groups.length} batch
                    {section.groups.length === 1 ? "" : "es"} ·{" "}
                    {section.frameCount} frame
                    {section.frameCount === 1 ? "" : "s"}
                  </p>
                  <button
                    type="button"
                    disabled={!!dlBusy || section.frameCount === 0}
                    onClick={() => onDownloadHour(section)}
                    className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-foreground hover:border-accent disabled:opacity-50"
                  >
                    {dlBusy === `hour:${section.key}` ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Download className="h-3 w-3" />
                    )}
                    {dlBusy === `hour:${section.key}`
                      ? "Downloading…"
                      : "Download hour"}
                  </button>
                  <button
                    type="button"
                    disabled={!!saveBusy || section.frameCount === 0}
                    onClick={() => {
                      const list = section.groups.flatMap((g) => g.shots);
                      onSaveHour(
                        section,
                        list.every((s) => s.is_saved) ? false : true,
                      );
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-foreground hover:border-accent disabled:opacity-50"
                    title="Keep hour permanently until unsaved"
                  >
                    {saveBusy === `hour:${section.key}` ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : section.groups
                        .flatMap((g) => g.shots)
                        .every((s) => s.is_saved) ? (
                      <BookmarkCheck className="h-3 w-3" />
                    ) : (
                      <Bookmark className="h-3 w-3" />
                    )}
                    {saveBusy === `hour:${section.key}`
                      ? "Saving…"
                      : section.groups
                            .flatMap((g) => g.shots)
                            .every((s) => s.is_saved)
                        ? "Unsave hour"
                        : "Save hour"}
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                {section.groups.map((group) => (
                  <button
                    key={group.key}
                    type="button"
                    data-bucket={group.key}
                    onClick={() => openGroup(group.key)}
                    className="overflow-hidden rounded-lg border border-border bg-surface text-left transition hover:border-accent"
                  >
                    <div className="relative aspect-[16/9] max-h-28 bg-muted-bg sm:max-h-32">
                      <AuthImage
                        shotId={group.coverId}
                        alt=""
                        className="h-full w-full"
                      />
                      <span className="absolute right-1.5 top-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white">
                        {group.shots.length}
                      </span>
                      {group.shots.some((s) => s.is_saved) ? (
                        <span className="absolute left-1.5 top-1.5 rounded bg-accent/90 px-1.5 py-0.5 text-[10px] text-accent-fg">
                          Saved
                        </span>
                      ) : null}
                    </div>
                    <div className="px-2.5 py-1.5">
                      <div className="text-sm font-medium">
                        {group.timeRange}
                      </div>
                      <div className="truncate text-xs text-muted">
                        {group.deviceLabel ?? "Device"}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

function friendlyVideoError(raw: string): string {
  const trimmed = raw.trim();
  try {
    const parsed = JSON.parse(trimmed) as { detail?: unknown };
    if (typeof parsed.detail === "string" && parsed.detail.trim()) {
      return parsed.detail.trim();
    }
  } catch {
    /* response was not JSON */
  }
  if (/ffmpeg/i.test(trimmed)) {
    return "Video could not be built because ffmpeg is not available on the server.";
  }
  if (trimmed.length > 220) {
    return "Video could not be built for this clip. Wait for more screenshots, then try again.";
  }
  return trimmed || "Video could not be built for this clip.";
}

function VideoMode({
  cards,
  activeSegment,
  onSelectSegment,
  fps,
  loading,
}: {
  cards: {
    id: string;
    coverId: string;
    timeRange: string;
    deviceLabel?: string;
    frameCount: number;
    segment: VideoSegment;
  }[];
  activeSegment: VideoSegment | null;
  onSelectSegment: (id: string) => void;
  fps: number;
  loading: boolean;
}) {
  const videoPath = useMemo(() => {
    if (!activeSegment) return null;
    const q = new URLSearchParams({
      device_id: activeSegment.device_id,
      from_ts: activeSegment.start_at,
      to_ts: activeSegment.end_at,
      fps: String(fps),
    });
    return `/activity/video?${q}`;
  }, [activeSegment, fps]);

  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "encoding" | "ready" | "error">(
    "idle",
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let revoked: string | null = null;
    let cancelled = false;
    async function load() {
      if (!videoPath || !activeSegment) {
        setVideoUrl(null);
        setStatus("idle");
        return;
      }
      setStatus("encoding");
      setError(null);
      setVideoUrl(null);
      try {
        const token = getAccessToken();
        const res = await fetch(`${getApiBase()}${videoPath}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) {
          const text = await res.text();
          throw new Error(friendlyVideoError(text || res.statusText));
        }
        const blob = await res.blob();
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        revoked = url;
        setVideoUrl(url);
        setStatus("ready");
      } catch (e) {
        if (!cancelled) {
          setStatus("error");
          setError(
            e instanceof Error
              ? e.message
              : "Video could not be built for this clip.",
          );
        }
      }
    }
    load();
    return () => {
      cancelled = true;
      if (revoked) URL.revokeObjectURL(revoked);
    };
  }, [videoPath, activeSegment]);

  const hourSections = useMemo(() => groupVideoCardsByHour(cards), [cards]);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-border bg-surface text-sm text-muted">
        Loading clips…
      </div>
    );
  }

  if (cards.length === 0) {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-border bg-surface p-8 text-center text-sm text-muted">
        No video clips for this day.
      </div>
    );
  }

  return (
    <div className="grid h-full min-h-0 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(280px,360px)]">
      <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-black">
        <div className="flex min-h-0 flex-1 items-center justify-center bg-slate-950">
          {status === "encoding" ? (
            <p className="text-sm text-slate-400">Encoding MP4…</p>
          ) : status === "error" ? (
            <p className="max-w-md px-4 text-center text-sm text-red-300">
              {error ?? "Failed to build video"}
            </p>
          ) : videoUrl ? (
            // eslint-disable-next-line jsx-a11y/media-has-caption
            <video
              key={videoUrl}
              src={videoUrl}
              controls
              autoPlay
              className="max-h-full max-w-full"
            />
          ) : (
            <p className="text-sm text-slate-400">Select a clip</p>
          )}
        </div>
        <div className="shrink-0 border-t border-slate-800 bg-slate-900 px-3 py-2 text-xs text-slate-300">
          {activeSegment
            ? `${activeSegment.frame_count} frames · ${fps} fps · ${formatTimeRange(
                activeSegment.start_at,
                activeSegment.end_at,
              )}`
            : "—"}
        </div>
      </div>

      <aside className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-surface">
        <div className="shrink-0 border-b border-border px-3 py-2 text-xs font-medium uppercase tracking-wide text-muted">
          Clips by hour
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          <div className="flex flex-col gap-4">
            {hourSections.map((section) => (
              <section key={section.key}>
                <div className="mb-1.5 flex items-baseline justify-between gap-2 px-0.5">
                  <h3 className="text-xs font-semibold text-foreground">
                    {section.label}
                  </h3>
                  <span className="text-[10px] text-muted">
                    {section.cards.length} clip
                    {section.cards.length === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-2">
                  {section.cards.map((card) => {
                    const active = activeSegment?.id === card.id;
                    return (
                      <button
                        key={card.id}
                        type="button"
                        onClick={() => onSelectSegment(card.id)}
                        className={`overflow-hidden rounded-lg border text-left transition ${
                          active
                            ? "border-accent ring-1 ring-accent"
                            : "border-border hover:border-accent"
                        }`}
                      >
                        <div className="relative aspect-[16/9] max-h-24 bg-muted-bg">
                          {card.coverId ? (
                            <AuthImage
                              shotId={card.coverId}
                              alt=""
                              className="h-full w-full"
                            />
                          ) : (
                            <div className="flex h-full items-center justify-center text-xs text-muted">
                              No cover
                            </div>
                          )}
                          <span className="absolute right-1.5 top-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white">
                            {card.frameCount}
                          </span>
                        </div>
                        <div className="px-2.5 py-1.5">
                          <div className="text-sm font-medium">
                            {card.timeRange}
                          </div>
                          <div className="truncate text-xs text-muted">
                            {card.deviceLabel ?? "Device"} · ~
                            {Math.max(1, Math.round(card.frameCount / fps))}s
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        </div>
      </aside>
    </div>
  );
}

function MouseOverlay({
  shot,
  compact = false,
}: {
  shot: Shot;
  compact?: boolean;
}) {
  if (shot.mouse_x == null || shot.mouse_y == null) return null;
  const left = `${shot.mouse_x * 100}%`;
  const top = `${shot.mouse_y * 100}%`;
  const isClick =
    shot.mouse_action === "click" ||
    shot.mouse_action === "right_click" ||
    shot.mouse_action === "middle_click";
  const isDrag = shot.mouse_action === "drag";
  const size = compact ? 10 : 18;
  return (
    <>
      <div
        className="pointer-events-none absolute z-[5] -translate-x-1/2 -translate-y-1/2"
        style={{ left, top, width: size, height: size }}
        title={`mouse ${shot.mouse_action ?? "move"} (${shot.mouse_x.toFixed(2)}, ${shot.mouse_y.toFixed(2)})`}
      >
        <div
          className={`h-full w-full rounded-full border-2 ${
            isClick
              ? "border-amber-300 bg-amber-400/80"
              : isDrag
                ? "border-sky-300 bg-sky-400/70"
                : "border-white bg-teal-400/80"
          } shadow`}
        />
      </div>
      {!compact && shot.mouse_action && shot.mouse_action !== "move" ? (
        <div
          className="pointer-events-none absolute z-[5] -translate-y-1/2 rounded bg-black/70 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-white"
          style={{ left, top, marginLeft: 14 }}
        >
          {shot.mouse_action.replace("_", " ")}
        </div>
      ) : null}
    </>
  );
}

function AuthImage({
  shotId,
  alt,
  className,
  contain = false,
  eager = false,
}: {
  shotId: string;
  alt: string;
  className?: string;
  contain?: boolean;
  eager?: boolean;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [visible, setVisible] = useState(eager);
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (eager) {
      setVisible(true);
      return;
    }
    const node = hostRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "800px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [eager]);

  useEffect(() => {
    if (!visible || !shotId) return;
    let revoked: string | null = null;
    let cancelled = false;
    async function load() {
      setError(false);
      setUrl(null);
      const token = getAccessToken();
      const res = await fetch(`${getApiBase()}/screenshots/${shotId}/image`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok || cancelled) {
        if (!cancelled) setError(true);
        return;
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      revoked = objectUrl;
      if (!cancelled) setUrl(objectUrl);
    }
    load();
    return () => {
      cancelled = true;
      if (revoked) URL.revokeObjectURL(revoked);
    };
  }, [shotId, visible]);

  return (
    <div ref={hostRef} className={className}>
      {error ? (
        <div className="flex h-full w-full items-center justify-center bg-slate-900 text-xs text-slate-400">
          Failed
        </div>
      ) : !url ? (
        <div className="h-full w-full animate-pulse bg-muted-bg" />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={alt}
          className={`h-full w-full ${contain ? "object-contain" : "object-cover"}`}
        />
      )}
    </div>
  );
}

function formatTimeRange(startAt: string, endAt: string) {
  const start = new Date(startAt);
  const end = new Date(endAt);
  const opts: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
  };
  return `${start.toLocaleTimeString(undefined, opts)}–${end.toLocaleTimeString(undefined, opts)}`;
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function localDayKey(date: Date) {
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function todayKey() {
  return localDayKey(new Date());
}

function yesterdayKey() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return localDayKey(d);
}

function resolveDayKey(dayParam: string) {
  if (dayParam === "today" || !dayParam) return todayKey();
  if (dayParam === "yesterday") return yesterdayKey();
  if (/^\d{4}-\d{2}-\d{2}$/.test(dayParam)) return dayParam;
  return todayKey();
}

/** Local calendar-day bounds as ISO strings for API from_ts / to_ts. */
function localDayBounds(dayKey: string): { fromIso: string; toIso: string } {
  const [y, m, d] = dayKey.split("-").map(Number);
  const from = new Date(y, m - 1, d, 0, 0, 0, 0);
  const to = new Date(y, m - 1, d, 23, 59, 59, 999);
  return { fromIso: from.toISOString(), toIso: to.toISOString() };
}

const SCREENSHOT_PAGE_SIZE = 10000;
const SCREENSHOT_MAX_PAGES = 24;

/**
 * Walk newest→oldest pages for the selected day until a short page.
 * A single limit=10000 call only returns the evening of a busy day.
 */
async function fetchAllDayScreenshots(
  dayRange: { fromIso: string; toIso: string },
  deviceId: string,
): Promise<Shot[]> {
  const merged: Shot[] = [];
  const seen = new Set<string>();
  let toIso = dayRange.toIso;

  for (let page = 0; page < SCREENSHOT_MAX_PAGES; page++) {
    const batch: Shot[] = await apiFetch<Shot[]>(
      `/screenshots?limit=${SCREENSHOT_PAGE_SIZE}&include_mock=false` +
        `&from_ts=${encodeURIComponent(dayRange.fromIso)}` +
        `&to_ts=${encodeURIComponent(toIso)}` +
        (deviceId ? `&device_id=${encodeURIComponent(deviceId)}` : ""),
    );
    if (!batch.length) break;

    // API returns ascending within the page; page is the newest N in range.
    for (const shot of batch) {
      if (seen.has(shot.id)) continue;
      seen.add(shot.id);
      merged.push(shot);
    }

    if (batch.length < SCREENSHOT_PAGE_SIZE) break;

    const oldestMs = new Date(batch[0].captured_at).getTime() - 1;
    if (!Number.isFinite(oldestMs)) break;
    toIso = new Date(oldestMs).toISOString();
    if (new Date(toIso).getTime() < new Date(dayRange.fromIso).getTime()) break;
  }

  merged.sort((a, b) => (a.captured_at < b.captured_at ? -1 : 1));
  return merged;
}

/** All permanently saved screenshots (paginated newest→oldest). */
async function fetchSavedScreenshots(deviceId: string): Promise<Shot[]> {
  const merged: Shot[] = [];
  const seen = new Set<string>();
  let toIso: string | null = null;

  for (let page = 0; page < SCREENSHOT_MAX_PAGES; page++) {
    const batch: Shot[] = await apiFetch<Shot[]>(
      `/screenshots?limit=${SCREENSHOT_PAGE_SIZE}&include_mock=false&saved_only=true` +
        (deviceId ? `&device_id=${encodeURIComponent(deviceId)}` : "") +
        (toIso ? `&to_ts=${encodeURIComponent(toIso)}` : ""),
    );
    if (!batch.length) break;
    for (const shot of batch) {
      if (seen.has(shot.id)) continue;
      seen.add(shot.id);
      merged.push(shot);
    }
    if (batch.length < SCREENSHOT_PAGE_SIZE) break;
    const oldestMs = new Date(batch[0].captured_at).getTime() - 1;
    if (!Number.isFinite(oldestMs)) break;
    toIso = new Date(oldestMs).toISOString();
  }

  merged.sort((a, b) => (a.captured_at < b.captured_at ? -1 : 1));
  return merged;
}
