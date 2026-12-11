import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';

interface MediaRailProps {
  title: string;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  actionLabel?: string;
  onActionClick?: () => void;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  children: React.ReactNode;
}

export const MediaRail: React.FC<MediaRailProps> = React.memo(({
  title,
  icon,
  badge,
  actionLabel,
  onActionClick,
  collapsible = false,
  collapsed = false,
  onToggleCollapse,
  children,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const isCollapsed = Boolean(collapsible && collapsed);
  const [hasExpandedOnce, setHasExpandedOnce] = useState(!isCollapsed);

  useEffect(() => {
    if (!isCollapsed && !hasExpandedOnce) {
      setHasExpandedOnce(true);
    }
  }, [isCollapsed, hasExpandedOnce]);

  const shouldRenderBody = !isCollapsed || hasExpandedOnce;

  const updateScrollButtons = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nextLeft = el.scrollLeft > 8;
    const nextRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 8;
    setCanScrollLeft((prev) => (prev === nextLeft ? prev : nextLeft));
    setCanScrollRight((prev) => (prev === nextRight ? prev : nextRight));
  }, []);

  const handleRailScroll = useCallback(() => {
    if (rafIdRef.current !== null) return;
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      updateScrollButtons();
    });
  }, [updateScrollButtons]);

  const childCount = React.Children.count(children);

  useEffect(() => {
    if (isCollapsed || !shouldRenderBody) return;
    updateScrollButtons();
    const initRafId = window.requestAnimationFrame(() => updateScrollButtons());
    const el = scrollRef.current;
    if (!el) {
      return () => {
        window.cancelAnimationFrame(initRafId);
      };
    }
    const observer = new ResizeObserver(() => updateScrollButtons());
    observer.observe(el);
    return () => {
      window.cancelAnimationFrame(initRafId);
      observer.disconnect();
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [updateScrollButtons, childCount, isCollapsed, shouldRenderBody]);

  const scrollByPage = (direction: 'left' | 'right') => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = Math.max(320, el.clientWidth * 0.82);
    el.scrollBy({
      left: direction === 'left' ? -distance : distance,
      behavior: 'smooth',
    });
  };

  const railContent = (
    <>
      <div
        ref={scrollRef}
        onScroll={handleRailScroll}
        className="flex items-stretch overflow-x-auto scroll-smooth gap-4 lg:gap-5 pb-3 no-scrollbar"
      >
        {children}
      </div>

      {/* 左侧悬浮翻页按钮 */}
      {!isCollapsed && canScrollLeft && (
        <button
          type="button"
          onClick={() => scrollByPage('left')}
          className="absolute left-2.5 top-[42%] -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-white/95 dark:bg-[#1C1C1E]/95 text-[#1D1D1F] dark:text-white border border-black/[0.06] dark:border-white/[0.12] backdrop-blur-xl shadow-lg flex items-center justify-center opacity-0 group-hover/rail:opacity-100 hover:scale-105 transition-all cursor-pointer"
          title="向左滚动"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>
      )}

      {/* 右侧悬浮翻页按钮 */}
      {!isCollapsed && canScrollRight && (
        <button
          type="button"
          onClick={() => scrollByPage('right')}
          className="absolute right-2.5 top-[42%] -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-white/95 dark:bg-[#1C1C1E]/95 text-[#1D1D1F] dark:text-white border border-black/[0.06] dark:border-white/[0.12] backdrop-blur-xl shadow-lg flex items-center justify-center opacity-0 group-hover/rail:opacity-100 hover:scale-105 transition-all cursor-pointer"
          title="向右滚动"
        >
          <ChevronRight className="w-5 h-5" />
        </button>
      )}
    </>
  );

  return (
    <section className={collapsible ? 'group/rail' : 'space-y-3.5 group/rail'}>
      {/* 分区头部（Apple TV 风格：标题本身可点击，后缀轻盈右箭头） */}
      <div className="flex items-center justify-between gap-3">
        {onActionClick ? (
          <button
            type="button"
            onClick={onActionClick}
            title={actionLabel || '查看全部'}
            className="group/title inline-flex items-center space-x-1.5 text-left cursor-pointer min-w-0"
          >
            {icon && <span className="flex-shrink-0">{icon}</span>}
            <h2 className="text-[20px] sm:text-[22px] font-semibold tracking-[-0.015em] text-[#1D1D1F] dark:text-[#F5F5F7] truncate">
              {title}
            </h2>
            <ChevronRight className="w-4 h-4 text-[#86868B] dark:text-white/50 group-hover/title:text-[#1D1D1F] dark:group-hover/title:text-white group-hover/title:translate-x-0.5 transition-all flex-shrink-0" />
            {badge}
          </button>
        ) : (
          <div className="flex items-center space-x-2 min-w-0">
            {icon && <span className="flex-shrink-0">{icon}</span>}
            <h2 className="text-[20px] sm:text-[22px] font-semibold tracking-[-0.015em] text-[#1D1D1F] dark:text-[#F5F5F7] truncate">
              {title}
            </h2>
            {badge}
          </div>
        )}

        {collapsible && onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? `展开${title}` : `收起${title}`}
            title={isCollapsed ? `展开${title}` : `收起${title}`}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium text-[#515154] dark:text-white/65 bg-black/[0.04] hover:bg-black/[0.08] dark:bg-white/[0.06] dark:hover:bg-white/[0.12] hover:text-[#1D1D1F] dark:hover:text-white border border-black/[0.06] dark:border-white/[0.08] transition-colors duration-150 cursor-pointer flex-shrink-0"
          >
            <span>{isCollapsed ? '展开' : '收起'}</span>
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform duration-200 ${
                isCollapsed ? 'rotate-0' : 'rotate-180'
              }`}
            />
          </button>
        )}
      </div>

      {/* 横向滚动轨道 */}
      {collapsible ? (
        <div
          className={`grid transition-[grid-template-rows,opacity,visibility] duration-200 ease-out ${
            isCollapsed
              ? 'grid-rows-[0fr] opacity-0 pointer-events-none invisible'
              : 'grid-rows-[1fr] opacity-100 visible'
          }`}
          aria-hidden={isCollapsed}
        >
          <div className="overflow-hidden min-h-0">
            {shouldRenderBody && <div className="relative pt-3.5">{railContent}</div>}
          </div>
        </div>
      ) : (
        <div className="relative">{railContent}</div>
      )}
    </section>
  );
});

export default MediaRail;
