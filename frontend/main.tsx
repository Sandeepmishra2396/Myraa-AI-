import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {FloatingAvatarApp} from './components/FloatingAvatarApp.tsx';
import {ApiKeyGate} from './components/ApiKeyGate.tsx';
import './index.css';

const params = new URLSearchParams(window.location.search);
const isFloating = params.get('mode') === 'floating' || window.location.hash.includes('floating');
const isRemote =
  params.get('mode') === 'remote' ||
  window.location.pathname === '/remote' ||
  window.location.pathname.startsWith('/remote/') ||
  window.location.hash.includes('remote');

function RetiredRemoteNotice() {
  return (
    <div
      data-testid="remote-feature-retired"
      className="min-h-screen w-full bg-[#090d14] text-slate-100 flex items-center justify-center p-6 font-mono"
    >
      <div className="max-w-md w-full rounded-2xl border border-rose-500/30 bg-slate-900/90 p-6 space-y-3 shadow-2xl">
        <div className="text-xs uppercase tracking-widest text-rose-400 font-bold">
          REMOTE_FEATURE_RETIRED
        </div>
        <h1 className="text-lg font-bold text-white">Remote Device Control Retired</h1>
        <p className="text-xs text-slate-300 leading-relaxed font-sans">
          Mobile-to-desktop remote pairing and the Remote Companion web route have been retired.
          MYRAA now runs strictly as a local Windows Desktop application.
        </p>
        <div className="pt-2 text-[11px] text-slate-400">
          HTTP/WS route fail-closed: remote device access is disabled.
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isRemote ? (
      <RetiredRemoteNotice />
    ) : isFloating ? (
      <FloatingAvatarApp />
    ) : (
      <ApiKeyGate>
        <App />
      </ApiKeyGate>
    )}
  </StrictMode>,
);
