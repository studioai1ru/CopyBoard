import { useRef } from 'react';

export function useBackdropDismiss(onDismiss) {
  const pressedOnBackdrop = useRef(false);

  return {
    onPointerDownCapture(event) {
      pressedOnBackdrop.current = event.button === 0 && event.target === event.currentTarget;
    },
    onPointerUpCapture(event) {
      if (event.target !== event.currentTarget) pressedOnBackdrop.current = false;
    },
    onPointerCancelCapture() {
      pressedOnBackdrop.current = false;
    },
    onClick(event) {
      // A drag from the content can also produce a click targeted at the backdrop.
      const shouldDismiss = pressedOnBackdrop.current && event.target === event.currentTarget;
      pressedOnBackdrop.current = false;
      if (shouldDismiss) onDismiss();
    },
  };
}
