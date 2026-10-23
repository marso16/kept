import { useEffect } from "react";
import { cancelDownload, downloadFile, humanSize, isImage, useDownload, useFileUrl } from "../files";
import type { Attachment } from "../types";
import { CloseIcon, DownloadIcon } from "./Icons";

/** Images as a thumbnail grid, other files as rows with a download button. */
export function AttachmentList({ files, onOpen }: { files: Attachment[]; onOpen: (file: Attachment) => void }) {
  const images = files.filter(isImage);
  const others = files.filter((f) => !isImage(f));
  return (
    <div className="files">
      {images.length > 0 && (
        <div className={`file-grid${images.length > 1 ? " is-multi" : ""}`}>
          {images.map((f) => (
            <Thumb key={f.id} file={f} onOpen={() => onOpen(f)} />
          ))}
        </div>
      )}
      {others.map((f) => (
        <FileRow key={f.id} file={f} />
      ))}
    </div>
  );
}

/** A file to download: click to start, click again (the X) to cancel. */
function FileRow({ file }: { file: Attachment }) {
  const progress = useDownload(file.id);
  const busy = progress !== null;
  return (
    <button
      className={`file-row${busy ? " is-downloading" : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        if (busy) cancelDownload(file.id);
        else void downloadFile(file);
      }}
      title={busy ? `Cancel downloading ${file.name}` : `Download ${file.name}`}
      aria-label={busy ? `Cancel downloading ${file.name}` : `Download ${file.name}`}
    >
      <span className="file-ext">{extension(file.name)}</span>
      <span className="file-meta">
        <span className="file-name">{file.name}</span>
        <span className="file-size">
          {busy ? `${Math.round(progress * 100)}% of ${humanSize(file.size)}` : humanSize(file.size)}
        </span>
      </span>
      {busy ? <CloseIcon /> : <DownloadIcon />}
      {busy && (
        <span className="file-progress" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ transform: `scaleX(${progress})` }} />
        </span>
      )}
    </button>
  );
}

function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && name.length - dot <= 5 ? name.slice(dot + 1).toUpperCase() : "FILE";
}

function Thumb({ file, onOpen }: { file: Attachment; onOpen: () => void }) {
  const url = useFileUrl(file.id, true);
  // Reserve the real shape up front so the chat does not jump while loading.
  const ratio = file.width && file.height ? `${file.width} / ${file.height}` : "4 / 3";
  return (
    <button
      className="thumb"
      style={{ aspectRatio: ratio }}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
      aria-label={`Open ${file.name}`}
    >
      {url ? <img src={url} alt={file.name} draggable={false} /> : <span className="thumb-loading" />}
    </button>
  );
}

/** Full-size image viewer. */
export function Lightbox({ file, onClose }: { file: Attachment; onClose: () => void }) {
  const url = useFileUrl(file.id);
  const progress = useDownload(file.id);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={file.name} onClick={onClose}>
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <span className="lightbox-name">{file.name}</span>
        <span className="file-size">
          {progress === null ? humanSize(file.size) : `Downloading ${Math.round(progress * 100)}%`}
        </span>
        {progress === null ? (
          <button className="icon-btn" onClick={() => void downloadFile(file)} aria-label="Download">
            <DownloadIcon />
          </button>
        ) : (
          <button className="icon-btn" onClick={() => cancelDownload(file.id)} aria-label="Cancel download">
            <CloseIcon />
          </button>
        )}
        <button className="icon-btn" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>
      {url ? (
        <img className="lightbox-img" src={url} alt={file.name} onClick={(e) => e.stopPropagation()} />
      ) : (
        <p className="lightbox-loading">Loading</p>
      )}
    </div>
  );
}
