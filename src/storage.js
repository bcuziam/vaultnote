/**
 * VaultNote — Hybrid Local-First & Cloud Sync Storage Engine
 * Supports:
 * 1. IndexedDB Ultra-Fast Local Storage
 * 2. PC OneDrive / Google Drive Folder Direct Sync (Node local bridge + Browser File System Access API)
 * 3. Cloud API Direct Sync (Google Drive REST API v3 + Microsoft OneDrive Graph API) for Galaxy Z Fold 7 & External PCs
 * 4. Emergency Local Wipe for temporary use on public/other PCs
 */

const DB_NAME = 'VaultNoteDB_v1';
const DB_VERSION = 2; // Incremented for separate image store (image_store)
const STORE_NAME = 'app_state';
const IMAGE_STORE = 'image_store';
const STATE_KEY = 'vaultnote_root_state';
const GAS_V2_CAPS_KEY = 'vaultnote_gas_v2_caps_v1';
const GAS_UPLOADED_IMGS_KEY = 'vaultnote_gas_uploaded_imgs_v1';
const GZIP_THRESHOLD_CHARS = 4 * 1024 * 1024; // 4MB 이상 텍스트 시 자동 gzip 압축 전환

function supportsGzipStreams() {
  return typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
}

async function gzipStringToBase64(str) {
  const stream = new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'));
  const ab = await new Response(stream).arrayBuffer();
  const bytes = new Uint8Array(ab);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function gunzipBase64ToString(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}

async function decodeAdaptiveCloudData(parsed) {
  if (parsed && parsed._vnGzipV1 === true && typeof parsed.data === 'string') {
    if (!supportsGzipStreams()) {
      throw new Error('이 브라우저는 gzip 압축 해제를 지원하지 않습니다. 최신 브라우저를 사용해 주세요.');
    }
    const jsonStr = await gunzipBase64ToString(parsed.data);
    const decoded = JSON.parse(jsonStr);
    if (Array.isArray(parsed._gasCapabilities)) {
      decoded._gasCapabilities = parsed._gasCapabilities;
    }
    return decoded;
  }
  return parsed;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`네트워크 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function getGasUrlHashKey(url) {
  return String(url || '').trim().slice(-24);
}

function isGasV2Supported(url) {
  try {
    const raw = localStorage.getItem(GAS_V2_CAPS_KEY);
    if (!raw) return false;
    const map = JSON.parse(raw);
    return Boolean(map && map[getGasUrlHashKey(url)]);
  } catch {
    return false;
  }
}

function markGasV2Supported(url, supported) {
  try {
    const raw = localStorage.getItem(GAS_V2_CAPS_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[getGasUrlHashKey(url)] = Boolean(supported);
    localStorage.setItem(GAS_V2_CAPS_KEY, JSON.stringify(map));
  } catch {}
}

function getUploadedImageSet(url) {
  try {
    const raw = localStorage.getItem(GAS_UPLOADED_IMGS_KEY);
    if (!raw) return new Set();
    const map = JSON.parse(raw);
    const arr = map && Array.isArray(map[getGasUrlHashKey(url)]) ? map[getGasUrlHashKey(url)] : [];
    return new Set(arr);
  } catch {
    return new Set();
  }
}

function saveUploadedImageSet(url, imgSet) {
  try {
    const raw = localStorage.getItem(GAS_UPLOADED_IMGS_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[getGasUrlHashKey(url)] = Array.from(imgSet);
    localStorage.setItem(GAS_UPLOADED_IMGS_KEY, JSON.stringify(map));
  } catch {}
}

function buildCloudSyncPayload(state, stripInlineImages = false) {
  const isoNow = new Date().toISOString();
  const safeNotes = Array.isArray(state?.notes)
    ? state.notes.map((n) => {
        if (!stripInlineImages || !n || !Array.isArray(n.blocks)) return n;
        let hasStrippable = false;
        for (const b of n.blocks) {
          if (b && b.type === 'image' && b.imageId && typeof b.dataUrl === 'string' && b.dataUrl.startsWith('data:')) {
            hasStrippable = true;
            break;
          }
        }
        if (!hasStrippable) return n;
        return {
          ...n,
          blocks: n.blocks.map((b) => {
            if (b && b.type === 'image' && b.imageId && typeof b.dataUrl === 'string' && b.dataUrl.startsWith('data:')) {
              const { dataUrl, ...rest } = b;
              return rest;
            }
            return b;
          })
        };
      })
    : [];
  return {
    ...state,
    notes: safeNotes,
    lastSavedAt: isoNow
  };
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      if (!db.objectStoreNames.contains(IMAGE_STORE)) {
        db.createObjectStore(IMAGE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const VaultStorage = {
  // --- Dedicated Image Storage (IMAGE_STORE) ---
  async saveImage(imageId, dataUrl) {
    if (!imageId || !dataUrl) return false;
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(IMAGE_STORE, 'readwrite');
        const store = tx.objectStore(IMAGE_STORE);
        const req = store.put(dataUrl, imageId);
        req.onsuccess = () => resolve(true);
        req.onerror = () => resolve(false);
      });
    } catch (err) {
      console.warn('[VaultStorage] saveImage error:', err);
      return false;
    }
  },

  async getImage(imageId) {
    if (!imageId) return null;
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(IMAGE_STORE, 'readonly');
        const store = tx.objectStore(IMAGE_STORE);
        const req = store.get(imageId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  },

  async deleteImage(imageId) {
    if (!imageId) return;
    try {
      const db = await openDB();
      const tx = db.transaction(IMAGE_STORE, 'readwrite');
      tx.objectStore(IMAGE_STORE).delete(imageId);
    } catch {}
  },

  async getAllImages() {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(IMAGE_STORE, 'readonly');
        const store = tx.objectStore(IMAGE_STORE);
        const images = {};
        const req = store.openCursor();
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (cursor) {
            images[cursor.key] = cursor.value;
            cursor.continue();
          } else {
            resolve(images);
          }
        };
        req.onerror = () => resolve({});
      });
    } catch {
      return {};
    }
  },

  async loadState() {
    try {
      const db = await openDB();
      const state = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(STATE_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });

      // Hydrate image dataUrls from separate image_store
      if (state && Array.isArray(state.notes)) {
        const allImages = await this.getAllImages();
        for (const n of state.notes) {
          if (!n.blocks) continue;
          for (const b of n.blocks) {
            if (b.type === 'image') {
              if (b.imageId && allImages[b.imageId]) {
                b.dataUrl = allImages[b.imageId];
              } else if (b.dataUrl && !b.imageId) {
                // Auto-migrate legacy inline images to image_store
                b.imageId = 'img_' + Math.random().toString(36).slice(2, 10);
                this.saveImage(b.imageId, b.dataUrl);
              }
            }
          }
        }
      }

      return state;
    } catch (err) {
      console.warn('IndexedDB load fallback to localStorage:', err);
      const raw = localStorage.getItem(STATE_KEY);
      return raw ? JSON.parse(raw) : null;
    }
  },

  async saveState(state, bumpTimestamp = true) {
    // 1. Save new or updated images to separate IMAGE_STORE and await completion
    const imageSavePromises = [];
    if (state && Array.isArray(state.notes)) {
      for (const n of state.notes) {
        if (!n.blocks) continue;
        for (const b of n.blocks) {
          if (b.type === 'image' && b.dataUrl && typeof b.dataUrl === 'string' && b.dataUrl.startsWith('data:')) {
            if (!b.imageId) {
              b.imageId = 'img_' + Math.random().toString(36).slice(2, 10);
            }
            imageSavePromises.push(this.saveImage(b.imageId, b.dataUrl));
          }
        }
      }
    }
    if (imageSavePromises.length > 0) {
      await Promise.all(imageSavePromises);
    }

    const isoNow = new Date().toISOString();
    const prevSaved = typeof state.lastSavedAt === 'number'
      ? new Date(state.lastSavedAt).toISOString()
      : (state.lastSavedAt || isoNow);
    const payload = {
      ...state,
      lastSavedAt: bumpTimestamp ? isoNow : prevSaved
    };
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.put(payload, STATE_KEY);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch (err) {
      console.warn('IndexedDB save fallback to localStorage:', err);
      try {
        localStorage.setItem(STATE_KEY, JSON.stringify(payload));
      } catch (e) {
        console.warn('LocalStorage limit exceeded:', e);
      }
    }
    return payload;
  },

  /**
   * Emergency Wipe for External / Public PCs
   */
  async wipeAllLocalData() {
    localStorage.clear();
    sessionStorage.clear();
    try {
      const db = await openDB();
      db.close();
    } catch {}
    await new Promise((resolve) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  },

  /**
   * Convert notes to clean Markdown files for human-readable storage in OneDrive/Google Drive
   */
  notesToMarkdownFiles(notes, folders) {
    const folderMap = new Map((folders || []).map((f) => [f.id, f.name]));
    return (notes || [])
      .filter((n) => !n.trashed)
      .map((note) => {
        const folderName = folderMap.get(note.folderId) || '미분류';
        if (note.isEncrypted) {
          return {
            filename: `[암호화됨]_${note.title || '제목없음'}`,
            content: `---\ntitle: "${note.title}"\nencrypted: true\nupdatedAt: "${note.updatedAt}"\n---\n\n🔒 이 노트는 AES-256-GCM으로 암호화되어 있습니다. VaultNote에서 마스터 비밀번호로 열람하세요.\n`
          };
        }
        const lines = [
          `---`,
          `title: "${(note.title || '').replace(/"/g, '\\"')}"`,
          `folder: "${folderName}"`,
          `type: "${note.docType || 'note'}"`,
          `status: "${note.status || 'active'}"`,
          `priority: "${note.priority || 'normal'}"`,
          `tags: [${(note.tags || []).map((t) => `"${t}"`).join(', ')}]`,
          `updatedAt: "${note.updatedAt || ''}"`,
          `---`,
          ``,
          `# ${note.title || '제목 없음'}`,
          ``
        ];
        const numberLabels = (typeof calculateBlockNumberLabels === 'function')
          ? calculateBlockNumberLabels(note.blocks || [])
          : new Map();
        for (const b of note.blocks || []) {
          const indentStr = b.indent ? '  '.repeat(b.indent) : '';
          const numLabel = numberLabels.get(b.id);
          if (b.type === 'h1') lines.push(`# ${numLabel ? `${numLabel} ` : ''}${b.text || ''}`);
          else if (b.type === 'h2') lines.push(`## ${numLabel ? `${numLabel} ` : ''}${b.text || ''}`);
          else if (b.type === 'h3') lines.push(`### ${numLabel ? `${numLabel} ` : ''}${b.text || ''}`);
          else if (b.type === 'todo') lines.push(`${indentStr}- [${b.checked ? 'x' : ' '}] ${b.text || ''}`);
          else if (b.type === 'bullet') lines.push(`${indentStr}- ${b.text || ''}`);
          else if (b.type === 'number') lines.push(`${indentStr}${numLabel ? `${numLabel} ` : '1. '}${b.text || ''}`);
          else if (b.type === 'quote' || b.type === 'callout') lines.push(`${indentStr}> ${b.text || ''}`);
          else if (b.type === 'code') lines.push(`\`\`\`${b.lang || ''}\n${b.text || ''}\n\`\`\``);
          else if (b.type === 'divider') lines.push(`---`);
          else if (b.type === 'youtube') lines.push(`[![${b.title || 'YouTube'}](${b.thumbnailUrl || `https://img.youtube.com/vi/${b.videoId}/hqdefault.jpg`})](${b.url || `https://www.youtube.com/watch?v=${b.videoId}`})`);
          else if (b.type === 'table' && Array.isArray(b.rows) && b.rows.length > 0) {
            const tableLines = [];
            const cols = Math.max(...b.rows.map((r) => (Array.isArray(r) ? r.length : 0)));
            if (cols > 0) {
              b.rows.forEach((row, rIdx) => {
                const safeCells = [];
                for (let c = 0; c < cols; c++) {
                  const val = (row && row[c] !== undefined) ? String(row[c]).replace(/\|/g, '\\|') : '';
                  safeCells.push(val);
                }
                tableLines.push(`| ${safeCells.join(' | ')} |`);
                if (rIdx === 0) {
                  tableLines.push(`| ${new Array(cols).fill('---').join(' | ')} |`);
                }
              });
              lines.push(tableLines.join('\n'));
            }
          }
          else if (b.type === 'secret') lines.push(`> [암호화된 보안 블록]`);
          else lines.push(indentStr ? `${indentStr}${b.text || ''}` : (b.text || ''));
          lines.push('');
        }
        return {
          filename: `${folderName}_${note.title || note.id}`,
          content: lines.join('\n')
        };
      });
  },

  /**
   * 1-A. Detect PC OneDrive / Google Drive folders via local server bridge
   */
  async detectPCCloudFolders() {
    try {
      const res = await fetch('/api/cloud-folders');
      if (!res.ok) return [];
      const data = await res.json();
      return data.ok ? data.folders : [];
    } catch {
      return [];
    }
  },

  /**
   * 1-B. Sync directly with PC OneDrive / Google Drive path via local bridge
   */
  async syncWithPCFolder(vaultDir, state, action = 'save') {
    const body = {
      action,
      vaultDir
    };
    if (action === 'save') {
      body.data = state;
      body.exportMarkdown = true;
      body.markdownFiles = this.notesToMarkdownFiles(state.notes, state.folders);
    }
    const res = await fetch('/api/cloud-sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return await res.json();
  },

  /**
   * 2. Microsoft OneDrive Graph API Direct Sync (Works on GitHub Pages, Smartphone Web App, and PC)
   */
  async syncOneDriveAPI(accessToken, state, action = 'save') {
    const cleanToken = String(accessToken || '').replace(/^Bearer\s+/i, '').trim();
    if (!cleanToken) throw new Error('OneDrive 토큰이 비어 있습니다.');
    const contentEndpoint = 'https://graph.microsoft.com/v1.0/me/drive/root:/VaultNote_Sync/vaultnote-sync.vnvault.json:/content';
    if (action === 'save') {
      const payload = { ...state, lastSavedAt: new Date().toISOString() };
      const res = await fetch(contentEndpoint, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${cleanToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload, null, 2)
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`OneDrive 업로드 실패 (${res.status}): ${errText}`);
      }
      return await res.json();
    } else {
      const res = await fetch(contentEndpoint, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${cleanToken}`
        }
      });
      if (res.status === 404) {
        return null; // File not created on OneDrive yet
      }
      if (!res.ok) {
        throw new Error(`OneDrive 불러오기 실패 (${res.status})`);
      }
      return await res.json();
    }
  },

  /**
   * 4. Google Drive Direct Sync (Supports both Permanent Google Apps Script Web App URL & REST API v3 Token)
   *    - Works on PC & Smartphone without installing Google Drive Desktop!
   */
  async syncGoogleDriveAPI(tokenOrUrl, state, action = 'save') {
    const cleanInput = String(tokenOrUrl || '').trim();
    if (!cleanInput) throw new Error('Google Drive 연결 주소(URL) 또는 토큰을 입력해주세요.');

    // A. Permanent Google Apps Script Bridge URL (Never expires, no PC installation required!)
    if (/^https:\/\/script\.google\.com\/macros\/s\//i.test(cleanInput)) {
      if (action === 'save') {
        let useImageSplit = isGasV2Supported(cleanInput);
        if (useImageSplit && state && Array.isArray(state.notes)) {
          const uploadedSet = getUploadedImageSet(cleanInput);
          const pendingImages = [];
          for (const n of state.notes) {
            if (!n || !Array.isArray(n.blocks)) continue;
            for (const b of n.blocks) {
              if (b && b.type === 'image' && typeof b.dataUrl === 'string' && b.dataUrl.startsWith('data:')) {
                if (!b.imageId) {
                  b.imageId = 'img_' + Math.random().toString(36).slice(2, 10);
                }
                if (!uploadedSet.has(b.imageId)) {
                  pendingImages.push({ imageId: b.imageId, dataUrl: b.dataUrl });
                }
              }
            }
          }

          for (const img of pendingImages) {
            const imgRes = await fetchWithTimeout(cleanInput, {
              method: 'POST',
              headers: { 'Content-Type': 'text/plain;charset=utf-8' },
              body: JSON.stringify({
                action: 'uploadImage',
                imageId: img.imageId,
                dataUrl: img.dataUrl
              }),
              redirect: 'follow'
            }, 25000);
            if (!imgRes.ok) {
              throw new Error(`구글 드라이브 이미지 업로드 실패 (${imgRes.status})`);
            }
            const imgText = await imgRes.text();
            let imgJson = null;
            try {
              imgJson = imgText ? JSON.parse(imgText) : null;
            } catch {
              throw new Error('구글 드라이브 이미지 응답 형식이 올바르지 않습니다.');
            }
            if (imgJson && imgJson.ok && imgJson.imageUploaded) {
              uploadedSet.add(img.imageId);
              saveUploadedImageSet(cleanInput, uploadedSet);
            } else {
              // 서버가 구버전(uploadImage 미지원)이면 안전하게 기존 호환 모드로 폴백
              markGasV2Supported(cleanInput, false);
              useImageSplit = false;
              break;
            }
          }
        }

        const payload = buildCloudSyncPayload(state, useImageSplit);
        const rawJsonStr = JSON.stringify(payload);
        let requestBody = rawJsonStr;
        if (useImageSplit && supportsGzipStreams() && rawJsonStr.length >= GZIP_THRESHOLD_CHARS) {
          try {
            const compressedB64 = await gzipStringToBase64(rawJsonStr);
            requestBody = JSON.stringify({ _vnGzipV1: true, data: compressedB64 });
          } catch {
            requestBody = rawJsonStr;
          }
        }
        const res = await fetchWithTimeout(cleanInput, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: requestBody,
          redirect: 'follow'
        }, 25000);
        if (!res.ok) {
          throw new Error(`구글 드라이브 자동 저장 실패 (${res.status})`);
        }
        const rawText = await res.text();
        if (!rawText || !rawText.trim()) {
          throw new Error('구글 드라이브 저장 응답이 비어 있습니다.');
        }
        let result = null;
        try {
          result = JSON.parse(rawText);
        } catch {
          throw new Error('구글 드라이브 저장 응답 형식이 올바르지 않습니다.');
        }
        if (result && result.ok === false) {
          throw new Error(result.error || '구글 드라이브 저장이 거부되었습니다.');
        }
        if (result && Array.isArray(result.capabilities) && result.capabilities.includes('image_store_v2')) {
          markGasV2Supported(cleanInput, true);
        }
        return result;
      } else {
        const sep = cleanInput.includes('?') ? '&' : '?';
        const res = await fetchWithTimeout(`${cleanInput}${sep}t=${Date.now()}`, {
          method: 'GET',
          redirect: 'follow'
        }, 15000);
        if (!res.ok) {
          throw new Error(`구글 드라이브 자동 불러오기 실패 (${res.status})`);
        }
        const rawText = await res.text();
        if (!rawText || !rawText.trim()) {
          throw new Error('구글 드라이브 파일이 비어 있습니다(0바이트).');
        }
        let data = null;
        try {
          data = JSON.parse(rawText);
        } catch {
          throw new Error('구글 드라이브 응답이 정상 JSON이 아닙니다(권한/손상 확인 필요).');
        }
        if (data && data.ok === false) {
          throw new Error(data.error || '구글 드라이브 불러오기 오류');
        }
        data = await decodeAdaptiveCloudData(data);
        if (data && Array.isArray(data._gasCapabilities) && data._gasCapabilities.includes('image_store_v2')) {
          markGasV2Supported(cleanInput, true);
          delete data._gasCapabilities;
        } else if (data && Array.isArray(data.capabilities) && data.capabilities.includes('image_store_v2')) {
          markGasV2Supported(cleanInput, true);
        }
        if (data && data.empty) return null;
        return data;
      }
    }

    // B. Standard Google Drive REST API v3 OAuth Token
    const accessToken = cleanInput.replace(/^Bearer\s+/i, '');
    const fileName = 'vaultnote-sync.vnvault.json';
    const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name='${fileName}' and trashed=false`)}&fields=files(id,name,modifiedTime)`;
    const searchRes = await fetch(searchUrl, {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    if (!searchRes.ok) {
      throw new Error(`Google Drive 인증 또는 조회 실패 (${searchRes.status})`);
    }
    const searchData = await searchRes.json();
    const existingFile = searchData.files && searchData.files[0];

    if (action === 'load') {
      if (!existingFile) {
        return null;
      }
      const dlRes = await fetch(`https://www.googleapis.com/drive/v3/files/${existingFile.id}?alt=media`, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      });
      if (!dlRes.ok) throw new Error(`Google Drive 다운로드 실패 (${dlRes.status})`);
      return await dlRes.json();
    } else {
      const payload = { ...state, lastSavedAt: new Date().toISOString() };
      const metadata = { name: fileName, mimeType: 'application/json' };
      const boundary = '-------VaultNoteBoundary' + Date.now();
      const multipartBody =
        `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: application/json\r\n\r\n` +
        `${JSON.stringify(payload, null, 2)}\r\n` +
        `--${boundary}--`;

      const uploadUrl = existingFile
        ? `https://www.googleapis.com/upload/drive/v3/files/${existingFile.id}?uploadType=multipart`
        : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart`;

      const upRes = await fetch(uploadUrl, {
        method: existingFile ? 'PATCH' : 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`
        },
        body: multipartBody
      });
      if (!upRes.ok) {
        const errText = await upRes.text();
        throw new Error(`Google Drive 저장 실패 (${upRes.status}): ${errText}`);
      }
      return await upRes.json();
    }
  },

  /**
   * Hydrate missing image dataUrls from local image_store first, then Google Drive images/ folder if needed
   */
  async hydrateNotesImages(notes, gdriveUrl = '') {
    if (!Array.isArray(notes) || notes.length === 0) return false;
    const allLocalImages = await this.getAllImages();
    const missingMap = new Map(); // imageId -> array of block refs
    let hydratedAny = false;

    for (const n of notes) {
      if (!n || !Array.isArray(n.blocks)) continue;
      for (const b of n.blocks) {
        if (!b || b.type !== 'image') continue;
        if (b.imageId && !b.dataUrl) {
          if (allLocalImages[b.imageId]) {
            b.dataUrl = allLocalImages[b.imageId];
            hydratedAny = true;
          } else {
            if (!missingMap.has(b.imageId)) missingMap.set(b.imageId, []);
            missingMap.get(b.imageId).push(b);
          }
        }
      }
    }

    const cleanUrl = String(gdriveUrl || '').trim();
    if (missingMap.size > 0 && /^https:\/\/script\.google\.com\/macros\/s\//i.test(cleanUrl)) {
      const uploadedSet = getUploadedImageSet(cleanUrl);
      for (const [imageId, blockRefs] of missingMap.entries()) {
        try {
          const sep = cleanUrl.includes('?') ? '&' : '?';
          const res = await fetchWithTimeout(`${cleanUrl}${sep}action=getImage&id=${encodeURIComponent(imageId)}&t=${Date.now()}`, {
            method: 'GET',
            redirect: 'follow'
          }, 15000);
          if (!res.ok) continue;
          const raw = await res.text();
          if (!raw || !raw.trim()) continue;
          const json = JSON.parse(raw);
          if (json && json.ok && typeof json.dataUrl === 'string' && json.dataUrl.startsWith('data:')) {
            await this.saveImage(imageId, json.dataUrl);
            uploadedSet.add(imageId);
            for (const b of blockRefs) {
              b.dataUrl = json.dataUrl;
            }
            hydratedAny = true;
          }
        } catch {}
      }
      saveUploadedImageSet(cleanUrl, uploadedSet);
    }

    return hydratedAny;
  },

  /**
   * Prune unused orphan images from local image_store and optionally move to trash on Google Drive images/
   */
  async pruneUnusedImages(activeNotes, gdriveUrl = '') {
    const referencedIds = new Set();
    for (const n of activeNotes || []) {
      if (!n || !Array.isArray(n.blocks)) continue;
      for (const b of n.blocks) {
        if (b && b.type === 'image' && b.imageId) {
          referencedIds.add(b.imageId);
        }
      }
    }

    const allLocalImages = await this.getAllImages();
    const orphanIds = [];
    for (const imageId of Object.keys(allLocalImages)) {
      if (!referencedIds.has(imageId)) {
        await this.deleteImage(imageId);
        orphanIds.push(imageId);
      }
    }

    const cleanUrl = String(gdriveUrl || '').trim();
    if (orphanIds.length > 0 && /^https:\/\/script\.google\.com\/macros\/s\//i.test(cleanUrl) && isGasV2Supported(cleanUrl)) {
      try {
        await fetchWithTimeout(cleanUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: 'deleteImages', imageIds: orphanIds }),
          redirect: 'follow'
        }, 15000);
        const uploadedSet = getUploadedImageSet(cleanUrl);
        for (const id of orphanIds) uploadedSet.delete(id);
        saveUploadedImageSet(cleanUrl, uploadedSet);
      } catch {}
    }

    return orphanIds;
  },

  /**
   * Parse imported .json backup file (supports both plain JSON and _vnGzipV1 compressed format)
   */
  async parseBackupFileText(rawText) {
    const parsed = JSON.parse(rawText);
    return await decodeAdaptiveCloudData(parsed);
  }
};
