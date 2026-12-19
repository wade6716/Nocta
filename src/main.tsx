import React, { Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import './index.css';

const isOsdOverlay = new URLSearchParams(window.location.search).get('osd') === '1';
const LazyApp = React.lazy(() => import('./App'));
const LazyOsdOverlayPage = React.lazy(() => import('./pages/OsdOverlayPage'));

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <Suspense fallback={null}>
      {isOsdOverlay ? (
        <LazyOsdOverlayPage />
      ) : (
        <HashRouter>
          <LazyApp />
        </HashRouter>
      )}
    </Suspense>
  </React.StrictMode>
);
