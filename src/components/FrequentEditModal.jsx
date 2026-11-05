import { useCallback, useEffect, useRef, useState } from 'react';
import { FiPlus, FiType } from 'react-icons/fi';
import { useLanguage } from '../utils/i18n';
import ImagePreviewModal from './ImagePreviewModal';
import FavoriteTypeIcon from './FavoriteTypeIcon';
import CustomFavoriteIconForm from './CustomFavoriteIconForm';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useBackdropDismiss } from '../hooks/useBackdropDismiss';
import {
  createDefaultCustomFavoriteIcon,
  normalizeCustomFavoriteIcon,
} from '../utils/customFavoriteIcons';
import {
  normalizeFavoriteDisplayMode,
  resolveFavoriteIcon,
  selectableFavoriteIcons,
} from '../utils/favoriteIcons';
import '../scss/FrequentManageModal.scss';

const FrequentEditModal = ({ item, onSave, onClose }) => {
  const { t } = useLanguage();
  const [label, setLabel] = useState('');
  const [content, setContent] = useState('');
  const [icon, setIcon] = useState('text');
  const [displayMode, setDisplayMode] = useState('icon-text');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [customizerOpen, setCustomizerOpen] = useState(false);
  const [customIcon, setCustomIcon] = useState(null);
  const pickerRef = useRef(null);
  const backdropHandlers = useBackdropDismiss(onClose);

  useEffect(() => {
    if (!item) return;
    setLabel(item.label || '');
    setContent(item.content || '');
    setIcon(resolveFavoriteIcon(item));
    setDisplayMode(normalizeFavoriteDisplayMode(item.displayMode));
    setCustomIcon(normalizeCustomFavoriteIcon(item.customIcon));
    setPreviewOpen(false);
    setIconPickerOpen(false);
    setCustomizerOpen(false);
  }, [item]);

  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  const closeIconPicker = useCallback(() => {
    setIconPickerOpen(false);
  }, []);

  const closeCustomizer = useCallback(() => {
    setCustomizerOpen(false);
  }, []);

  useEscapeKey(iconPickerOpen && !previewOpen, closeIconPicker);
  useEscapeKey(customizerOpen && !previewOpen, closeCustomizer);
  useEscapeKey(
    Boolean(item) && !previewOpen && !iconPickerOpen && !customizerOpen,
    handleClose,
  );

  useEffect(() => {
    if (!iconPickerOpen) return undefined;

    const onPointerDown = (event) => {
      if (pickerRef.current?.contains(event.target)) return;
      setIconPickerOpen(false);
    };

    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [iconPickerOpen]);

  if (!item) return null;

  const isImage = item.content?.startsWith('data:image/');
  const bodyForIcon = content;
  const iconChoices = selectableFavoriteIcons(bodyForIcon);
  const iconTitle = icon === 'custom' && customIcon
    ? customIcon.name
    : t(`frequent.icons.${icon}`);

  const handleSubmit = async (event) => {
    event.preventDefault();
    const ok = await onSave(
      item.id,
      label,
      content,
      icon,
      displayMode,
      customIcon,
    );
    if (ok) onClose();
  };

  return (
    <>
      <div className="frequent-modal-overlay" {...backdropHandlers}>
        <div
          className={`frequent-modal frequent-modal--edit ${isImage ? 'frequent-modal--image' : ''}`}
          onClick={(event) => event.stopPropagation()}
          role="dialog"
          aria-modal="true"
          aria-label={t('frequent.editTitle')}
        >
          <form className="frequent-modal__form" onSubmit={handleSubmit}>
            {customizerOpen ? (
              <CustomFavoriteIconForm
                value={customIcon || createDefaultCustomFavoriteIcon(
                  label || t('frequent.customIcon.defaultName'),
                )}
                onCancel={closeCustomizer}
                onApply={(next) => {
                  setCustomIcon(next);
                  setIcon('custom');
                  setCustomizerOpen(false);
                }}
              />
            ) : (
              <>
                <div className="frequent-modal__body">
                  <label>
                    <span>{t('frequent.labelField')}</span>
                    <input
                      type="text"
                      value={label}
                      onChange={(event) => setLabel(event.target.value)}
                      placeholder={t('frequent.labelPlaceholder')}
                      maxLength={40}
                      autoFocus
                    />
                  </label>

                  {isImage ? (
                    <div className="frequent-modal__image-block">
                      <span className="frequent-modal__field-label">{t('item.image')}</span>
                      <button
                        type="button"
                        className="frequent-modal__image-preview"
                        onClick={() => setPreviewOpen(true)}
                        title={t('item.openImage')}
                        aria-label={t('item.openImage')}
                      >
                        <img src={content} alt={t('item.image')} />
                        <span className="frequent-modal__image-hint">{t('frequent.openFullscreen')}</span>
                      </button>
                    </div>
                  ) : (
                    <label className="frequent-modal__content-field">
                      <span>{t('frequent.contentField')}</span>
                      <textarea
                        value={content}
                        onChange={(event) => setContent(event.target.value)}
                        placeholder={t('frequent.contentPlaceholder')}
                        rows={4}
                        required
                      />
                    </label>
                  )}
                </div>

                <div className="frequent-modal__actions">
                  <div className="frequent-modal__display-controls">
                    <div className="frequent-modal__icon-picker" ref={pickerRef}>
                      <button
                        type="button"
                        className="frequent-modal__icon-trigger"
                        onClick={() => setIconPickerOpen((open) => !open)}
                        aria-label={t('frequent.icons.choose')}
                        aria-expanded={iconPickerOpen}
                        title={iconTitle}
                      >
                        <FavoriteTypeIcon
                          icon={icon}
                          content={bodyForIcon}
                          customIcon={customIcon}
                          size={14}
                        />
                      </button>

                      {iconPickerOpen && (
                        <div className="frequent-modal__icon-menu" role="listbox" aria-label={t('frequent.icons.choose')}>
                          {iconChoices.map((id) => (
                            <button
                              key={id}
                              type="button"
                              role="option"
                              aria-selected={icon === id}
                              className={`frequent-modal__icon-option ${icon === id ? 'is-active' : ''}`}
                              title={t(`frequent.icons.${id}`)}
                              onClick={() => {
                                setIcon(id);
                                setIconPickerOpen(false);
                              }}
                            >
                              <FavoriteTypeIcon icon={id} size={14} />
                              <span>{t(`frequent.icons.${id}`)}</span>
                            </button>
                          ))}
                          <button
                            type="button"
                            role="option"
                            aria-selected={icon === 'custom'}
                            className={`frequent-modal__icon-option frequent-modal__icon-option--custom ${icon === 'custom' ? 'is-active' : ''}`}
                            title={t('frequent.icons.custom')}
                            onClick={() => {
                              setIconPickerOpen(false);
                              setCustomizerOpen(true);
                            }}
                          >
                            <FiPlus aria-hidden="true" />
                            <span>{t('frequent.icons.custom')}</span>
                          </button>
                        </div>
                      )}
                    </div>

                    <div
                      className="frequent-modal__display-mode"
                      role="group"
                      aria-label={t('frequent.display.label')}
                    >
                      <button
                        type="button"
                        className="frequent-modal__display-option frequent-modal__display-option--both"
                        aria-pressed={displayMode === 'icon-text'}
                        aria-label={t('frequent.display.iconText')}
                        title={t('frequent.display.iconText')}
                        onClick={() => setDisplayMode('icon-text')}
                      >
                        <FavoriteTypeIcon
                          icon={icon}
                          content={bodyForIcon}
                          customIcon={customIcon}
                          size={11}
                        />
                        <FiType aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="frequent-modal__display-option"
                        aria-pressed={displayMode === 'text'}
                        aria-label={t('frequent.display.textOnly')}
                        title={t('frequent.display.textOnly')}
                        onClick={() => setDisplayMode('text')}
                      >
                        <FiType aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="frequent-modal__display-option"
                        aria-pressed={displayMode === 'icon'}
                        aria-label={t('frequent.display.iconOnly')}
                        title={t('frequent.display.iconOnly')}
                        onClick={() => setDisplayMode('icon')}
                      >
                        <FavoriteTypeIcon
                          icon={icon}
                          content={bodyForIcon}
                          customIcon={customIcon}
                          size={11}
                        />
                      </button>
                    </div>
                  </div>

                  <div className="frequent-modal__action-btns">
                    <button type="button" className="secondary-btn" onClick={onClose}>
                      {t('frequent.cancelEdit')}
                    </button>
                    <button type="submit" className="primary-btn">
                      {t('frequent.saveItem')}
                    </button>
                  </div>
                </div>
              </>
            )}
          </form>
        </div>
      </div>

      {previewOpen && (
        <ImagePreviewModal src={content} originalSrc={item.originalContent || item.content}
          onSave={async (next) => {
            const ok = await onSave(item.id, item.label || '', next, item.icon, item.displayMode, item.customIcon);
            if (ok) setContent(next);
            return ok;
          }} onClose={() => setPreviewOpen(false)} />
      )}
    </>
  );
};

export default FrequentEditModal;
