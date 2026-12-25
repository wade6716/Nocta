import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

export interface VirtualRange {
  startIndex: number;
  endIndex: number;
  paddingTop: number;
  paddingBottom: number;
  totalHeight: number;
}

/**
 * 纯函数计算虚拟窗口可见范围与上下占位高度（可用于列表与等高网格行）
 */
export function computeVirtualRange(params: {
  rowCount: number;
  rowHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}): VirtualRange {
  const rowCount = Math.max(0, Math.floor(params.rowCount));
  const rowHeight = Math.max(1, params.rowHeight);
  const overscan = Math.max(0, Math.floor(params.overscan ?? 4));
  const totalHeight = rowCount * rowHeight;

  if (rowCount === 0) {
    return {
      startIndex: 0,
      endIndex: -1,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
    };
  }

  const safeViewport = Math.max(rowHeight, params.viewportHeight || rowHeight * 6);
  const safeScrollTop = Math.max(0, Math.min(params.scrollTop || 0, totalHeight));

  const rawStart = Math.floor(safeScrollTop / rowHeight);
  const rawEnd = Math.ceil((safeScrollTop + safeViewport) / rowHeight) - 1;

  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(rowCount - 1, Math.max(startIndex, rawEnd + overscan));

  const paddingTop = startIndex * rowHeight;
  const paddingBottom = Math.max(0, (rowCount - 1 - endIndex) * rowHeight);

  return {
    startIndex,
    endIndex,
    paddingTop,
    paddingBottom,
    totalHeight,
  };
}

/**
 * 向上查找最近的纵向滚动容器（兼容 App Shell 内层滚动容器）
 */
export function findNearestScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node) {
    const style = window.getComputedStyle(node);
    const oy = style.overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
      return node;
    }
    node = node.parentElement;
  }
  return document.documentElement;
}

export interface UseVirtualListOptions {
  count: number;
  itemHeight: number;
  overscan?: number;
  enabled?: boolean;
  /** 若提供则直接使用该滚动容器，否则自动查找锚点最近的滚动父容器 */
  scrollContainerRef?: React.RefObject<HTMLElement | null>;
}

export function useVirtualList(options: UseVirtualListOptions) {
  const {
    count,
    itemHeight,
    overscan = 6,
    enabled = true,
    scrollContainerRef,
  } = options;

  const anchorRef = useRef<HTMLDivElement | null>(null);
  const resolvedContainerRef = useRef<HTMLElement | null>(null);
  const [metrics, setMetrics] = useState({ scrollTop: 0, viewportHeight: 600 });

  useEffect(() => {
    if (!enabled) return;

    const anchor = anchorRef.current;
    const container = scrollContainerRef?.current || findNearestScrollParent(anchor);
    if (!container) return;
    resolvedContainerRef.current = container;

    let rafId: number | null = null;
    const measure = () => {
      rafId = null;
      const containerRect = container.getBoundingClientRect();
      const anchorEl = anchorRef.current;
      let relativeScrollTop = container.scrollTop;
      if (anchorEl && anchorEl !== container) {
        const anchorRect = anchorEl.getBoundingClientRect();
        // 计算内容区顶部相对滚动容器视口顶部的滚过距离
        relativeScrollTop = Math.max(0, containerRect.top - anchorRect.top);
      }
      const vh = container.clientHeight || window.innerHeight || 600;
      setMetrics((prev) =>
        Math.abs(prev.scrollTop - relativeScrollTop) < 4 &&
        Math.abs(prev.viewportHeight - vh) < 4
          ? prev
          : { scrollTop: relativeScrollTop, viewportHeight: vh }
      );
    };

    const scheduleMeasure = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(measure);
    };

    measure();
    container.addEventListener('scroll', scheduleMeasure, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(scheduleMeasure);
      ro.observe(container);
    }

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      container.removeEventListener('scroll', scheduleMeasure);
      ro?.disconnect();
    };
  }, [enabled, scrollContainerRef, count]);

  const range = useMemo<VirtualRange>(() => {
    if (!enabled) {
      return {
        startIndex: 0,
        endIndex: count - 1,
        paddingTop: 0,
        paddingBottom: 0,
        totalHeight: count * itemHeight,
      };
    }
    return computeVirtualRange({
      rowCount: count,
      rowHeight: itemHeight,
      scrollTop: metrics.scrollTop,
      viewportHeight: metrics.viewportHeight,
      overscan,
    });
  }, [enabled, count, itemHeight, metrics.scrollTop, metrics.viewportHeight, overscan]);

  const scrollToIndex = useCallback(
    (index: number, align: 'center' | 'start' = 'center', behavior: ScrollBehavior = 'smooth') => {
      const container = scrollContainerRef?.current || resolvedContainerRef.current;
      if (!container || index < 0 || index >= count) return;
      const anchorEl = anchorRef.current;
      let baseOffset = 0;
      if (anchorEl && anchorEl !== container) {
        const containerRect = container.getBoundingClientRect();
        const anchorRect = anchorEl.getBoundingClientRect();
        baseOffset = anchorRect.top - containerRect.top + container.scrollTop;
      }
      const itemTop = baseOffset + index * itemHeight;
      const targetTop =
        align === 'center'
          ? itemTop - (container.clientHeight - itemHeight) / 2
          : itemTop;
      container.scrollTo({
        top: Math.max(0, targetTop),
        behavior,
      });
    },
    [count, itemHeight, scrollContainerRef]
  );

  return {
    anchorRef,
    startIndex: range.startIndex,
    endIndex: range.endIndex,
    paddingTop: range.paddingTop,
    paddingBottom: range.paddingBottom,
    totalHeight: range.totalHeight,
    scrollToIndex,
  };
}

/**
 * 匹配 LibraryPage Tailwind 断点的列数计算（2 / sm:3 / md:4 / lg:5 / xl:6 / 2xl:7）
 */
export function resolvePosterGridColumns(viewportWidth: number): number {
  if (viewportWidth >= 1536) return 7;
  if (viewportWidth >= 1280) return 6;
  if (viewportWidth >= 1024) return 5;
  if (viewportWidth >= 768) return 4;
  if (viewportWidth >= 640) return 3;
  return 2;
}

/**
 * 匹配 SearchPage Tailwind 断点的列数计算（2 / sm:3 / md:4 / lg:6）
 */
export function resolveSearchGridColumns(viewportWidth: number): number {
  if (viewportWidth >= 1024) return 6;
  if (viewportWidth >= 768) return 4;
  if (viewportWidth >= 640) return 3;
  return 2;
}

export interface UseVirtualPosterGridOptions {
  itemCount: number;
  enabled?: boolean;
  /** Keep-Alive 隐藏态传 false：保留上次裁剪窗口与占位高度，同时暂停滚动/Resize 监听避免 0x0 误测量 */
  active?: boolean;
  gapPx?: number;
  metaHeightPx?: number;
  overscanRows?: number;
  resolveColumns?: (viewportWidth: number) => number;
}

export function useVirtualPosterGrid(options: UseVirtualPosterGridOptions) {
  const {
    itemCount,
    enabled = true,
    active = true,
    gapPx = 20,
    metaHeightPx = 56,
    overscanRows = 3,
    resolveColumns = resolvePosterGridColumns,
  } = options;

  const [gridNode, setGridNode] = useState<HTMLDivElement | null>(null);
  const gridRef = useCallback((node: HTMLDivElement | null) => {
    setGridNode(node);
  }, []);
  const resolveColumnsRef = useRef(resolveColumns);
  resolveColumnsRef.current = resolveColumns;
  const [layout, setLayout] = useState(() => ({
    columns: typeof window !== 'undefined' ? resolveColumns(window.innerWidth) : 5,
    gridWidth: typeof window !== 'undefined' ? Math.max(320, window.innerWidth - 280) : 1000,
    scrollTop: 0,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 800,
    measuredRowHeight: 0,
  }));

  useLayoutEffect(() => {
    if (!enabled || !active || !gridNode) return;
    const gridEl = gridNode;
    const scrollParent = findNearestScrollParent(gridEl);
    if (!scrollParent) return;

    let rafId: number | null = null;
    let observedChild: Element | null = null;
    let ro: ResizeObserver | null = null;

    const syncObservedChild = () => {
      if (!ro) return;
      const firstChild = gridEl.firstElementChild;
      if (firstChild !== observedChild) {
        if (observedChild) ro.unobserve(observedChild);
        observedChild = firstChild;
        if (observedChild) ro.observe(observedChild);
      }
    };

    const measure = () => {
      rafId = null;
      syncObservedChild();
      const gRect = gridEl.getBoundingClientRect();
      const sRect = scrollParent.getBoundingClientRect();
      const relativeTop = Math.max(0, sRect.top - gRect.top);
      const nextCols = resolveColumnsRef.current(window.innerWidth);
      const nextWidth = Math.max(240, gridEl.clientWidth || sRect.width);
      const nextVh = scrollParent.clientHeight || window.innerHeight || 800;

      const firstChild = gridEl.firstElementChild as HTMLElement | null;
      const firstChildHeight = firstChild ? firstChild.getBoundingClientRect().height : 0;
      const nextMeasuredRowHeight = firstChildHeight > 40 ? firstChildHeight + gapPx : 0;

      setLayout((prev) => {
        const effectiveMeasured =
          nextMeasuredRowHeight > 0 ? nextMeasuredRowHeight : prev.measuredRowHeight;
        if (
          prev.columns === nextCols &&
          Math.abs(prev.gridWidth - nextWidth) < 4 &&
          Math.abs(prev.scrollTop - relativeTop) < 8 &&
          Math.abs(prev.viewportHeight - nextVh) < 8 &&
          Math.abs(prev.measuredRowHeight - effectiveMeasured) < 0.5
        ) {
          return prev;
        }
        return {
          columns: nextCols,
          gridWidth: nextWidth,
          scrollTop: relativeTop,
          viewportHeight: nextVh,
          measuredRowHeight: effectiveMeasured,
        };
      });
    };

    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(measure);
    };

    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(schedule);
      ro.observe(gridEl);
      ro.observe(scrollParent);
      syncObservedChild();
    }

    measure();
    // Keep-Alive 恢复激活时父容器 useLayoutEffect 可能晚于子组件恢复 scrollTop，补一帧校验避免首帧闪烁
    schedule();
    scrollParent.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      scrollParent.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      ro?.disconnect();
      observedChild = null;
    };
  }, [enabled, active, itemCount, gridNode, gapPx]);

  const cardWidth = Math.max(
    80,
    (layout.gridWidth - gapPx * Math.max(0, layout.columns - 1)) / Math.max(1, layout.columns)
  );
  const estimatedRowHeight = Math.round(cardWidth * 1.5 + metaHeightPx + gapPx);
  const rowHeight =
    layout.measuredRowHeight > 40 ? layout.measuredRowHeight : estimatedRowHeight;
  const rowCount = Math.ceil(itemCount / Math.max(1, layout.columns));

  const range = useMemo<VirtualRange>(() => {
    if (!enabled) {
      return {
        startIndex: 0,
        endIndex: rowCount - 1,
        paddingTop: 0,
        paddingBottom: 0,
        totalHeight: rowCount * rowHeight,
      };
    }
    return computeVirtualRange({
      rowCount,
      rowHeight,
      scrollTop: layout.scrollTop,
      viewportHeight: layout.viewportHeight,
      overscan: overscanRows,
    });
  }, [enabled, rowCount, rowHeight, layout.scrollTop, layout.viewportHeight, overscanRows]);

  const startItemIndex = enabled ? range.startIndex * layout.columns : 0;
  const endItemIndex = enabled
    ? Math.min(itemCount - 1, (range.endIndex + 1) * layout.columns - 1)
    : itemCount - 1;

  return {
    gridRef,
    startItemIndex,
    endItemIndex,
    paddingTop: enabled ? range.paddingTop : 0,
    paddingBottom: enabled ? range.paddingBottom : 0,
  };
}
