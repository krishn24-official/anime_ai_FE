import React from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { RefreshCw, WifiOff } from 'lucide-react';
import type { AppDispatch, RootState } from '../store';
import { fetchCurrentUserThunk } from '../store/slices/authSlice';
import { fetchContentData } from '../store/slices/contentSlice';
import { SESSION_UNAVAILABLE_MESSAGE } from '../services/apiClient';

/** Shown while the session can't be renewed because the server is unreachable. */
export const SessionRetryBanner: React.FC = () => {
  const dispatch = useDispatch<AppDispatch>();
  const { sessionUnavailable, loading } = useSelector((state: RootState) => state.auth);
  const libraryFailed = useSelector((state: RootState) => state.content.error !== null);

  if (!sessionUnavailable) return null;

  const retry = async () => {
    const result = await dispatch(fetchCurrentUserThunk());
    if (fetchCurrentUserThunk.fulfilled.match(result) && libraryFailed) {
      dispatch(fetchContentData({ force: true }));
    }
  };

  return (
    <div
      role="alert"
      className="fixed top-24 inset-x-4 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 sm:w-[28rem] z-[9999] bg-anime-bg/95 backdrop-blur-md border border-anime-pink/40 p-4 rounded-2xl shadow-2xl flex items-center gap-3 animate-fade-in"
    >
      <WifiOff className="w-5 h-5 text-anime-pink shrink-0" />
      <p className="text-xs text-white flex-1">{SESSION_UNAVAILABLE_MESSAGE}</p>
      <button
        onClick={retry}
        disabled={loading}
        className="px-3 py-2 bg-white/10 hover:bg-white/20 border border-white/20 rounded-xl text-xs font-bold text-white flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
      >
        <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        Retry
      </button>
    </div>
  );
};

export default SessionRetryBanner;
