import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FiX } from 'react-icons/fi';
import ImageEditor from './ImageEditor';
import { useLanguage } from '../utils/i18n';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useBackdropDismiss } from '../hooks/useBackdropDismiss';
import '../scss/ImagePreviewModal.scss';

function readImageDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const ImagePreviewModal = ({ src, originalSrc, onSave, onClose }) => {
  const { t } = useLanguage();
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const busyRef = useRef(false);
  const draftRef = useRef(src);
  const overlayRef = useRef(null);
  const open = Boolean(src);
  const updateBusy = (value) => {
    busyRef.current = value;
    setBusy(value);
  };
  const close = async () => {
    if (busyRef.current) return;
    const draft = draftRef.current;
    if (onSave && draft !== src) {
      updateBusy(true);
      setSaving(true);
      setSaveFailed(false);
      try {
        const content = draft instanceof Blob ? await readImageDataUrl(draft) : draft;
        if (await onSave(content) === false) throw new Error('Image save rejected');
      } catch (error) {
        console.error('Image save failed:', error);
        setSaveFailed(true);
        setSaving(false);
        updateBusy(false);
        return;
      }
    }
    onClose();
  };
  const backdropHandlers = useBackdropDismiss(close);

  useEscapeKey(Boolean(src), close);

  useEffect(() => {
    if (!open) return undefined;
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement;
    document.body.style.overflow = 'hidden';
    overlayRef.current?.querySelector('button')?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [open]);

  if (!src) return null;

  return createPortal(
    <div
      className="image-preview-overlay"
      ref={overlayRef}
      {...backdropHandlers}
      role="dialog"
      aria-modal="true"
      aria-label={t('item.image')}
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return;
        const buttons = [...overlayRef.current.querySelectorAll('button:not(:disabled)')];
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        if (event.shiftKey && (document.activeElement === first || !buttons.includes(document.activeElement))) {
          event.preventDefault(); last?.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !buttons.includes(document.activeElement))) {
          event.preventDefault(); first?.focus();
        }
      }}
    >
      <button
        type="button"
        className="image-preview-overlay__close"
        onClick={close}
        disabled={busy}
        aria-label={t('imageEditor.close')}
      >
        <FiX aria-hidden="true" />
      </button>
      <div
        className="image-preview-overlay__content"
        onClick={(event) => event.stopPropagation()}
      >
        {onSave ? (
          <ImageEditor src={src} originalSrc={originalSrc || src} saving={saving} saveFailed={saveFailed}
            onDraftChange={(next) => { draftRef.current = next; setSaveFailed(false); }}
            onBusyChange={updateBusy} />
        ) : <img src={src} alt={t('item.image')} />}
      </div>
    </div>,
    document.body,
  );
};

export default ImagePreviewModal;
