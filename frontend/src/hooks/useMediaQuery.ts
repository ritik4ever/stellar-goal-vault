import { useEffect, useState } from 'react';

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia(query);
    if (!media) {
      return;
    }
    setMatches(Boolean(media.matches));

    const listener = (event: MediaQueryListEvent) => {
      setMatches(Boolean(event.matches));
    };

    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', listener);
      return () => media.removeEventListener('change', listener);
    }

    // Safari < 14 exposes the deprecated listener API only.
    const legacyMedia = media as MediaQueryList & {
      addListener?: (listener: (event: MediaQueryListEvent) => void) => void;
      removeListener?: (listener: (event: MediaQueryListEvent) => void) => void;
    };
    if (typeof legacyMedia.addListener === 'function') {
      legacyMedia.addListener(listener);
      return () => legacyMedia.removeListener?.(listener);
    }
  }, [query]);

  return matches;
}
