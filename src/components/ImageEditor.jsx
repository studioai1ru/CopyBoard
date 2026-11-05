import { useEffect, useRef, useState } from 'react';
import {
  FiCheck, FiCornerUpLeft, FiCornerUpRight, FiCrop, FiEdit2, FiRefreshCcw, FiRotateCw, FiX,
} from 'react-icons/fi';
import { useLanguage } from '../utils/i18n';
import { appendImageEdit, cropBounds, DRAWING_COLORS, imagePoint } from '../utils/imageEditing';

const ImageEditor = ({ src, originalSrc = src, onSave, onBusyChange }) => {
  const { t } = useLanguage();
  const canvasRef = useRef(null);
  const gestureRef = useRef(null);
  const busyRef = useRef(false);
  const [edits, setEdits] = useState({ history: [src], index: 0 });
  const [tool, setTool] = useState('draw');
  const [color, setColor] = useState(DRAWING_COLORS[0][1]);
  const [width, setWidth] = useState(4);
  const [selection, setSelection] = useState(null);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const current = edits.history[edits.index];

  useEffect(() => {
    let active = true;
    setReady(false);
    const image = new Image();
    image.onload = () => {
      if (!active) return;
      const canvas = canvasRef.current;
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext('2d').drawImage(image, 0, 0);
      setReady(true);
    };
    image.onerror = () => { if (active) setError(t('imageEditor.loadError')); };
    image.src = current;
    return () => { active = false; };
  }, [current, reload, t]);

  const setBusy = (value) => {
    busyRef.current = value;
    onBusyChange(value);
  };

  const commit = async (next, nextIndex = null) => {
    if (saving || !next || next === current) return;
    setBusy(true);
    setSaving(true);
    setError('');
    try {
      if (await onSave(next) === false) throw new Error('Image save rejected');
      setEdits((previous) => nextIndex === null
        ? appendImageEdit(previous.history, previous.index, next)
        : { ...previous, index: nextIndex });
      setSelection(null);
    } catch (cause) {
      console.error('Image save failed:', cause);
      setError(t('imageEditor.saveError'));
      setReload((value) => value + 1);
    } finally {
      setSaving(false);
      setBusy(false);
    }
  };

  const start = (event) => {
    if (event.button !== 0 || !event.isPrimary || !ready || busyRef.current) return;
    const canvas = canvasRef.current;
    canvas.setPointerCapture(event.pointerId);
    const point = imagePoint(event, canvas);
    gestureRef.current = { start: point, last: point };
    setBusy(true);
    if (tool === 'crop') {
      setSelection(null);
    } else {
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(point.x, point.y, width / 2, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const move = (event) => {
    const gesture = gestureRef.current;
    if (!gesture) return;
    const canvas = canvasRef.current;
    const point = imagePoint(event, canvas);
    if (tool === 'crop') {
      setSelection(cropBounds(gesture.start, point, canvas.width, canvas.height));
    } else {
      const ctx = canvas.getContext('2d');
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(gesture.last.x, gesture.last.y);
      ctx.lineTo(point.x, point.y);
      ctx.stroke();
    }
    gesture.last = point;
  };

  const finish = (event, cancelled = false) => {
    if (!gestureRef.current) return;
    if (!cancelled) move(event);
    gestureRef.current = null;
    if (canvasRef.current.hasPointerCapture(event.pointerId)) {
      canvasRef.current.releasePointerCapture(event.pointerId);
    }
    setBusy(false);
    if (cancelled) {
      setSelection(null);
      setReload((value) => value + 1);
    } else if (tool === 'draw') {
      commit(canvasRef.current.toDataURL('image/png'));
    }
  };

  const transform = (kind) => {
    if (!ready || busyRef.current) return;
    const source = canvasRef.current;
    const output = document.createElement('canvas');
    output.width = kind === 'rotate' ? source.height : kind === 'crop' ? selection.width : source.width;
    output.height = kind === 'rotate' ? source.width : kind === 'crop' ? selection.height : source.height;
    const ctx = output.getContext('2d');
    if (kind === 'crop') {
      ctx.drawImage(source, selection.x, selection.y, selection.width, selection.height,
        0, 0, output.width, output.height);
    } else {
      if (kind === 'rotate') { ctx.translate(output.width, 0); ctx.rotate(Math.PI / 2); }
      else { ctx.translate(output.width, 0); ctx.scale(-1, 1); }
      ctx.drawImage(source, 0, 0);
    }
    commit(output.toDataURL('image/png'));
  };

  const action = (name, icon, onClick, disabled = false, pressed) => (
    <button type="button" className="image-editor__button" title={t(`imageEditor.${name}`)}
      aria-label={t(`imageEditor.${name}`)} aria-pressed={pressed}
      disabled={disabled || saving || !ready} onClick={onClick}>
      {icon}
    </button>
  );

  return (
    <div className="image-editor" aria-busy={saving}>
      <aside className="image-editor__tools" aria-label={t('imageEditor.tools')}>
        <div className="image-editor__drawing">
          <div className="image-editor__colors" role="group" aria-label={t('imageEditor.color')}>
            {DRAWING_COLORS.map(([name, value]) => (
              <button key={name} type="button" className="image-editor__swatch"
                style={{ '--swatch': value }} title={t(`imageEditor.colors.${name}`)}
                aria-label={t(`imageEditor.colors.${name}`)} aria-pressed={color === value}
                onClick={() => { setColor(value); setTool('draw'); setSelection(null); }}>
                {color === value && <FiCheck aria-hidden="true" style={{ color: ['#ffffff', '#facc15'].includes(value) ? '#111827' : '#ffffff' }} />}
              </button>
            ))}
          </div>
          <div className="image-editor__widths" role="group" aria-label={t('imageEditor.width')}>
            {[2, 4, 8, 16].map((size) => (
              <button type="button" key={size} className="image-editor__button"
                aria-label={t('imageEditor.lineWidth', { size })} title={t('imageEditor.lineWidth', { size })}
                aria-pressed={width === size} onClick={() => setWidth(size)}>
                <span className="image-editor__width-dot" style={{ width: size, height: size }} />
              </button>
            ))}
          </div>
        </div>
        <div className="image-editor__operations" role="group" aria-label={t('imageEditor.tools')}>
          {action('draw', <FiEdit2 />, () => { setTool('draw'); setSelection(null); }, false, tool === 'draw')}
          {action('crop', <FiCrop />, () => { setTool('crop'); setSelection(null); }, false, tool === 'crop')}
          {action('rotate', <FiRotateCw />, () => transform('rotate'))}
          {action('flip', <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M12 3v18M3 6l6 6-6 6V6Zm18 0-6 6 6 6V6Z" /></svg>, () => transform('flip'))}
        </div>
        {tool === 'crop' && <div className="image-editor__crop-actions">
          {action('applyCrop', <FiCheck />, () => transform('crop'), !selection || selection.width < 2 || selection.height < 2)}
          {action('cancelCrop', <FiX />, () => { setSelection(null); setTool('draw'); })}
        </div>}
      </aside>
      <div className="image-editor__main">
        <div className="image-editor__stage">
          <div className="image-editor__frame">
            <canvas ref={canvasRef} className={`image-editor__canvas image-editor__canvas--${tool}`}
              role="img" aria-label={t('item.image')}
              onPointerDown={start} onPointerMove={move} onPointerUp={finish}
              onPointerCancel={(event) => finish(event, true)}
              onLostPointerCapture={(event) => finish(event, true)} />
            {selection && <div className="image-editor__selection" style={{
              left: `${selection.x / canvasRef.current.width * 100}%`,
              top: `${selection.y / canvasRef.current.height * 100}%`,
              width: `${selection.width / canvasRef.current.width * 100}%`,
              height: `${selection.height / canvasRef.current.height * 100}%`,
            }} />}
          </div>
        </div>
        <div className="image-editor__history" role="group" aria-label={t('imageEditor.history')}>
          {action('undo', <FiCornerUpLeft />, () => commit(edits.history[edits.index - 1], edits.index - 1), edits.index === 0)}
          {action('redo', <FiCornerUpRight />, () => commit(edits.history[edits.index + 1], edits.index + 1), edits.index === edits.history.length - 1)}
          {action('restore', <FiRefreshCcw />, () => commit(originalSrc), current === originalSrc)}
        </div>
        <p className={`image-editor__status ${error ? 'is-error' : ''}`} role={error ? 'alert' : 'status'}>
          {error || (saving ? t('imageEditor.saving') : tool === 'crop' ? t('imageEditor.cropHint') : t('imageEditor.autoSave'))}
        </p>
      </div>
    </div>
  );
};

export default ImageEditor;
