import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FiX } from 'react-icons/fi';
import ImageEditor from './ImageEditor';
import { useLanguage } from '../utils/i18n';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useBackdropDismiss } from '../hooks/useBackdropDismiss';
import '../scss/ImagePreviewModal.scss';

const ImagePreviewModal = ({ src, originalSrc, onSave, onClose }) => {
  const { t } = useLanguage();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const overlayRef = useRef(null);
  const open = Boolean(src);
  const close = () => { if (!busyRef.current) onClose(); };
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
        aria-label={t('settings.cancel')}
      >
        <FiX aria-hidden="true" />
      </button>
      <div
        className="image-preview-overlay__content"
        onClick={(event) => event.stopPropagation()}
      >
        {onSave ? (
          <ImageEditor src={src} originalSrc={originalSrc || src} onSave={onSave}
            onBusyChange={(value) => { busyRef.current = value; setBusy(value); }} />
        ) : <img src={src} alt={t('item.image')} />}
      </div>
    </div>,
    document.body,
  );
};

export default ImagePreviewModal;
