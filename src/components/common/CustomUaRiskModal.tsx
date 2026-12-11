import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ShieldAlert, TriangleAlert, X } from 'lucide-react';
import { resolveEmbyClientName } from '../../api/embyClient';

export interface CustomUaRiskModalProps {
  isOpen: boolean;
  targetUserAgent: string;
  targetClientName?: string;
  countdownSeconds?: number;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * 修改或模拟其他客户端 User-Agent 前的强制风险确认弹窗。
 * 强制倒计时阅读 5 秒后才允许用户主动确认生效；不确认则不改写任何配置。
 */
export const CustomUaRiskModal: React.FC<CustomUaRiskModalProps> = ({
  isOpen,
  targetUserAgent,
  targetClientName,
  countdownSeconds = 5,
  onCancel,
  onConfirm,
}) => {
  const [remaining, setRemaining] = useState(countdownSeconds);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    setRemaining(countdownSeconds);
    if (!isOpen) return;

    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && activeEl !== document.body) {
      activeEl.blur();
    }
    dialogRef.current?.focus({ preventScroll: true });
  }, [isOpen, targetUserAgent, countdownSeconds]);

  useEffect(() => {
    if (!isOpen || countdownSeconds <= 0) return;

    const timer = window.setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [isOpen, targetUserAgent, countdownSeconds]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!dialogRef.current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
          return;
        }
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  const trimmedUa = targetUserAgent.trim();
  const displayClientName =
    targetClientName || resolveEmbyClientName(trimmedUa || undefined);

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center p-4 bg-black/75 select-none"
      onClick={onCancel}
      role="dialog"
      aria-modal="true"
      aria-labelledby="custom-ua-risk-title"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="w-full max-w-lg rounded-2xl bg-white dark:bg-[#131826] border border-amber-500/45 dark:border-amber-500/40 text-[#1D1D1F] dark:text-slate-100 overflow-hidden outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 警示头部 */}
        <div className="px-5 py-4 bg-amber-500/10 dark:bg-amber-500/15 border-b border-amber-500/25 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center flex-shrink-0 text-amber-600 dark:text-amber-300">
              <ShieldAlert className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3
                id="custom-ua-risk-title"
                className="text-sm font-bold text-[#1D1D1F] dark:text-white truncate"
              >
                自定义 / 模拟其他客户端风险提示
              </h3>
              <p className="text-[11px] text-amber-800 dark:text-amber-200/80">
                请仔细阅读以下条款，倒计时结束后方可继续
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1.5 rounded-lg text-black/50 hover:text-black hover:bg-black/5 dark:text-white/50 dark:hover:text-white dark:hover:bg-white/10 transition cursor-pointer flex-shrink-0"
            title="取消"
            aria-label="关闭风险提示"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* 即将生效的目标标识预览 */}
          <div className="rounded-xl bg-black/[0.04] dark:bg-black/35 border border-black/[0.08] dark:border-white/10 p-3 space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-[#6E6E73] dark:text-slate-400">即将应用的客户端标识</span>
              <span className="px-2 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 font-semibold">
                Client: {displayClientName}
              </span>
            </div>
            <div className="text-xs font-mono text-[#1D1D1F] dark:text-slate-200 break-all leading-relaxed">
              {trimmedUa}
            </div>
          </div>

          {/* 醒目风险条款 */}
          <div className="rounded-xl bg-red-500/[0.06] dark:bg-red-500/10 border border-red-500/25 dark:border-red-500/30 p-3.5 space-y-2.5 text-xs leading-relaxed">
            <div className="flex items-start gap-2 text-red-700 dark:text-red-300 font-semibold">
              <TriangleAlert className="w-4 h-4 flex-shrink-0 mt-0.5" />
              <span>继续修改为非默认 User-Agent 前，请确认以下风险：</span>
            </div>
            <ul className="space-y-1.5 pl-5 list-disc text-[#3A3A3C] dark:text-slate-200">
              <li>
                <span className="font-semibold text-red-700 dark:text-red-300">
                  封号与风控风险：
                </span>
                部分 Emby 公益服、私服或反代规则明确禁止伪装、模拟其他客户端，使用非官方默认标识可能导致账号被封禁、限流或拒绝服务。
              </li>
              <li>
                <span className="font-semibold text-[#1D1D1F] dark:text-white">
                  程序绝不自动切换 UA：
                </span>
                Nocta 不会在任何情况下（包括播放失败或请求被拒时）自动尝试或切换为其他客户端标识，仅严格使用您主动确认的标识。
              </li>
              <li>
                <span className="font-semibold text-[#1D1D1F] dark:text-white">
                  责任自负与范围限制：
                </span>
                继续操作即代表您已充分知晓风险并自行承担后果；受 WebView 内核限制，HTML5 播放内核与音乐空间媒体流无法改写 UA，日常建议保持默认 Nocta 标识。
              </li>
            </ul>
          </div>
        </div>

        {/* 底部操作按钮 */}
        <div className="px-5 py-3.5 bg-black/[0.02] dark:bg-white/[0.02] border-t border-black/[0.06] dark:border-white/10 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 rounded-xl text-xs font-medium bg-black/[0.06] hover:bg-black/10 text-[#1D1D1F] dark:bg-white/10 dark:hover:bg-white/15 dark:text-slate-200 transition cursor-pointer"
          >
            取消修改
          </button>
          <button
            type="button"
            disabled={remaining > 0}
            onClick={onConfirm}
            className={`px-4 py-2 rounded-xl text-xs font-semibold tabular-nums transition ${
              remaining > 0
                ? 'bg-amber-500/20 text-amber-800/60 dark:bg-amber-500/15 dark:text-amber-200/50 border border-amber-500/20 cursor-not-allowed'
                : 'bg-amber-500 hover:bg-amber-400 text-[#1D1D1F] font-bold cursor-pointer'
            }`}
          >
            {remaining > 0
              ? `请仔细阅读风险提示 (${remaining}s)`
              : '我已知晓风险并继续使用'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default CustomUaRiskModal;
