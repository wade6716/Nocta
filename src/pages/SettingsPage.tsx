import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  FolderSync,
  Globe,
  Info,
  MessagesSquare,
  Palette,
  PlaySquare,
  ScrollText,
  Server,
  Sliders,
} from 'lucide-react';
import { hasUnignoredUpdate, useUpdaterStore } from '../stores/useUpdaterStore';
import { TabKey } from './settings/types';
import { AppearanceTab } from './settings/AppearanceTab';
import { ServersTab } from './settings/ServersTab';
import { DanmuNodesTab } from './settings/DanmuNodesTab';
import { DanmakuPrefTab } from './settings/DanmakuPrefTab';
import { PlaybackTab } from './settings/PlaybackTab';
import { NetworkTab } from './settings/NetworkTab';
import { SyncTab } from './settings/SyncTab';
import { LogsTab } from './settings/LogsTab';
import { AboutTab } from './settings/AboutTab';

const NAV_ITEMS: Array<{
  id: TabKey;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  isAbout?: boolean;
}> = [
  { id: 'appearance', label: '外观与主题', icon: Palette },
  { id: 'servers', label: 'Emby 服务器', icon: Server },
  { id: 'danmu', label: '弹幕服务', icon: MessagesSquare },
  { id: 'danmaku_pref', label: '弹幕偏好', icon: Sliders },
  { id: 'playback', label: '播放设置', icon: PlaySquare },
  { id: 'network', label: '网络与代理', icon: Globe },
  { id: 'sync', label: '配置同步与备份', icon: FolderSync },
  { id: 'logs', label: '日志与诊断', icon: ScrollText },
  { id: 'about', label: '关于与更新', icon: Info, isAbout: true },
];

const VALID_TABS = new Set<TabKey>(NAV_ITEMS.map((n) => n.id));
function resolveTabParam(raw: string | null): TabKey {
  return raw && VALID_TABS.has(raw as TabKey) ? (raw as TabKey) : 'appearance';
}

export const SettingsPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = resolveTabParam(searchParams.get('tab'));
  const [activeTab, setActiveTab] = useState<TabKey>(initialTab);
  const hasPendingUpdateBadge = useUpdaterStore(hasUnignoredUpdate);

  useEffect(() => {
    const editServerId = searchParams.get('editServer');
    if (editServerId) {
      setActiveTab('servers');
      return;
    }
    const rawTab = searchParams.get('tab');
    if (rawTab) {
      const nextTab = resolveTabParam(rawTab);
      setActiveTab((prev) => (prev === nextTab ? prev : nextTab));
    }
  }, [searchParams]);

  const handleTabChange = (tab: TabKey) => {
    setActiveTab(tab);
    setSearchParams({ tab }, { replace: true });
  };

  return (
    <div className="w-full min-h-full py-6 px-8">
      {/* 顶部标题栏 */}
      <div className="flex items-center space-x-4 mb-8">
        <button
          onClick={() => navigate('/')}
          className="p-2.5 rounded-full bg-surface hover:bg-white/10 text-gray-300 hover:text-white transition cursor-pointer flex-shrink-0"
          title="返回媒体库"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <h1 className="text-xl font-bold text-white tracking-tight">系统设置</h1>
          <p className="text-xs text-gray-400 mt-0.5">
            管理服务器、弹幕、播放与网络偏好
          </p>
        </div>
      </div>

      {/* 主体双栏布局 */}
      <div className="flex flex-col md:flex-row gap-6 max-w-6xl mx-auto">
        {/* 左侧导航栏 */}
        <div className="w-full md:w-60 flex-shrink-0 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            const hasBadge = item.isAbout && hasPendingUpdateBadge;
            return (
              <button
                key={item.id}
                onClick={() => handleTabChange(item.id)}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-xs font-medium transition cursor-pointer text-left ${
                  isActive
                    ? 'bg-primary text-white shadow-lg shadow-primary/20'
                    : 'text-gray-400 hover:text-white hover:bg-white/5'
                }`}
              >
                <span className="flex items-center space-x-3">
                  <Icon className="w-4 h-4 flex-shrink-0" />
                  <span>{item.label}</span>
                </span>
                {hasBadge && (
                  <span
                    className={`w-2 h-2 rounded-full ${
                      isActive ? 'bg-white' : 'bg-[#38BDF8] animate-pulse'
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>

        {/* 右侧面板容器（按需挂载当前 Tab，非激活 Tab 零 Store 订阅） */}
        <div className="flex-1 glass-surface rounded-2xl p-6 min-h-[520px]">
          {activeTab === 'appearance' && <AppearanceTab />}
          {activeTab === 'servers' && <ServersTab />}
          {activeTab === 'danmu' && <DanmuNodesTab />}
          {activeTab === 'danmaku_pref' && <DanmakuPrefTab />}
          {activeTab === 'playback' && <PlaybackTab />}
          {activeTab === 'network' && <NetworkTab />}
          {activeTab === 'sync' && <SyncTab />}
          {activeTab === 'logs' && <LogsTab />}
          {activeTab === 'about' && <AboutTab />}
        </div>
      </div>
    </div>
  );
};

export default SettingsPage;
