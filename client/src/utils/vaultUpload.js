export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB per file (matches server multer limit)
export const ALLOWED_EXTENSIONS = ['.pdf', '.md', '.txt'];

export function getFileExtension(fileName = '') {
  const dotIndex = fileName.lastIndexOf('.');
  if (dotIndex === -1) return '';
  return fileName.slice(dotIndex).toLowerCase();
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function validateVaultFile(file) {
  const ext = getFileExtension(file?.name || '');
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return 'Unsupported format. Only .pdf, .md, and .txt files are allowed.';
  }

  if (!file || file.size === 0) {
    return 'File is empty.';
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    return 'File exceeds the 10 MB per-file limit.';
  }

  return null;
}

export function createFileSignature(file) {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

export function createVaultUploadItem(file, id) {
  const validationError = validateVaultFile(file);
  return {
    id,
    file,
    name: file.name,
    size: file.size,
    status: validationError ? 'invalid' : 'pending',
    message: validationError || '',
    document: null,
  };
}

/**
 * Sequentially uploads all pending valid items through the provided upload function.
 * Continues processing remaining files if any single upload fails.
 */
export async function processVaultUploads(items, { uploadFile, onItemUpdate, onProgress }) {
  const pendingItems = items.filter((item) => item.status === 'pending');
  const invalidCount = items.filter((item) => item.status === 'invalid').length;

  let succeeded = 0;
  let failed = 0;

  for (let i = 0; i < pendingItems.length; i += 1) {
    const item = pendingItems[i];
    onProgress?.(i + 1, pendingItems.length);
    onItemUpdate?.(item.id, {
      status: 'uploading',
      message: 'Uploading and ingesting...',
      document: null,
    });

    try {
      const data = await uploadFile(item.file);
      const doc = data?.document || null;
      const chunkCount = doc?.totalChunks;
      const chunkLabel =
        chunkCount === 1 ? '1 chunk' : `${chunkCount ?? 0} chunks`;

      succeeded += 1;
      onItemUpdate?.(item.id, {
        status: 'success',
        message: doc
          ? `Ingested ${doc.fileName || item.name} (${chunkLabel})`
          : data?.message || 'Uploaded successfully',
        document: doc,
      });
    } catch (err) {
      failed += 1;
      onItemUpdate?.(item.id, {
        status: 'error',
        message: err?.message || 'Upload failed.',
        document: null,
      });
    }
  }

  return {
    attempted: pendingItems.length,
    succeeded,
    failed,
    invalid: invalidCount,
  };
}
