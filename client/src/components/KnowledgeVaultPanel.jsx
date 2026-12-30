import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiRequest } from '../services/api.js';
import {
  ALLOWED_EXTENSIONS,
  createFileSignature,
  createVaultUploadItem,
  formatFileSize,
  getFileExtension,
  processVaultUploads,
} from '../utils/vaultUpload.js';

const STATUS_BADGE_STYLES = {
  pending: 'border-[#E5E2F2] bg-[#F7F6FC] text-[#5C607B]',
  uploading: 'border-[#DDD7F5] bg-[#F3F1FC] text-[#514DA8]',
  success: 'border-[#CFECE2] bg-[#EFFAF6] text-[#2A6F5B]',
  error: 'border-[#F5C6CB] bg-[#FFF5F5] text-[#B84752]',
  invalid: 'border-[#F5C6CB] bg-[#FFF5F5] text-[#B84752]',
};

const STATUS_LABELS = {
  pending: 'Ready',
  uploading: 'Uploading...',
  success: 'Uploaded',
  error: 'Failed',
  invalid: 'Invalid',
};

export function formatDocumentType(sourceType, fileName = '') {
  const ext = getFileExtension(String(fileName || ''));
  if (ext === '.pdf') return 'PDF';
  if (ext === '.md') return 'Markdown';
  if (ext === '.txt') return 'Text';

  if (!sourceType) return 'Document';
  const normalized = String(sourceType).trim().toLowerCase();
  if (normalized === 'live_upload') return 'Document';
  if (normalized.includes('pdf')) return 'PDF';
  if (normalized.includes('markdown') || normalized === 'md' || normalized === '.md') {
    return 'Markdown';
  }
  if (normalized.includes('text') || normalized === 'txt' || normalized === '.txt') {
    return 'Text';
  }
  return String(sourceType).toUpperCase();
}

export default function KnowledgeVaultPanel() {
  const [documents, setDocuments] = useState([]);
  const [selectedItems, setSelectedItems] = useState([]);
  const [vaultMsg, setVaultMsg] = useState('');
  const [vaultError, setVaultError] = useState('');
  const [vaultBusy, setVaultBusy] = useState(false);
  const [uploadProgress, setUploadProgress] = useState({ current: 0, total: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState(null);
  const [deletingKey, setDeletingKey] = useState(null);

  const fileInputRef = useRef(null);
  const nextIdRef = useRef(1);

  useEffect(() => {
    loadDocuments();
  }, []);

  async function loadDocuments() {
    setVaultError('');
    try {
      const data = await apiRequest('/api/vault/documents');
      setDocuments(data.documents || []);
    } catch (err) {
      setVaultError(err.message);
    }
  }

  function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    setVaultMsg('');
    setVaultError('');

    setSelectedItems((prev) => {
      const existingSignatures = new Set(prev.map((item) => createFileSignature(item.file)));
      const additions = [];

      for (const file of files) {
        const signature = createFileSignature(file);
        if (existingSignatures.has(signature)) continue;
        existingSignatures.add(signature);
        additions.push(createVaultUploadItem(file, `vault-file-${nextIdRef.current++}`));
      }

      return additions.length > 0 ? [...prev, ...additions] : prev;
    });
  }

  function handleFileChange(e) {
    addFiles(e.target.files);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }

  function handleDragOver(e) {
    e.preventDefault();
    e.stopPropagation();
    if (!vaultBusy && !isDragging) {
      setIsDragging(true);
    }
  }

  function handleDragLeave(e) {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setIsDragging(false);
  }

  function handleDrop(e) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (vaultBusy) return;
    addFiles(e.dataTransfer?.files);
  }

  function handleOpenPicker() {
    if (vaultBusy) return;
    fileInputRef.current?.click();
  }

  function handlePickerKeyDown(e) {
    if (vaultBusy) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInputRef.current?.click();
    }
  }

  function handleRemoveItem(itemId) {
    if (vaultBusy) return;
    setSelectedItems((prev) => prev.filter((item) => item.id !== itemId));
  }

  function handleClearList() {
    if (vaultBusy) return;
    setSelectedItems([]);
    setVaultMsg('');
    setVaultError('');
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }

  async function runUploadBatch(itemsToProcess) {
    const pendingItems = itemsToProcess.filter((item) => item.status === 'pending');
    if (vaultBusy || pendingItems.length === 0) return;

    setVaultBusy(true);
    setVaultError('');
    setVaultMsg('');
    setUploadProgress({ current: 0, total: pendingItems.length });

    try {
      const summary = await processVaultUploads(itemsToProcess, {
        uploadFile: (file) => {
          const formData = new FormData();
          formData.append('file', file);
          return apiRequest('/api/vault/upload', {
            method: 'POST',
            body: formData,
          });
        },
        onProgress: (current, total) => {
          setUploadProgress({ current, total });
        },
        onItemUpdate: (id, patch) => {
          setSelectedItems((prev) =>
            prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
          );
        },
      });

      const parts = [];
      const attemptedLabel = summary.attempted === 1 ? 'file' : 'files';
      if (summary.succeeded > 0) {
        parts.push(`Uploaded ${summary.succeeded} of ${summary.attempted} ${attemptedLabel}.`);
      } else {
        parts.push(`0 of ${summary.attempted} ${attemptedLabel} uploaded.`);
      }
      if (summary.failed > 0) {
        parts.push(`${summary.failed} failed.`);
      }
      if (summary.invalid > 0) {
        const invalidLabel = summary.invalid === 1 ? 'invalid file' : 'invalid files';
        parts.push(`${summary.invalid} ${invalidLabel} skipped.`);
      }

      const summaryText = parts.join(' ');
      if (summary.succeeded > 0) {
        setVaultMsg(summaryText);
        if (summary.failed > 0) {
          setVaultError('Some files failed to upload. You can retry failed files below.');
        }
        await loadDocuments();
      } else {
        setVaultError(summaryText);
      }
    } finally {
      setVaultBusy(false);
      setUploadProgress({ current: 0, total: 0 });
    }
  }

  async function handleUpload(e) {
    e.preventDefault();
    await runUploadBatch(selectedItems);
  }

  async function handleRetryItem(itemId) {
    if (vaultBusy) return;
    const nextItems = selectedItems.map((item) =>
      item.id === itemId && item.status === 'error'
        ? { ...item, status: 'pending', message: '' }
        : item
    );
    setSelectedItems(nextItems);
    await runUploadBatch(nextItems.filter((item) => item.id === itemId));
  }

  async function handleRetryFailed() {
    if (vaultBusy) return;
    const nextItems = selectedItems.map((item) =>
      item.status === 'error' ? { ...item, status: 'pending', message: '' } : item
    );
    setSelectedItems(nextItems);
    await runUploadBatch(nextItems);
  }

  async function handleDeleteDoc(docId) {
    if (deletingKey) return;
    setDeletingKey(docId);
    setVaultError('');
    setVaultMsg('');
    try {
      await apiRequest(
        `/api/vault/documents/${encodeURIComponent(docId)}`,
        { method: 'DELETE' }
      );
      setConfirmDeleteKey(null);
      setVaultMsg('Removed document from Your Documents.');
      await loadDocuments();
    } catch (err) {
      setVaultError(err.message);
    } finally {
      setDeletingKey(null);
    }
  }

  const pendingCount = selectedItems.filter((item) => item.status === 'pending').length;
  const failedCount = selectedItems.filter((item) => item.status === 'error').length;
  const uploadButtonLabel = vaultBusy
    ? `Uploading (${uploadProgress.current}/${uploadProgress.total})...`
    : pendingCount > 1
      ? `Upload ${pendingCount} Files`
      : pendingCount === 1
        ? 'Upload 1 File'
        : 'Upload & Ingest';

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="mx-auto max-w-3xl rounded-3xl border border-[#E9E6F4] bg-white/90 p-6 shadow-xs">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-[#2B2E45]">
              Your Documents
            </h2>
            <p className="mt-1 text-xs text-[#767A96]">
              Upload one or more PDF, Markdown, or text files ({ALLOWED_EXTENSIONS.join(', ')}, max 10 MB each), then ask questions about them in chat.
            </p>
          </div>
          <button
            type="button"
            onClick={loadDocuments}
            className="flex cursor-pointer items-center gap-1.5 rounded-full border border-[#E5E2F2] bg-[#FAF9FD] px-3 py-1.5 text-xs font-medium text-[#555975] hover:border-[#C5BFEA]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>

        <form onSubmit={handleUpload} className="mt-5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ALLOWED_EXTENSIONS.join(',')}
            disabled={vaultBusy}
            onChange={handleFileChange}
            aria-label="Select documents to upload"
            className="sr-only"
          />

          <div
            role="button"
            tabIndex={vaultBusy ? -1 : 0}
            onClick={handleOpenPicker}
            onKeyDown={handlePickerKeyDown}
            onDragEnter={handleDragOver}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`flex flex-col items-center justify-center rounded-2xl border-2 border-dashed px-4 py-6 text-center transition-colors ${
              vaultBusy
                ? 'cursor-not-allowed border-[#E5E2F2] bg-[#FAF9FD] opacity-60'
                : isDragging
                  ? 'cursor-copy border-[#7B74D6] bg-[#F1EEFB]'
                  : 'cursor-pointer border-[#DCD7F0] bg-[#FAF9FD] hover:border-[#ABA3E6] hover:bg-[#F5F3FC]'
            }`}
          >
            <div className="mb-2 flex h-10 w-10 items-center justify-center rounded-2xl bg-[#ECE8FA] text-[#4B46A3]">
              <Upload className="h-5 w-5" />
            </div>
            <p className="text-xs font-semibold text-[#2B2E45]">
              {isDragging
                ? 'Drop files here to add them all at once'
                : 'Click to choose multiple files, or drag & drop them here'}
            </p>
            <p className="mt-1 text-[11px] text-[#767A96]">
              {ALLOWED_EXTENSIONS.join(', ')} · max 10 MB each · hold{' '}
              <kbd className="rounded border border-[#DCD7F0] bg-white px-1 py-0.5 font-sans text-[10px] font-semibold text-[#555975]">
                Ctrl
              </kbd>{' '}
              or{' '}
              <kbd className="rounded border border-[#DCD7F0] bg-white px-1 py-0.5 font-sans text-[10px] font-semibold text-[#555975]">
                Shift
              </kbd>{' '}
              to select many in one dialog
            </p>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-[#767A96]">
              {selectedItems.length === 0
                ? 'No files queued yet.'
                : `${selectedItems.length} ${selectedItems.length === 1 ? 'file' : 'files'} in list (${pendingCount} ready to upload)`}
            </span>
            <button
              type="submit"
              disabled={pendingCount === 0 || vaultBusy}
              className="flex cursor-pointer items-center gap-1.5 rounded-full bg-[#3A3E59] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4B5072] disabled:cursor-not-allowed disabled:opacity-45"
            >
              {vaultBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              {uploadButtonLabel}
            </button>
          </div>

          {selectedItems.length > 0 && (
            <div className="mt-4 rounded-2xl border border-[#E9E6F4] bg-[#FCFBFE] p-3.5">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[#2B2E45]">
                  Selected Files ({selectedItems.length})
                  {pendingCount > 0 && (
                    <span className="ml-1.5 font-normal text-[#767A96]">
                      · {pendingCount} ready to upload
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-1.5">
                  {failedCount > 0 && (
                    <button
                      type="button"
                      disabled={vaultBusy}
                      onClick={handleRetryFailed}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#E8A7AF] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#9E3540] hover:bg-[#FFF5F5] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Retry failed ({failedCount})
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={vaultBusy}
                    onClick={handleClearList}
                    className="cursor-pointer rounded-full border border-[#E5E2F2] bg-white px-2.5 py-1 text-[11px] font-medium text-[#6B708C] hover:border-[#C5BFEA] hover:text-[#2B2E45] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    Clear list
                  </button>
                </div>
              </div>

              <ul className="space-y-2">
                {selectedItems.map((item) => {
                  const isError = item.status === 'error' || item.status === 'invalid';
                  return (
                    <li
                      key={item.id}
                      className={`flex items-start justify-between gap-3 rounded-xl border px-3 py-2.5 ${
                        isError
                          ? 'border-[#F5C6CB] bg-[#FFF9F9]'
                          : item.status === 'success'
                            ? 'border-[#CFECE2] bg-[#F7FCFA]'
                            : 'border-[#EFEBF7] bg-white'
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <FileText className="mt-0.5 h-4 w-4 shrink-0 text-[#7B74D6]" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              title={item.name}
                              className="truncate text-xs font-semibold text-[#2B2E45]"
                            >
                              {item.name}
                            </span>
                            <span className="shrink-0 text-[11px] text-[#7D829C]">
                              {formatFileSize(item.size)}
                            </span>
                            <span
                              className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                                STATUS_BADGE_STYLES[item.status]
                              }`}
                            >
                              {item.status === 'uploading' && (
                                <Loader2 className="h-2.5 w-2.5 animate-spin" />
                              )}
                              {item.status === 'success' && (
                                <CheckCircle2 className="h-2.5 w-2.5" />
                              )}
                              {isError && (
                                <AlertCircle className="h-2.5 w-2.5" />
                              )}
                              {STATUS_LABELS[item.status]}
                            </span>
                          </div>
                          {item.message && (
                            <p
                              className={`mt-1 text-[11px] ${
                                isError
                                  ? 'text-[#B84752]'
                                  : item.status === 'success'
                                    ? 'text-[#2A6F5B]'
                                    : 'text-[#6B708C]'
                              }`}
                            >
                              {item.message}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {item.status === 'error' && (
                          <button
                            type="button"
                            disabled={vaultBusy}
                            onClick={() => handleRetryItem(item.id)}
                            title={`Retry ${item.name}`}
                            aria-label={`Retry ${item.name}`}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#E8A7AF] bg-white px-2 py-0.5 text-[10px] font-semibold text-[#9E3540] hover:bg-[#FFF0F1] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <RotateCcw className="h-2.5 w-2.5" />
                            Retry
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={vaultBusy}
                          onClick={() => handleRemoveItem(item.id)}
                          title={`Remove ${item.name}`}
                          aria-label={`Remove ${item.name}`}
                          className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[#8C90AA] transition-colors hover:bg-[#FFF0F1] hover:text-[#B84752] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </form>

        {vaultMsg && (
          <div className="mt-4 rounded-xl border border-[#CFECE2] bg-[#EFFAF6] px-3.5 py-2.5 text-xs font-medium text-[#2A6F5B]">
            {vaultMsg}
          </div>
        )}
        {vaultError && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-[#F5C6CB] bg-[#FFF5F5] px-3.5 py-2.5 text-xs font-medium text-[#B84752]"
          >
            {vaultError}
          </div>
        )}

        <div className="mt-5 space-y-2">
          {documents.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[#E4E0F2] bg-[#FAF9FD] px-5 py-7 text-center">
              <p className="text-sm font-semibold text-[#3A3E59]">No documents yet</p>
              <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-[#767A96]">
                Upload PDF, Markdown, or text files above. Once added, Project V can
                reference them whenever you ask related questions in chat.
              </p>
            </div>
          ) : (
            documents.map((doc) => {
              const docKey = doc.id || doc.file_name;
              const isConfirming = confirmDeleteKey === docKey;
              const isDeleting = deletingKey === docKey;
              return (
                <div
                  key={docKey}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-[#2B2E45]">
                      {doc.file_name}
                    </div>
                    <div className="text-xs text-[#7D829C]">
                      {formatDocumentType(doc.source_type, doc.file_name)} · Ready to search in chat
                      {Number(doc.chunk_count) > 0
                        ? ` (${doc.chunk_count} ${
                            Number(doc.chunk_count) === 1 ? 'section' : 'sections'
                          })`
                        : ''}
                    </div>
                  </div>
                  {isConfirming ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="text-xs font-medium text-[#8C3641]">
                        Delete document?
                      </span>
                      <button
                        type="button"
                        disabled={Boolean(deletingKey)}
                        onClick={() => setConfirmDeleteKey(null)}
                        className="cursor-pointer rounded-full border border-[#DFDCEB] bg-white px-2.5 py-1 text-xs font-semibold text-[#5C607B] hover:bg-[#F3F1FC] disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(deletingKey)}
                        onClick={() => handleDeleteDoc(docKey)}
                        className="cursor-pointer rounded-full bg-[#C24755] px-3 py-1 text-xs font-semibold text-white hover:bg-[#A93946] disabled:opacity-50"
                      >
                        {isDeleting ? 'Deleting...' : 'Confirm'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={Boolean(deletingKey)}
                      onClick={() => setConfirmDeleteKey(docKey)}
                      className="flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[#F2B8BF] bg-[#FFF0F1] px-3 py-1 text-xs font-semibold text-[#B84752] hover:bg-[#FDE0E3] disabled:opacity-50"
                    >
                      <Trash2 className="h-3 w-3" />
                      Delete
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
