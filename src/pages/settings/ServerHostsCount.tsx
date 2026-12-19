// src/pages/settings/ServerHostsCount.tsx

import React from 'react';
import { useEmbyHostsStore } from '../../stores/useEmbyHostsStore';

export const ServerHostsCount: React.FC<{ serverId: string }> = React.memo(({ serverId }) => {
  const count = useEmbyHostsStore((s) => (s.hostsByServerId[serverId] || []).length);
  return <span>{count}</span>;
});
