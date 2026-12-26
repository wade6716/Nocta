import React, { useEffect, useRef, useState } from 'react';
import { Info } from 'lucide-react';

export interface InfoHintProps {
  content?: React.ReactNode;
  children?: React.ReactNode;
  title?: string;
  surface?: 'default' | 'player';
  align?: 'left' | 'right' | 'center';
  placement?: 'top' | 'bottom';
  size?: 'xs' | 'sm';
  className?: string;
  ariaLabel?: string;
}

/**
 * 轻量级信息提示按钮：将补充说明收进点击弹出的浮层，减少界面文字堆砌。
 */
export const InfoHint: React.FC<InfoHintProps> = ({
  content,
  children,
  title,
  surface = 'default',
  align = 'center',
  placement = 'top',
  size = 'sm',
  className = '',
  ariaLabel = '查看说明',
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const body = content ?? children;
  if (!body) return null;

  const buttonSizeClass = size === 'xs' ? 'w-4 h-4' : 'w-[18px] h-[18px]';
  const iconSizeClass = size === 'xs' ? 'w-3 h-3' : 'w-3.5 h-3.5';

  const buttonSurfaceClass =
    surface === 'player'
      ? 'text-[#6E6E73] hover:text-[#1D1D1F] hover:bg-black/[0.06] dark:text-white/55 dark:hover:text-white dark:hover:bg-white/10'
      : 'text-[#86868B] hover:text-[#1D1D1F] hover:bg-black/5 dark:text-white/50 dark:hover:text-white dark:hover:bg-white/10';

  const popoverSurfaceClass =
    surface === 'player'
      ? 'bg-white/[0.97] text-[#1D1D1F] border border-black/[0.12] dark:bg-[#141416]/[0.96] dark:text-white/90 dark:border-white/15 shadow-none'
      : 'bg-white dark:bg-[#1C1C1E] text-[#3A3A3C] dark:text-white/85 border border-black/10 dark:border-white/15 shadow-lg';

  const alignClass =
    align === 'left'
      ? 'left-0'
      : align === 'right'
        ? 'right-0'
        : 'left-1/2 -translate-x-1/2';

  const placementClass =
    placement === 'bottom' ? 'top-full mt-2' : 'bottom-full mb-2';

  return (
    <div
      ref={rootRef}
      className={`relative inline-flex items-center shrink-0 ${className}`}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        title={ariaLabel}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
        className={`inline-flex items-center justify-center rounded-full transition cursor-pointer ${buttonSizeClass} ${buttonSurfaceClass}`}
      >
        <Info className={iconSizeClass} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={title || ariaLabel}
          className={`absolute z-[60] w-64 max-w-[280px] text-xs leading-relaxed p-3 rounded-xl text-left font-normal whitespace-normal ${popoverSurfaceClass} ${alignClass} ${placementClass}`}
        >
          {title && (
            <div className="font-semibold mb-1 text-[#1D1D1F] dark:text-white">
              {title}
            </div>
          )}
          <div>{body}</div>
        </div>
      )}
    </div>
  );
};
