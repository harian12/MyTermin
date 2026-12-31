import { ref, computed, shallowRef } from 'vue';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { getVersion } from '@tauri-apps/api/app';

export type UpdateStatus = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error';

const status = ref<UpdateStatus>('idle');
const statusMessage = ref('');
// Pakai shallowRef agar Vue reactivity proxy tidak merusak private fields (#rid / WeakMap) pada instance Update class
const rawUpdate = shallowRef<Update | null>(null);
const downloadProgress = ref(0);
const downloadedBytes = ref(0);
const totalBytes = ref(0);
const currentAppVersion = ref('0.2.30');
const newVersion = ref('');
const releaseNotes = ref('');
let relaunchTimer: ReturnType<typeof setTimeout> | null = null;
let checkInFlight = false;

const closeRawUpdate = async (target: Update | null) => {
  if (!target) return;
  try {
    await target.close();
  } catch {
    // Ignore close errors
  }
};

export function useUpdater() {
  const isChecking = computed(() => status.value === 'checking');
  const isDownloading = computed(() => status.value === 'downloading');
  const hasUpdate = computed(() => status.value === 'available' || status.value === 'downloaded');

  const fetchCurrentVersion = async () => {
    try {
      if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        const v = await getVersion();
        if (v) currentAppVersion.value = v;
      }
    } catch {
      // Fallback
    }
  };

  const cancelRelaunch = () => {
    if (relaunchTimer) {
      clearTimeout(relaunchTimer);
      relaunchTimer = null;
      if (status.value === 'downloaded') {
        statusMessage.value = 'Pembaruan sudah diunduh. Klik "Restart Sekarang" untuk memasang.';
      }
    }
  };

  const flushSessionsBeforeRelaunch = () => {
    try {
      const { saveSession } = useWorkspaceStore();
      const { saveEditorSession } = useEditorStore();
      const { flushHistorySave } = useCommandHistory();
      const { flushSettingsSave } = useSettingsStore();
      saveSession(false, true);
      saveEditorSession(true);
      flushHistorySave();
      flushSettingsSave();
    } catch {
      // Best-effort session flush before relaunch
    }
  };

  const performRelaunch = async () => {
    flushSessionsBeforeRelaunch();
    try {
      await relaunch();
    } catch (relaunchErr: any) {
      console.error('Gagal relaunch via plugin-process:', relaunchErr);
      const detail = typeof relaunchErr === 'string'
        ? relaunchErr
        : (relaunchErr?.message || 'Silakan tutup dan buka ulang aplikasi secara manual.');
      status.value = 'error';
      statusMessage.value = `Gagal memulai ulang otomatis: ${detail}`;
    }
  };

  const checkForUpdates = async (silent = false) => {
    if (checkInFlight || status.value === 'checking' || status.value === 'downloading' || status.value === 'downloaded') {
      return status.value === 'downloaded';
    }
    checkInFlight = true;
    try {
      await fetchCurrentVersion();
      if (!silent) {
        status.value = 'checking';
        statusMessage.value = 'Memeriksa pembaruan...';
      }

      const update = await check();

      if ((status.value as UpdateStatus) === 'downloading' || (status.value as UpdateStatus) === 'downloaded') {
        await closeRawUpdate(update);
        return (status.value as UpdateStatus) === 'downloaded';
      }

      if (update?.available) {
        const prev = rawUpdate.value;
        if (prev && prev !== update) {
          await closeRawUpdate(prev);
        }
        rawUpdate.value = update;
        newVersion.value = update.version;
        releaseNotes.value = update.body || '';
        status.value = 'available';
        statusMessage.value = `Versi v${update.version} tersedia!`;
        return true;
      } else {
        await closeRawUpdate(rawUpdate.value);
        rawUpdate.value = null;
        if (!silent) {
          status.value = 'up-to-date';
          statusMessage.value = `Aplikasi sudah versi terbaru (v${currentAppVersion.value}).`;
        }
        return false;
      }
    } catch (err: any) {
      if (silent) {
        console.warn('Silent update check failed:', err);
        return false;
      }
      console.error('Error checking for updates:', err);
      status.value = 'error';
      const detail = typeof err === 'string'
        ? err
        : (err?.message || (err ? JSON.stringify(err) : 'Gagal terhubung ke server update'));
      statusMessage.value = `Gagal memeriksa: ${detail}`;
      return false;
    } finally {
      checkInFlight = false;
    }
  };

  const downloadAndInstall = async () => {
    if (status.value === 'downloading') return;
    if (status.value === 'downloaded') {
      if (relaunchTimer) {
        clearTimeout(relaunchTimer);
        relaunchTimer = null;
      }
      await performRelaunch();
      return;
    }
    const update = rawUpdate.value;
    if (!update) return;

    try {
      status.value = 'downloading';
      downloadProgress.value = 0;
      downloadedBytes.value = 0;
      totalBytes.value = 0;
      statusMessage.value = 'Mengunduh pembaruan...';

      let downloaded = 0;
      let total = 0;
      let lastPct = -1;
      let lastBytesEmitAt = 0;

      await update.downloadAndInstall((event) => {
        switch (event.event) {
          case 'Started':
            total = event.data.contentLength || 0;
            totalBytes.value = total;
            break;
          case 'Progress': {
            downloaded += event.data.chunkLength;
            const now = Date.now();
            if (now - lastBytesEmitAt >= 100) {
              lastBytesEmitAt = now;
              downloadedBytes.value = downloaded;
            }
            if (total > 0) {
              const pct = Math.min(100, Math.round((downloaded / total) * 100));
              if (pct !== lastPct) {
                lastPct = pct;
                downloadProgress.value = pct;
              }
            }
            break;
          }
          case 'Finished':
            downloadedBytes.value = downloaded;
            downloadProgress.value = 100;
            status.value = 'downloaded';
            statusMessage.value = 'Pembaruan siap dipasang.';
            break;
        }
      });

      status.value = 'downloaded';
      statusMessage.value = 'Pembaruan selesai diunduh. Memulai ulang aplikasi...';

      flushSessionsBeforeRelaunch();

      if (relaunchTimer) clearTimeout(relaunchTimer);
      relaunchTimer = setTimeout(async () => {
        relaunchTimer = null;
        await performRelaunch();
      }, 1000);
    } catch (err: any) {
      console.error('Gagal mendownload pembaruan:', err);
      status.value = 'error';
      const detail = typeof err === 'string' ? err : (err?.message || JSON.stringify(err));
      statusMessage.value = `Gagal mengunduh: ${detail}`;
    }
  };

  return {
    status,
    statusMessage,
    downloadProgress,
    downloadedBytes,
    totalBytes,
    currentAppVersion,
    newVersion,
    releaseNotes,
    isChecking,
    isDownloading,
    hasUpdate,
    fetchCurrentVersion,
    checkForUpdates,
    downloadAndInstall,
    cancelRelaunch,
  };
}
