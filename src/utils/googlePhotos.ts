import { api } from '../api.ts';

const PHOTOS_PICKER_SCOPE = 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';

interface TokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string }) => void;
}

interface GoogleOAuth2 {
  initTokenClient: (config: {
    client_id: string;
    scope: string;
    callback: (response: { access_token?: string; error?: string; error_description?: string }) => void;
  }) => TokenClient;
}

function getGoogleOAuth2(): GoogleOAuth2 | undefined {
  return (window as unknown as { google?: { accounts?: { oauth2?: GoogleOAuth2 } } }).google
    ?.accounts?.oauth2;
}

async function ensureGsiLoaded(): Promise<void> {
  if (getGoogleOAuth2()) return;
  await new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://accounts.google.com/gsi/client"]'
    );
    if (existing) {
      if (getGoogleOAuth2()) {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Failed to load Google script')), {
        once: true,
      });
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Google Identity Services script'));
    document.head.appendChild(script);
  });
}

let cachedAccessToken: { token: string; expiresAt: number } | null = null;

async function requestPhotosAccessToken(clientId: string): Promise<string> {
  if (cachedAccessToken && Date.now() < cachedAccessToken.expiresAt) {
    return cachedAccessToken.token;
  }

  await ensureGsiLoaded();
  const oauth2 = getGoogleOAuth2();
  if (!oauth2) {
    throw new Error('Google OAuth2 client is unavailable.');
  }

  return new Promise<string>((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: PHOTOS_PICKER_SCOPE,
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error_description || resp.error || 'Google authorization cancelled'));
          return;
        }
        cachedAccessToken = {
          token: resp.access_token,
          expiresAt: Date.now() + 50 * 60 * 1000,
        };
        resolve(resp.access_token);
      },
    });
    client.requestAccessToken({ prompt: '' });
  });
}

function parsePollIntervalMs(pollInterval?: string): number {
  if (!pollInterval) return 2500;
  const sec = Number.parseFloat(pollInterval.replace('s', ''));
  if (Number.isNaN(sec) || sec <= 0) return 2500;
  return Math.max(1500, Math.min(10000, Math.round(sec * 1000)));
}

export interface PickedGooglePhotoResult {
  file: File;
  createTime?: string;
}

export async function pickFromGooglePhotos(
  clientId: string,
  onStatus?: (status: string) => void
): Promise<PickedGooglePhotoResult[]> {
  onStatus?.('Authorizing Google Photos access...');
  const accessToken = await requestPhotosAccessToken(clientId);

  onStatus?.('Opening Google Photos Picker...');
  const session = await api.createGooglePhotosSession(accessToken);

  const popup = window.open(
    session.pickerUri,
    'riverbeat-google-photos-picker',
    'width=960,height=720,menubar=no,toolbar=no,location=yes'
  );
  if (!popup) {
    throw new Error('Popup blocked. Please allow popups for this site to use Google Photos Picker.');
  }

  onStatus?.('Waiting for photo selection in Google Photos...');
  const intervalMs = parsePollIntervalMs(session.pollingConfig?.pollInterval);

  let mediaItemsSet = false;
  const maxWaitMs = 10 * 60 * 1000;
  const startMs = Date.now();

  while (!mediaItemsSet) {
    if (Date.now() - startMs > maxWaitMs) {
      try {
        popup.close();
      } catch {
        // ignore
      }
      throw new Error('Google Photos selection timed out.');
    }

    await new Promise((r) => setTimeout(r, intervalMs));

    const status = await api.getGooglePhotosSession(session.id, accessToken);
    if (status.mediaItemsSet) {
      mediaItemsSet = true;
      break;
    }

    if (popup.closed) {
      // Check one final time in case user closed right after clicking Done
      const finalStatus = await api.getGooglePhotosSession(session.id, accessToken);
      if (finalStatus.mediaItemsSet) {
        mediaItemsSet = true;
        break;
      }
      return [];
    }
  }

  try {
    popup.close();
  } catch {
    // ignore
  }

  onStatus?.('Fetching selected photos...');
  const { mediaItems } = await api.listGooglePhotosItems(session.id, accessToken);
  const photoItems = (mediaItems ?? []).filter(
    (item) => (!item.type || item.type === 'PHOTO') && item.mediaFile?.baseUrl
  );

  if (photoItems.length === 0) {
    return [];
  }

  const results: PickedGooglePhotoResult[] = [];
  for (let i = 0; i < photoItems.length; i++) {
    const item = photoItems[i];
    onStatus?.(`Downloading photo ${i + 1} of ${photoItems.length} from Google Photos...`);
    const file = await api.downloadGooglePhotoFile(
      item.mediaFile!.baseUrl!,
      item.mediaFile!.filename || `google-photo-${i + 1}.jpg`,
      item.mediaFile!.mimeType || 'image/jpeg',
      accessToken
    );
    results.push({ file, createTime: item.createTime });
  }

  return results;
}
