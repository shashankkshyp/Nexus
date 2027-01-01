"use client";

import { useCallback, useEffect, useRef } from "react";
import type { AllotmentHandle } from "allotment";

interface UseAccessibleAllotmentOptions {
  label: string;
  minSizes: [number, number];
  defaultSizes: [number, number];
  stepSize?: number;
  storageKey?: string;
  maxFirstPaneSize?: number;
}

interface SanitizeOptions {
  minSizes: [number, number];
  maxFirstPaneSize?: number;
}

export function sanitizePanelSizes(
  raw: unknown,
  { minSizes, maxFirstPaneSize }: SanitizeOptions,
): [number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const first = raw[0];
  const second = raw[1];

  if (
    typeof first !== "number" ||
    typeof second !== "number" ||
    !Number.isFinite(first) ||
    !Number.isFinite(second) ||
    first <= 0 ||
    second <= 0
  ) {
    return null;
  }

  const minFirst = minSizes[0];
  const minSecond = minSizes[1];
  const total = first + second;
  const maxFirst =
    typeof maxFirstPaneSize === "number" && Number.isFinite(maxFirstPaneSize)
      ? Math.max(minFirst, Math.min(maxFirstPaneSize, total - minSecond))
      : Math.max(minFirst, total - minSecond);

  const clampedFirst = Math.round(Math.min(maxFirst, Math.max(minFirst, first)));
  const clampedSecond = Math.round(Math.max(minSecond, total - clampedFirst));
  return [clampedFirst, clampedSecond];
}

export function loadPersistedPanelSizes(
  storageKey: string,
  options: SanitizeOptions,
): [number, number] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return sanitizePanelSizes(parsed, options);
  } catch {
    return null;
  }
}

export function savePersistedPanelSizes(
  storageKey: string,
  sizes: number[],
  options: SanitizeOptions,
): void {
  if (typeof window === "undefined") return;
  const sanitized = sanitizePanelSizes(sizes, options);
  if (!sanitized) return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(sanitized));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function clearPersistedPanelSizes(storageKey: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(storageKey);
  } catch {
    // Ignore storage errors
  }
}

export const useAccessibleAllotment = ({
  label,
  minSizes,
  defaultSizes,
  stepSize = 24,
  storageKey,
  maxFirstPaneSize,
}: UseAccessibleAllotmentOptions) => {
  const minimumFirstPaneSize = minSizes[0];
  const minimumSecondPaneSize = minSizes[1];
  const defaultFirstPaneSize = defaultSizes[0];
  const defaultSecondPaneSize = defaultSizes[1];
  const allotmentRef = useRef<AllotmentHandle>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const sizesRef = useRef<number[]>(defaultSizes);
  const hasMeasuredLayoutRef = useRef(false);
  const isRestoringRef = useRef(false);

  const getSizing = useCallback(() => {
    const container = containerRef.current;
    const fallbackTotal = sizesRef.current.reduce((total, size) => total + size, 0);
    const measuredTotal = container?.clientWidth ?? 0;
    const sash = container?.querySelector<HTMLElement>(".sash");
    const sashSize = sash
      ? sash.offsetWidth || sash.getBoundingClientRect().width || 8
      : 8;
    // The container can change size without an Allotment onChange event.
    // Always prefer its current measurement so keyboard resizing and ARIA
    // bounds do not keep using the width from before a viewport resize.
    const total = measuredTotal
      ? Math.max(0, measuredTotal - sashSize)
      : fallbackTotal;
    const currentFirstSize = hasMeasuredLayoutRef.current
      ? sizesRef.current[0]
      : total * (defaultFirstPaneSize / (defaultFirstPaneSize + defaultSecondPaneSize));
    const minimumFirstSize = Math.min(minimumFirstPaneSize, Math.max(0, total - minimumSecondPaneSize));
    const maximumFirstSize = Math.max(minimumFirstSize, total - minimumSecondPaneSize);

    return {
      total,
      currentFirstSize: Math.min(maximumFirstSize, Math.max(minimumFirstSize, currentFirstSize)),
      minimumFirstSize,
      maximumFirstSize,
    };
  }, [defaultFirstPaneSize, defaultSecondPaneSize, minimumFirstPaneSize, minimumSecondPaneSize]);

  const updateSeparatorAttributes = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    const { currentFirstSize, maximumFirstSize } = getSizing();
    container.querySelectorAll<HTMLElement>(".sash").forEach((separator) => {
      separator.setAttribute("role", "separator");
      separator.setAttribute("tabindex", "0");
      separator.setAttribute("aria-label", label);
      separator.setAttribute("aria-orientation", "vertical");
      // The sidebar panes intentionally support Allotment's snap-to-collapse behavior.
      separator.setAttribute("aria-valuemin", "0");
      separator.setAttribute("aria-valuemax", String(Math.round(maximumFirstSize)));
      separator.setAttribute("aria-valuenow", String(Math.round(currentFirstSize)));
      separator.setAttribute(
        "aria-valuetext",
        currentFirstSize < 1 ? "Collapsed" : `${Math.round(currentFirstSize)} pixels`,
      );
    });
  }, [getSizing, label]);

  const handleChange = useCallback((sizes: number[]) => {
    sizesRef.current = sizes;
    hasMeasuredLayoutRef.current = true;
    if (storageKey && !isRestoringRef.current) {
      savePersistedPanelSizes(storageKey, sizes, {
        minSizes: [minimumFirstPaneSize, minimumSecondPaneSize],
        maxFirstPaneSize,
      });
    }
    updateSeparatorAttributes();
  }, [maxFirstPaneSize, minimumFirstPaneSize, minimumSecondPaneSize, storageKey, updateSeparatorAttributes]);

  const resetLayout = useCallback(() => {
    if (storageKey) {
      clearPersistedPanelSizes(storageKey);
    }
    sizesRef.current = [defaultFirstPaneSize, defaultSecondPaneSize];
    hasMeasuredLayoutRef.current = false;
    allotmentRef.current?.reset();
    updateSeparatorAttributes();
  }, [defaultFirstPaneSize, defaultSecondPaneSize, storageKey, updateSeparatorAttributes]);

  // Restore persisted panel sizes after mount (SSR-safe)
  useEffect(() => {
    if (!storageKey) return;
    const restored = loadPersistedPanelSizes(storageKey, {
      minSizes: [minimumFirstPaneSize, minimumSecondPaneSize],
      maxFirstPaneSize,
    });
    if (!restored) return;

    isRestoringRef.current = true;
    sizesRef.current = restored;
    hasMeasuredLayoutRef.current = true;
    allotmentRef.current?.resize(restored);
    updateSeparatorAttributes();
    isRestoringRef.current = false;
  }, [maxFirstPaneSize, minimumFirstPaneSize, minimumSecondPaneSize, storageKey, updateSeparatorAttributes]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      const isDecrease = event.key === "ArrowLeft";
      const isIncrease = event.key === "ArrowRight";
      const isHome = event.key === "Home";
      const isEnd = event.key === "End";

      if (!isDecrease && !isIncrease && !isHome && !isEnd) return;

      event.preventDefault();

      const { total, currentFirstSize, minimumFirstSize, maximumFirstSize } = getSizing();
      if (!total) return;

      const step = event.shiftKey ? stepSize * 4 : stepSize;
      const requestedSize = isHome
        ? minimumFirstSize
        : isEnd
          ? maximumFirstSize
          : currentFirstSize + (isIncrease ? step : -step);
      const nextFirstSize = Math.min(
        maximumFirstSize,
        Math.max(minimumFirstSize, requestedSize),
      );
      const nextSizes = [nextFirstSize, total - nextFirstSize];

      sizesRef.current = nextSizes;
      hasMeasuredLayoutRef.current = true;
      allotmentRef.current?.resize(nextSizes);
      if (storageKey) {
        savePersistedPanelSizes(storageKey, nextSizes, {
          minSizes: [minimumFirstPaneSize, minimumSecondPaneSize],
          maxFirstPaneSize,
        });
      }
      updateSeparatorAttributes();
    };

    const decorateSeparators = () => {
      container.querySelectorAll<HTMLElement>(".sash").forEach((separator) => {
        separator.addEventListener("keydown", handleKeyDown);
      });
      updateSeparatorAttributes();
    };

    const mutationObserver = new MutationObserver(decorateSeparators);
    mutationObserver.observe(container, { childList: true, subtree: true });

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(decorateSeparators);
    resizeObserver?.observe(container);

    // ResizeObserver tracks element-level changes. Keep a window fallback too
    // so viewport changes refresh the separator bounds in environments that
    // do not provide ResizeObserver (including the DOM test environment).
    const handleWindowResize = () => updateSeparatorAttributes();
    window.addEventListener("resize", handleWindowResize);

    decorateSeparators();

    return () => {
      mutationObserver.disconnect();
      resizeObserver?.disconnect();
      window.removeEventListener("resize", handleWindowResize);
      container.querySelectorAll<HTMLElement>(".sash").forEach((separator) => {
        separator.removeEventListener("keydown", handleKeyDown);
      });
    };
  }, [getSizing, maxFirstPaneSize, minimumFirstPaneSize, minimumSecondPaneSize, stepSize, storageKey, updateSeparatorAttributes]);

  return { allotmentRef, containerRef, onChange: handleChange, resetLayout };
};
